package bridge

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sync"
	"time"
)

type ReleaseState string

const (
	StateReleased      ReleaseState = "RELEASED"
	StateExecuting     ReleaseState = "EXECUTING"
	StateExecuted      ReleaseState = "EXECUTED"
	StateExecFailed    ReleaseState = "EXEC_FAILED"
	StateStaleRejected ReleaseState = "STALE_REJECTED"
)

func (s ReleaseState) IsTerminal() bool {
	return s == StateExecuted || s == StateExecFailed || s == StateStaleRejected
}

type Precondition struct {
	Type           string `json:"type"`
	Path           string `json:"path,omitempty"`
	ExpectedSHA256 string `json:"expected_sha256,omitempty"`
	ServiceName    string `json:"service_name,omitempty"`
	ExpectedStatus string `json:"expected_status,omitempty"`
	ResourceID     string `json:"resource_id,omitempty"`
	ExpectedDigest string `json:"expected_digest,omitempty"`
	StoreID        string `json:"store_id,omitempty"`
}

type ReleasePayload struct {
	ProposalID     string          `json:"proposal_id"`
	HoldID         *string         `json:"hold_id"`
	ReleaseID      string          `json:"release_id"`
	SystemID       string          `json:"system_id"`
	Audience       string          `json:"audience"`
	TargetResource string          `json:"target_resource"`
	Action         json.RawMessage `json:"action"`
	ActionDigest   string          `json:"action_digest"`
	Preconditions  []Precondition  `json:"preconditions"`
	ExpiresAt      string          `json:"expires_at"`
	KeyID          string          `json:"key_id"`
	ReceiptURL     string          `json:"receipt_url,omitempty"`
}

type Receipt struct {
	ReleaseID    string                 `json:"release_id"`
	ProposalID   string                 `json:"proposal_id"`
	HoldID       *string                `json:"hold_id"`
	SystemID     string                 `json:"system_id"`
	State        ReleaseState           `json:"state"`
	ActionDigest string                 `json:"action_digest"`
	ExecutedAt   string                 `json:"executed_at"`
	ErrorCode    *string                `json:"error_code"`
	ErrorMessage *string                `json:"error_message"`
	Evidence     map[string]interface{} `json:"evidence,omitempty"`
}

type ReleaseRecord struct {
	ReleaseID      string       `json:"release_id"`
	ProposalID     string       `json:"proposal_id"`
	HoldID         *string      `json:"hold_id"`
	SystemID       string       `json:"system_id"`
	Audience       string       `json:"audience"`
	TargetResource string       `json:"target_resource"`
	ActionDigest   string       `json:"action_digest"`
	State          ReleaseState `json:"state"`
	Receipt        *Receipt     `json:"receipt,omitempty"`
	AcceptedAt     string       `json:"accepted_at"`
	UpdatedAt      string       `json:"updated_at"`
}

type ExecutionRecord struct {
	ReleaseID      string                 `json:"release_id"`
	ProposalID     string                 `json:"proposal_id"`
	HoldID         *string                `json:"hold_id"`
	SystemID       string                 `json:"system_id"`
	ActionDigest   string                 `json:"action_digest"`
	ExecutedAt     string                 `json:"executed_at"`
	Evidence       map[string]interface{} `json:"evidence"`
}

// FileIdempotencyStore persists nonces.json, releases.json, and executions.json
// guarded by both an in-process mutex and an exclusive O_CREATE|O_EXCL lockfile.
type FileIdempotencyStore struct {
	mu           sync.Mutex
	dir          string
	lockPath     string
	noncesPath   string
	releasesPath string
	execsPath    string
}

func NewFileIdempotencyStore(dir string) (*FileIdempotencyStore, error) {
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return nil, err
	}
	return &FileIdempotencyStore{
		dir:          dir,
		lockPath:     filepath.Join(dir, "bridge.lock"),
		noncesPath:   filepath.Join(dir, "nonces.json"),
		releasesPath: filepath.Join(dir, "releases.json"),
		execsPath:    filepath.Join(dir, "executions.json"),
	}, nil
}

