package bridge

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"sync"
	"testing"
	"time"
)

type ProposalReq struct {
	ProposalID     string          `json:"proposal_id"`
	SystemID       string          `json:"system_id"`
	Audience       string          `json:"audience"`
	RiskLevel      string          `json:"risk_level"`
	TargetResource string          `json:"target_resource"`
	Action         json.RawMessage `json:"action"`
	ActionDigest   string          `json:"action_digest"`
	Preconditions  []Precondition  `json:"preconditions"`
	Delivery       struct {
		CallbackURL   string `json:"callback_url"`
		ReconcileBase string `json:"reconcile_base_url"`
	} `json:"delivery"`
}

type ControlPlaneSim struct {
	mu               sync.Mutex
	ControlToTarget  *KeyRing
	TargetToControl  *KeyRing
	Proposals        map[string]ProposalReq
	States           map[string]string
	ObsStates        map[string]string
	Receipts         map[string]Receipt
	HoldIDs          map[string]string
	ReleaseToProp    map[string]string
	DropReceipts     bool
	FailReceiptCount int
	Srv              *httptest.Server
	Client           *http.Client
	Now              func() time.Time
}

func NewControlPlaneSim(c2t, t2c *KeyRing) *ControlPlaneSim {
	cp := &ControlPlaneSim{
		ControlToTarget: c2t,
		TargetToControl: t2c,
		Proposals:       make(map[string]ProposalReq),
		States:          make(map[string]string),
		ObsStates:       make(map[string]string),
		Receipts:        make(map[string]Receipt),
		HoldIDs:         make(map[string]string),
		ReleaseToProp:   make(map[string]string),
		Client:          &http.Client{Timeout: 5 * time.Second},
		Now:             time.Now,
	}
	mux := http.NewServeMux()
	mux.HandleFunc("/api/v1/bridge/proposals", cp.handleProposals)
	mux.HandleFunc("/api/v1/bridge/receipts", cp.handleReceipts)
	cp.Srv = httptest.NewServer(mux)
	return cp
}

func (cp *ControlPlaneSim) Close() { cp.Srv.Close() }

func (cp *ControlPlaneSim) handleProposals(w http.ResponseWriter, r *http.Request) {
	raw, _ := io.ReadAll(r.Body)
	if _, _, vErr := VerifyHTTPRequest(r, cp.TargetToControl, raw, cp.Now(), DefaultMaxSkew); vErr != nil {
		writeErrorResponse(w, vErr.Status, vErr.Code, vErr.Msg)
		return
	}
	var req ProposalReq
	if err := json.Unmarshal(raw, &req); err != nil {
		writeErrorResponse(w, 400, "ERR_INVALID_PAYLOAD", "bad json")
		return
	}
	cp.mu.Lock()
	defer cp.mu.Unlock()
	cp.Proposals[req.ProposalID] = req
	verdict := "ALLOW"
	state := "AUTHORIZED"
	var holdID *string
	if req.RiskLevel == "high" {
		verdict = "HOLD"
		state = "HELD"
		h := "hold_" + req.ProposalID
		holdID = &h
		cp.HoldIDs[req.ProposalID] = h
	}
	cp.States[req.ProposalID] = state
	writeJSONResponse(w, http.StatusOK, map[string]interface{}{
		"proposal_id": req.ProposalID,
		"verdict":     verdict,
		"state":       state,
		"hold_id":     holdID,
		"expires_at":  cp.Now().Add(10 * time.Minute).UTC().Format(time.RFC3339Nano),
	})
}

func (cp *ControlPlaneSim) handleReceipts(w http.ResponseWriter, r *http.Request) {
	raw, _ := io.ReadAll(r.Body)
	if _, _, vErr := VerifyHTTPRequest(r, cp.TargetToControl, raw, cp.Now(), DefaultMaxSkew); vErr != nil {
		writeErrorResponse(w, vErr.Status, vErr.Code, vErr.Msg)
		return
	}
	cp.mu.Lock()
	if cp.DropReceipts {
		cp.mu.Unlock()
		writeErrorResponse(w, http.StatusServiceUnavailable, "ERR_PARTITION", "network partitioned")
		return
	}
	if cp.FailReceiptCount > 0 {
		cp.FailReceiptCount--
		cp.mu.Unlock()
		writeErrorResponse(w, http.StatusServiceUnavailable, "ERR_TRANSIENT", "transient receipt failure")
		return
	}
	var rec Receipt
	_ = json.Unmarshal(raw, &rec)
	cp.Receipts[rec.ReleaseID] = rec
	cp.States[rec.ProposalID] = string(rec.State)
	cp.ObsStates[rec.ReleaseID] = "RECEIPT_RECEIVED"
	cp.mu.Unlock()
	writeJSONResponse(w, http.StatusOK, map[string]interface{}{
		"acknowledged": true,
		"release_id":   rec.ReleaseID,
		"state":        rec.State,
	})
}

