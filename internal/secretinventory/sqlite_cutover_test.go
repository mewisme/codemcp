package secretinventory

import (
	"errors"
	"os"
	"path/filepath"
	"testing"

	"go.mewis.me/codemcp/internal/auth"
	"go.mewis.me/codemcp/internal/secretstore"
)

func stagedSQLiteCutoverRoot(t *testing.T) string {
	t.Helper()
	root := newSQLiteStageRoot(t)
	if err := auth.StoreToken(root, "mcp", "released-mcp-secret"); err != nil {
		t.Fatal(err)
	}
	telegram := secretstore.AccountName(secretstore.DomainTelegram, "bot-token")
	if err := secretstore.New(root).Put(telegram, "released-telegram-secret"); err != nil {
		t.Fatal(err)
	}
	if _, err := StageEncryptedSQLite(t.Context(), root); err != nil {
		t.Fatal(err)
	}
	return root
}

func TestSQLiteCutoverReadinessVerifiesSourceAndBackupWithoutActivation(t *testing.T) {
	root := stagedSQLiteCutoverRoot(t)
	backupRoot := filepath.Join(root, "state", "credential-backups")
	before, err := os.ReadDir(backupRoot)
	if err != nil {
		t.Fatal(err)
	}
	for repeat := 0; repeat < 2; repeat++ {
		result, err := CheckSQLiteCutoverReadiness(t.Context(), root)
		if err != nil || !result.Ready || result.SourceFiles != 2 || result.VerifiedRecords != 2 {
			t.Fatalf("readiness=%+v err=%v", result, err)
		}
	}
	after, err := os.ReadDir(backupRoot)
	if err != nil || len(after) != len(before) {
		t.Fatalf("preflight created or removed backup directories: %v", err)
	}
	if got, err := secretstore.New(root).Get(auth.MCPTokenSecretName); err != nil || got != "released-mcp-secret" {
		t.Fatalf("preflight activated or modified file SecretStore: %v", err)
	}
}

func TestSQLiteCutoverReadinessRejectsReleasedCiphertextChangeWithSameValue(t *testing.T) {
	root := stagedSQLiteCutoverRoot(t)
	if err := secretstore.New(root).Put(auth.MCPTokenSecretName, "released-mcp-secret"); err != nil {
		t.Fatal(err)
	}
	if _, err := CheckSQLiteCutoverReadiness(t.Context(), root); !errors.Is(err, secretstore.ErrRegistryRecoveryRequired) {
		t.Fatalf("re-encrypted source was not detected: %v", err)
	}
	if got, err := secretstore.New(root).Get(auth.MCPTokenSecretName); err != nil || got != "released-mcp-secret" {
		t.Fatalf("source value lost after failed preflight: %v", err)
	}
}

