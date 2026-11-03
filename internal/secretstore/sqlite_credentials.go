package secretstore

import (
	"context"
	"crypto/aes"
	"crypto/cipher"
	"crypto/hkdf"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"database/sql"
	"errors"
	"fmt"
	"math"
	"strings"
	"time"
)

const maxRegistrySecretBytes = 1 << 20

var ErrRegistryRevisionConflict = errors.New("credential registry revision conflict")

type CredentialReceipt struct {
	Revision int64
}

func (r *CredentialRegistry) registryKey(purpose string) ([]byte, error) {
	if r == nil || r.db == nil || len(r.key) != masterKeySize {
		return nil, ErrUnavailable
	}
	return hkdf.Key(sha256.New, r.key, []byte("codemcp-sqlite-v1"), "credential-registry-"+purpose, 32)
}

func (r *CredentialRegistry) accountIdentity(scope Domain, account string) ([]byte, error) {
	if len(scope) == 0 || len(scope) > 128 || strings.ContainsRune(string(scope), 0) ||
		strings.TrimSpace(account) == "" || account != strings.TrimSpace(account) ||
		len(account) > 4096 || strings.ContainsRune(account, 0) {
		return nil, errors.New("credential scope and account must be exact, nonempty identifiers")
	}
	key, err := r.registryKey("account")
	if err != nil {
		return nil, err
	}
	h := hmac.New(sha256.New, key)
	h.Write([]byte(scope))
	h.Write([]byte{0})
	h.Write([]byte(account))
	return h.Sum(nil), nil
}

func (r *CredentialRegistry) sealRegistryValue(scope Domain, accountKey []byte, revision int64, plaintext []byte) ([]byte, []byte, []byte, error) {
	if revision <= 0 || len(plaintext) == 0 || len(plaintext) > maxRegistrySecretBytes {
		return nil, nil, nil, errors.New("credential registry value has invalid revision or size")
	}
	key, err := r.registryKey("aead")
	if err != nil {
		return nil, nil, nil, err
	}
	block, err := aes.NewCipher(key)
	if err != nil {
		return nil, nil, nil, err
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return nil, nil, nil, err
	}
	nonce := make([]byte, gcm.NonceSize())
	if _, err := rand.Read(nonce); err != nil {
		return nil, nil, nil, err
	}
	aad := registryRecordAAD(scope, accountKey, revision)
	ciphertext := gcm.Seal(nil, nonce, plaintext, aad)
	fingerprint, err := r.registryFingerprint(scope, accountKey, revision, plaintext)
	if err != nil {
		return nil, nil, nil, err
	}
	return nonce, ciphertext, fingerprint, nil
}

func (r *CredentialRegistry) registryFingerprint(scope Domain, accountKey []byte, revision int64, plaintext []byte) ([]byte, error) {
	key, err := r.registryKey("fingerprint")
	if err != nil {
		return nil, err
	}
	mac := hmac.New(sha256.New, key)
	mac.Write(registryRecordAAD(scope, accountKey, revision))
	mac.Write(plaintext)
	return mac.Sum(nil), nil
}

func (r *CredentialRegistry) openRegistryValue(scope Domain, accountKey []byte, revision int64, nonce, ciphertext []byte) ([]byte, error) {
	key, err := r.registryKey("aead")
	if err != nil {
		return nil, err
	}
	block, err := aes.NewCipher(key)
	if err != nil {
		return nil, err
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return nil, err
	}
	if revision <= 0 || len(nonce) != gcm.NonceSize() || len(ciphertext) < gcm.Overhead() ||
		len(ciphertext) > maxRegistrySecretBytes+gcm.Overhead() {
		return nil, errors.New("credential registry record is corrupt")
	}
	plaintext, err := gcm.Open(nil, nonce, ciphertext, registryRecordAAD(scope, accountKey, revision))
	if err != nil {
		return nil, fmt.Errorf("credential registry authentication failed: %w", err)
	}
	return plaintext, nil
}