func (s *FileIdempotencyStore) withLock(fn func() error) error {
	s.mu.Lock()
	defer s.mu.Unlock()

	deadline := time.Now().Add(10 * time.Second)
	for {
		f, err := os.OpenFile(s.lockPath, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600)
		if err == nil {
			_, _ = fmt.Fprintf(f, "%d\n", os.Getpid())
			_ = f.Close()
			defer os.Remove(s.lockPath)
			return fn()
		}
		if !errors.Is(err, os.ErrExist) {
			return err
		}
		if time.Now().After(deadline) {
			return errors.New("timed out waiting for store lock")
		}
		time.Sleep(5 * time.Millisecond)
	}
}

func readJSONMap[T any](path string) (map[string]T, error) {
	out := make(map[string]T)
	data, err := os.ReadFile(path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return out, nil
		}
		return nil, err
	}
	if len(data) == 0 {
		return out, nil
	}
	if err := json.Unmarshal(data, &out); err != nil {
		return nil, err
	}
	return out, nil
}

func writeJSONAtomic(path string, v interface{}) error {
	data, err := json.MarshalIndent(v, "", "  ")
	if err != nil {
		return err
	}
	tmp := fmt.Sprintf("%s.tmp.%d.%d", path, os.Getpid(), time.Now().UnixNano())
	f, err := os.OpenFile(tmp, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o600)
	if err != nil {
		return err
	}
	if _, err := f.Write(data); err != nil {
		_ = f.Close()
		_ = os.Remove(tmp)
		return err
	}
	if err := f.Sync(); err != nil {
		_ = f.Close()
		_ = os.Remove(tmp)
		return err
	}
	if err := f.Close(); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	return os.Rename(tmp, path)
}

type AcceptOutcome struct {
	Status           int
	ErrorCode        string
	ErrorMessage     string
	IdempotentReplay bool
	Record           ReleaseRecord
	ShouldExecute    bool
}

func equalStrPtr(a, b *string) bool {
	if a == nil && b == nil {
		return true
	}
	if a == nil || b == nil {
		return false
	}
	return *a == *b
}

func (s *FileIdempotencyStore) AcceptRelease(nonce string, rel ReleasePayload, now time.Time) (AcceptOutcome, error) {
	var out AcceptOutcome
	err := s.withLock(func() error {
		nonces, err := readJSONMap[string](s.noncesPath)
		if err != nil {
			return err
		}
		if _, seen := nonces[nonce]; seen {
			out = AcceptOutcome{Status: 409, ErrorCode: "ERR_NONCE_REPLAY", ErrorMessage: "nonce already used"}
			return nil
		}

		releases, err := readJSONMap[ReleaseRecord](s.releasesPath)
		if err != nil {
			return err
		}

		// Check proposal_id -> different release_id conflict
		for _, rec := range releases {
			if rec.ProposalID == rel.ProposalID && rec.ReleaseID != rel.ReleaseID {
				out = AcceptOutcome{
					Status:       409,
					ErrorCode:    "ERR_PROPOSAL_RELEASE_CONFLICT",
					ErrorMessage: "proposal_id already bound to a different release_id",
				}
				return nil
			}
		}

		// Check existing release_id
		if existing, ok := releases[rel.ReleaseID]; ok {
			if existing.ProposalID != rel.ProposalID ||
				!equalStrPtr(existing.HoldID, rel.HoldID) ||
				existing.SystemID != rel.SystemID ||
				existing.Audience != rel.Audience ||
				existing.TargetResource != rel.TargetResource ||
				existing.ActionDigest != rel.ActionDigest {
				out = AcceptOutcome{
					Status:       409,
					ErrorCode:    "ERR_RELEASE_ID_CONFLICT",
					ErrorMessage: "release_id already bound to different authorization fields",
				}
				return nil
			}
			// Valid idempotent retry with fresh nonce: record nonce
			nonces[nonce] = now.UTC().Format(time.RFC3339Nano)
			if err := writeJSONAtomic(s.noncesPath, nonces); err != nil {
				return err
			}
			if existing.State.IsTerminal() {
				out = AcceptOutcome{Status: 200, IdempotentReplay: true, Record: existing}
			} else {
				out = AcceptOutcome{Status: 202, IdempotentReplay: true, Record: existing}
			}
			return nil
		}

		// Fresh release: persist nonce + RELEASED atomically
		ts := now.UTC().Format(time.RFC3339Nano)
		nonces[nonce] = ts
		rec := ReleaseRecord{
			ReleaseID:      rel.ReleaseID,
			ProposalID:     rel.ProposalID,
			HoldID:         rel.HoldID,
			SystemID:       rel.SystemID,
			Audience:       rel.Audience,
			TargetResource: rel.TargetResource,
			ActionDigest:   rel.ActionDigest,
			State:          StateReleased,
			AcceptedAt:     ts,
			UpdatedAt:      ts,
		}
		releases[rel.ReleaseID] = rec
		if err := writeJSONAtomic(s.noncesPath, nonces); err != nil {
			return err
		}
		if err := writeJSONAtomic(s.releasesPath, releases); err != nil {
			return err
		}
		out = AcceptOutcome{Status: 202, Record: rec, ShouldExecute: true}
		return nil
	})
	return out, err
}