func TestSQLiteCutoverReadinessRejectsMissingOrCorruptBackup(t *testing.T) {
	root := stagedSQLiteCutoverRoot(t)
	backups, err := os.ReadDir(filepath.Join(root, "state", "credential-backups"))
	if err != nil || len(backups) != 1 {
		t.Fatalf("expected verified encrypted backup: %v", err)
	}
	manifestPath := filepath.Join(root, "state", "credential-backups", backups[0].Name(), "manifest.json")
	if err := os.WriteFile(manifestPath, []byte("tampered"), 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := CheckSQLiteCutoverReadiness(t.Context(), root); !errors.Is(err, secretstore.ErrRegistryRecoveryRequired) {
		t.Fatalf("corrupt backup was not rejected: %v", err)
	}
}

func TestSQLiteCutoverReadinessRejectsUnexpectedSourceAndDivergentSQLite(t *testing.T) {
	t.Run("unexpected released account", func(t *testing.T) {
		root := stagedSQLiteCutoverRoot(t)
		unknown := secretstore.AccountName(secretstore.DomainAuth, "unknown-cutover-account")
		if err := secretstore.New(root).Put(unknown, "unknown-secret"); err != nil {
			t.Fatal(err)
		}
		if _, err := CheckSQLiteCutoverReadiness(t.Context(), root); err == nil {
			t.Fatal("unknown released account was silently ignored")
		}
	})
	t.Run("staged revision changed", func(t *testing.T) {
		root := stagedSQLiteCutoverRoot(t)
		registry, err := secretstore.OpenCredentialRegistry(root)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := registry.PutCredential(t.Context(), secretstore.DomainAuth, auth.MCPTokenSecretName,
			"staged-only-value", 1, "cutover-staged-drift-00001"); err != nil {
			t.Fatal(err)
		}
		if err := registry.Close(); err != nil {
			t.Fatal(err)
		}
		if _, err := CheckSQLiteCutoverReadiness(t.Context(), root); !errors.Is(err, secretstore.ErrRegistryRecoveryRequired) {
			t.Fatalf("divergent SQLite revision not rejected: %v", err)
		}
	})
}

func TestSQLiteCutoverReadinessNeverInitializesAbsentDatabase(t *testing.T) {
	root := newSQLiteStageRoot(t)
	if err := auth.StoreToken(root, "mcp", "released-only"); err != nil {
		t.Fatal(err)
	}
	if _, err := CheckSQLiteCutoverReadiness(t.Context(), root); err == nil {
		t.Fatal("missing staged registry reported ready")
	}
	if _, err := os.Stat(filepath.Join(root, "state", "credentials.sqlite")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("preflight created SQLite state: %v", err)
	}
}

func TestExplicitSQLiteCredentialAdapterKeepsReleasedStoreAuthoritative(t *testing.T) {
	root := stagedSQLiteCutoverRoot(t)
	staged, err := secretstore.NewSQLiteCredentialStore(root)
	if err != nil {
		t.Fatal(err)
	}
	if got, err := staged.Get(auth.MCPTokenSecretName); err != nil || got != "released-mcp-secret" {
		t.Fatalf("SQLite adapter failed to read encrypted staged credential: %v", err)
	}
	telegram := secretstore.AccountName(secretstore.DomainTelegram, "bot-token")
	if err := staged.ApplyMutations([]secretstore.Mutation{
		{Operation: secretstore.MutationSet, Name: auth.MCPTokenSecretName, Value: "sqlite-only-secret"},
		{Operation: secretstore.MutationClear, Name: telegram},
	}); err != nil {
		t.Fatal(err)
	}
	if got, err := staged.Get(auth.MCPTokenSecretName); err != nil || got != "sqlite-only-secret" {
		t.Fatalf("SQLite update did not persist: %v", err)
	}
	if _, err := staged.Get(telegram); !errors.Is(err, secretstore.ErrNotFound) {
		t.Fatalf("SQLite clear did not return a tombstone: %v", err)
	}
	if got, err := secretstore.New(root).Get(auth.MCPTokenSecretName); err != nil || got != "released-mcp-secret" {
		t.Fatalf("explicit SQLite adapter changed active file store: %v", err)
	}
	if got, err := secretstore.New(root).Get(telegram); err != nil || got != "released-telegram-secret" {
		t.Fatalf("explicit SQLite clear modified released credential: %v", err)
	}
	if _, err := CheckSQLiteCutoverReadiness(t.Context(), root); !errors.Is(err, secretstore.ErrRegistryRecoveryRequired) {
		t.Fatalf("preflight accepted post-staging SQLite changes: %v", err)
	}
	reopened, err := secretstore.NewSQLiteCredentialStore(root)
	if err != nil {
		t.Fatal(err)
	}
	if got, err := reopened.Get(auth.MCPTokenSecretName); err != nil || got != "sqlite-only-secret" {
		t.Fatalf("SQLite adapter lost committed revision across reopen: %v", err)
	}
}

func TestExplicitSQLiteCredentialAdapterRollsBackWholeBatch(t *testing.T) {
	root := stagedSQLiteCutoverRoot(t)
	staged, err := secretstore.NewSQLiteCredentialStore(root)
	if err != nil {
		t.Fatal(err)
	}
	newAccount := secretstore.AccountName(secretstore.DomainAuth, "batch-safe")
	err = staged.ApplyMutations([]secretstore.Mutation{
		{Operation: secretstore.MutationSet, Name: newAccount, Value: "must-not-commit"},
		{Operation: secretstore.MutationSet, Name: "not-domain-scoped", Value: "reject"},
	})
	if err == nil {
		t.Fatal("invalid account was accepted as part of a SQLite batch")
	}
	if _, err := staged.Get(newAccount); !errors.Is(err, secretstore.ErrNotFound) {
		t.Fatalf("first write survived a failed SQLite batch: %v", err)
	}
	if ready, err := CheckSQLiteCutoverReadiness(t.Context(), root); err != nil || !ready.Ready {
		t.Fatalf("failed batch changed staged source: %+v, %v", ready, err)
	}
}