func registryRecordAAD(scope Domain, accountKey []byte, revision int64) []byte {
	return []byte(fmt.Sprintf("cm-sqlite-v1\x00%s\x00%x\x00%d", scope, accountKey, revision))
}

func (r *CredentialRegistry) receiptIdentity(requestID string) ([]byte, error) {
	if len(requestID) < 12 || len(requestID) > 512 || strings.ContainsRune(requestID, 0) {
		return nil, errors.New("credential operation requires a unique request ID")
	}
	key, err := r.registryKey("receipts")
	if err != nil {
		return nil, err
	}
	mac := hmac.New(sha256.New, key)
	mac.Write([]byte(requestID))
	return mac.Sum(nil), nil
}

// PutCredential performs an atomic encrypted Set with a pinned expected
// revision and an idempotent request receipt. Empty values are never Clears.
func (r *CredentialRegistry) PutCredential(ctx context.Context, scope Domain, account, secret string, expected int64, requestID string) (CredentialReceipt, error) {
	if ctx == nil {
		return CredentialReceipt{}, errors.New("credential context is required")
	}
	if expected < 0 || strings.TrimSpace(secret) == "" || IsMarker(secret) ||
		strings.ContainsRune(secret, 0) || len(secret) > maxRegistrySecretBytes {
		return CredentialReceipt{}, errors.New("credential Set requires an explicit nonempty value and nonnegative revision")
	}
	accountKey, err := r.accountIdentity(scope, account)
	if err != nil {
		return CredentialReceipt{}, err
	}
	requestKey, err := r.receiptIdentity(requestID)
	if err != nil {
		return CredentialReceipt{}, err
	}
	tx, err := r.beginRegistryWrite(ctx)
	if err != nil {
		return CredentialReceipt{}, err
	}
	defer rollbackRegistryWrite(tx)
	var previousScope string
	var previousAccount []byte
	var previousDigest []byte
	var previousRevision int64
	err = tx.QueryRowContext(ctx, "SELECT scope,account_key,revision,payload_digest FROM credential_receipts WHERE request_key=?", requestKey).
		Scan(&previousScope, &previousAccount, &previousRevision, &previousDigest)
	if err == nil {
		if previousScope != string(scope) || !hmac.Equal(previousAccount, accountKey) {
			return CredentialReceipt{}, errors.New("credential request receipt reused for a different account")
		}
		expectedDigest, err := r.registryFingerprint(scope, accountKey, previousRevision, []byte(secret))
		if err != nil {
			return CredentialReceipt{}, err
		}
		if !hmac.Equal(previousDigest, expectedDigest) {
			return CredentialReceipt{}, errors.New("credential request receipt reused for a different value")
		}
		return CredentialReceipt{Revision: previousRevision}, nil
	}
	if !errors.Is(err, sql.ErrNoRows) {
		return CredentialReceipt{}, err
	}
	now := time.Now().Unix()
	if _, err := tx.ExecContext(ctx,
		"INSERT INTO credential_accounts(scope,account_key,updated_at) VALUES(?,?,?) ON CONFLICT(scope,account_key) DO NOTHING",
		scope, accountKey, now); err != nil {
		return CredentialReceipt{}, err
	}
	var current int64
	if err := tx.QueryRowContext(ctx,
		"SELECT current_revision FROM credential_accounts WHERE scope=? AND account_key=?",
		scope, accountKey).Scan(&current); err != nil {
		return CredentialReceipt{}, err
	}
	if current != expected {
		return CredentialReceipt{}, ErrRegistryRevisionConflict
	}
	if current == math.MaxInt64 {
		return CredentialReceipt{}, errors.New("credential revision exhausted; explicit recovery required")
	}
	next := current + 1
	nonce, ciphertext, fingerprint, err := r.sealRegistryValue(scope, accountKey, next, []byte(secret))
	if err != nil {
		return CredentialReceipt{}, err
	}
	if _, err := tx.ExecContext(ctx,
		"INSERT INTO credential_revisions(scope,account_key,revision,nonce,ciphertext,fingerprint,created_at) VALUES(?,?,?,?,?,?,?)",
		scope, accountKey, next, nonce, ciphertext, fingerprint, now); err != nil {
		return CredentialReceipt{}, err
	}
	if _, err := tx.ExecContext(ctx,
		"UPDATE credential_accounts SET current_revision=?,value_revision=?,disabled=0,cleared=0,expires_at=NULL,updated_at=? WHERE scope=? AND account_key=?",
		next, next, now, scope, accountKey); err != nil {
		return CredentialReceipt{}, err
	}
	if _, err := tx.ExecContext(ctx,
		"INSERT INTO credential_receipts(request_key,scope,account_key,revision,operation,payload_digest,created_at) VALUES(?,?,?,?,?,?,?)",
		requestKey, scope, accountKey, next, "set", fingerprint, now); err != nil {
		return CredentialReceipt{}, err
	}
	if _, err := tx.ExecContext(ctx, "COMMIT"); err != nil {
		return CredentialReceipt{}, err
	}
	return CredentialReceipt{Revision: next}, nil
}