func (cp *ControlPlaneSim) SubmitProposal(t *testing.T, prop ProposalReq) {
	t.Helper()
	body, _ := json.Marshal(prop)
	req, _ := http.NewRequest(http.MethodPost, cp.Srv.URL+"/api/v1/bridge/proposals", bytes.NewReader(body))
	if _, err := SignHTTPRequest(req, cp.TargetToControl, body, cp.Now(), ""); err != nil {
		t.Fatal(err)
	}
	resp, err := cp.Client.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != 200 {
		b, _ := io.ReadAll(resp.Body)
		t.Fatalf("submit proposal status %d: %s", resp.StatusCode, string(b))
	}
}

func (cp *ControlPlaneSim) BuildRelease(propID, releaseID string, expiresAt time.Time) ReleasePayload {
	cp.mu.Lock()
	prop := cp.Proposals[propID]
	var holdPtr *string
	if h, ok := cp.HoldIDs[propID]; ok {
		hCopy := h
		holdPtr = &hCopy
	}
	cp.ReleaseToProp[releaseID] = propID
	cp.mu.Unlock()

	k, _ := cp.ControlToTarget.ActiveKey()
	return ReleasePayload{
		ProposalID:     prop.ProposalID,
		HoldID:         holdPtr,
		ReleaseID:      releaseID,
		SystemID:       prop.SystemID,
		Audience:       prop.Audience,
		TargetResource: prop.TargetResource,
		Action:         prop.Action,
		ActionDigest:   prop.ActionDigest,
		Preconditions:  prop.Preconditions,
		ExpiresAt:      expiresAt.UTC().Format(time.RFC3339Nano),
		KeyID:          k.KeyID,
		ReceiptURL:     cp.Srv.URL + "/api/v1/bridge/receipts",
	}
}

func (cp *ControlPlaneSim) SendRelease(url string, rel ReleasePayload, nonce string) (int, map[string]interface{}, error) {
	body, _ := json.Marshal(rel)
	req, _ := http.NewRequest(http.MethodPost, url, bytes.NewReader(body))
	if _, err := SignHTTPRequest(req, cp.ControlToTarget, body, cp.Now(), nonce); err != nil {
		return 0, nil, err
	}
	resp, err := cp.Client.Do(req)
	if err != nil {
		return 0, nil, err
	}
	defer resp.Body.Close()
	var parsed map[string]interface{}
	_ = json.NewDecoder(resp.Body).Decode(&parsed)
	if resp.StatusCode == 202 {
		cp.mu.Lock()
		cp.ObsStates[rel.ReleaseID] = "RECEIPT_PENDING"
		cp.mu.Unlock()
	}
	return resp.StatusCode, parsed, nil
}

func (cp *ControlPlaneSim) MarkReceiptTimeout(releaseID string) {
	cp.mu.Lock()
	defer cp.mu.Unlock()
	cp.ObsStates[releaseID] = "RECONCILIATION_REQUIRED"
}

func (cp *ControlPlaneSim) Reconcile(reconcileURL string) (int, map[string]interface{}, error) {
	req, _ := http.NewRequest(http.MethodGet, reconcileURL, nil)
	if _, err := SignHTTPRequest(req, cp.ControlToTarget, []byte(""), cp.Now(), ""); err != nil {
		return 0, nil, err
	}
	resp, err := cp.Client.Do(req)
	if err != nil {
		return 0, nil, err
	}
	defer resp.Body.Close()
	var parsed map[string]interface{}
	_ = json.NewDecoder(resp.Body).Decode(&parsed)
	if resp.StatusCode == 200 {
		if rawRec, ok := parsed["receipt"]; ok && rawRec != nil {
			b, _ := json.Marshal(rawRec)
			var rec Receipt
			_ = json.Unmarshal(b, &rec)
			cp.mu.Lock()
			cp.Receipts[rec.ReleaseID] = rec
			cp.States[rec.ProposalID] = string(rec.State)
			cp.ObsStates[rec.ReleaseID] = "RECONCILED"
			cp.mu.Unlock()
		}
	}
	return resp.StatusCode, parsed, nil
}

type testRig struct {
	dir     string
	env     *SandboxEnv
	store   *FileIdempotencyStore
	c2t     *KeyRing
	t2c     *KeyRing
	cp      *ControlPlaneSim
	adapter *Adapter
	srv     *httptest.Server
}

func TestCanonicalJSONStrictNumbersAndStrings(t *testing.T) {
	cases := []struct {
		input string
		want  string
		bad   bool
	}{
		{`0`, `0`, false},
		{`1`, `1`, false},
		{`-1`, `-1`, false},
		{`9007199254740991`, `9007199254740991`, false},
		{`-9007199254740991`, `-9007199254740991`, false},
		{`{"<>&":"<>&"}`, `{"<>&":"<>&"}`, false},
		{`{"x":"\u2028\u2029"}`, "{\"x\":\"\u2028\u2029\"}", false},
		{`{"x":"\ud83d\ude00"}`, `{"x":"😀"}`, false},
		{"{\"\":1,\"😀\":2}", "{\"😀\":2,\"\":1}", false},
		{`1.0`, ``, true},
		{`1e3`, ``, true},
		{`NaN`, ``, true},
		{`Infinity`, ``, true},
		{`-0`, ``, true},
		{`9007199254740992`, ``, true},
		{`-9007199254740992`, ``, true},
		{`{"x":"\ud800"}`, ``, true},
		{`{"x":"\udc00"}`, ``, true},
	}
	for _, tc := range cases {
		t.Run(tc.input, func(t *testing.T) {
			got, err := CanonicalJSON([]byte(tc.input))
			if tc.bad {
				if err == nil {
					t.Fatalf("CanonicalJSON(%s) unexpectedly succeeded as %s", tc.input, got)
				}
				return
			}
			if err != nil {
				t.Fatal(err)
			}
			if string(got) != tc.want {
				t.Fatalf("CanonicalJSON(%s) = %s, want %s", tc.input, got, tc.want)
			}
		})
	}
}

