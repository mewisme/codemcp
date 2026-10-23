package vault

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"database/sql"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"strings"
	"unicode"
	"unicode/utf8"
)

const (
	CipherVersion     = 1
	maxSecretBytes    = 1 << 20
	maxRequestIDBytes = 256
)

var (
	ErrUnprovisioned   = errors.New("credential vault: externally provisioned key and database required")
	ErrInvalidRequest  = errors.New("credential vault: invalid request")
	ErrNotInitialized  = errors.New("credential vault: schema not initialized")
	ErrIncompatible    = errors.New("credential vault: schema or key identity incompatible")
	ErrStorage         = errors.New("credential vault: storage operation failed")
	ErrIntegrity       = errors.New("credential vault: authenticated data invalid")
	ErrNotFound        = errors.New("credential vault: entry or revision unavailable")
	ErrExists          = errors.New("credential vault: entry already registered")
	ErrConflict        = errors.New("credential vault: stale generation or selection")
	ErrReceiptConflict = errors.New("credential vault: mutation identifier already used")
	ErrRevoked         = errors.New("credential vault: revision revoked")
)

type Scope struct {
	Domain  string `json:"-"`
	Account string `json:"-"`
	Name    string `json:"-"`
}

func (s Scope) String() string                    { return "[credential scope]" }
func (s Scope) GoString() string                  { return "[credential scope]" }
func (s Scope) Format(state fmt.State, verb rune) { _, _ = io.WriteString(state, "[credential scope]") }
func (s Scope) MarshalJSON() ([]byte, error)      { return []byte("null"), nil }

type Expected struct {
	Generation int64 `json:"generation"`
	Revision   int64 `json:"revision"`
}

type State struct {
	Generation int64 `json:"generation"`
	Revision   int64 `json:"revision"`
	Pinned     bool  `json:"pinned"`
}

type Result struct {
	State         State `json:"state"`
	ValueRevision int64 `json:"value_revision"`
	Changed       bool  `json:"changed"`
	Created       bool  `json:"created"`
}

type Secret struct {
	value []byte
}

func NewSecret(value []byte) Secret {
	return Secret{value: append([]byte(nil), value...)}
}

func (s Secret) Bytes() []byte {
	return append([]byte(nil), s.value...)
}

func (s *Secret) Erase() {
	if s == nil {
		return
	}
	for i := range s.value {
		s.value[i] = 0
	}
	s.value = nil
}

func (s Secret) String() string                    { return "[redacted]" }
func (s Secret) GoString() string                  { return "[redacted]" }
func (s Secret) Format(state fmt.State, verb rune) { _, _ = io.WriteString(state, "[redacted]") }
func (s Secret) MarshalJSON() ([]byte, error)      { return []byte("null"), nil }
func (s Secret) MarshalText() ([]byte, error)      { return []byte("[redacted]"), nil }

type Vault struct {
	db                   *sql.DB
	expectedDatabasePath string
	encryptionKey        [32]byte
	indexKey             [32]byte
	receiptKey           [32]byte
	verifierKey          [32]byte
}

func (v Vault) String() string                    { return "[credential vault]" }
func (v Vault) GoString() string                  { return "[credential vault]" }
func (v Vault) Format(state fmt.State, verb rune) { _, _ = io.WriteString(state, "[credential vault]") }
func (v Vault) MarshalJSON() ([]byte, error)      { return []byte("null"), nil }

func New(db *sql.DB, provisionedKey []byte) (*Vault, error) {
	if db == nil || len(provisionedKey) != 32 {
		return nil, ErrUnprovisioned
	}
	var zero [32]byte
	if subtle.ConstantTimeCompare(provisionedKey, zero[:]) == 1 {
		return nil, ErrUnprovisioned
	}
	return &Vault{
		db:            db,
		encryptionKey: deriveKey(provisionedKey, "cm/vault/encryption/v1"),
		indexKey:      deriveKey(provisionedKey, "cm/vault/index/v1"),
		receiptKey:    deriveKey(provisionedKey, "cm/vault/receipts/v1"),
		verifierKey:   deriveKey(provisionedKey, "cm/vault/verifier/v1"),
	}, nil
}

func deriveKey(key []byte, label string) [32]byte {
	mac := hmac.New(sha256.New, key)
	_, _ = mac.Write([]byte(label))
	var result [32]byte
	copy(result[:], mac.Sum(nil))
	return result
}

func validateScope(scope Scope) error {
	for _, value := range []string{scope.Domain, scope.Account, scope.Name} {
		if value == "" || len(value) > 512 || !utf8.ValidString(value) || strings.TrimSpace(value) == "" || strings.IndexByte(value, 0) >= 0 {
			return ErrInvalidRequest
		}
		for _, r := range value {
			if unicode.IsControl(r) {
				return ErrInvalidRequest
			}
		}
	}
	return nil
}

func validateRequestID(requestID string) error {
	if len(requestID) < 16 || len(requestID) > maxRequestIDBytes || !utf8.ValidString(requestID) || strings.TrimSpace(requestID) != requestID {
		return ErrInvalidRequest
	}
	for _, r := range requestID {
		if unicode.IsControl(r) || unicode.IsSpace(r) {
			return ErrInvalidRequest
		}
	}
	return nil
}

