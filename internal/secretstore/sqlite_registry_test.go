package secretstore

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"go.mewis.me/codemcp/internal/configformat"
)

func newManagedRegistryRoot(t *testing.T) string {
	t.Helper()
	root := t.TempDir()
	t.Setenv(configformat.EnvConfigDir, root)
	if err := configformat.SetRootPath(root); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = configformat.SetRootPath("") })
	if err := configformat.MarkRoot(root); err != nil {
		t.Fatal(err)
	}
	return root
}

func TestCredentialRegistrySchemaAndWALReopen(t *testing.T) {
	root := newManagedRegistryRoot(t)
	if _, err := OpenCredentialRegistry(root); !errors.Is(err, ErrRegistryRecoveryRequired) {
		t.Fatalf("opening an uninitialized registry did not fail closed: %v", err)
	}
	registry, err := CreateCredentialRegistry(root)
	if err != nil {
		t.Fatal(err)
	}
	var mode string
	if err := registry.db.QueryRow("PRAGMA journal_mode").Scan(&mode); err != nil || mode != "wal" {
		t.Fatalf("registry journal mode=%s err=%v", mode, err)
	}
	for _, table := range []string{"registry_meta", "credential_accounts", "credential_revisions", "credential_receipts", "credential_migration_journal", "credential_migration_batches"} {
		var name string
		if err := registry.db.QueryRow("SELECT name FROM sqlite_master WHERE type='table' AND name=?", table).Scan(&name); err != nil || name != table {
			t.Fatalf("missing registry table %s: %v", table, err)
		}
	}
	if err := registry.Close(); err != nil {
		t.Fatal(err)
	}
	if registry.key != nil {
		t.Fatal("registry held the encryption key after Close")
	}
	reopened, err := OpenCredentialRegistry(root)
	if err != nil {
		t.Fatal(err)
	}
	defer reopened.Close()
	if _, err := reopened.db.Exec("INSERT INTO credential_accounts(scope,account_key,updated_at) VALUES('oauth',x'102030',1)"); err != nil {
		t.Fatal(err)
	}
	if _, err := reopened.db.Exec("INSERT INTO credential_revisions(scope,account_key,revision,nonce,ciphertext,fingerprint,created_at) VALUES('oauth',x'102030',1,x'00',x'00',x'01',1)"); err != nil {
		t.Fatal(err)
	}
	if _, err := reopened.db.Exec("UPDATE credential_revisions SET ciphertext=x'ff'"); err == nil || !strings.Contains(err.Error(), "immutable") {
		t.Fatalf("stored revision unexpectedly mutable: %v", err)
	}
	if _, err := reopened.db.Exec("DELETE FROM credential_revisions"); err == nil || !strings.Contains(err.Error(), "immutable") {
		t.Fatalf("stored revision unexpectedly deletable: %v", err)
	}
}

func TestCredentialRegistryMissingDatabaseNeverReinitialized(t *testing.T) {
	root := newManagedRegistryRoot(t)
	registry, err := CreateCredentialRegistry(root)
	if err != nil {
		t.Fatal(err)
	}
	if err := registry.Close(); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(root, "state", credentialRegistryName)
	if err := os.Remove(path); err != nil {
		t.Fatal(err)
	}
	if _, err := OpenCredentialRegistry(root); !errors.Is(err, ErrRegistryRecoveryRequired) {
		t.Fatalf("missing registry was silently replaced: %v", err)
	}
	if _, err := CreateCredentialRegistry(root); !errors.Is(err, ErrRegistryRecoveryRequired) {
		t.Fatalf("explicit creation replaced a previously initialized registry: %v", err)
	}
	if _, err := os.Lstat(path); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("failed creation recreated database: %v", err)
	}
}