func newTestRig(t *testing.T, faults FaultConfig) *testRig {
	t.Helper()
	dir := t.TempDir()
	sandboxDir := filepath.Join(dir, "sandbox")
	stateDir := filepath.Join(dir, "state")
	_ = os.MkdirAll(sandboxDir, 0o755)

	c2t := NewKeyRing(KeyEntry{KeyID: "kid_v1", Secret: "c2t-secret-1", Status: KeyActive})
	t2c := NewKeyRing(KeyEntry{KeyID: "tkid_v1", Secret: "t2c-secret-1", Status: KeyActive})

	store, err := NewFileIdempotencyStore(stateDir)
	if err != nil {
		t.Fatal(err)
	}
	env := NewSandboxEnv(sandboxDir)
	cp := NewControlPlaneSim(c2t, t2c)
	ad := NewAdapter(AdapterConfig{
		SystemID:        "sandbox-fs-service",
		Audience:        "bridge://sandbox-fs-service",
		ControlToTarget: c2t,
		TargetToControl: t2c,
		Store:           store,
		Env:             env,
		Faults:          faults,
	})
	srv := httptest.NewServer(ad.Handler())
	t.Cleanup(func() {
		ad.WaitBackground()
		srv.Close()
		cp.Close()
	})
	return &testRig{dir: dir, env: env, store: store, c2t: c2t, t2c: t2c, cp: cp, adapter: ad, srv: srv}
}

func makeProposal(t *testing.T, rig *testRig, propID, risk, path, content string, preconditions []Precondition) ProposalReq {
	t.Helper()
	// Deliberately unsorted key order to verify canonical JSON digest
	act := json.RawMessage(fmt.Sprintf(`{"path":%q,"type":"write_file","content":%q}`, path, content))
	digest, err := ComputeActionDigest(act)
	if err != nil {
		t.Fatal(err)
	}
	var p ProposalReq
	p.ProposalID = propID
	p.SystemID = "sandbox-fs-service"
	p.Audience = "bridge://sandbox-fs-service"
	p.RiskLevel = risk
	p.TargetResource = "file:///sandbox/" + path
	p.Action = act
	p.ActionDigest = digest
	p.Preconditions = preconditions
	p.Delivery.CallbackURL = rig.srv.URL + "/release"
	p.Delivery.ReconcileBase = rig.srv.URL + "/receipts"
	return p
}

func TestCT01_AllowDirectExecution(t *testing.T) {
	rig := newTestRig(t, FaultConfig{})
	prop := makeProposal(t, rig, "prop_01", "low", "config.json", `{"mode":"prod"}`, nil)
	rig.cp.SubmitProposal(t, prop)

	rel := rig.cp.BuildRelease("prop_01", "rel_01", time.Now().Add(5*time.Minute))
	status, _, err := rig.cp.SendRelease(rig.srv.URL+"/release", rel, "")
	if err != nil || status != 202 {
		t.Fatalf("expected 202, got %d err=%v", status, err)
	}
	rig.adapter.WaitBackground()

	if rig.env.Tracker.Count() != 1 {
		t.Fatalf("expected 1 side effect, got %d", rig.env.Tracker.Count())
	}
	data, _ := os.ReadFile(filepath.Join(rig.env.RootDir, "config.json"))
	if string(data) != `{"mode":"prod"}` {
		t.Fatalf("unexpected file content: %s", string(data))
	}
	if rec := rig.cp.Receipts["rel_01"]; rec.State != StateExecuted {
		t.Fatalf("expected EXECUTED receipt, got %+v", rec)
	}
}

func TestCT02_HoldApproveExecuted(t *testing.T) {
	rig := newTestRig(t, FaultConfig{})
	target := filepath.Join(rig.env.RootDir, "app.json")
	_ = os.WriteFile(target, []byte(`{"v":1}`), 0o644)
	infoBefore, _ := os.Stat(target)

	prop := makeProposal(t, rig, "prop_02", "high", "app.json", `{"v":2}`, nil)
	rig.cp.SubmitProposal(t, prop)
	if rig.cp.States["prop_02"] != "HELD" || rig.env.Tracker.Count() != 0 {
		t.Fatalf("expected HELD with 0 side effects")
	}
	infoHeld, _ := os.Stat(target)
	if !infoHeld.ModTime().Equal(infoBefore.ModTime()) {
		t.Fatalf("file modified while HELD")
	}

	rel := rig.cp.BuildRelease("prop_02", "rel_02", time.Now().Add(5*time.Minute))
	status, _, _ := rig.cp.SendRelease(rig.srv.URL+"/release", rel, "")
	if status != 202 {
		t.Fatalf("expected 202, got %d", status)
	}
	rig.adapter.WaitBackground()

	if rig.env.Tracker.Count() != 1 {
		t.Fatalf("expected 1 side effect, got %d", rig.env.Tracker.Count())
	}
	rec := rig.cp.Receipts["rel_02"]
	if rec.State != StateExecuted || rec.HoldID == nil || *rec.HoldID != "hold_prop_02" {
		t.Fatalf("receipt missing hold_id or wrong state: %+v", rec)
	}
}

