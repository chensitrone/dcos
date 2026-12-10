package bridge

import (
	"bytes"
	"crypto/hmac"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strings"
	"sync"
	"time"
)

type FaultConfig struct {
	CrashAfterExecBeforeReleaseUpdate bool
	ForceExecFail                     bool
	FreezeInReleased                  bool
}

type AdapterConfig struct {
	SystemID           string
	Audience           string
	ControlToTarget    *KeyRing
	TargetToControl    *KeyRing
	Store              *FileIdempotencyStore
	Env                *SandboxEnv
	MaxClockSkew       time.Duration
	ReceiptRetryBase   time.Duration
	ReceiptMaxAttempts int
	Now                func() time.Time
	Faults             FaultConfig
}

type Adapter struct {
	cfg    AdapterConfig
	client *http.Client
	wg     sync.WaitGroup
}

func NewAdapter(cfg AdapterConfig) *Adapter {
	if cfg.MaxClockSkew == 0 {
		cfg.MaxClockSkew = DefaultMaxSkew
	}
	if cfg.ReceiptRetryBase == 0 {
		cfg.ReceiptRetryBase = 20 * time.Millisecond
	}
	if cfg.ReceiptMaxAttempts == 0 {
		cfg.ReceiptMaxAttempts = 5
	}
	if cfg.Now == nil {
		cfg.Now = time.Now
	}
	return &Adapter{
		cfg:    cfg,
		client: &http.Client{Timeout: 5 * time.Second},
	}
}

func (a *Adapter) WaitBackground() {
	a.wg.Wait()
}

func (a *Adapter) RecoverAndFlush(receiptURL string) error {
	recovered, err := a.cfg.Store.Recover(a.cfg.Now())
	if err != nil {
		return err
	}
	for _, r := range recovered {
		if receiptURL != "" {
			rCopy := r
			a.wg.Add(1)
			go func() {
				defer a.wg.Done()
				a.sendReceiptWithRetry(receiptURL, rCopy)
			}()
		}
	}
	return nil
}

func (a *Adapter) Handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("/release", a.handleRelease)
	mux.HandleFunc("/release/", a.handleReconcile)
	mux.HandleFunc("/receipts/", a.handleReconcile)
	return mux
}

func writeJSONResponse(w http.ResponseWriter, status int, body interface{}) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(body)
}

func writeErrorResponse(w http.ResponseWriter, status int, code, msg string) {
	writeJSONResponse(w, status, map[string]interface{}{
		"error_code":    code,
		"error_message": msg,
	})
}

