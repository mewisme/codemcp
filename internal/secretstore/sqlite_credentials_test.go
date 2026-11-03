package secretstore

import (
	"bytes"
	"database/sql"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestSQLiteCredentialsEncryptedRevisionsAndStableReopen(t *testing.T) {
	root := newManagedRegistryRoot(t)
	registry, err := CreateCredentialRegistry(root)
	if err != nil {
		t.Fatal(err)
	}
	account := AccountName(DomainOAuth, "provider", "user@example.invalid")
	value := "sensitive-value-that-must-never-appear-in-sqlite-or-wal"
	receipt, err := registry.PutCredential(t.Context(), DomainOAuth, account, value, 0, "idempotency-registry-request-0001")
	if err != nil || receipt.Revision != 1 {
		t.Fatalf("first encrypted credential write: receipt=%+v error=%v", receipt, err)
	}
	repeated, err := registry.PutCredential(t.Context(), DomainOAuth, account, value, 0, "idempotency-registry-request-0001")
	if err != nil || repeated.Revision != receipt.Revision {
		t.Fatalf("idempotent receipt was not preserved: receipt=%+v err=%v", repeated, err)
	}
	if _, err := registry.PutCredential(t.Context(), DomainOAuth, account, "different-value", 0, "idempotency-registry-request-0001"); err == nil {
		t.Fatal("idempotency receipt accepted a changed payload")
	}
	if _, err := registry.PutCredential(t.Context(), DomainOAuth, account, "another-value", 0, "idempotency-registry-request-0002"); !errors.Is(err, ErrRegistryRevisionConflict) {
		t.Fatalf("stale revision was accepted: %v", err)
	}
	got, revision, err := registry.GetCredential(t.Context(), DomainOAuth, account)
	if err != nil || got != value || revision != 1 {
		t.Fatalf("decrypt saved credential: rev=%d value match=%t err=%v", revision, got == value, err)
	}
	if _, _, err := registry.GetCredential(t.Context(), DomainTunnel, account); !errors.Is(err, ErrNotFound) {
		t.Fatalf("cross-domain credential read succeeded: %v", err)
	}
	if _, _, err := registry.GetCredential(t.Context(), DomainOAuth, AccountName(DomainOAuth, "other")); !errors.Is(err, ErrNotFound) {
		t.Fatalf("cross-account credential read succeeded: %v", err)
	}
	receipt, err = registry.PutCredential(t.Context(), DomainOAuth, account, value, 1, "idempotency-registry-request-0003")
	if err != nil || receipt.Revision != 2 {
		t.Fatalf("second encrypted credential revision: receipt=%+v err=%v", receipt, err)
	}
	var nonce1, nonce2, ciphertext1, ciphertext2 []byte
	query := "SELECT nonce,ciphertext FROM credential_revisions WHERE revision=?"
	if err := registry.db.QueryRow(query, 1).Scan(&nonce1, &ciphertext1); err != nil {
		t.Fatal(err)
	}
	if err := registry.db.QueryRow(query, 2).Scan(&nonce2, &ciphertext2); err != nil {
		t.Fatal(err)
	}
	if bytes.Equal(nonce1, nonce2) || bytes.Equal(ciphertext1, ciphertext2) {
		t.Fatal("new credential revision reused an AEAD nonce or ciphertext")
	}
	accountKey, err := registry.accountIdentity(DomainOAuth, account)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := registry.openRegistryValue(DomainOAuth, accountKey, 2, nonce1, ciphertext1); err == nil {
		t.Fatal("ciphertext accepted an incorrect authenticated revision")
	}
	if _, err := registry.openRegistryValue(DomainTunnel, accountKey, 1, nonce1, ciphertext1); err == nil {
		t.Fatal("ciphertext accepted an incorrect authenticated scope")
	}
	if err := registry.Close(); err != nil {
		t.Fatal(err)
	}
	reopened, err := OpenCredentialRegistry(root)
	if err != nil {
		t.Fatal(err)
	}
	defer reopened.Close()
	got, revision, err = reopened.GetCredential(t.Context(), DomainOAuth, account)
	if err != nil || got != value || revision != 2 {
		t.Fatalf("reopened registry lost or changed credential: revision=%d match=%t err=%v", revision, got == value, err)
	}
	for _, filename := range []string{"credentials.sqlite", "credentials.sqlite-wal", "credentials.sqlite-shm"} {
		data, err := os.ReadFile(filepath.Join(root, "state", filename))
		if errors.Is(err, os.ErrNotExist) {
			continue
		}
		if err != nil {
			t.Fatal(err)
		}
		if bytes.Contains(data, []byte(value)) || bytes.Contains(data, []byte(account)) {
			t.Fatalf("plaintext credential or account appeared in %s", filename)
		}
	}
}

func TestSQLiteCredentialsRejectEmptySetAndForgedCiphertext(t *testing.T) {
	root := newManagedRegistryRoot(t)
	registry, err := CreateCredentialRegistry(root)
	if err != nil {
		t.Fatal(err)
	}
	defer registry.Close()
	account := Name("integration", "account")
	if _, err := registry.PutCredential(t.Context(), DomainOAuth, account, "", 0, "idempotency-empty-set-0001"); err == nil {
		t.Fatal("blank secret was accepted as implicit Clear")
	}
	if _, _, err := registry.GetCredential(t.Context(), DomainOAuth, account); !errors.Is(err, ErrNotFound) {
		t.Fatalf("invalid Set changed registry: %v", err)
	}
	if _, err := registry.PutCredential(t.Context(), DomainOAuth, account, Marker, 0, "idempotency-marker-set-0001"); err == nil {
		t.Fatal("secretstore marker accepted as a secret")
	}
	receipt, err := registry.PutCredential(t.Context(), DomainOAuth, account, "encrypted-secret", 0, "idempotency-valid-set-0001")
	if err != nil || receipt.Revision != 1 {
		t.Fatalf("valid encrypted Set failed: %v", err)
	}
	// Even a separately constructed ciphertext with a different account AAD
	// must fail when presented as this account's record.
	otherKey, err := registry.accountIdentity(DomainOAuth, Name("other"))
	if err != nil {
		t.Fatal(err)
	}
	var nonce, ciphertext []byte
	if err := registry.db.QueryRow("SELECT nonce,ciphertext FROM credential_revisions WHERE revision=1").Scan(&nonce, &ciphertext); err != nil {
		t.Fatal(err)
	}
	if _, err := registry.openRegistryValue(DomainOAuth, otherKey, 1, nonce, ciphertext); err == nil {
		t.Fatal("AEAD ciphertext accepted a different account identity")
	}
}

func TestSQLiteCredentialReceiptNotPlaintext(t *testing.T) {
	root := newManagedRegistryRoot(t)
	registry, err := CreateCredentialRegistry(root)
	if err != nil {
		t.Fatal(err)
	}
	defer registry.Close()
	requestID := "private-operation-id-0000001"
	if _, err := registry.PutCredential(t.Context(), DomainTunnel, Name("runtime-key"), "private-secret", 0, requestID); err != nil {
		t.Fatal(err)
	}
	var stored []byte
	if err := registry.db.QueryRow("SELECT request_key FROM credential_receipts").Scan(&stored); err != nil {
		t.Fatal(err)
	}
	if len(stored) != 32 || bytes.Equal(stored, []byte(requestID)) {
		t.Fatal("idempotency receipt exposed raw request identity")
	}
	var revisionCount int
	if err := registry.db.QueryRow("SELECT COUNT(*) FROM credential_revisions").Scan(&revisionCount); err != nil || revisionCount != 1 {
		t.Fatalf("invalid revision count: %d, %v", revisionCount, err)
	}
	var exposed string
	err = registry.db.QueryRow("SELECT payload_digest FROM credential_receipts WHERE request_key=?", []byte(requestID)).Scan(&exposed)
	if !errors.Is(err, sql.ErrNoRows) {
		t.Fatalf("credential receipt keyed by plaintext request ID: %v", err)
	}
	if _, err := registry.PutCredential(t.Context(), DomainTunnel, Name("runtime-key"), strings.Repeat("x", maxRegistrySecretBytes+1), 1, "large-request-id-000001"); err == nil {
		t.Fatal("oversize credential was accepted")
	}
}
