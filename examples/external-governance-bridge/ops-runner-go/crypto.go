package bridge

import (
	"bytes"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

const (
	HeaderKeyID     = "X-DCOS-Key-Id"
	HeaderTimestamp = "X-DCOS-Timestamp"
	HeaderNonce     = "X-DCOS-Nonce"
	HeaderSignature = "X-DCOS-Signature"

	DefaultMaxSkew = 5 * time.Minute
)

type KeyStatus string

const (
	KeyActive   KeyStatus = "active"
	KeyRetiring KeyStatus = "retiring"
	KeyRevoked  KeyStatus = "revoked"
)

type KeyEntry struct {
	KeyID  string    `json:"key_id"`
	Secret string    `json:"secret"`
	Status KeyStatus `json:"status"`
}

// KeyRing manages direction-isolated HMAC keys with active/retiring/revoked lifecycle.
type KeyRing struct {
	mu   sync.RWMutex
	keys map[string]KeyEntry
}

func NewKeyRing(entries ...KeyEntry) *KeyRing {
	kr := &KeyRing{keys: make(map[string]KeyEntry)}
	for _, e := range entries {
		kr.keys[e.KeyID] = e
	}
	return kr
}

func (kr *KeyRing) ActiveKey() (KeyEntry, error) {
	kr.mu.RLock()
	defer kr.mu.RUnlock()
	for _, e := range kr.keys {
		if e.Status == KeyActive {
			return e, nil
		}
	}
	return KeyEntry{}, errors.New("no active key in keyring")
}

func (kr *KeyRing) LookupVerify(keyID string) (KeyEntry, bool) {
	kr.mu.RLock()
	defer kr.mu.RUnlock()
	e, ok := kr.keys[keyID]
	if !ok {
		return KeyEntry{}, false
	}
	if e.Status != KeyActive && e.Status != KeyRetiring {
		return KeyEntry{}, false
	}
	return e, true
}

func (kr *KeyRing) Rotate(newKeyID, newSecret string) {
	kr.mu.Lock()
	defer kr.mu.Unlock()
	for id, e := range kr.keys {
		if e.Status == KeyActive {
			e.Status = KeyRetiring
			kr.keys[id] = e
		}
	}
	kr.keys[newKeyID] = KeyEntry{
		KeyID:  newKeyID,
		Secret: newSecret,
		Status: KeyActive,
	}
}

func (kr *KeyRing) SetStatus(keyID string, status KeyStatus) {
	kr.mu.Lock()
	defer kr.mu.Unlock()
	if e, ok := kr.keys[keyID]; ok {
		e.Status = status
		kr.keys[keyID] = e
	}
}

func SHA256Hex(data []byte) string {
	sum := sha256.Sum256(data)
	return hex.EncodeToString(sum[:])
}

// CanonicalJSON serializes arbitrary JSON with recursively sorted object keys,
// no insignificant whitespace, and no HTML escaping.
func CanonicalJSON(raw []byte) ([]byte, error) {
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.UseNumber()
	var v interface{}
	if err := dec.Decode(&v); err != nil {
		return nil, err
	}
	var extra interface{}
	if err := dec.Decode(&extra); err != io.EOF {
		return nil, errors.New("trailing data after JSON value")
	}
	var buf bytes.Buffer
	if err := writeCanonicalValue(&buf, v); err != nil {
		return nil, err
	}
	return buf.Bytes(), nil
}

func writeCanonicalValue(buf *bytes.Buffer, v interface{}) error {
	switch val := v.(type) {
	case nil:
		buf.WriteString("null")
	case bool:
		if val {
			buf.WriteString("true")
		} else {
			buf.WriteString("false")
		}
	case json.Number:
		buf.WriteString(val.String())
	case string:
		b, err := marshalNoEscape(val)
		if err != nil {
			return err
		}
		buf.Write(b)
	case []interface{}:
		buf.WriteByte('[')
		for i, item := range val {
			if i > 0 {
				buf.WriteByte(',')
			}
			if err := writeCanonicalValue(buf, item); err != nil {
				return err
			}
		}
		buf.WriteByte(']')
	case map[string]interface{}:
		keys := make([]string, 0, len(val))
		for k := range val {
			keys = append(keys, k)
		}
		sort.Strings(keys)
		buf.WriteByte('{')
		for i, k := range keys {
			if i > 0 {
				buf.WriteByte(',')
			}
			kb, err := marshalNoEscape(k)
			if err != nil {
				return err
			}
			buf.Write(kb)
			buf.WriteByte(':')
			if err := writeCanonicalValue(buf, val[k]); err != nil {
				return err
			}
		}
		buf.WriteByte('}')
	default:
		return fmt.Errorf("unsupported JSON type %T", v)
	}
	return nil
}

func marshalNoEscape(v interface{}) ([]byte, error) {
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(v); err != nil {
		return nil, err
	}
	b := buf.Bytes()
	return bytes.TrimSuffix(b, []byte("\n")), nil
}

func ComputeActionDigest(action json.RawMessage) (string, error) {
	if len(bytes.TrimSpace(action)) == 0 {
		return "", errors.New("empty action payload")
	}
	canon, err := CanonicalJSON(action)
	if err != nil {
		return "", err
	}
	return "sha256:" + SHA256Hex(canon), nil
}

func CanonicalSigningString(method, pathWithQuery, keyID, timestamp, nonce string, rawBody []byte) string {
	bodyHash := SHA256Hex(rawBody)
	return strings.Join([]string{
		strings.ToUpper(method),
		pathWithQuery,
		keyID,
		timestamp,
		nonce,
		bodyHash,
	}, "\n")
}

func ComputeSignature(secret, canonical string) string {
	mac := hmac.New(sha256.New, []byte(secret))
	mac.Write([]byte(canonical))
	return hex.EncodeToString(mac.Sum(nil))
}

func RandomNonce() string {
	var b [16]byte
	_, _ = rand.Read(b[:])
	return hex.EncodeToString(b[:])
}

func SignHTTPRequest(req *http.Request, kr *KeyRing, rawBody []byte, now time.Time, nonce string) (string, error) {
	key, err := kr.ActiveKey()
	if err != nil {
		return "", err
	}
	if nonce == "" {
		nonce = RandomNonce()
	}
	ts := strconv.FormatInt(now.UnixMilli(), 10)
	pathWithQuery := req.URL.RequestURI()
	canon := CanonicalSigningString(req.Method, pathWithQuery, key.KeyID, ts, nonce, rawBody)
	sig := ComputeSignature(key.Secret, canon)

	req.Header.Set(HeaderKeyID, key.KeyID)
	req.Header.Set(HeaderTimestamp, ts)
	req.Header.Set(HeaderNonce, nonce)
	req.Header.Set(HeaderSignature, sig)
	if len(rawBody) > 0 {
		req.Header.Set("Content-Type", "application/json; charset=utf-8")
	}
	return key.KeyID, nil
}

type VerifyError struct {
	Status int
	Code   string
	Msg    string
}

func (e *VerifyError) Error() string { return e.Code + ": " + e.Msg }

func VerifyHTTPRequest(req *http.Request, kr *KeyRing, rawBody []byte, now time.Time, maxSkew time.Duration) (keyID, nonce string, err *VerifyError) {
	keyID = req.Header.Get(HeaderKeyID)
	tsStr := req.Header.Get(HeaderTimestamp)
	nonce = req.Header.Get(HeaderNonce)
	sigHex := req.Header.Get(HeaderSignature)

	if keyID == "" || tsStr == "" || nonce == "" || sigHex == "" {
		return "", "", &VerifyError{http.StatusUnauthorized, "ERR_INVALID_SIGNATURE", "missing required authentication headers"}
	}
	key, ok := kr.LookupVerify(keyID)
	if !ok {
		return "", "", &VerifyError{http.StatusUnauthorized, "ERR_INVALID_SIGNATURE", "unknown or revoked key_id"}
	}

	tsMs, parseErr := strconv.ParseInt(tsStr, 10, 64)
	if parseErr != nil {
		return "", "", &VerifyError{http.StatusUnauthorized, "ERR_TIMESTAMP_SKEW", "invalid timestamp header"}
	}
	skew := now.Sub(time.UnixMilli(tsMs))
	if skew < 0 {
		skew = -skew
	}
	if skew > maxSkew {
		return "", "", &VerifyError{http.StatusUnauthorized, "ERR_TIMESTAMP_SKEW", "timestamp outside allowed clock skew window"}
	}

	sigBytes, hexErr := hex.DecodeString(sigHex)
	if hexErr != nil || len(sigBytes) != sha256.Size {
		return "", "", &VerifyError{http.StatusUnauthorized, "ERR_INVALID_SIGNATURE", "malformed signature hex"}
	}
	canon := CanonicalSigningString(req.Method, req.URL.RequestURI(), keyID, tsStr, nonce, rawBody)
	expectedHex := ComputeSignature(key.Secret, canon)
	expectedBytes, _ := hex.DecodeString(expectedHex)

	if !hmac.Equal(sigBytes, expectedBytes) {
		return "", "", &VerifyError{http.StatusUnauthorized, "ERR_INVALID_SIGNATURE", "signature verification failed"}
	}
	return keyID, nonce, nil
}
