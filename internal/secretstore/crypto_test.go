package secretstore

import (
	"bytes"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func isolatedCryptoRoot(t *testing.T) string {
	t.Helper()
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	return t.TempDir()
}

func TestMasterKeyDirectorySyncFailurePreventsCiphertextWrite(t *testing.T) {
	root := isolatedCryptoRoot(t)
	store := New(root)
	name := AccountName(DomainOAuth, "first-token")
	keyPath := filepath.Join(root, "state", "secrets", masterKeyName)
	secretPath, err := store.backend.(*fileBackend).path(store.service, name)
	if err != nil {
		t.Fatal(err)
	}
	wantErr := errors.New("injected directory sync failure")
	originalSync := syncMasterKeyDirectory
	t.Cleanup(func() { syncMasterKeyDirectory = originalSync })
	called := 0
	syncMasterKeyDirectory = func(rooted *os.Root, dir string) error {
		called++
		if _, err := readMasterKey(rooted, filepath.Join(dir, masterKeyName)); err != nil {
			t.Fatalf("master key must be linked before sync: %v", err)
		}
		return wantErr
	}
	if err := store.Set(name, "should-not-be-encrypted"); !errors.Is(err, wantErr) {
		t.Fatalf("missing directory sync failure: %v", err)
	}
	if called != 1 {
		t.Fatalf("directory sync called %d times, want 1", called)
	}
	if _, err := os.Stat(secretPath); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("ciphertext was written before directory sync: %v", err)
	}
	keyBefore, err := os.ReadFile(keyPath)
	if err != nil || len(keyBefore) != masterKeySize {
		t.Fatalf("master key was removed after sync failure: size=%d err=%v", len(keyBefore), err)
	}
	assertNoMasterKeyTemps(t, filepath.Dir(keyPath))

	syncMasterKeyDirectory = originalSync
	if err := store.Set(name, "retained-key"); err != nil {
		t.Fatalf("retry with existing key: %v", err)
	}
	keyAfter, err := os.ReadFile(keyPath)
	if err != nil || !bytes.Equal(keyAfter, keyBefore) {
		t.Fatalf("retry replaced a published key: %v", err)
	}
	if got, err := New(root).Get(name); err != nil || got != "retained-key" {
		t.Fatalf("retry read: %q, %v", got, err)
	}
}

func TestMasterKeyDirectorySyncFailurePreservesExistingRecords(t *testing.T) {
	root := isolatedCryptoRoot(t)
	store := New(root)
	name := AccountName(DomainTunnel, "existing")
	if err := store.Set(name, "original"); err != nil {
		t.Fatal(err)
	}
	keyPath := filepath.Join(root, "state", "secrets", masterKeyName)
	secretPath, err := store.backend.(*fileBackend).path(store.service, name)
	if err != nil {
		t.Fatal(err)
	}
	keyBefore, err := os.ReadFile(keyPath)
	if err != nil {
		t.Fatal(err)
	}
	secretBefore, err := os.ReadFile(secretPath)
	if err != nil {
		t.Fatal(err)
	}
	wantErr := errors.New("injected existing directory sync failure")
	originalSync := syncMasterKeyDirectory
	t.Cleanup(func() { syncMasterKeyDirectory = originalSync })
	syncMasterKeyDirectory = func(*os.Root, string) error { return wantErr }
	if err := store.Set(name, "replacement"); !errors.Is(err, wantErr) {
		t.Fatalf("existing master key sync failure not propagated: %v", err)
	}
	if after, err := os.ReadFile(keyPath); err != nil || !bytes.Equal(after, keyBefore) {
		t.Fatalf("existing key changed on failure: %v", err)
	}
	if after, err := os.ReadFile(secretPath); err != nil || !bytes.Equal(after, secretBefore) {
		t.Fatalf("existing ciphertext changed on failure: %v", err)
	}
	if got, err := New(root).Get(name); err != nil || got != "original" {
		t.Fatalf("existing ciphertext could not be read after sync failure: %q, %v", got, err)
	}
}