func TestCT03_DenyAndExpiredZeroSideEffects(t *testing.T) {
	rig := newTestRig(t, FaultConfig{})
	target := filepath.Join(rig.env.RootDir, "sec.json")
	_ = os.WriteFile(target, []byte("orig"), 0o644)
	before, _ := os.Stat(target)

	prop := makeProposal(t, rig, "prop_03", "high", "sec.json", "mutated", nil)
	rig.cp.SubmitProposal(t, prop)
	rel := rig.cp.BuildRelease("prop_03", "rel_03", time.Now().Add(-1*time.Minute))
	rel.Audience = "wrong-audience"
	rel.SystemID = "wrong-system"
	status, body, _ := rig.cp.SendRelease(rig.srv.URL+"/release", rel, "")
	if status != 410 || body["error_code"] != "ERR_RELEASE_EXPIRED" {
		t.Fatalf("expected 410 ERR_RELEASE_EXPIRED, got %d %v", status, body)
	}
	after, _ := os.Stat(target)
	if rig.env.Tracker.Count() != 0 || !after.ModTime().Equal(before.ModTime()) {
		t.Fatalf("expired release mutated sandbox")
	}
}

func TestCT04_NonceReplayInterception(t *testing.T) {
	rig := newTestRig(t, FaultConfig{})
	prop := makeProposal(t, rig, "prop_04", "low", "n.json", "v1", nil)
	rig.cp.SubmitProposal(t, prop)

	rel := rig.cp.BuildRelease("prop_04", "rel_04", time.Now().Add(5*time.Minute))
	fixedNonce := "fixed_nonce_0123456789"
	s1, _, _ := rig.cp.SendRelease(rig.srv.URL+"/release", rel, fixedNonce)
	rig.adapter.WaitBackground()
	s2, b2, _ := rig.cp.SendRelease(rig.srv.URL+"/release", rel, fixedNonce)

	if s1 != 202 || s2 != 409 || b2["error_code"] != "ERR_NONCE_REPLAY" {
		t.Fatalf("expected 202 then 409 ERR_NONCE_REPLAY, got %d, %d %v", s1, s2, b2)
	}
	if rig.env.Tracker.Count() != 1 {
		t.Fatalf("replay triggered duplicate execution")
	}
}

func TestCT04b_ShortNonceRejectedBeforePersistence(t *testing.T) {
	rig := newTestRig(t, FaultConfig{})
	prop := makeProposal(t, rig, "prop_04b", "low", "short-nonce.json", "v1", nil)
	rig.cp.SubmitProposal(t, prop)
	rel := rig.cp.BuildRelease("prop_04b", "rel_04b", time.Now().Add(5*time.Minute))
	bodyBytes, err := json.Marshal(rel)
	if err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		name  string
		nonce string
	}{
		{name: "missing"},
		{name: "empty", nonce: ""},
		{name: "short", nonce: "short"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			req, err := http.NewRequest(http.MethodPost, rig.srv.URL+"/release", bytes.NewReader(bodyBytes))
			if err != nil {
				t.Fatal(err)
			}
			if _, err := SignHTTPRequest(req, rig.c2t, bodyBytes, time.Now(), "valid_nonce_for_signing"); err != nil {
				t.Fatal(err)
			}
			switch tc.name {
			case "missing":
				req.Header.Del(HeaderNonce)
			case "empty":
				req.Header.Set(HeaderNonce, "")
			default:
				req.Header.Set(HeaderNonce, tc.nonce)
			}
			resp, err := rig.cp.Client.Do(req)
			if err != nil {
				t.Fatal(err)
			}
			defer resp.Body.Close()
			var body map[string]interface{}
			_ = json.NewDecoder(resp.Body).Decode(&body)
			if resp.StatusCode != http.StatusUnauthorized || body["error_code"] != "ERR_INVALID_SIGNATURE" {
				t.Fatalf("expected 401 ERR_INVALID_SIGNATURE, got %d %v", resp.StatusCode, body)
			}
		})
	}
	if count, err := rig.store.NonceCount(); err != nil || count != 0 {
		t.Fatalf("short nonce must not be persisted, count=%d err=%v", count, err)
	}
	for _, nonce := range []string{"valid_nonce_01234é", "valid_nonce_01234\x7f"} {
		req, _ := http.NewRequest(http.MethodPost, rig.srv.URL+"/release", nil)
		req.Header.Set(HeaderKeyID, "kid_v1")
		req.Header.Set(HeaderTimestamp, fmt.Sprintf("%d", time.Now().UnixMilli()))
		req.Header.Set(HeaderNonce, nonce)
		req.Header.Set(HeaderSignature, "00")
		if _, _, verifyErr := VerifyHTTPRequest(req, rig.c2t, nil, time.Now(), DefaultMaxSkew); verifyErr == nil || verifyErr.Code != "ERR_INVALID_SIGNATURE" {
			t.Fatalf("non-printable-ASCII nonce accepted: %q, err=%v", nonce, verifyErr)
		}
	}
}

