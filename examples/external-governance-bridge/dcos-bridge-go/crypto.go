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
	"unicode/utf16"
	"unicode/utf8"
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
	if err := validateCanonicalJSONText(raw); err != nil {
		return nil, err
	}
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

func validateCanonicalJSONText(raw []byte) error {
	if !utf8.Valid(raw) {
		return errors.New("JSON is not valid UTF-8")
	}
	for i := 0; i < len(raw); {
		if raw[i] == '"' {
			i++
			for i < len(raw) && raw[i] != '"' {
				if raw[i] != '\\' {
					i++
					continue
				}
				if i+1 >= len(raw) {
					return errors.New("unterminated JSON escape")
				}
				if raw[i+1] != 'u' {
					i += 2
					continue
				}
				unit, ok := jsonHexUnit(raw, i)
				if !ok {
					return errors.New("invalid JSON unicode escape")
				}
				switch {
				case unit >= 0xD800 && unit <= 0xDBFF:
					low, paired := jsonHexUnit(raw, i+6)
					if !paired || low < 0xDC00 || low > 0xDFFF {
						return errors.New("lone high surrogate in JSON string")
					}
					i += 12
				case unit >= 0xDC00 && unit <= 0xDFFF:
					return errors.New("lone low surrogate in JSON string")
				default:
					i += 6
				}
			}
			if i >= len(raw) {
				return errors.New("unterminated JSON string")
			}
			i++
			continue
		}
		if raw[i] == '-' || (raw[i] >= '0' && raw[i] <= '9') {
			start := i
			if raw[i] == '-' {
				i++
			}
			for i < len(raw) && raw[i] >= '0' && raw[i] <= '9' {
				i++
			}
			if i < len(raw) && (raw[i] == '.' || raw[i] == 'e' || raw[i] == 'E') {
				for i < len(raw) && strings.ContainsRune("0123456789.eE+-", rune(raw[i])) {
					i++
				}
				return fmt.Errorf("non-integer or exponent JSON number %q is not canonical", raw[start:i])
			}
			num := string(raw[start:i])
			if num == "-0" {
				return errors.New("negative zero is not canonical")
			}
			parsed, err := strconv.ParseInt(num, 10, 64)
			if err != nil || parsed < -9007199254740991 || parsed > 9007199254740991 {
				return fmt.Errorf("JSON integer %q is outside the safe integer range", num)
			}
			continue
		}
		i++
	}
	return nil
}

func jsonHexUnit(raw []byte, slash int) (uint16, bool) {
	if slash+6 > len(raw) || raw[slash] != '\\' || raw[slash+1] != 'u' {
		return 0, false
	}
	parsed, err := strconv.ParseUint(string(raw[slash+2:slash+6]), 16, 16)
	return uint16(parsed), err == nil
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
		n, err := canonicalNumber(val)
		if err != nil {
			return err
		}
		buf.WriteString(n)
	case string:
		writeJSONString(buf, val)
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
		sort.Slice(keys, func(i, j int) bool {
			a, b := utf16.Encode([]rune(keys[i])), utf16.Encode([]rune(keys[j]))
			for k := 0; k < len(a) && k < len(b); k++ {
				if a[k] != b[k] {
					return a[k] < b[k]
				}
			}
			return len(a) < len(b)
		})
		buf.WriteByte('{')
		for i, k := range keys {
			if i > 0 {
				buf.WriteByte(',')
			}
			writeJSONString(buf, k)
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

// canonicalNumber accepts only safe JSON integers in their plain decimal form.
func canonicalNumber(value json.Number) (string, error) {
	text := value.String()
	if text == "-0" || strings.ContainsAny(text, ".eE") {
		return "", fmt.Errorf("JSON number %q must be a safe integer without fraction or exponent", text)
	}
	n, err := strconv.ParseInt(text, 10, 64)
	if err != nil || n < -9007199254740991 || n > 9007199254740991 {
		return "", fmt.Errorf("JSON integer %q is outside the safe integer range", text)
	}
	return strconv.FormatInt(n, 10), nil
}

func writeJSONString(buf *bytes.Buffer, value string) {
	buf.WriteByte('"')
	for _, r := range value {
		switch r {
		case '"':
			buf.WriteString(`\"`)
		case '\\':
			buf.WriteString(`\\`)
		case '\b':
			buf.WriteString(`\b`)
		case '\f':
			buf.WriteString(`\f`)
		case '\n':
			buf.WriteString(`\n`)
		case '\r':
			buf.WriteString(`\r`)
		case '\t':
			buf.WriteString(`\t`)
		default:
			if r < 0x20 {
				buf.WriteString(fmt.Sprintf(`\u%04x`, r))
			} else {
				buf.WriteRune(r)
			}
		}
	}
	buf.WriteByte('"')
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
	if len(nonce) < 16 {
		return "", "", &VerifyError{http.StatusUnauthorized, "ERR_INVALID_SIGNATURE", "nonce must contain at least 16 printable ASCII characters"}
	}
	for i := 0; i < len(nonce); i++ {
		if nonce[i] < 0x20 || nonce[i] > 0x7e {
			return "", "", &VerifyError{http.StatusUnauthorized, "ERR_INVALID_SIGNATURE", "nonce must contain only printable ASCII characters"}
		}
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
	requestURI := req.RequestURI
	if requestURI == "" {
		requestURI = req.URL.RequestURI()
	}
	canon := CanonicalSigningString(req.Method, requestURI, keyID, tsStr, nonce, rawBody)
	expectedHex := ComputeSignature(key.Secret, canon)
	expectedBytes, _ := hex.DecodeString(expectedHex)

	if !hmac.Equal(sigBytes, expectedBytes) {
		return "", "", &VerifyError{http.StatusUnauthorized, "ERR_INVALID_SIGNATURE", "signature verification failed"}
	}
	return keyID, nonce, nil
}
