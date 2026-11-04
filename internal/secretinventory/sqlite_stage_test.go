package secretinventory

import (
	"bytes"
	"encoding/hex"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"go.mewis.me/codemcp/internal/auth"
	"go.mewis.me/codemcp/internal/config"
	"go.mewis.me/codemcp/internal/configformat"
	"go.mewis.me/codemcp/internal/secretstore"
)

func newSQLiteStageRoot(t *testing.T) string {
	t.Helper()
	root := t.TempDir()
	t.Setenv(configformat.EnvConfigDir, root)
	if err := configformat.SetRootPath(root); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = configformat.SetRootPath("") })
	if err := config.SaveAt(root, config.Default()); err != nil {
		t.Fatal(err)
	}
	if err := configformat.MarkRoot(root); err != nil {
		t.Fatal(err)
	}
	return root
}

func TestSQLiteStagePreservesReleasedStoreAndIdempotentRetry(t *testing.T) {
	root := newSQLiteStageRoot(t)
	mcpToken := "released-mcp-secret-staging-value"
	otherToken := "released-telegram-secret-staging-value"
	if err := auth.StoreToken(root, "mcp", mcpToken); err != nil {
		t.Fatal(err)
	}
	telegram := secretstore.AccountName(secretstore.DomainTelegram, "bot-token")
	if err := secretstore.New(root).Put(telegram, otherToken); err != nil {
		t.Fatal(err)
	}
	beforeKey, err := os.ReadFile(filepath.Join(root, "state", "secrets", ".master.key"))
	if err != nil {
		t.Fatal(err)
	}
	first, err := StageEncryptedSQLite(t.Context(), root)
	if err != nil {
		t.Fatal(err)
	}
	if first.Active || first.SourceFiles != 2 || first.Imported != 2 || first.Verified != 2 {
		t.Fatalf("staging did not import both sources without activation: %+v", first)
	}
	registry, err := secretstore.OpenCredentialRegistry(root)
	if err != nil {
		t.Fatal(err)
	}
	batchCount, err := registry.VerifiedMigrationBatchCount(t.Context())
	if err != nil || batchCount != 1 {
		t.Fatalf("verified migration batch not persisted: count=%d err=%v", batchCount, err)
	}
	for _, candidate := range []struct {
		domain          secretstore.Domain
		account, secret string
	}{
		{secretstore.DomainAuth, auth.MCPTokenSecretName, mcpToken},
		{secretstore.DomainTelegram, telegram, otherToken},
	} {
		value, revision, err := registry.GetCredential(t.Context(), candidate.domain, candidate.account)
		if err != nil || revision != 1 || value != candidate.secret {
			t.Fatalf("staged source roundtrip mismatch for %s: rev=%d err=%v", candidate.domain, revision, err)
		}
		if value, err := secretstore.New(root).Get(candidate.account); err != nil || value != candidate.secret {
			t.Fatalf("released production secret was modified: %v", err)
		}
	}
	if err := registry.Close(); err != nil {
		t.Fatal(err)
	}
	afterKey, err := os.ReadFile(filepath.Join(root, "state", "secrets", ".master.key"))
	if err != nil || !bytes.Equal(afterKey, beforeKey) {
		t.Fatalf("staging regenerated released master key: %v", err)
	}
	again, err := StageEncryptedSQLite(t.Context(), root)
	if err != nil || again.Imported != 0 || again.Verified != first.Verified || again.Active {
		t.Fatalf("staging retry was not idempotent: result=%+v err=%v", again, err)
	}
	for _, dir := range []string{first.BackupPath, again.BackupPath} {
		manifest, err := os.ReadFile(filepath.Join(dir, "manifest.json"))
		if err != nil {
			t.Fatal(err)
		}
		for _, value := range []string{mcpToken, otherToken, auth.MCPTokenSecretName, telegram} {
			if bytes.Contains(manifest, []byte(value)) {
				t.Fatal("migration manifest exposed a credential or account ID")
			}
		}
	}
}