func (a *Adapter) handleRelease(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeErrorResponse(w, http.StatusMethodNotAllowed, "ERR_METHOD_NOT_ALLOWED", "expected POST")
		return
	}
	rawBody, err := io.ReadAll(io.LimitReader(r.Body, 2<<20))
	if err != nil {
		writeErrorResponse(w, http.StatusBadRequest, "ERR_INVALID_PAYLOAD", "failed to read body")
		return
	}

	now := a.cfg.Now()
	headerKeyID, nonce, vErr := VerifyHTTPRequest(r, a.cfg.ControlToTarget, rawBody, now, a.cfg.MaxClockSkew)
	if vErr != nil {
		writeErrorResponse(w, vErr.Status, vErr.Code, vErr.Msg)
		return
	}

	var rel ReleasePayload
	if err := json.Unmarshal(rawBody, &rel); err != nil {
		writeErrorResponse(w, http.StatusBadRequest, "ERR_INVALID_PAYLOAD", "malformed JSON payload")
		return
	}
	if rel.ProposalID == "" || rel.ReleaseID == "" || rel.SystemID == "" ||
		rel.Audience == "" || rel.TargetResource == "" || rel.ActionDigest == "" ||
		rel.ExpiresAt == "" || rel.KeyID == "" || len(bytes.TrimSpace(rel.Action)) == 0 {
		writeErrorResponse(w, http.StatusBadRequest, "ERR_INVALID_PAYLOAD", "missing required release fields")
		return
	}
	if rel.KeyID != headerKeyID {
		writeErrorResponse(w, http.StatusUnauthorized, "ERR_INVALID_SIGNATURE", "body key_id does not match X-DCOS-Key-Id header")
		return
	}
	expTime, err := time.Parse(time.RFC3339Nano, rel.ExpiresAt)
	if err != nil {
		writeErrorResponse(w, http.StatusBadRequest, "ERR_INVALID_PAYLOAD", "invalid expires_at timestamp")
		return
	}
	if now.After(expTime) {
		writeErrorResponse(w, http.StatusGone, "ERR_RELEASE_EXPIRED", "release credential expired")
		return
	}
	if rel.Audience != a.cfg.Audience {
		writeErrorResponse(w, http.StatusForbidden, "ERR_AUDIENCE_MISMATCH", "release audience mismatch")
		return
	}
	if rel.SystemID != a.cfg.SystemID {
		writeErrorResponse(w, http.StatusForbidden, "ERR_SYSTEM_MISMATCH", "release system_id mismatch")
		return
	}

	recomputed, err := ComputeActionDigest(rel.Action)
	if err != nil {
		writeErrorResponse(w, http.StatusBadRequest, "ERR_INVALID_PAYLOAD", "invalid action payload")
		return
	}
	if !hmac.Equal([]byte(recomputed), []byte(rel.ActionDigest)) {
		writeErrorResponse(w, http.StatusUnprocessableEntity, "ERR_ACTION_DIGEST_MISMATCH", "action_digest mismatch")
		return
	}

	outcome, err := a.cfg.Store.AcceptRelease(nonce, rel, now)
	if err != nil {
		writeErrorResponse(w, http.StatusInternalServerError, "ERR_INTERNAL", err.Error())
		return
	}
	if outcome.ErrorCode != "" {
		body := map[string]interface{}{"error_code": outcome.ErrorCode, "error_message": outcome.ErrorMessage}
		if outcome.MismatchedFields != nil {
			body["mismatched_fields"] = outcome.MismatchedFields
		}
		if outcome.ExistingReleaseID != "" {
			body["existing_release_id"] = outcome.ExistingReleaseID
		}
		writeJSONResponse(w, outcome.Status, body)
		return
	}

	if outcome.Status == http.StatusOK {
		writeJSONResponse(w, http.StatusOK, map[string]interface{}{
			"accepted":          true,
			"idempotent_replay": true,
			"release_id":        outcome.Record.ReleaseID,
			"state":             outcome.Record.State,
			"receipt":           outcome.Record.Receipt,
		})
		return
	}

	writeJSONResponse(w, http.StatusAccepted, map[string]interface{}{
		"accepted":          true,
		"idempotent_replay": outcome.IdempotentReplay,
		"release_id":        outcome.Record.ReleaseID,
		"state":             outcome.Record.State,
	})

	if outcome.ShouldExecute && !a.cfg.Faults.FreezeInReleased {
		a.wg.Add(1)
		go func() {
			defer a.wg.Done()
			a.executeAsync(rel)
		}()
	}
}

func (a *Adapter) executeAsync(rel ReleasePayload) {
	now := a.cfg.Now()
	if err := a.cfg.Env.VerifyPreconditions(rel.Preconditions); err != nil {
		errCode := "ERR_PRECONDITION_FAILED"
		errMsg := err.Error()
		receipt := Receipt{
			ReleaseID:    rel.ReleaseID,
			ProposalID:   rel.ProposalID,
			HoldID:       rel.HoldID,
			SystemID:     rel.SystemID,
			State:        StateStaleRejected,
			ActionDigest: rel.ActionDigest,
			ExecutedAt:   now.UTC().Format(time.RFC3339Nano),
			ErrorCode:    &errCode,
			ErrorMessage: &errMsg,
			Evidence: map[string]interface{}{
				"execution_count":     a.cfg.Env.Tracker.CountForRelease(rel.ReleaseID),
				"failed_precondition": failedPreconditionEvidence(err),
			},
		}
		_ = a.cfg.Store.UpdateReleaseState(rel.ReleaseID, StateStaleRejected, &receipt, now)
		if rel.ReceiptURL != "" {
			a.sendReceiptWithRetry(rel.ReceiptURL, receipt)
		}
		return
	}

	_ = a.cfg.Store.UpdateReleaseState(rel.ReleaseID, StateExecuting, nil, now)

	evidence, execErr := a.cfg.Env.ExecuteAction(rel.Action, a.cfg.Faults.ForceExecFail, rel.ReleaseID)
	execNow := a.cfg.Now()
	if execErr != nil {
		errCode := "ERR_EXECUTION_FAILED"
		errMsg := execErr.Error()
		receipt := Receipt{
			ReleaseID:    rel.ReleaseID,
			ProposalID:   rel.ProposalID,
			HoldID:       rel.HoldID,
			SystemID:     rel.SystemID,
			State:        StateExecFailed,
			ActionDigest: rel.ActionDigest,
			ExecutedAt:   execNow.UTC().Format(time.RFC3339Nano),
			ErrorCode:    &errCode,
			ErrorMessage: &errMsg,
			Evidence: map[string]interface{}{
				"execution_count": a.cfg.Env.Tracker.CountForRelease(rel.ReleaseID),
			},
		}
		_ = a.cfg.Store.UpdateReleaseState(rel.ReleaseID, StateExecFailed, &receipt, execNow)
		if rel.ReceiptURL != "" {
			a.sendReceiptWithRetry(rel.ReceiptURL, receipt)
		}
		return
	}

	execTS := execNow.UTC().Format(time.RFC3339Nano)
	_ = a.cfg.Store.RecordExecutionEvidence(ExecutionRecord{
		ReleaseID:    rel.ReleaseID,
		ProposalID:   rel.ProposalID,
		HoldID:       rel.HoldID,
		SystemID:     rel.SystemID,
		ActionDigest: rel.ActionDigest,
		ExecutedAt:   execTS,
		Evidence:     evidence,
	})

	if a.cfg.Faults.CrashAfterExecBeforeReleaseUpdate {
		return
	}

	receipt := Receipt{
		ReleaseID:    rel.ReleaseID,
		ProposalID:   rel.ProposalID,
		HoldID:       rel.HoldID,
		SystemID:     rel.SystemID,
		State:        StateExecuted,
		ActionDigest: rel.ActionDigest,
		ExecutedAt:   execTS,
		Evidence:     evidence,
	}
	_ = a.cfg.Store.UpdateReleaseState(rel.ReleaseID, StateExecuted, &receipt, execNow)
	if rel.ReceiptURL != "" {
		a.sendReceiptWithRetry(rel.ReceiptURL, receipt)
	}
}