func TestMasterKeyReadDoesNotCreateOrSyncDirectories(t *testing.T) {
	root := isolatedCryptoRoot(t)
	backend := newFileBackend(root).(*fileBackend)
	if _, err := backend.masterKeyForRead(); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("missing read did not fail without initializing: %v", err)
	}
	dir := filepath.Join(root, "state", "secrets")
	if _, err := os.Stat(dir); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("read initialized secret directory: %v", err)
	}
	key, err := backend.masterKey()
	if err != nil {
		t.Fatal(err)
	}
	wantErr := errors.New("injected directory sync failure")
	originalSync := syncMasterKeyDirectory
	t.Cleanup(func() { syncMasterKeyDirectory = originalSync })
	syncMasterKeyDirectory = func(*os.Root, string) error { return wantErr }
	readKey, err := backend.masterKeyForRead()
	if err != nil || !bytes.Equal(readKey, key) {
		t.Fatalf("read unexpectedly requires directory sync: %v", err)
	}
	if _, err := backend.masterKey(); !errors.Is(err, wantErr) {
		t.Fatalf("write accepted directory sync failure: %v", err)
	}
}

func TestMasterKeyReplacementDuringDirectorySyncFailsClosed(t *testing.T) {
	root := isolatedCryptoRoot(t)
	store := New(root)
	name := AccountName(DomainOAuth, "replacement-race")
	secretPath, err := store.backend.(*fileBackend).path(store.service, name)
	if err != nil {
		t.Fatal(err)
	}
	keyPath := filepath.Join(root, "state", "secrets", masterKeyName)
	originalSync := syncMasterKeyDirectory
	t.Cleanup(func() { syncMasterKeyDirectory = originalSync })
	syncMasterKeyDirectory = func(*os.Root, string) error {
		return os.WriteFile(keyPath, bytes.Repeat([]byte{0x8a}, masterKeySize), 0600)
	}
	if err := store.Set(name, "sensitive"); err == nil || !strings.Contains(err.Error(), "changed during publish") {
		t.Fatalf("master key changed during publish without aborting: %v", err)
	}
	if _, err := os.Stat(secretPath); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("encrypted record written with replaced key: %v", err)
	}
	assertNoMasterKeyTemps(t, filepath.Dir(keyPath))
}

func TestMasterKeyDirectoryReplacedBySymlinkDuringSyncFailsClosed(t *testing.T) {
	if os.PathSeparator == '\\' {
		t.Skip("symlink creation may require Windows Developer Mode or elevation")
	}
	root := isolatedCryptoRoot(t)
	store := New(root)
	name := AccountName(DomainOAuth, "directory-race")
	secretPath, err := store.backend.(*fileBackend).path(store.service, name)
	if err != nil {
		t.Fatal(err)
	}
	dir := filepath.Join(root, "state", "secrets")
	archived := filepath.Join(root, "state", "secrets-moved")
	originalSync := syncMasterKeyDirectory
	t.Cleanup(func() { syncMasterKeyDirectory = originalSync })
	syncMasterKeyDirectory = func(*os.Root, string) error {
		if err := os.Rename(dir, archived); err != nil {
			return err
		}
		return os.Symlink(archived, dir)
	}
	if err := store.Set(name, "sensitive"); err == nil || !strings.Contains(err.Error(), "verify master key directory after publish") {
		t.Fatalf("directory symlink swap not detected: %v", err)
	}
	if _, err := os.Stat(secretPath); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("encrypted record written through swapped directory: %v", err)
	}
	assertNoMasterKeyTemps(t, archived)
}