func TestSQLiteStageRejectsUnknownReleasedSecretWithoutDeletingIt(t *testing.T) {
	root := newSQLiteStageRoot(t)
	unknown := secretstore.AccountName(secretstore.DomainAuth, "unrecognized")
	if err := secretstore.New(root).Put(unknown, "unknown-source-value"); err != nil {
		t.Fatal(err)
	}
	_, err := StageEncryptedSQLite(t.Context(), root)
	if err == nil || !strings.Contains(err.Error(), "unrecognized stored credential") {
		t.Fatalf("unknown source was not fenced: %v", err)
	}
	if value, err := secretstore.New(root).Get(unknown); err != nil || value != "unknown-source-value" {
		t.Fatalf("fenced migration modified released source: %v", err)
	}
	if _, err := os.Lstat(filepath.Join(root, "state", "credentials.sqlite")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("failed inventory created incomplete sqlite registry: %v", err)
	}
}

func TestSQLiteStageRejectsChangedReleasedCiphertextOnRetry(t *testing.T) {
	root := newSQLiteStageRoot(t)
	account := auth.MCPTokenSecretName
	if err := secretstore.New(root).Put(account, "first-released-token"); err != nil {
		t.Fatal(err)
	}
	if _, err := StageEncryptedSQLite(t.Context(), root); err != nil {
		t.Fatal(err)
	}
	if err := secretstore.New(root).Put(account, "second-released-token"); err != nil {
		t.Fatal(err)
	}
	_, err := StageEncryptedSQLite(t.Context(), root)
	if !errors.Is(err, secretstore.ErrRegistryRecoveryRequired) {
		t.Fatalf("staged registry silently adopted a modified released source: %v", err)
	}
	if value, err := secretstore.New(root).Get(account); err != nil || value != "second-released-token" {
		t.Fatalf("failed staging overwrote released ciphertext: %q, %v", value, err)
	}
	registry, err := secretstore.OpenCredentialRegistry(root)
	if err != nil {
		t.Fatal(err)
	}
	defer registry.Close()
	if got, revision, err := registry.GetCredential(t.Context(), secretstore.DomainAuth, account); err != nil ||
		got != "first-released-token" || revision != 1 {
		t.Fatalf("failed migration changed previously verified SQLite revision: %d, %v", revision, err)
	}
}

func TestSQLiteStageMissingDatabaseFailsWithoutRecreatingIt(t *testing.T) {
	root := newSQLiteStageRoot(t)
	account := auth.MCPTokenSecretName
	if err := secretstore.New(root).Put(account, "released-and-preserved"); err != nil {
		t.Fatal(err)
	}
	if _, err := StageEncryptedSQLite(t.Context(), root); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(root, "state", "credentials.sqlite")
	if err := os.Remove(path); err != nil {
		t.Fatal(err)
	}
	_, err := StageEncryptedSQLite(t.Context(), root)
	if !errors.Is(err, secretstore.ErrRegistryRecoveryRequired) {
		t.Fatalf("staging silently initialized missing released registry: %v", err)
	}
	if _, err := os.Stat(path); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("missing database was re-created: %v", err)
	}
	if got, err := secretstore.New(root).Get(account); err != nil || got != "released-and-preserved" {
		t.Fatalf("missing SQLite changed authoritative SecretStore: %q, %v", got, err)
	}
}