func validateExpected(expected Expected) error {
	if expected.Generation < 1 || expected.Revision < 0 {
		return ErrInvalidRequest
	}
	return nil
}

func encodeScope(scope Scope) []byte {
	var result []byte
	for _, value := range []string{scope.Domain, scope.Account, scope.Name} {
		result = appendPart(result, []byte(value))
	}
	return result
}

func appendPart(dst, value []byte) []byte {
	var n [4]byte
	binary.BigEndian.PutUint32(n[:], uint32(len(value)))
	dst = append(dst, n[:]...)
	return append(dst, value...)
}

func keyedHash(key *[32]byte, label string, parts ...[]byte) [32]byte {
	mac := hmac.New(sha256.New, key[:])
	_, _ = mac.Write([]byte(label))
	for _, part := range parts {
		var length [4]byte
		binary.BigEndian.PutUint32(length[:], uint32(len(part)))
		_, _ = mac.Write(length[:])
		_, _ = mac.Write(part)
	}
	var result [32]byte
	copy(result[:], mac.Sum(nil))
	return result
}

func (v *Vault) lookupTag(scope Scope) [32]byte {
	return keyedHash(&v.indexKey, "scope/v1", encodeScope(scope))
}

func (v *Vault) fingerprint(scope Scope, plaintext []byte) [32]byte {
	return keyedHash(&v.indexKey, "value/v1", encodeScope(scope), plaintext)
}

func (v *Vault) receiptTag(scope Scope, requestID string) [32]byte {
	return keyedHash(&v.receiptKey, "receipt/v1", encodeScope(scope), []byte(requestID))
}

func (v *Vault) requestDigest(scope Scope, operation int, expected Expected, target int64, fingerprint [32]byte) [32]byte {
	var numbers [32]byte
	binary.BigEndian.PutUint64(numbers[0:8], uint64(operation))
	binary.BigEndian.PutUint64(numbers[8:16], uint64(expected.Generation))
	binary.BigEndian.PutUint64(numbers[16:24], uint64(expected.Revision))
	binary.BigEndian.PutUint64(numbers[24:32], uint64(target))
	return keyedHash(&v.receiptKey, "request/v1", encodeScope(scope), numbers[:], fingerprint[:])
}

func (v *Vault) receiptAuthenticator(tag, digest [32]byte, entryID int64, operation int, result Result, committedNS int64) [32]byte {
	var numbers [72]byte
	for i, number := range [...]int64{
		entryID, int64(operation), result.State.Generation, result.State.Revision,
		result.ValueRevision, int64(boolInt(result.State.Pinned)), int64(boolInt(result.Changed)),
		int64(boolInt(result.Created)), committedNS,
	} {
		binary.BigEndian.PutUint64(numbers[i*8:i*8+8], uint64(number))
	}
	return keyedHash(&v.receiptKey, "receipt-result/v1", tag[:], digest[:], numbers[:])
}

func (v *Vault) verifier() [32]byte {
	return keyedHash(&v.verifierKey, "key-verifier/v1")
}

func valueAAD(scope Scope, purpose byte, revision int64) []byte {
	aad := append([]byte("cm/vault/aead/v1"), purpose)
	aad = appendPart(aad, encodeScope(scope))
	var number [8]byte
	binary.BigEndian.PutUint64(number[:], uint64(revision))
	return append(aad, number[:]...)
}

func (v *Vault) seal(scope Scope, purpose byte, revision int64, plaintext []byte) ([]byte, []byte, error) {
	block, err := aes.NewCipher(v.encryptionKey[:])
	if err != nil {
		return nil, nil, ErrIntegrity
	}
	aead, err := cipher.NewGCM(block)
	if err != nil {
		return nil, nil, ErrIntegrity
	}
	nonce := make([]byte, aead.NonceSize())
	if _, err := rand.Read(nonce); err != nil {
		return nil, nil, ErrIntegrity
	}
	ciphertext := aead.Seal(nil, nonce, plaintext, valueAAD(scope, purpose, revision))
	return nonce, ciphertext, nil
}

func (v *Vault) open(scope Scope, purpose byte, revision int64, nonce, ciphertext []byte) ([]byte, error) {
	block, err := aes.NewCipher(v.encryptionKey[:])
	if err != nil {
		return nil, ErrIntegrity
	}
	aead, err := cipher.NewGCM(block)
	if err != nil {
		return nil, ErrIntegrity
	}
	if len(nonce) != aead.NonceSize() || len(ciphertext) < aead.Overhead() {
		return nil, ErrIntegrity
	}
	plaintext, err := aead.Open(nil, nonce, ciphertext, valueAAD(scope, purpose, revision))
	if err != nil {
		return nil, ErrIntegrity
	}
	return plaintext, nil
}

func equalTag(a, b []byte) bool {
	return len(a) == 32 && len(b) == 32 && subtle.ConstantTimeCompare(a, b) == 1
}