func TestMasterKeyDirectorySyncRejectsSymlinkedAncestor(t *testing.T) {
	if os.PathSeparator == '\\' {
		t.Skip("symlink creation may require Windows Developer Mode or elevation")
	}
	root := isolatedCryptoRoot(t)
	inside := filepath.Join(root, "redirected", "secrets")
	if err := os.MkdirAll(inside, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink("redirected", filepath.Join(root, "state")); err != nil {
		t.Skipf("symlink unavailable: %v", err)
	}
	store := New(root)
	name := AccountName(DomainOAuth, "ancestor-symlink")
	if err := store.Set(name, "sensitive"); err == nil || !strings.Contains(err.Error(), "master key directory path") {
		t.Fatalf("symlinked ancestor permitted master key publish: %v", err)
	}
	secretPath, err := store.backend.(*fileBackend).path(store.service, name)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(secretPath); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("ciphertext written through symlinked ancestor: %v", err)
	}
}

func TestMasterKeySymlinkReplacementPreservesCiphertext(t *testing.T) {
	if os.PathSeparator == '\\' {
		t.Skip("symlink creation may require Windows Developer Mode or elevation")
	}
	root := isolatedCryptoRoot(t)
	store := New(root)
	name := AccountName(DomainTunnel, "key-symlink")
	if err := store.Set(name, "original"); err != nil {
		t.Fatal(err)
	}
	secretPath, err := store.backend.(*fileBackend).path(store.service, name)
	if err != nil {
		t.Fatal(err)
	}
	before, err := os.ReadFile(secretPath)
	if err != nil {
		t.Fatal(err)
	}
	keyPath := filepath.Join(root, "state", "secrets", masterKeyName)
	backup := filepath.Join(root, "state", "secrets", "saved-master-key")
	if err := os.Rename(keyPath, backup); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(backup, keyPath); err != nil {
		t.Skipf("symlink unavailable: %v", err)
	}
	if err := store.Set(name, "replacement"); err == nil || !strings.Contains(err.Error(), "not a regular file") {
		t.Fatalf("master key symlink accepted for write: %v", err)
	}
	if _, err := New(root).Get(name); err == nil || !strings.Contains(err.Error(), "not a regular file") {
		t.Fatalf("master key symlink accepted for read: %v", err)
	}
	if after, err := os.ReadFile(secretPath); err != nil || !bytes.Equal(after, before) {
		t.Fatalf("ciphertext changed despite master key symlink: %v", err)
	}
}

func TestPublishMasterKeyNeverReplacesExistingKey(t *testing.T) {
	rootPath := isolatedCryptoRoot(t)
	rooted, err := os.OpenRoot(rootPath)
	if err != nil {
		t.Fatal(err)
	}
	defer rooted.Close()
	dir := filepath.Join("state", "secrets")
	if err := rooted.MkdirAll(dir, 0700); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(dir, masterKeyName)
	existing := bytes.Repeat([]byte{0x31}, masterKeySize)
	if err := os.WriteFile(filepath.Join(rootPath, path), existing, 0600); err != nil {
		t.Fatal(err)
	}
	wantErr := errors.New("injected colliding key sync failure")
	originalSync := syncMasterKeyDirectory
	t.Cleanup(func() { syncMasterKeyDirectory = originalSync })
	syncMasterKeyDirectory = func(*os.Root, string) error { return wantErr }
	if key, err := publishMasterKey(rooted, dir, path, bytes.Repeat([]byte{0x52}, masterKeySize)); key != nil || !errors.Is(err, wantErr) {
		t.Fatalf("colliding publish accepted unsynced key: key=%v err=%v", key, err)
	}
	if after, err := os.ReadFile(filepath.Join(rootPath, path)); err != nil || !bytes.Equal(after, existing) {
		t.Fatalf("colliding publish replaced existing key: %v", err)
	}
	assertNoMasterKeyTemps(t, filepath.Join(rootPath, dir))
	syncMasterKeyDirectory = originalSync
	key, err := publishMasterKey(rooted, dir, path, bytes.Repeat([]byte{0x52}, masterKeySize))
	if err != nil || !bytes.Equal(key, existing) {
		t.Fatalf("colliding publish did not reuse existing key: %v", err)
	}
	assertNoMasterKeyTemps(t, filepath.Join(rootPath, dir))
}

