package main

import (
	"context"
	"errors"
	"fmt"
	"log"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/signal"
	"path/filepath"
	"strings"
	"syscall"
	"time"

	bridge "dcos-bridge"
)

func requiredEnv(name string) (string, error) {
	value := strings.TrimSpace(os.Getenv(name))
	if value == "" {
		return "", fmt.Errorf("required environment variable %s is not set", name)
	}
	return value, nil
}

func keyRingFromEnv(name, defaultKeyID string) (*bridge.KeyRing, error) {
	value, err := requiredEnv(name)
	if err != nil {
		return nil, err
	}
	keyID, secret, found := strings.Cut(value, ":")
	if !found {
		keyID, secret = defaultKeyID, value
	}
	keyID, secret = strings.TrimSpace(keyID), strings.TrimSpace(secret)
	if keyID == "" || secret == "" {
		return nil, fmt.Errorf("%s must contain a non-empty secret (or KEY_ID:SECRET)", name)
	}
	return bridge.NewKeyRing(bridge.KeyEntry{KeyID: keyID, Secret: secret, Status: bridge.KeyActive}), nil
}

func run() error {
	systemID, err := requiredEnv("SYSTEM_ID")
	if err != nil {
		return err
	}
	audience, err := requiredEnv("AUDIENCE")
	if err != nil {
		return err
	}
	stateDir, err := requiredEnv("STATE_DIR")
	if err != nil {
		return err
	}
	sandboxDir, err := requiredEnv("SANDBOX_DIR")
	if err != nil {
		return err
	}
	controlToTarget, err := keyRingFromEnv("CONTROL_TO_TARGET_KEY", "control-to-target-v1")
	if err != nil {
		return err
	}
	targetToControl, err := keyRingFromEnv("TARGET_TO_CONTROL_KEY", "target-to-control-v1")
	if err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Clean(sandboxDir), 0o755); err != nil {
		return fmt.Errorf("create sandbox directory: %w", err)
	}
	store, err := bridge.NewFileIdempotencyStore(stateDir)
	if err != nil {
		return fmt.Errorf("open state store: %w", err)
	}
	adapter := bridge.NewAdapter(bridge.AdapterConfig{
		SystemID:        systemID,
		Audience:        audience,
		ControlToTarget: controlToTarget,
		TargetToControl: targetToControl,
		Store:           store,
		Env:             bridge.NewSandboxEnv(sandboxDir),
	})
	receiptCallbackURL, err := requiredEnv("RECEIPT_CALLBACK_URL")
	if err != nil {
		return err
	}
	callback, err := url.ParseRequestURI(receiptCallbackURL)
	if err != nil || (callback.Scheme != "http" && callback.Scheme != "https") || callback.Host == "" {
		return fmt.Errorf("RECEIPT_CALLBACK_URL must be an absolute HTTP(S) URL")
	}
	if err := adapter.RecoverAndFlush(receiptCallbackURL); err != nil {
		return fmt.Errorf("recover prior executions: %w", err)
	}
	defer adapter.WaitBackground()

	listenAddr := strings.TrimSpace(os.Getenv("LISTEN_ADDR"))
	if listenAddr == "" {
		listenAddr = "127.0.0.1:8787"
	}
	server := &http.Server{Addr: listenAddr, Handler: adapter.Handler()}
	listener, err := net.Listen("tcp", listenAddr)
	if err != nil {
		return fmt.Errorf("listen on %s: %w", listenAddr, err)
	}
	serveErr := make(chan error, 1)
	go func() {
		serveErr <- server.Serve(listener)
	}()
	log.Printf("dcos bridge listening on %s", listenAddr)

	signals := make(chan os.Signal, 1)
	signal.Notify(signals, os.Interrupt, syscall.SIGTERM)
	defer signal.Stop(signals)

	select {
	case sig := <-signals:
		log.Printf("received %s; waiting for bridge work", sig)
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		if err := server.Shutdown(ctx); err != nil {
			_ = server.Close()
			adapter.WaitBackground()
			return fmt.Errorf("gracefully stop HTTP server: %w", err)
		}
		adapter.WaitBackground()
		return nil
	case err := <-serveErr:
		if errors.Is(err, http.ErrServerClosed) {
			return nil
		}
		return fmt.Errorf("HTTP server: %w", err)
	}
}

func main() {
	if err := run(); err != nil {
		log.Fatal(err)
	}
}
