package secretstore

import (
	"bytes"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

func TestEncryptedSourceBackupRetainsExactReleasedCiphertext(t *testing.T) {
	root := newManagedRegistryRoot(t)
	account := AccountName(DomainOAuth, "provider", "account")
	token := "released-backup-secret"
	store := New(root)
	if err := store.Put(account, token); err != nil {
		t.Fatal(err)
	}
	var backup SourceCiphertextBackup
	if err := WithExclusiveFileSnapshot(root, func(locked *Store) error {
		var err error
		backup, err = locked.BackupEncryptedSourceFiles([]string{account})
		return err
	}); err != nil {
		t.Fatal(err)
	}
	if len(backup.Files) != 1 || !strings.HasSuffix(backup.Files[0].FileName, ".json") {
		t.Fatalf("source backup missed owned ciphertext: %+v", backup.Files)
	}
	sourceFile := filepath.Join(root, "state", "secrets", backup.Files[0].FileName)
	source, err := os.ReadFile(sourceFile)
	if err != nil {
		t.Fatal(err)
	}
	copied, err := os.ReadFile(filepath.Join(backup.Path, backup.Files[0].FileName))
	if err != nil || !bytes.Equal(source, copied) {
		t.Fatalf("encrypted source was modified during backup: %v", err)
	}
	if bytes.Contains(copied, []byte(token)) {
		t.Fatal("source backup contains plaintext credential")
	}
	manifest, err := os.ReadFile(filepath.Join(backup.Path, "manifest.json"))
	if err != nil {
		t.Fatal(err)
	}
	var decoded map[string]any
	if err := json.Unmarshal(manifest, &decoded); err != nil {
		t.Fatal(err)
	}
	if bytes.Contains(manifest, []byte(account)) || bytes.Contains(manifest, []byte(token)) {
		t.Fatal("backup manifest disclosed account identity or secret")
	}
	if got, err := New(root).Get(account); err != nil || got != token {
		t.Fatalf("backup changed released credential: %v", err)
	}
}

func TestEncryptedSourceBackupRejectsUnsafeParentDirectory(t *testing.T) {
	for _, mode := range []string{"public-permissions", "symlink"} {
		t.Run(mode, func(t *testing.T) {
			if runtime.GOOS == "windows" && mode == "public-permissions" {
				t.Skip("POSIX mode enforcement does not apply to Windows")
			}
			root := newManagedRegistryRoot(t)
			account := AccountName(DomainOAuth, "backup-hardening")
			const value = "released-ciphertext-remains-unchanged"
			if err := New(root).Put(account, value); err != nil {
				t.Fatal(err)
			}
			parent := filepath.Join(root, "state", "credential-backups")
			switch mode {
			case "public-permissions":
				if err := os.MkdirAll(parent, 0700); err != nil {
					t.Fatal(err)
				}
				if err := os.Chmod(parent, 0755); err != nil {
					t.Fatal(err)
				}
			case "symlink":
				target := filepath.Join(root, "state", "redirected-backups")
				if err := os.MkdirAll(target, 0700); err != nil {
					t.Fatal(err)
				}
				if err := os.Symlink(target, parent); err != nil {
					t.Skipf("symlink fixture unavailable: %v", err)
				}
			}
			err := WithExclusiveFileSnapshot(root, func(source *Store) error {
				_, err := source.BackupEncryptedSourceFiles([]string{account})
				return err
			})
			if err == nil {
				t.Fatal("source backup accepted a symlinked or nonprivate destination")
			}
			if got, err := New(root).Get(account); err != nil || got != value {
				t.Fatalf("rejected backup changed released source: %v", err)
			}
		})
	}
}

func TestEncryptedSourceBackupRejectsUnaccountedCiphertext(t *testing.T) {
	root := newManagedRegistryRoot(t)
	unknown := AccountName(DomainOAuth, "not-enumerated")
	if err := New(root).Put(unknown, "must-not-silently-drop"); err != nil {
		t.Fatal(err)
	}
	err := WithExclusiveFileSnapshot(root, func(store *Store) error {
		_, err := store.BackupEncryptedSourceFiles([]string{AccountName(DomainAuth, "expected")})
		return err
	})
	if err == nil || !strings.Contains(err.Error(), "unrecognized stored credential") {
		t.Fatalf("unknown secret was silently omitted: %v", err)
	}
	if _, err := New(root).Get(unknown); err != nil {
		t.Fatalf("failed preflight deleted an unknown secret: %v", err)
	}
	entries, err := os.ReadDir(filepath.Join(root, "state", "credential-backups"))
	if err == nil && len(entries) != 0 {
		t.Fatal("invalid inventory created a misleading source backup")
	}
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		t.Fatal(err)
	}
}

func TestEncryptedSourceBackupManualCrossRootRestoreKeepsOriginalServiceIdentity(t *testing.T) {
	sourceRoot := newManagedRegistryRoot(t)
	account := AccountName(DomainOAuth, "portable", "account")
	expected := "released-token-survives-cross-root-restore"
	if err := New(sourceRoot).Put(account, expected); err != nil {
		t.Fatal(err)
	}
	var backup SourceCiphertextBackup
	if err := WithExclusiveFileSnapshot(sourceRoot, func(store *Store) error {
		var err error
		backup, err = store.BackupEncryptedSourceFiles([]string{account})
		return err
	}); err != nil {
		t.Fatal(err)
	}
	if len(backup.Files) != 1 {
		t.Fatal("backup did not retain released account")
	}
	restoredRoot := t.TempDir()
	if err := os.MkdirAll(filepath.Join(restoredRoot, "state", "secrets"), 0700); err != nil {
		t.Fatal(err)
	}
	for _, file := range [][2]string{
		{
			filepath.Join(sourceRoot, "state", "secrets", ".master.key"),
			filepath.Join(restoredRoot, "state", "secrets", ".master.key"),
		},
		{
			filepath.Join(backup.Path, backup.Files[0].FileName),
			filepath.Join(restoredRoot, "state", "secrets", backup.Files[0].FileName),
		},
	} {
		contents, err := os.ReadFile(file[0])
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(file[1], contents, 0600); err != nil {
			t.Fatal(err)
		}
	}
	recovered, err := NewForIdentity(restoredRoot, sourceRoot).Get(account)
	if err != nil || recovered != expected {
		t.Fatalf("restored released ciphertext could not be read with pinned source identity: %v", err)
	}
	if _, err := New(restoredRoot).Get(account); !errors.Is(err, ErrNotFound) {
		t.Fatalf("backup silently rewrote service identity: %v", err)
	}
	if err := os.Remove(filepath.Join(restoredRoot, "state", "secrets", ".master.key")); err != nil {
		t.Fatal(err)
	}
	if _, err := NewForIdentity(restoredRoot, sourceRoot).Get(account); err == nil {
		t.Fatal("restored ciphertext was readable without its original master key")
	}
}