func failedPreconditionEvidence(err error) map[string]interface{} {
	var pre *PreconditionError
	if errors.As(err, &pre) {
		return map[string]interface{}{"type": pre.Type, "reason": pre.Reason}
	}
	return map[string]interface{}{"type": "unknown", "reason": err.Error()}
}

func (a *Adapter) sendReceiptWithRetry(receiptURL string, receipt Receipt) {
	body, err := json.Marshal(receipt)
	if err != nil {
		return
	}
	delay := a.cfg.ReceiptRetryBase
	for attempt := 0; attempt < a.cfg.ReceiptMaxAttempts; attempt++ {
		req, err := http.NewRequest(http.MethodPost, receiptURL, bytes.NewReader(body))
		if err != nil {
			return
		}
		if _, err := SignHTTPRequest(req, a.cfg.TargetToControl, body, a.cfg.Now(), ""); err != nil {
			return
		}
		resp, err := a.client.Do(req)
		if err == nil {
			_ = resp.Body.Close()
			if resp.StatusCode >= 200 && resp.StatusCode < 300 {
				_ = a.cfg.Store.MarkReceiptDelivered(receipt.ReleaseID, a.cfg.Now())
				return
			}
		}
		time.Sleep(delay)
		delay *= 2
	}
}

func (a *Adapter) handleReconcile(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		writeErrorResponse(w, http.StatusMethodNotAllowed, "ERR_METHOD_NOT_ALLOWED", "expected GET")
		return
	}
	if _, _, vErr := VerifyHTTPRequest(r, a.cfg.ControlToTarget, []byte(""), a.cfg.Now(), a.cfg.MaxClockSkew); vErr != nil {
		writeErrorResponse(w, vErr.Status, vErr.Code, vErr.Msg)
		return
	}
	var releaseID string
	switch {
	case strings.HasPrefix(r.URL.Path, "/receipts/"):
		releaseID = strings.TrimPrefix(r.URL.Path, "/receipts/")
	case strings.HasPrefix(r.URL.Path, "/release/"):
		releaseID = strings.TrimPrefix(r.URL.Path, "/release/")
	}
	if releaseID == "" || strings.Contains(releaseID, "/") {
		writeErrorResponse(w, http.StatusNotFound, "ERR_RELEASE_NOT_FOUND", "release_id not found")
		return
	}
	rec, ok, err := a.cfg.Store.GetRelease(releaseID)
	if err != nil {
		writeErrorResponse(w, http.StatusInternalServerError, "ERR_INTERNAL", err.Error())
		return
	}
	if !ok {
		writeErrorResponse(w, http.StatusNotFound, "ERR_RELEASE_NOT_FOUND", "release_id not found")
		return
	}
	writeJSONResponse(w, http.StatusOK, map[string]interface{}{
		"release_id":              rec.ReleaseID,
		"state":                   rec.State,
		"reconciliation_required": rec.ReconciliationRequired,
		"recovered_from_crash":    rec.RecoveredFromCrash,
		"receipt":                 rec.Receipt,
	})
}