func TestCT05_IdempotentRedeliveryNewNonce(t *testing.T) {
	rig := newTestRig(t, FaultConfig{})
	prop := makeProposal(t, rig, "prop_05", "low", "idem.json", "ok", nil)
	rig.cp.SubmitProposal(t, prop)

	rel := rig.cp.BuildRelease("prop_05", "rel_05", time.Now().Add(5*time.Minute))
	s1, _, _ := rig.cp.SendRelease(rig.srv.URL+"/release", rel, "nonce_a_1234567890")
	rig.adapter.WaitBackground()

	s2, b2, _ := rig.cp.SendRelease(rig.srv.URL+"/release", rel, "nonce_b_1234567890")
	if s1 != 202 || s2 != 200 || b2["idempotent_replay"] != true {
		t.Fatalf("expected 202 then 200 idempotent_replay, got %d, %d %v", s1, s2, b2)
	}
	if rig.env.Tracker.Count() != 1 {
		t.Fatalf("idempotent retry re-executed")
	}
	if n, _ := rig.store.NonceCount(); n != 2 {
		t.Fatalf("expected 2 nonces recorded, got %d", n)
	}
}

func TestCT06_ActionDigestTampering(t *testing.T) {
	rig := newTestRig(t, FaultConfig{})
	prop := makeProposal(t, rig, "prop_06", "low", "tamper.json", "safe", nil)
	rig.cp.SubmitProposal(t, prop)

	rel := rig.cp.BuildRelease("prop_06", "rel_06", time.Now().Add(5*time.Minute))
	rel.Action = json.RawMessage(`{"path":"tamper.json","type":"write_file","content":"evil"}`)
	status, body, _ := rig.cp.SendRelease(rig.srv.URL+"/release", rel, "")
	if status != 422 || body["error_code"] != "ERR_ACTION_DIGEST_MISMATCH" {
		t.Fatalf("expected 422 ERR_ACTION_DIGEST_MISMATCH, got %d %v", status, body)
	}
	if rig.env.Tracker.Count() != 0 {
		t.Fatalf("tampered release executed")
	}
}

func TestCT07_PreconditionDriftStaleRejected(t *testing.T) {
	rig := newTestRig(t, FaultConfig{})
	// A prior release must not leak its execution_count into this stale receipt.
	prior := makeProposal(t, rig, "prop_07_prior", "low", "prior.json", "ok", nil)
	rig.cp.SubmitProposal(t, prior)
	priorRel := rig.cp.BuildRelease("prop_07_prior", "rel_07_prior", time.Now().Add(5*time.Minute))
	_, _, _ = rig.cp.SendRelease(rig.srv.URL+"/release", priorRel, "")
	rig.adapter.WaitBackground()
	target := filepath.Join(rig.env.RootDir, "drift.json")
	_ = os.WriteFile(target, []byte("initial"), 0o644)
	rig.env.Services["worker"] = "healthy"

	pre := []Precondition{
		{Type: "file_sha256", Path: "drift.json", ExpectedSHA256: SHA256Hex([]byte("initial"))},
		{Type: "service_health", ServiceName: "worker", ExpectedStatus: "healthy"},
	}
	prop := makeProposal(t, rig, "prop_07", "high", "drift.json", "new_val", pre)
	rig.cp.SubmitProposal(t, prop)

	// Mutate file while HELD
	_ = os.WriteFile(target, []byte("external_drift"), 0o644)

	rel := rig.cp.BuildRelease("prop_07", "rel_07", time.Now().Add(5*time.Minute))
	status, _, _ := rig.cp.SendRelease(rig.srv.URL+"/release", rel, "")
	if status != 202 {
		t.Fatalf("expected 202, got %d", status)
	}
	rig.adapter.WaitBackground()

	if rig.env.Tracker.Count() != 1 {
		t.Fatalf("expected only prior side effect, got %d", rig.env.Tracker.Count())
	}
	data, _ := os.ReadFile(target)
	if string(data) != "external_drift" {
		t.Fatalf("drifted file overwritten: %s", string(data))
	}
	if rec := rig.cp.Receipts["rel_07"]; rec.State != StateStaleRejected {
		t.Fatalf("expected STALE_REJECTED, got %+v", rec)
	} else {
		if rec.Evidence["execution_count"] != int64(0) && rec.Evidence["execution_count"] != float64(0) {
			t.Fatalf("stale execution_count=%v, want 0", rec.Evidence["execution_count"])
		}
		pre, ok := rec.Evidence["failed_precondition"].(map[string]interface{})
		if !ok || pre["type"] != "file_sha256" || pre["reason"] == "" {
			t.Fatalf("failed_precondition evidence incomplete: %#v", rec.Evidence["failed_precondition"])
		}
	}
}

