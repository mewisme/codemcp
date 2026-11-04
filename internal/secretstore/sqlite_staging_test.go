package secretstore

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"strings"
	"testing"
)

func stagedRequestID(t *testing.T, r *CredentialRegistry, scope Domain, account string, digest []byte) string {
	t.Helper()
	key, err := r.accountIdentity(scope, account)
	if err != nil {
		t.Fatal(err)
	}
	hash := sha256.Sum256(append(append([]byte(nil), key...), digest...))
	return "released-file-import-" + hex.EncodeToString(hash[:])
}

func TestStageLegacyCredentialInterruptedImportRecoversUsingReceipt(t *testing.T) {
	root := newManagedRegistryRoot(t)
	registry, err := CreateCredentialRegistry(root)
	if err != nil {
		t.Fatal(err)
	}
	defer registry.Close()
	account := AccountName(DomainOAuth, "interrupted")
	value := "encrypted-original-secret"
	source := sha256.Sum256([]byte("original-ciphertext"))
	request := stagedRequestID(t, registry, DomainOAuth, account, source[:])
	if _, err := registry.PutCredential(t.Context(), DomainOAuth, account, value, 0, request); err != nil {
		t.Fatal(err)
	}
	// Simulate process termination after the encrypted Set commits, but
	// before the source journal entry has been inserted.
	recovered, err := registry.StageLegacyCredential(t.Context(), DomainOAuth, account, value, source[:])
	if err != nil || !recovered {
		t.Fatalf("interrupted import receipt could not be reconciled: new=%t err=%v", recovered, err)
	}
	again, err := registry.StageLegacyCredential(t.Context(), DomainOAuth, account, value, source[:])
	if err != nil || again {
		t.Fatalf("recovered source was not idempotent: new=%t err=%v", again, err)
	}
	var records int
	if err := registry.db.QueryRow("SELECT COUNT(*) FROM credential_revisions").Scan(&records); err != nil || records != 1 {
		t.Fatalf("recovery duplicated encrypted value: records=%d err=%v", records, err)
	}
}

func TestStageLegacyCredentialRejectsUnattributedExistingAccount(t *testing.T) {
	root := newManagedRegistryRoot(t)
	registry, err := CreateCredentialRegistry(root)
	if err != nil {
		t.Fatal(err)
	}
	defer registry.Close()
	account := AccountName(DomainOAuth, "preexisting")
	value := "same-value-does-not-prove-migration"
	source := sha256.Sum256([]byte("published-encrypted-source"))
	if _, err := registry.PutCredential(t.Context(), DomainOAuth, account, value, 0, "ordinary-credential-operation-0001"); err != nil {
		t.Fatal(err)
	}
	created, err := registry.StageLegacyCredential(t.Context(), DomainOAuth, account, value, source[:])
	if created || !errors.Is(err, ErrRegistryRecoveryRequired) {
		t.Fatalf("existing SQLite value was adopted without matching migration receipt: new=%t err=%v", created, err)
	}
	var records int
	if err := registry.db.QueryRow("SELECT COUNT(*) FROM credential_migration_journal").Scan(&records); err != nil || records != 0 {
		t.Fatalf("rejected stage created journal: records=%d err=%v", records, err)
	}
}

func TestStageLegacyCredentialRejectsChangedSourceAndManualRotation(t *testing.T) {
	root := newManagedRegistryRoot(t)
	registry, err := CreateCredentialRegistry(root)
	if err != nil {
		t.Fatal(err)
	}
	defer registry.Close()
	account := AccountName(DomainTunnel, "runtime-key")
	one := sha256.Sum256([]byte("published-source-ciphertext-1"))
	two := sha256.Sum256([]byte("published-source-ciphertext-2"))
	created, err := registry.StageLegacyCredential(t.Context(), DomainTunnel, account, "kept-secret", one[:])
	if err != nil || !created {
		t.Fatalf("first stage: new=%t err=%v", created, err)
	}
	if _, err := registry.StageLegacyCredential(t.Context(), DomainTunnel, account, "kept-secret", two[:]); !errors.Is(err, ErrRegistryRecoveryRequired) {
		t.Fatalf("changed source digest was accepted: %v", err)
	}
	if _, err := registry.PutCredential(t.Context(), DomainTunnel, account, "operator-rotation", 1, "operator-rotation-00001"); err != nil {
		t.Fatal(err)
	}
	if _, err := registry.StageLegacyCredential(t.Context(), DomainTunnel, account, "kept-secret", one[:]); !errors.Is(err, ErrRegistryRecoveryRequired) {
		t.Fatalf("stage silently overrode operator rotation: %v", err)
	}
	if val, rev, err := registry.GetCredential(t.Context(), DomainTunnel, account); err != nil || val != "operator-rotation" || rev != 2 {
		t.Fatalf("rejected migration lost operator rotation: rev=%d err=%v", rev, err)
	}
}

func TestVerifiedMigrationBatchIsNotAutomaticActivation(t *testing.T) {
	root := newManagedRegistryRoot(t)
	registry, err := CreateCredentialRegistry(root)
	if err != nil {
		t.Fatal(err)
	}
	defer registry.Close()
	source := sha256.Sum256([]byte("source"))
	manifest := sha256.Sum256([]byte("manifest"))
	if err := registry.RecordVerifiedMigrationBatch(t.Context(), manifest[:], "source-"+strings.Repeat("a", 24), 1); !errors.Is(err, ErrRegistryRecoveryRequired) {
		t.Fatalf("unverified source received verified batch: %v", err)
	}
	if _, err := registry.StageLegacyCredential(t.Context(), DomainOAuth, Name("provider"), "saved-value", source[:]); err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 2; i++ {
		if err := registry.RecordVerifiedMigrationBatch(t.Context(), manifest[:], "source-"+strings.Repeat("a", 24), 1); err != nil {
			t.Fatalf("idempotent batch verification %d: %v", i, err)
		}
	}
	batches, err := registry.VerifiedMigrationBatchCount(t.Context())
	if err != nil || batches != 1 {
		t.Fatalf("duplicate batch rows: batches=%d err=%v", batches, err)
	}
	var status string
	if err := registry.db.QueryRow("SELECT status FROM credential_migration_batches").Scan(&status); err != nil || status != "verified" {
		t.Fatalf("staged import activated without cutover approval: status=%q err=%v", status, err)
	}
}