func (s *FileIdempotencyStore) RecordExecutionEvidence(execRec ExecutionRecord) error {
	return s.withLock(func() error {
		execs, err := readJSONMap[ExecutionRecord](s.execsPath)
		if err != nil {
			return err
		}
		execs[execRec.ReleaseID] = execRec
		return writeJSONAtomic(s.execsPath, execs)
	})
}

func (s *FileIdempotencyStore) UpdateReleaseState(releaseID string, state ReleaseState, receipt *Receipt, now time.Time) error {
	return s.withLock(func() error {
		releases, err := readJSONMap[ReleaseRecord](s.releasesPath)
		if err != nil {
			return err
		}
		rec, ok := releases[releaseID]
		if !ok {
			return fmt.Errorf("release %s not found", releaseID)
		}
		rec.State = state
		if receipt != nil {
			rec.Receipt = receipt
		}
		rec.UpdatedAt = now.UTC().Format(time.RFC3339Nano)
		releases[releaseID] = rec
		return writeJSONAtomic(s.releasesPath, releases)
	})
}

func (s *FileIdempotencyStore) GetRelease(releaseID string) (ReleaseRecord, bool, error) {
	var rec ReleaseRecord
	var ok bool
	err := s.withLock(func() error {
		releases, err := readJSONMap[ReleaseRecord](s.releasesPath)
		if err != nil {
			return err
		}
		rec, ok = releases[releaseID]
		return nil
	})
	return rec, ok, err
}

// Recover reconciles executions.json with releases.json after a crash.
// Releases that have execution evidence in executions.json are promoted to EXECUTED
// without re-executing; stale RELEASED records without execution evidence stay frozen
// in RELEASED for reconciliation.
func (s *FileIdempotencyStore) Recover(now time.Time) ([]Receipt, error) {
	var recovered []Receipt
	err := s.withLock(func() error {
		releases, err := readJSONMap[ReleaseRecord](s.releasesPath)
		if err != nil {
			return err
		}
		execs, err := readJSONMap[ExecutionRecord](s.execsPath)
		if err != nil {
			return err
		}
		changed := false
		for id, rec := range releases {
			if rec.State.IsTerminal() {
				continue
			}
			if ev, hasEv := execs[id]; hasEv {
				receipt := Receipt{
					ReleaseID:    rec.ReleaseID,
					ProposalID:   rec.ProposalID,
					HoldID:       rec.HoldID,
					SystemID:     rec.SystemID,
					State:        StateExecuted,
					ActionDigest: rec.ActionDigest,
					ExecutedAt:   ev.ExecutedAt,
					Evidence:     ev.Evidence,
				}
				rec.State = StateExecuted
				rec.Receipt = &receipt
				rec.UpdatedAt = now.UTC().Format(time.RFC3339Nano)
				releases[id] = rec
				recovered = append(recovered, receipt)
				changed = true
			}
		}
		if changed {
			return writeJSONAtomic(s.releasesPath, releases)
		}
		return nil
	})
	return recovered, err
}

func (s *FileIdempotencyStore) NonceCount() (int, error) {
	var n int
	err := s.withLock(func() error {
		nonces, err := readJSONMap[string](s.noncesPath)
		if err != nil {
			return err
		}
		n = len(nonces)
		return nil
	})
	return n, err
}