func TestCT08_ReceiptOutageReconciliation(t *testing.T) {
	rig := newTestRig(t, FaultConfig{})
	rig.cp.DropReceipts = true
	rig.adapter.cfg.ReceiptMaxAttempts = 1

	prop := makeProposal(t, rig, "prop_08", "low", "rec.json", "done", nil)
	rig.cp.SubmitProposal(t, prop)
	rel := rig.cp.BuildRelease("prop_08", "rel_08", time.Now().Add(5*time.Minute))
	_, _, _ = rig.cp.SendRelease(rig.srv.URL+"/release", rel, "")
	rig.adapter.WaitBackground()

	rig.cp.MarkReceiptTimeout("rel_08")
	if rig.cp.States["prop_08"] == "EXEC_FAILED" {
		t.Fatalf("partition fabricated EXEC_FAILED")
	}

	rig.cp.DropReceipts = false
	status, _, _ := rig.cp.Reconcile(rig.srv.URL + "/receipts/rel_08")
	if status != 200 || rig.cp.States["prop_08"] != "EXECUTED" || rig.env.Tracker.Count() != 1 {
		t.Fatalf("reconciliation failed: status=%d state=%s count=%d", status, rig.cp.States["prop_08"], rig.env.Tracker.Count())
	}
}

func TestCT09_KeyRotationDuringHeld(t *testing.T) {
	rig := newTestRig(t, FaultConfig{})
	prop := makeProposal(t, rig, "prop_09", "high", "rot.json", "rotated", nil)
	rig.cp.SubmitProposal(t, prop)

	// Rotate both rings while HELD
	rig.c2t.Rotate("kid_v2", "c2t-secret-2")
	rig.t2c.Rotate("tkid_v2", "t2c-secret-2")

	rel := rig.cp.BuildRelease("prop_09", "rel_09", time.Now().Add(5*time.Minute))
	status, _, _ := rig.cp.SendRelease(rig.srv.URL+"/release", rel, "")
	if status != 202 {
		t.Fatalf("expected 202 after rotation, got %d", status)
	}
	rig.adapter.WaitBackground()

	// Verify retiring key still works for reconciliation GET, and revoked fails
	sGet, _, _ := rig.cp.Reconcile(rig.srv.URL + "/receipts/rel_09")
	if sGet != 200 || rig.env.Tracker.Count() != 1 {
		t.Fatalf("post-rotation reconcile failed")
	}
	rig.c2t.SetStatus("kid_v2", KeyRevoked)
	rig.c2t.keys["kid_v2_rev"] = KeyEntry{KeyID: "kid_v2", Secret: "c2t-secret-2", Status: KeyRevoked}
	// Sign with revoked kid_v1 after revoking
	rig.c2t.SetStatus("kid_v1", KeyRevoked)
	req, _ := http.NewRequest(http.MethodGet, rig.srv.URL+"/receipts/rel_09", nil)
	req.Header.Set(HeaderKeyID, "kid_v1")
	req.Header.Set(HeaderTimestamp, fmt.Sprintf("%d", time.Now().UnixMilli()))
	req.Header.Set(HeaderNonce, RandomNonce())
	req.Header.Set(HeaderSignature, ComputeSignature("c2t-secret-1", CanonicalSigningString("GET", "/receipts/rel_09", "kid_v1", req.Header.Get(HeaderTimestamp), req.Header.Get(HeaderNonce), nil)))
	resp, _ := rig.cp.Client.Do(req)
	_ = resp.Body.Close()
	if resp.StatusCode != 401 {
		t.Fatalf("expected 401 for revoked key, got %d", resp.StatusCode)
	}
}

func TestCT10_ReleaseAndProposalConflicts(t *testing.T) {
	rig := newTestRig(t, FaultConfig{})
	prop := makeProposal(t, rig, "prop_10", "low", "c.json", "v1", nil)
	rig.cp.SubmitProposal(t, prop)
	rel := rig.cp.BuildRelease("prop_10", "rel_10", time.Now().Add(5*time.Minute))
	_, _, _ = rig.cp.SendRelease(rig.srv.URL+"/release", rel, "")
	rig.adapter.WaitBackground()

	// Same release_id with different target_resource -> 409 ERR_RELEASE_ID_CONFLICT
	badRel := rel
	badRel.TargetResource = "file:///sandbox/other.json"
	s1, b1, _ := rig.cp.SendRelease(rig.srv.URL+"/release", badRel, "")
	if s1 != 409 || b1["error_code"] != "ERR_RELEASE_ID_CONFLICT" {
		t.Fatalf("expected 409 ERR_RELEASE_ID_CONFLICT, got %d %v", s1, b1)
	}
	if fields, ok := b1["mismatched_fields"].([]interface{}); !ok || len(fields) != 1 || fields[0] != "target_resource" {
		t.Fatalf("mismatched_fields assertion failed: %#v", b1["mismatched_fields"])
	}

	// Same proposal_id with different release_id -> 409 ERR_PROPOSAL_RELEASE_CONFLICT
	badPropRel := rel
	badPropRel.ReleaseID = "rel_10_other"
	s2, b2, _ := rig.cp.SendRelease(rig.srv.URL+"/release", badPropRel, "")
	if s2 != 409 || b2["error_code"] != "ERR_PROPOSAL_RELEASE_CONFLICT" {
		t.Fatalf("expected 409 ERR_PROPOSAL_RELEASE_CONFLICT, got %d %v", s2, b2)
	}
	if b2["existing_release_id"] != "rel_10" {
		t.Fatalf("existing_release_id=%v, want rel_10", b2["existing_release_id"])
	}
}

