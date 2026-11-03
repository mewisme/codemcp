package secretstore

import (
	"bytes"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"testing"

	"go.mewis.me/codemcp/internal/configformat"
)

func TestRegistryIntegrityAndConsistentEncryptedBackup(t *testing.T) {
	root := newManagedRegistryRoot(t)
	registry, err := CreateCredentialRegistry(root)
	if err != nil {
		t.Fatal(err)
	}
	defer registry.Close()
	account := AccountName(DomainOAuth, "backup", "user@example.invalid")
	secret := "very-sensitive-registry-value-for-backup-test"
	if _, err := registry.PutCredential(t.Context(), DomainOAuth, account, secret, 0, "integrity-backup-request-0001"); err != nil {
		t.Fatal(err)
	}
	report, err := registry.VerifyIntegrity(t.Context())
	if err != nil || report.Accounts != 1 || report.Revisions != 1 || report.Receipts != 1 {
		t.Fatalf("registry integrity failed before backup: report=%+v err=%v", report, err)
	}
	snapshot, err := registry.BackupEncryptedSnapshot(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	info, err := os.Stat(snapshot)
	if err != nil {
		t.Fatal(err)
	}
	if runtime.GOOS != "windows" && info.Mode().Perm() != 0600 {
		t.Fatalf("backup file permissions too broad: %#o", info.Mode().Perm())
	}
	raw, err := os.ReadFile(snapshot)
	if err != nil {
		t.Fatal(err)
	}
	if bytes.Contains(raw, []byte(secret)) || bytes.Contains(raw, []byte(account)) {
		t.Fatal("credential backup leaked plaintext secret or account identity")
	}
	if _, err := registry.PutCredential(t.Context(), DomainOAuth, account, "updated-after-backup", 1, "integrity-backup-request-0002"); err != nil {
		t.Fatal(err)
	}
	restoredRoot := t.TempDir()
	if err := configformat.MarkRoot(restoredRoot); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(restoredRoot, "state", "secrets"), 0700); err != nil {
		t.Fatal(err)
	}
	for _, pair := range [][2]string{
		{snapshot, filepath.Join(restoredRoot, "state", credentialRegistryName)},
		{filepath.Join(root, "state", credentialRegistryMarker), filepath.Join(restoredRoot, "state", credentialRegistryMarker)},
		{filepath.Join(root, "state", "secrets", masterKeyName), filepath.Join(restoredRoot, "state", "secrets", masterKeyName)},
	} {
		data, err := os.ReadFile(pair[0])
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(pair[1], data, 0600); err != nil {
			t.Fatal(err)
		}
	}
	restored, err := OpenCredentialRegistry(restoredRoot)
	if err != nil {
		t.Fatalf("restored registry cannot read the matching key+marker: %v", err)
	}
	defer restored.Close()
	got, revision, err := restored.GetCredential(t.Context(), DomainOAuth, account)
	if err != nil || got != secret || revision != 1 {
		t.Fatalf("backup was not a consistent earlier revision: rev=%d match=%t err=%v", revision, got == secret, err)
	}
	if current, currentRevision, err := registry.GetCredential(t.Context(), DomainOAuth, account); err != nil || current != "updated-after-backup" || currentRevision != 2 {
		t.Fatalf("backup changed live registry: revision=%d err=%v", currentRevision, err)
	}
}

func TestRegistryIntegrityRejectsTamperingAndInvalidMetadata(t *testing.T) {
	for _, scenario := range []string{"ciphertext", "fingerprint", "trigger", "marker", "metadata"} {
		t.Run(scenario, func(t *testing.T) {
			root := newManagedRegistryRoot(t)
			registry, err := CreateCredentialRegistry(root)
			if err != nil {
				t.Fatal(err)
			}
			defer registry.Close()
			account := AccountName(DomainAuth, "integrity")
			if _, err := registry.PutCredential(t.Context(), DomainAuth, account, "tamper-detection-secret", 0, "tamper-detection-request-0001"); err != nil {
				t.Fatal(err)
			}
			switch scenario {
			case "ciphertext", "fingerprint":
				if _, err := registry.db.Exec("DROP TRIGGER credential_revision_immutable_update"); err != nil {
					t.Fatal(err)
				}
				column := scenario
				if _, err := registry.db.Exec("UPDATE credential_revisions SET " + column + "=x'01'"); err != nil {
					t.Fatal(err)
				}
			case "trigger":
				if _, err := registry.db.Exec("DROP TRIGGER credential_revision_immutable_update"); err != nil {
					t.Fatal(err)
				}
			case "marker":
				if err := os.WriteFile(filepath.Join(root, "state", credentialRegistryMarker), []byte("modified"), 0600); err != nil {
					t.Fatal(err)
				}
			case "metadata":
				if _, err := registry.db.Exec("UPDATE registry_meta SET master_key_digest='corrupted'"); err != nil {
					t.Fatal(err)
				}
			}
			if _, err := registry.VerifyIntegrity(t.Context()); !errors.Is(err, ErrRegistryRecoveryRequired) {
				t.Fatalf("%s corruption passed registry integrity: %v", scenario, err)
			}
		})
	}
}