func TestSQLiteStageRejectsCorruptReleasedEnvelopeBeforeDatabaseCreation(t *testing.T) {
	root := newSQLiteStageRoot(t)
	account := auth.MCPTokenSecretName
	if err := secretstore.New(root).Put(account, "original"); err != nil {
		t.Fatal(err)
	}
	secrets, err := filepath.Glob(filepath.Join(root, "state", "secrets", "*.json"))
	if err != nil || len(secrets) != 1 {
		t.Fatalf("expected one released encrypted envelope: %v, %v", secrets, err)
	}
	if err := os.WriteFile(secrets[0], []byte("corrupted-envelope"), 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := StageEncryptedSQLite(t.Context(), root); err == nil {
		t.Fatal("corrupt encrypted source was accepted for migration")
	}
	if _, err := os.Stat(filepath.Join(root, "state", "credentials.sqlite")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("corrupt released envelope created a target registry: %v", err)
	}
	data, err := os.ReadFile(secrets[0])
	if err != nil || string(data) != "corrupted-envelope" {
		t.Fatalf("migration altered corrupt source rather than reporting it: %v", err)
	}
}

func TestSQLiteStageRequiresOriginalMasterKeyAndRecoversAfterRestoration(t *testing.T) {
	root := newSQLiteStageRoot(t)
	account := auth.MCPTokenSecretName
	if err := secretstore.New(root).Put(account, "credential-before-key-loss"); err != nil {
		t.Fatal(err)
	}
	if _, err := StageEncryptedSQLite(t.Context(), root); err != nil {
		t.Fatal(err)
	}
	keyPath := filepath.Join(root, "state", "secrets", ".master.key")
	originalKey, err := os.ReadFile(keyPath)
	if err != nil {
		t.Fatal(err)
	}
	replacement := bytes.Repeat([]byte{0x59}, len(originalKey))
	if err := os.WriteFile(keyPath, replacement, 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := StageEncryptedSQLite(t.Context(), root); err == nil {
		t.Fatal("migration accepted a substituted master key")
	}
	unchangedKey, err := os.ReadFile(keyPath)
	if err != nil || !bytes.Equal(unchangedKey, replacement) {
		t.Fatalf("rejected key was silently regenerated: %v", err)
	}
	if err := os.WriteFile(keyPath, originalKey, 0600); err != nil {
		t.Fatal(err)
	}
	recovered, err := StageEncryptedSQLite(t.Context(), root)
	if err != nil || recovered.Imported != 0 || recovered.Verified != 1 {
		t.Fatalf("staging did not recover with the original master key: %+v %v", recovered, err)
	}
	if value, err := secretstore.New(root).Get(account); err != nil || value != "credential-before-key-loss" {
		t.Fatalf("restored key no longer opened released secret: %v", err)
	}
}

func TestSQLiteStageRestoresCorruptRegistryFromVerifiedSnapshot(t *testing.T) {
	root := newSQLiteStageRoot(t)
	account := auth.MCPTokenSecretName
	if err := secretstore.New(root).Put(account, "released-during-registry-recovery"); err != nil {
		t.Fatal(err)
	}
	if _, err := StageEncryptedSQLite(t.Context(), root); err != nil {
		t.Fatal(err)
	}
	registry, err := secretstore.OpenCredentialRegistry(root)
	if err != nil {
		t.Fatal(err)
	}
	snapshotPath, err := registry.BackupEncryptedSnapshot(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	if err := registry.Close(); err != nil {
		t.Fatal(err)
	}
	snapshot, err := os.ReadFile(snapshotPath)
	if err != nil {
		t.Fatal(err)
	}
	databasePath := filepath.Join(root, "state", "credentials.sqlite")
	if err := os.WriteFile(databasePath, []byte("not-a-valid-sqlite-database"), 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := StageEncryptedSQLite(t.Context(), root); err == nil {
		t.Fatal("staging accepted a damaged SQLite registry")
	}
	if err := os.WriteFile(databasePath, snapshot, 0600); err != nil {
		t.Fatal(err)
	}
	recovered, err := StageEncryptedSQLite(t.Context(), root)
	if err != nil || recovered.Imported != 0 || recovered.Verified != 1 {
		t.Fatalf("verified encrypted snapshot was not sufficient for recovery: %+v, %v", recovered, err)
	}
	if value, err := secretstore.New(root).Get(account); err != nil || value != "released-during-registry-recovery" {
		t.Fatalf("SQLite restore modified released production credential: %v", err)
	}
}

func TestSQLiteStageResumesPartiallyCompletedImportWithoutDuplicatingRevisions(t *testing.T) {
	root := newSQLiteStageRoot(t)
	mcp := auth.MCPTokenSecretName
	telegram := secretstore.AccountName(secretstore.DomainTelegram, "bot-token")
	if err := secretstore.New(root).Apply([]secretstore.Change{
		{Name: mcp, Value: "oauth-source-1"}, {Name: telegram, Value: "telegram-source-2"},
	}); err != nil {
		t.Fatal(err)
	}
	var backup secretstore.SourceCiphertextBackup
	err := secretstore.WithExclusiveFileSnapshot(root, func(s *secretstore.Store) error {
		items, err := Inventory(root)
		if err != nil {
			return err
		}
		backup, err = s.BackupEncryptedSourceFiles(Names(items))
		return err
	})
	if err != nil || len(backup.Files) != 2 {
		t.Fatalf("could not create source backup: %v", err)
	}
	first := backup.Files[0]
	scope := secretstore.DomainAuth
	if first.Account == telegram {
		scope = secretstore.DomainTelegram
	}
	digest, err := hex.DecodeString(first.SHA256)
	if err != nil {
		t.Fatal(err)
	}
	value, err := secretstore.New(root).Get(first.Account)
	if err != nil {
		t.Fatal(err)
	}
	registry, err := secretstore.CreateCredentialRegistry(root)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := registry.StageLegacyCredential(t.Context(), scope, first.Account, value, digest); err != nil {
		t.Fatal(err)
	}
	if err := registry.Close(); err != nil {
		t.Fatal(err)
	}
	resumed, err := StageEncryptedSQLite(t.Context(), root)
	if err != nil || resumed.SourceFiles != 2 || resumed.Imported != 1 || resumed.Verified != 2 || resumed.Active {
		t.Fatalf("partial import was not completed idempotently: %+v, %v", resumed, err)
	}
	registry, err = secretstore.OpenCredentialRegistry(root)
	if err != nil {
		t.Fatal(err)
	}
	defer registry.Close()
	records, err := registry.VerifiedMigrationBatchCount(t.Context())
	if err != nil || records != 1 {
		t.Fatalf("partial import was not finalized as verified: %d, %v", records, err)
	}
	integrity, err := registry.VerifyIntegrity(t.Context())
	if err != nil || integrity.Accounts != 2 || integrity.Revisions != 2 || integrity.Migrations != 2 {
		t.Fatalf("partial retry duplicated or dropped immutable credential history: %+v %v", integrity, err)
	}
}

func TestSQLiteStageUnwritableBackupDirectoryCannotStartImport(t *testing.T) {
	root := newSQLiteStageRoot(t)
	if err := secretstore.New(root).Put(auth.MCPTokenSecretName, "backed-up-before-import"); err != nil {
		t.Fatal(err)
	}
	backupPath := filepath.Join(root, "state", "credential-backups")
	if err := os.WriteFile(backupPath, []byte("occupied-path"), 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := StageEncryptedSQLite(t.Context(), root); err == nil {
		t.Fatal("migration committed without a writable backup destination")
	}
	if _, err := os.Stat(filepath.Join(root, "state", "credentials.sqlite")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("backup failure partially initialized SQLite: %v", err)
	}
	if value, err := secretstore.New(root).Get(auth.MCPTokenSecretName); err != nil || value != "backed-up-before-import" {
		t.Fatalf("unwritable backup changed released source: %v", err)
	}
}

func TestSQLiteStageRejectsStalePinnedRevisionWithoutChangingSource(t *testing.T) {
	root := newSQLiteStageRoot(t)
	account := auth.MCPTokenSecretName
	if err := secretstore.New(root).Put(account, "original-released-secret"); err != nil {
		t.Fatal(err)
	}
	if _, err := StageEncryptedSQLite(t.Context(), root); err != nil {
		t.Fatal(err)
	}
	registry, err := secretstore.OpenCredentialRegistry(root)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := registry.PinCredentialRevision(t.Context(), secretstore.DomainAuth, account, 1, 1, "stale-selected-migration-0001"); err != nil {
		t.Fatal(err)
	}
	if err := registry.Close(); err != nil {
		t.Fatal(err)
	}
	_, err = StageEncryptedSQLite(t.Context(), root)
	if !errors.Is(err, secretstore.ErrRegistryRecoveryRequired) {
		t.Fatalf("migration reused a stale selected revision: %v", err)
	}
	if value, err := secretstore.New(root).Get(account); err != nil || value != "original-released-secret" {
		t.Fatalf("stale selected revision changed authoritative credential: %v", err)
	}
	registry, err = secretstore.OpenCredentialRegistry(root)
	if err != nil {
		t.Fatal(err)
	}
	defer registry.Close()
	if revision, err := registry.CredentialRevision(t.Context(), secretstore.DomainAuth, account); err != nil || revision != 2 {
		t.Fatalf("migration incorrectly modified manually selected revision state: %d, %v", revision, err)
	}
}

func TestSQLiteStageMissingMasterKeyDoesNotRegenerateIt(t *testing.T) {
	root := newSQLiteStageRoot(t)
	account := auth.MCPTokenSecretName
	if err := secretstore.New(root).Put(account, "must-remain-encrypted"); err != nil {
		t.Fatal(err)
	}
	keyPath := filepath.Join(root, "state", "secrets", ".master.key")
	if err := os.Remove(keyPath); err != nil {
		t.Fatal(err)
	}
	if _, err := StageEncryptedSQLite(t.Context(), root); err == nil {
		t.Fatal("staging regenerated a missing initialized master key")
	}
	if _, err := os.Lstat(keyPath); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("lost master key was silently replaced: %v", err)
	}
	if _, err := os.Lstat(filepath.Join(root, "state", "credentials.sqlite")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("SQLite registry was created despite missing source master key: %v", err)
	}
}