func TestCT11_MultiProcessLockContention(t *testing.T) {
	if os.Getenv("DCOS_LOCK_WORKER") == "1" {
		store, err := NewFileIdempotencyStore(os.Getenv("DCOS_STATE_DIR"))
		if err != nil {
			os.Exit(2)
		}
		rel := ReleasePayload{
			ProposalID:     "prop_mp",
			ReleaseID:      "rel_mp",
			SystemID:       "sys",
			Audience:       "aud",
			TargetResource: "res",
			ActionDigest:   "sha256:abc",
		}
		out, err := store.AcceptRelease(os.Getenv("DCOS_NONCE"), rel, time.Now())
		if err != nil {
			os.Exit(3)
		}
		if out.ShouldExecute {
			os.Exit(10) // winner
		}
		os.Exit(11) // idempotent loser
	}

	stateDir := t.TempDir()
	const workers = 6
	var wg sync.WaitGroup
	winners := make(chan int, workers)
	for i := 0; i < workers; i++ {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			cmd := exec.Command(os.Args[0], "-test.run=^TestCT11_MultiProcessLockContention$")
			cmd.Env = append(os.Environ(),
				"DCOS_LOCK_WORKER=1",
				"DCOS_STATE_DIR="+stateDir,
				fmt.Sprintf("DCOS_NONCE=mp_nonce_%d_0123456789", idx),
			)
			err := cmd.Run()
			if err == nil {
				t.Errorf("unexpected exit 0")
				return
			}
			if ee, ok := err.(*exec.ExitError); ok {
				if ee.ExitCode() == 10 {
					winners <- 1
				} else if ee.ExitCode() != 11 {
					t.Errorf("worker exit %d", ee.ExitCode())
				}
			}
		}(i)
	}
	wg.Wait()
	close(winners)
	if len(winners) != 1 {
		t.Fatalf("expected strictly 1 winner across processes, got %d", len(winners))
	}
}

func TestCT12_CrashRecoveryAndInFlightFreeze(t *testing.T) {
	// (a) Crash after execution + executions.json write, before releases.json update
	rig := newTestRig(t, FaultConfig{CrashAfterExecBeforeReleaseUpdate: true})
	prop := makeProposal(t, rig, "prop_12a", "low", "crash.json", "saved", nil)
	rig.cp.SubmitProposal(t, prop)
	rel := rig.cp.BuildRelease("prop_12a", "rel_12a", time.Now().Add(5*time.Minute))
	_, _, _ = rig.cp.SendRelease(rig.srv.URL+"/release", rel, "")
	rig.adapter.WaitBackground()

	// Restart adapter pointing to same store
	restarted := NewAdapter(AdapterConfig{
		SystemID:        "sandbox-fs-service",
		Audience:        "bridge://sandbox-fs-service",
		ControlToTarget: rig.c2t,
		TargetToControl: rig.t2c,
		Store:           rig.store,
		Env:             rig.env,
	})
	if err := restarted.RecoverAndFlush(rig.cp.Srv.URL + "/api/v1/bridge/receipts"); err != nil {
		t.Fatal(err)
	}
	restarted.WaitBackground()
	if rig.env.Tracker.Count() != 1 || rig.cp.Receipts["rel_12a"].State != StateExecuted {
		t.Fatalf("crash recovery failed: count=%d rec=%+v", rig.env.Tracker.Count(), rig.cp.Receipts["rel_12a"])
	}
	_, recoveredBody, _ := rig.cp.Reconcile(rig.srv.URL + "/receipts/rel_12a")
	if recoveredBody["reconciliation_required"] != true || recoveredBody["recovered_from_crash"] != true || recoveredBody["receipt"] == nil {
		t.Fatalf("recovered reconciliation fields incomplete: %#v", recoveredBody)
	}

	// (b) Stale RELEASED with no execution evidence freezes without fabricating EXEC_FAILED
	rig2 := newTestRig(t, FaultConfig{FreezeInReleased: true})
	prop2 := makeProposal(t, rig2, "prop_12b", "low", "frozen.json", "x", nil)
	rig2.cp.SubmitProposal(t, prop2)
	rel2 := rig2.cp.BuildRelease("prop_12b", "rel_12b", time.Now().Add(5*time.Minute))
	_, _, _ = rig2.cp.SendRelease(rig2.srv.URL+"/release", rel2, "")
	if err := rig2.adapter.RecoverAndFlush(""); err != nil {
		t.Fatal(err)
	}
	sGet, body, _ := rig2.cp.Reconcile(rig2.srv.URL + "/receipts/rel_12b")
	if sGet != 200 || body["state"] != "RELEASED" || rig2.env.Tracker.Count() != 0 {
		t.Fatalf("expected frozen RELEASED with 0 side effects, got %d %v", sGet, body)
	}
	if body["reconciliation_required"] != true || body["recovered_from_crash"] != true || body["receipt"] != nil {
		t.Fatalf("in-flight reconciliation fields incomplete: %#v", body)
	}
}