func assertNoMasterKeyTemps(t *testing.T, dir string) {
	t.Helper()
	entries, err := os.ReadDir(dir)
	if err != nil {
		t.Fatal(err)
	}
	for _, entry := range entries {
		if strings.HasPrefix(entry.Name(), "."+masterKeyName+".") && strings.HasSuffix(entry.Name(), ".tmp") {
			t.Fatalf("master key staging file leaked: %s", entry.Name())
		}
	}
}

func TestMissingMasterKeyRejectsEncryptedRecordsWithoutModifyingThem(t *testing.T) {
	root := isolatedCryptoRoot(t)
	store := New(root)
	names := []string{AccountName(DomainOAuth, "access-token"), AccountName(DomainTunnel, "runtime-key")}
	paths := make(map[string]string, len(names))
	before := make(map[string][]byte, len(names))
	for _, name := range names {
		if err := store.Set(name, "fixture-value"); err != nil {
			t.Fatal(err)
		}
		path, err := store.backend.(*fileBackend).path(store.service, name)
		if err != nil {
			t.Fatal(err)
		}
		paths[name] = path
		before[name], err = os.ReadFile(path)
		if err != nil {
			t.Fatal(err)
		}
	}
	keyPath := filepath.Join(root, "state", "secrets", masterKeyName)
	if err := os.Remove(keyPath); err != nil {
		t.Fatal(err)
	}
	fresh := New(root)
	if _, err := fresh.Get(names[0]); err == nil || errors.Is(err, ErrNotFound) || !strings.Contains(err.Error(), "master key missing") {
		t.Fatalf("read with missing master key: %v", err)
	}
	for label, attempt := range map[string]func() error{
		"overwrite with fresh backend": func() error { return fresh.Set(names[0], "replacement") },
		"create with fresh backend":    func() error { return fresh.Set(AccountName(DomainOAuth, "new-token"), "new") },
		"write with cached backend":    func() error { return store.Set(names[1], "replacement") },
		"delete with missing key":      func() error { return fresh.Set(names[0], "") },
		"batch delete with missing key": func() error {
			return fresh.Apply([]Change{{Name: names[0]}})
		},
		"batch update": func() error {
			return fresh.Apply([]Change{{Name: names[0], Value: "replacement"}, {Name: names[1], Value: "replacement"}})
		},
	} {
		if err := attempt(); err == nil || !strings.Contains(err.Error(), "master key") {
			t.Fatalf("%s did not fail closed: %v", label, err)
		}
	}
	for _, name := range names {
		after, err := os.ReadFile(paths[name])
		if err != nil || !bytes.Equal(after, before[name]) {
			t.Fatalf("encrypted record %q changed: err=%v", name, err)
		}
	}
	if _, err := os.Stat(keyPath); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("master key was unexpectedly recreated: %v", err)
	}
}

func TestMissingMasterKeyRejectsEncryptedLegacyRecord(t *testing.T) {
	root := isolatedCryptoRoot(t)
	dir := filepath.Join(root, "state", "secrets")
	if err := os.MkdirAll(dir, 0700); err != nil {
		t.Fatal(err)
	}
	legacyPath := filepath.Join(dir, "previous.secret")
	legacy := []byte(" \n" + legacyEncryptedPrefix + "YWJj\n")
	if err := os.WriteFile(legacyPath, legacy, 0600); err != nil {
		t.Fatal(err)
	}
	store := New(root)
	if err := store.Set(AccountName(DomainTunnel, "new"), "new-value"); err == nil || !strings.Contains(err.Error(), "legacy encrypted secret") {
		t.Fatalf("write with legacy encrypted record: %v", err)
	}
	if _, err := store.MigrateLegacyFiles(); err == nil || !strings.Contains(err.Error(), "master key") {
		t.Fatalf("migration with missing master key: %v", err)
	}
	after, err := os.ReadFile(legacyPath)
	if err != nil || !bytes.Equal(after, legacy) {
		t.Fatalf("legacy record changed: err=%v", err)
	}
	if _, err := os.Stat(filepath.Join(dir, masterKeyName)); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("master key was unexpectedly recreated: %v", err)
	}
}