func TestCredentialRegistryRejectsBrokenMarkerAndMasterKey(t *testing.T) {
	for _, failure := range []string{"marker", "key"} {
		t.Run(failure, func(t *testing.T) {
			root := newManagedRegistryRoot(t)
			registry, err := CreateCredentialRegistry(root)
			if err != nil {
				t.Fatal(err)
			}
			if err := registry.Close(); err != nil {
				t.Fatal(err)
			}
			before, err := os.ReadFile(filepath.Join(root, "state", credentialRegistryName))
			if err != nil {
				t.Fatal(err)
			}
			switch failure {
			case "marker":
				err = os.WriteFile(filepath.Join(root, "state", credentialRegistryMarker), []byte("changed"), 0600)
			case "key":
				err = os.Remove(filepath.Join(root, "state", "secrets", masterKeyName))
			}
			if err != nil {
				t.Fatal(err)
			}
			if _, err := OpenCredentialRegistry(root); !errors.Is(err, ErrRegistryRecoveryRequired) {
				t.Fatalf("%s corruption allowed registry open: %v", failure, err)
			}
			if after, err := os.ReadFile(filepath.Join(root, "state", credentialRegistryName)); err != nil || string(after) != string(before) {
				t.Fatalf("registry data was silently replaced: %v", err)
			}
		})
	}
}

func TestCredentialRegistryDoesNotInitializeArbitraryRoot(t *testing.T) {
	root := t.TempDir()
	if _, err := CreateCredentialRegistry(root); !errors.Is(err, ErrRegistryRecoveryRequired) {
		t.Fatalf("unmanaged root created credential registry: %v", err)
	}
	if _, err := os.Stat(filepath.Join(root, "state", credentialRegistryName)); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("unmanaged root acquired registry data: %v", err)
	}
}

func TestCredentialRegistryRejectsMasterKeySubstitution(t *testing.T) {
	root := newManagedRegistryRoot(t)
	registry, err := CreateCredentialRegistry(root)
	if err != nil {
		t.Fatal(err)
	}
	account := Name("existing")
	if _, err := registry.PutCredential(t.Context(), DomainAuth, account, "must-not-be-rekeyed", 0, "original-key-request-0001"); err != nil {
		t.Fatal(err)
	}
	if err := registry.Close(); err != nil {
		t.Fatal(err)
	}
	keyPath := filepath.Join(root, "state", "secrets", masterKeyName)
	changed := make([]byte, masterKeySize)
	for i := range changed {
		changed[i] = 0x5c
	}
	if err := os.WriteFile(keyPath, changed, 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := OpenCredentialRegistry(root); !errors.Is(err, ErrRegistryRecoveryRequired) {
		t.Fatalf("registry silently accepted a replacement key: %v", err)
	}
	if _, err := CreateCredentialRegistry(root); !errors.Is(err, ErrRegistryRecoveryRequired) {
		t.Fatalf("create path silently replaced a registry's key: %v", err)
	}
}

func TestCredentialRegistryPreservesReleasedFileSecrets(t *testing.T) {
	root := newManagedRegistryRoot(t)
	legacyName := AccountName(DomainOAuth, "existing-account")
	legacy := New(root)
	if err := legacy.Put(legacyName, "released-encrypted-secret"); err != nil {
		t.Fatal(err)
	}
	before, err := os.ReadFile(filepath.Join(root, "state", "secrets", masterKeyName))
	if err != nil {
		t.Fatal(err)
	}
	registry, err := CreateCredentialRegistry(root)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := registry.PutCredential(t.Context(), DomainOAuth, legacyName, "new-sqlite-secret", 0, "preserve-legacy-request-0001"); err != nil {
		t.Fatal(err)
	}
	if err := registry.Close(); err != nil {
		t.Fatal(err)
	}
	after, err := os.ReadFile(filepath.Join(root, "state", "secrets", masterKeyName))
	if err != nil || string(before) != string(after) {
		t.Fatalf("registry replaced the released SecretStore master key: %v", err)
	}
	reloaded, err := New(root).Get(legacyName)
	if err != nil || reloaded != "released-encrypted-secret" {
		t.Fatalf("initializing SQLite damaged an existing released credential: %v", err)
	}
}
