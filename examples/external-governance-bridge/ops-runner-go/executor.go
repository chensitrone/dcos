package bridge

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
)

type SideEffectTracker struct {
	count int64
}

func (t *SideEffectTracker) Inc() int64 {
	return atomic.AddInt64(&t.count, 1)
}

func (t *SideEffectTracker) Count() int64 {
	return atomic.LoadInt64(&t.count)
}

type SandboxEnv struct {
	mu              sync.RWMutex
	RootDir         string
	Services        map[string]string
	ResourceDigests map[string]string
	StateDigests    map[string]string
	Tracker         *SideEffectTracker
}

func NewSandboxEnv(rootDir string) *SandboxEnv {
	return &SandboxEnv{
		RootDir:         rootDir,
		Services:        make(map[string]string),
		ResourceDigests: make(map[string]string),
		StateDigests:    make(map[string]string),
		Tracker:         &SideEffectTracker{},
	}
}

func (e *SandboxEnv) ResolvePath(rel string) (string, error) {
	clean := filepath.Clean(rel)
	if filepath.IsAbs(clean) || strings.HasPrefix(clean, "..") {
		return "", fmt.Errorf("unsafe sandbox path %q", rel)
	}
	full := filepath.Join(e.RootDir, clean)
	absRoot, _ := filepath.Abs(e.RootDir)
	absFull, _ := filepath.Abs(full)
	if absFull != absRoot && !strings.HasPrefix(absFull, absRoot+string(filepath.Separator)) {
		return "", fmt.Errorf("path escapes sandbox: %q", rel)
	}
	return full, nil
}

func (e *SandboxEnv) VerifyPreconditions(preconditions []Precondition) error {
	e.mu.RLock()
	defer e.mu.RUnlock()

	for _, p := range preconditions {
		switch p.Type {
		case "file_sha256":
			full, err := e.ResolvePath(p.Path)
			if err != nil {
				return err
			}
			data, err := os.ReadFile(full)
			if err != nil {
				return fmt.Errorf("file_sha256 read %s: %w", p.Path, err)
			}
			actual := SHA256Hex(data)
			if actual != p.ExpectedSHA256 {
				return fmt.Errorf("file_sha256 drift on %s: expected %s, got %s", p.Path, p.ExpectedSHA256, actual)
			}
		case "service_health":
			actual, ok := e.Services[p.ServiceName]
			if !ok || actual != p.ExpectedStatus {
				return fmt.Errorf("service_health mismatch for %s: expected %s, got %q", p.ServiceName, p.ExpectedStatus, actual)
			}
		case "resource_digest":
			actual, ok := e.ResourceDigests[p.ResourceID]
			if !ok || actual != p.ExpectedDigest {
				return fmt.Errorf("resource_digest drift for %s: expected %s, got %q", p.ResourceID, p.ExpectedDigest, actual)
			}
		case "state_digest":
			actual, ok := e.StateDigests[p.StoreID]
			if !ok || actual != p.ExpectedDigest {
				return fmt.Errorf("state_digest drift for %s: expected %s, got %q", p.StoreID, p.ExpectedDigest, actual)
			}
		default:
			return fmt.Errorf("unsupported precondition type %q", p.Type)
		}
	}
	return nil
}

type WriteFileAction struct {
	Type    string `json:"type"`
	Path    string `json:"path"`
	Content string `json:"content"`
}

func (e *SandboxEnv) ExecuteAction(rawAction json.RawMessage, forceFail bool) (map[string]interface{}, error) {
	var act WriteFileAction
	if err := json.Unmarshal(rawAction, &act); err != nil {
		return nil, err
	}
	if act.Type != "write_file" {
		return nil, fmt.Errorf("unsupported action type %q", act.Type)
	}
	if forceFail {
		return nil, errors.New("injected execution failure")
	}
	full, err := e.ResolvePath(act.Path)
	if err != nil {
		return nil, err
	}
	if err := os.MkdirAll(filepath.Dir(full), 0o755); err != nil {
		return nil, err
	}
	if err := os.WriteFile(full, []byte(act.Content), 0o644); err != nil {
		return nil, err
	}
	execCount := e.Tracker.Inc()
	info, err := os.Stat(full)
	if err != nil {
		return nil, err
	}
	return map[string]interface{}{
		"execution_count": execCount,
		"file_sha256":     SHA256Hex([]byte(act.Content)),
		"mtime_ms":        info.ModTime().UnixMilli(),
	}, nil
}