func TestMissingMasterKeyTreatsAnyJSONRecordAsEncrypted(t *testing.T) {
	root := isolatedCryptoRoot(t)
	dir := filepath.Join(root, "state", "secrets")
	if err := os.MkdirAll(dir, 0700); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(dir, "previous.json")
	if err := os.WriteFile(path, []byte("incomplete-envelope"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := New(root).Set(AccountName(DomainAuth, "new"), "value"); err == nil || !strings.Contains(err.Error(), "master key missing") {
		t.Fatalf("write with unparseable encrypted record: %v", err)
	}
	if _, err := os.Stat(filepath.Join(dir, masterKeyName)); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("master key was unexpectedly recreated: %v", err)
	}
}

func TestMissingMasterKeyRejectsUnverifiableLegacyRecord(t *testing.T) {
	if os.PathSeparator == '\\' {
		t.Skip("symlink creation may require Windows Developer Mode or elevation")
	}
	root := isolatedCryptoRoot(t)
	dir := filepath.Join(root, "state", "secrets")
	if err := os.MkdirAll(dir, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(filepath.Join(t.TempDir(), "external-secret"), filepath.Join(dir, "unverifiable.secret")); err != nil {
		t.Skipf("symlink unavailable: %v", err)
	}
	if err := New(root).Set(AccountName(DomainAuth, "new"), "value"); err == nil || !strings.Contains(err.Error(), "cannot verify legacy secret") {
		t.Fatalf("write with unverifiable legacy record: %v", err)
	}
	if _, err := os.Stat(filepath.Join(dir, masterKeyName)); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("master key was unexpectedly recreated: %v", err)
	}
}

func TestMissingMasterKeyKeepsPlaintextLegacyMigrationCompatible(t *testing.T) {
	root := isolatedCryptoRoot(t)
	store := New(root)
	name := AccountName(DomainOAuth, "legacy-plaintext")
	backend := store.backend.(*fileBackend)
	jsonPath, err := backend.path(store.service, name)
	if err != nil {
		t.Fatal(err)
	}
	legacyPath := strings.TrimSuffix(jsonPath, ".json") + ".secret"
	if err := os.MkdirAll(filepath.Dir(legacyPath), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(legacyPath, []byte("legacy-plaintext-value"), 0600); err != nil {
		t.Fatal(err)
	}
	migrated, err := store.MigrateLegacyFiles()
	if err != nil || migrated != 1 {
		t.Fatalf("plaintext migration migrated=%d err=%v", migrated, err)
	}
	if got, err := New(root).Get(name); err != nil || got != "legacy-plaintext-value" {
		t.Fatalf("migrated plaintext value=%q err=%v", got, err)
	}
}

func TestCachedMasterKeyRejectsDisappearanceWithoutEncryptedRecords(t *testing.T) {
	root := isolatedCryptoRoot(t)
	backend := newFileBackend(root).(*fileBackend)
	if _, err := backend.masterKey(); err != nil {
		t.Fatal(err)
	}
	keyPath := filepath.Join(root, "state", "secrets", masterKeyName)
	if err := os.Remove(keyPath); err != nil {
		t.Fatal(err)
	}
	if _, err := backend.masterKey(); err == nil || !strings.Contains(err.Error(), "disappeared") {
		t.Fatalf("cached key used after removal: %v", err)
	}
	if _, err := os.Stat(keyPath); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("master key was unexpectedly recreated: %v", err)
	}
}

func TestCachedMasterKeyRejectsUnannouncedReplacement(t *testing.T) {
	root := isolatedCryptoRoot(t)
	backend := newFileBackend(root).(*fileBackend)
	key, err := backend.masterKey()
	if err != nil {
		t.Fatal(err)
	}
	replacement := bytes.Repeat([]byte{0x5a}, masterKeySize)
	if bytes.Equal(key, replacement) {
		replacement[0] ^= 0xff
	}
	keyPath := filepath.Join(root, "state", "secrets", masterKeyName)
	if err := os.WriteFile(keyPath, replacement, 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := backend.masterKey(); err == nil || !strings.Contains(err.Error(), "changed after initialization") {
		t.Fatalf("cached key accepted replacement: %v", err)
	}
}

func TestCorruptMasterKeyPreservesEncryptedRecords(t *testing.T) {
	for _, keyDamage := range []struct {
		name   string
		change func(*testing.T, string)
	}{
		{"truncated", func(t *testing.T, path string) {
			if err := os.WriteFile(path, []byte("broken"), 0600); err != nil {
				t.Fatal(err)
			}
		}},
		{"replaced-with-valid-length-key", func(t *testing.T, path string) {
			if err := os.WriteFile(path, bytes.Repeat([]byte{0xa6}, masterKeySize), 0600); err != nil {
				t.Fatal(err)
			}
		}},
		{"broad-permissions", func(t *testing.T, path string) {
			if os.PathSeparator == '\\' {
				t.Skip("Windows permission bits are not equivalent")
			}
			if err := os.Chmod(path, 0644); err != nil {
				t.Fatal(err)
			}
		}},
	} {
		t.Run(keyDamage.name, func(t *testing.T) {
			root := isolatedCryptoRoot(t)
			original := New(root)
			name := AccountName(DomainOAuth, "original")
			other := AccountName(DomainTunnel, "other")
			if err := original.Apply([]Change{{Name: name, Value: "important"}, {Name: other, Value: "also-important"}}); err != nil {
				t.Fatal(err)
			}
			backend := original.backend.(*fileBackend)
			paths := make(map[string]string)
			before := make(map[string][]byte)
			for _, account := range []string{name, other} {
				path, err := backend.path(original.service, account)
				if err != nil {
					t.Fatal(err)
				}
				paths[account] = path
				before[account], err = os.ReadFile(path)
				if err != nil {
					t.Fatal(err)
				}
			}
			keyPath := filepath.Join(root, "state", "secrets", masterKeyName)
			keyDamage.change(t, keyPath)
			keyBefore, err := os.ReadFile(keyPath)
			if err != nil {
				t.Fatal(err)
			}
			for label, attempt := range map[string]func() error{
				"direct-delete": func() error {
					return New(root).backend.Delete(original.service, name)
				},
				"store-delete":        func() error { return New(root).Set(name, "") },
				"deletion-only-apply": func() error { return New(root).Apply([]Change{{Name: name}}) },
				"mixed-apply": func() error {
					return New(root).Apply([]Change{{Name: other, Value: "changed"}, {Name: name}})
				},
				"overwrite": func() error { return New(root).Set(name, "changed") },
				"create-new": func() error {
					return New(root).Set(AccountName(DomainOAuth, "new-token"), "new")
				},
			} {
				if err := attempt(); err == nil || errors.Is(err, ErrNotFound) {
					t.Fatalf("%s erased an encrypted secret with unusable master key: %v", label, err)
				}
			}
			for account, path := range paths {
				after, err := os.ReadFile(path)
				if err != nil || !bytes.Equal(after, before[account]) {
					t.Fatalf("encrypted record %q changed: %v", account, err)
				}
			}
			keyAfter, err := os.ReadFile(keyPath)
			if err != nil || !bytes.Equal(keyAfter, keyBefore) {
				t.Fatalf("unusable master key was overwritten: %v", err)
			}
			newPath, err := backend.path(original.service, AccountName(DomainOAuth, "new-token"))
			if err != nil {
				t.Fatal(err)
			}
			if _, err := os.Stat(newPath); !errors.Is(err, os.ErrNotExist) {
				t.Fatalf("unusable master key created a new encrypted record: %v", err)
			}
		})
	}
}

func TestReplacedMasterKeyCannotOrphanLegacyEncryptedSecret(t *testing.T) {
	root := isolatedCryptoRoot(t)
	backend := newFileBackend(root).(*fileBackend)
	legacy := legacyEncryptedTestBlob(t, backend, []byte("must-preserve"))
	dir := filepath.Join(root, "state", "secrets")
	legacyPath := filepath.Join(dir, "legacy.secret")
	if err := os.WriteFile(legacyPath, legacy, 0600); err != nil {
		t.Fatal(err)
	}
	keyPath := filepath.Join(dir, masterKeyName)
	if err := os.WriteFile(keyPath, bytes.Repeat([]byte{0xc3}, masterKeySize), 0600); err != nil {
		t.Fatal(err)
	}
	if err := New(root).Set(AccountName(DomainOAuth, "new"), "value"); err == nil || !strings.Contains(err.Error(), "legacy encrypted secret") {
		t.Fatalf("new record accepted master key incompatible with legacy secret: %v", err)
	}
	if after, err := os.ReadFile(legacyPath); err != nil || !bytes.Equal(after, legacy) {
		t.Fatalf("legacy encrypted record changed: %v", err)
	}
}

func TestUnreadableSecretEnvelopeCannotBeDeletedOrOverwritten(t *testing.T) {
	root := isolatedCryptoRoot(t)
	store := New(root)
	name := AccountName(DomainOAuth, "damaged-record")
	if err := store.Set(name, "important"); err != nil {
		t.Fatal(err)
	}
	backend := store.backend.(*fileBackend)
	path, err := backend.path(store.service, name)
	if err != nil {
		t.Fatal(err)
	}
	corrupted := []byte("{\"version\":1,\"algorithm\":\"AES-256-GCM\",\"key_id\":\"broken\"}")
	if err := os.WriteFile(path, corrupted, 0600); err != nil {
		t.Fatal(err)
	}
	for label, attempt := range map[string]func() error{
		"delete":       func() error { return New(root).Set(name, "") },
		"apply-delete": func() error { return New(root).Apply([]Change{{Name: name}}) },
		"overwrite":    func() error { return New(root).Set(name, "replacement") },
	} {
		if err := attempt(); err == nil || errors.Is(err, ErrNotFound) {
			t.Fatalf("%s discarded damaged envelope: %v", label, err)
		}
		if after, err := os.ReadFile(path); err != nil || !bytes.Equal(after, corrupted) {
			t.Fatalf("%s changed damaged envelope: %v", label, err)
		}
	}
}

func TestFreshSecretStoreInitializationAndMissingDelete(t *testing.T) {
	root := isolatedCryptoRoot(t)
	store := New(root)
	name := AccountName(DomainTunnel, "first")
	if err := store.Set(name, ""); err != nil {
		t.Fatal(err)
	}
	if err := store.Apply([]Change{{Name: name}}); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(root, "state", "secrets", masterKeyName)); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("missing delete created a master key: %v", err)
	}
	if err := store.Set(name, "created"); err != nil {
		t.Fatal(err)
	}
	if value, err := New(root).Get(name); err != nil || value != "created" {
		t.Fatalf("fresh initialization roundtrip: value=%q err=%v", value, err)
	}
	if err := New(root).Apply([]Change{{Name: name}}); err != nil {
		t.Fatal(err)
	}
	if _, err := New(root).Get(name); !errors.Is(err, ErrNotFound) {
		t.Fatalf("valid deletion did not remove encrypted secret: %v", err)
	}
}