func (r *CredentialRegistry) beginRegistryWrite(ctx context.Context) (*sql.Conn, error) {
	if r == nil || r.db == nil {
		return nil, ErrUnavailable
	}
	conn, err := r.db.Conn(ctx)
	if err != nil {
		return nil, err
	}
	if _, err := conn.ExecContext(ctx, "BEGIN IMMEDIATE"); err != nil {
		_ = conn.Close()
		return nil, err
	}
	return conn, nil
}

func rollbackRegistryWrite(conn *sql.Conn) {
	if conn == nil {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	_, _ = conn.ExecContext(ctx, "ROLLBACK")
	_ = conn.Close()
}

func (r *CredentialRegistry) GetCredential(ctx context.Context, scope Domain, account string) (string, int64, error) {
	if ctx == nil {
		return "", 0, errors.New("credential context is required")
	}
	accountKey, err := r.accountIdentity(scope, account)
	if err != nil {
		return "", 0, err
	}
	var currentRevision, selectedRevision int64
	var disabled, cleared int
	var expiry sql.NullInt64
	err = r.db.QueryRowContext(ctx,
		"SELECT current_revision,COALESCE(selected_revision,value_revision),disabled,cleared,expires_at FROM credential_accounts WHERE scope=? AND account_key=?",
		scope, accountKey).Scan(&currentRevision, &selectedRevision, &disabled, &cleared, &expiry)
	if errors.Is(err, sql.ErrNoRows) {
		return "", 0, ErrNotFound
	}
	if err != nil {
		return "", 0, err
	}
	if currentRevision < 1 || selectedRevision < 1 || disabled != 0 || cleared != 0 || (expiry.Valid && expiry.Int64 <= time.Now().Unix()) {
		return "", currentRevision, ErrNotFound
	}
	var nonce, ciphertext, fingerprint []byte
	err = r.db.QueryRowContext(ctx,
		"SELECT nonce,ciphertext,fingerprint FROM credential_revisions WHERE scope=? AND account_key=? AND revision=?",
		scope, accountKey, selectedRevision).Scan(&nonce, &ciphertext, &fingerprint)
	if err != nil {
		return "", 0, fmt.Errorf("read credential revision: %w", err)
	}
	plaintext, err := r.openRegistryValue(scope, accountKey, selectedRevision, nonce, ciphertext)
	if err != nil {
		return "", 0, err
	}
	digest, err := r.registryFingerprint(scope, accountKey, selectedRevision, plaintext)
	if err != nil || !hmac.Equal(fingerprint, digest) {
		return "", 0, errors.New("credential registry fingerprint authentication failed")
	}
	return string(plaintext), selectedRevision, nil
}