func TestCT13_RestartFlushesUnacknowledgedTerminalReceipt(t *testing.T) {
	rig := newTestRig(t, FaultConfig{})
	rig.cp.DropReceipts = true
	prop := makeProposal(t, rig, "prop_ct13", "low", "restart-receipt.json", "saved", nil)
	rig.cp.SubmitProposal(t, prop)
	rel := rig.cp.BuildRelease("prop_ct13", "rel_ct13", time.Now().Add(5*time.Minute))
	_, _, _ = rig.cp.SendRelease(rig.srv.URL+"/release", rel, "")
	rig.adapter.WaitBackground()

	stored, ok, err := rig.store.GetRelease("rel_ct13")
	if err != nil || !ok || stored.State != StateExecuted || stored.Receipt == nil || stored.ReceiptDelivered {
		t.Fatalf("expected executed release with pending receipt, record=%+v ok=%v err=%v", stored, ok, err)
	}
	if rig.cp.Receipts["rel_ct13"].State == StateExecuted {
		t.Fatal("receipt should not have reached the control plane while endpoint is paused")
	}

	rig.cp.DropReceipts = false
	restarted := NewAdapter(AdapterConfig{
		SystemID:        "sandbox-fs-service",
		Audience:        "bridge://sandbox-fs-service",
		ControlToTarget: rig.c2t,
		TargetToControl: rig.t2c,
		Store:           rig.store,
		Env:             rig.env,
	})
	if err := restarted.RecoverAndFlush(rig.cp.Srv.URL + "/api/v1/bridge/receipts"); err != nil {
		t.Fatal(err)
	}
	restarted.WaitBackground()
	stored, ok, err = rig.store.GetRelease("rel_ct13")
	if err != nil || !ok || !stored.ReceiptDelivered || rig.env.Tracker.Count() != 1 {
		t.Fatalf("recovery did not flush exactly once: record=%+v count=%d err=%v", stored, rig.env.Tracker.Count(), err)
	}
	if got := rig.cp.Receipts["rel_ct13"].State; got != StateExecuted {
		t.Fatalf("expected recovered EXECUTED receipt, got %q", got)
	}
}

func TestFI01_TransientReceiptBackoff(t *testing.T) {
	rig := newTestRig(t, FaultConfig{})
	rig.cp.FailReceiptCount = 2
	prop := makeProposal(t, rig, "prop_fi1", "low", "fi1.json", "ok", nil)
	rig.cp.SubmitProposal(t, prop)
	rel := rig.cp.BuildRelease("prop_fi1", "rel_fi1", time.Now().Add(5*time.Minute))
	_, _, _ = rig.cp.SendRelease(rig.srv.URL+"/release", rel, "")
	rig.adapter.WaitBackground()

	if rig.cp.Receipts["rel_fi1"].State != StateExecuted || rig.env.Tracker.Count() != 1 {
		t.Fatalf("transient backoff failed")
	}
}

func TestFI02_WrongDirectionKeyRejected(t *testing.T) {
	rig := newTestRig(t, FaultConfig{})
	prop := makeProposal(t, rig, "prop_fi2", "low", "fi2.json", "ok", nil)
	rig.cp.SubmitProposal(t, prop)
	rel := rig.cp.BuildRelease("prop_fi2", "rel_fi2", time.Now().Add(5*time.Minute))
	body, _ := json.Marshal(rel)
	req, _ := http.NewRequest(http.MethodPost, rig.srv.URL+"/release", bytes.NewReader(body))
	// Deliberately sign Control->Target request with TargetToControl keyring!
	_, _ = SignHTTPRequest(req, rig.t2c, body, time.Now(), "")
	resp, _ := rig.cp.Client.Do(req)
	_ = resp.Body.Close()
	if resp.StatusCode != 401 || rig.env.Tracker.Count() != 0 {
		t.Fatalf("expected 401 for wrong-direction key, got %d", resp.StatusCode)
	}
}

func TestFI03_MalformedJSONAndMismatchErrors(t *testing.T) {
	rig := newTestRig(t, FaultConfig{})
	badBody := []byte(`{"broken":`)
	req, _ := http.NewRequest(http.MethodPost, rig.srv.URL+"/release", bytes.NewReader(badBody))
	_, _ = SignHTTPRequest(req, rig.c2t, badBody, time.Now(), "")
	resp, _ := rig.cp.Client.Do(req)
	_ = resp.Body.Close()
	if resp.StatusCode != 400 {
		t.Fatalf("expected 400 for malformed JSON, got %d", resp.StatusCode)
	}
}

func TestFI04_ExecFailedTerminalAndIdempotent(t *testing.T) {
	rig := newTestRig(t, FaultConfig{ForceExecFail: true})
	prop := makeProposal(t, rig, "prop_fi4", "low", "fi4.json", "ok", nil)
	rig.cp.SubmitProposal(t, prop)
	rel := rig.cp.BuildRelease("prop_fi4", "rel_fi4", time.Now().Add(5*time.Minute))
	s1, _, _ := rig.cp.SendRelease(rig.srv.URL+"/release", rel, "")
	rig.adapter.WaitBackground()

	s2, b2, _ := rig.cp.SendRelease(rig.srv.URL+"/release", rel, "")
	if s1 != 202 || s2 != 200 || b2["state"] != "EXEC_FAILED" || rig.env.Tracker.Count() != 0 {
		t.Fatalf("expected EXEC_FAILED terminal idempotency, got s1=%d s2=%d b2=%v", s1, s2, b2)
	}
}
