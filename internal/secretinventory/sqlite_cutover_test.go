package secretinventory

import (
	"bytes"
	"context"
	"crypto/sha256"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
	"time"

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

func TestSQLiteActivationSwitchesNewStoresAndFencesExistingFileStore(t *testing.T) {
	root := stagedSQLiteCutoverRoot(t)
	stale := secretstore.New(root)
	before, err := filepath.Glob(filepath.Join(root, "state", "secrets", "*.json"))
	if err != nil || len(before) != 2 {
		t.Fatalf("released ciphertext files not found: %v", err)
	}
	original := make(map[string]string)
	for _, path := range before {
		data, err := os.ReadFile(path)
		if err != nil {
			t.Fatal(err)
		}
		original[path] = string(data)
	}
	verifiedDrain := false
	result, err := ActivateEncryptedSQLite(t.Context(), root, func(ctx context.Context) error {
		verifiedDrain = true
		return ctx.Err()
	})
	if err != nil || !result.Ready || !verifiedDrain {
		t.Fatalf("activation failed: %+v %v", result, err)
	}
	for _, path := range before {
		data, err := os.ReadFile(path)
		if err != nil || string(data) != original[path] {
			t.Fatalf("activation changed released encrypted backup source: %v", err)
		}
	}
	for _, operation := range []func() error{
		func() error { _, err := stale.Get(auth.MCPTokenSecretName); return err },
		func() error { return stale.Put(auth.MCPTokenSecretName, "must-not-write-file") },
		func() error { return stale.Clear(auth.MCPTokenSecretName) },
	} {
		if err := operation(); !errors.Is(err, secretstore.ErrRegistryRecoveryRequired) {
			t.Fatalf("preactivation file store ignored cutover fence: %v", err)
		}
	}
	active := secretstore.New(root)
	if got, err := active.Get(auth.MCPTokenSecretName); err != nil || got != "released-mcp-secret" {
		t.Fatalf("new store did not select SQLite: %v", err)
	}
	if _, err := secretstore.NewForIdentity(root, filepath.Join(root, "alternate-identity")).Get(auth.MCPTokenSecretName); !errors.Is(err, secretstore.ErrRegistryRecoveryRequired) {
		t.Fatalf("SQLite routed a distinct released identity into the same encrypted account: %v", err)
	}
	if err := active.Put(auth.MCPTokenSecretName, "sqlite-after-cutover"); err != nil {
		t.Fatal(err)
	}
	if got, err := secretstore.New(root).Get(auth.MCPTokenSecretName); err != nil || got != "sqlite-after-cutover" {
		t.Fatalf("reopened store did not persist SQLite credentials: %v", err)
	}
	for _, path := range before {
		data, err := os.ReadFile(path)
		if err != nil || string(data) != original[path] {
			t.Fatalf("SQLite write changed original ciphertext files: %v", err)
		}
	}
	registry, err := secretstore.OpenCredentialRegistry(root)
	if err != nil {
		t.Fatal(err)
	}
	defer registry.Close()
	if activeBatches, err := registry.ActiveMigrationBatchCount(t.Context()); err != nil || activeBatches == 0 {
		t.Fatalf("activation did not commit durable migration state: %d %v", activeBatches, err)
	}
	if _, err := ActivateEncryptedSQLite(t.Context(), root, func(context.Context) error { return nil }); err == nil {
		t.Fatal("activation unexpectedly repeated against an already active root")
	}
}

func TestSQLiteActivationRequiresTrustedDrainAndMatchingSource(t *testing.T) {
	root := stagedSQLiteCutoverRoot(t)
	for _, drain := range []func(context.Context) error{
		nil,
		func(context.Context) error { return errors.New("runtime still running") },
	} {
		if _, err := ActivateEncryptedSQLite(t.Context(), root, drain); err == nil {
			t.Fatal("activation accepted missing or rejected runtime-drain gate")
		}
		if selected, err := secretstore.SQLiteBackendSelected(root); err != nil || selected {
			t.Fatalf("failed gate left active backend marker: %v", err)
		}
	}
	if err := secretstore.New(root).Put(auth.MCPTokenSecretName, "new-file-credential"); err != nil {
		t.Fatal(err)
	}
	if _, err := ActivateEncryptedSQLite(t.Context(), root, func(context.Context) error { return nil }); err == nil {
		t.Fatal("activation accepted divergent released source")
	}
	if got, err := secretstore.New(root).Get(auth.MCPTokenSecretName); err != nil || got != "new-file-credential" {
		t.Fatalf("failed activation changed file-backed credential: %v", err)
	}
}

func TestSQLiteActivationInterruptedAfterFenceFailsClosed(t *testing.T) {
	root := stagedSQLiteCutoverRoot(t)
	stale := secretstore.New(root)
	if err := secretstore.PublishSQLiteBackendSelection(root); err != nil {
		t.Fatal(err)
	}
	if _, err := secretstore.New(root).Get(auth.MCPTokenSecretName); !errors.Is(err, secretstore.ErrRegistryRecoveryRequired) {
		t.Fatalf("uncommitted backend marker did not fail closed: %v", err)
	}
	if _, err := stale.Get(auth.MCPTokenSecretName); !errors.Is(err, secretstore.ErrRegistryRecoveryRequired) {
		t.Fatalf("already constructed file reader ignored interrupted activation: %v", err)
	}
	if err := stale.Put(auth.MCPTokenSecretName, "not-authorized"); !errors.Is(err, secretstore.ErrRegistryRecoveryRequired) {
		t.Fatalf("stale writer ignored activation fence: %v", err)
	}
	if _, err := StageEncryptedSQLite(t.Context(), root); err == nil {
		t.Fatal("staging resumed automatically behind an incomplete activation fence")
	}
}

func TestSQLiteActivationMarkerRemovalDoesNotRestoreStaleFileBackend(t *testing.T) {
	root := stagedSQLiteCutoverRoot(t)
	if _, err := ActivateEncryptedSQLite(t.Context(), root, func(context.Context) error { return nil }); err != nil {
		t.Fatal(err)
	}
	active := secretstore.New(root)
	if err := os.Remove(filepath.Join(root, "state", "credentials.backend")); err != nil {
		t.Fatal(err)
	}
	if _, err := active.Get(auth.MCPTokenSecretName); !errors.Is(err, secretstore.ErrRegistryRecoveryRequired) {
		t.Fatalf("active store ignored missing backend marker: %v", err)
	}
	if _, err := secretstore.New(root).Get(auth.MCPTokenSecretName); !errors.Is(err, secretstore.ErrRegistryRecoveryRequired) {
		t.Fatalf("new store selected stale file despite active SQLite journal: %v", err)
	}
}

func TestSQLiteActivationSerializesConcurrentReleasedWriter(t *testing.T) {
	root := stagedSQLiteCutoverRoot(t)
	stale := secretstore.New(root)
	gateEntered := make(chan struct{})
	gateContinue := make(chan struct{})
	activationDone := make(chan error, 1)
	go func() {
		_, err := ActivateEncryptedSQLite(t.Context(), root, func(context.Context) error {
			close(gateEntered)
			<-gateContinue
			return nil
		})
		activationDone <- err
	}()
	select {
	case <-gateEntered:
	case <-time.After(5 * time.Second):
		t.Fatal("activation never acquired the credential writer fence")
	}
	writerDone := make(chan error, 1)
	go func() { writerDone <- stale.Put(auth.MCPTokenSecretName, "unapproved-racing-write") }()
	close(gateContinue)
	select {
	case err := <-activationDone:
		if err != nil {
			t.Fatalf("activation rejected known-good staging: %v", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("activation deadlocked with a concurrent writer")
	}
	select {
	case err := <-writerDone:
		if !errors.Is(err, secretstore.ErrRegistryRecoveryRequired) {
			t.Fatalf("racing file write bypassed activation fence: %v", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("concurrent file writer was not released after cutover")
	}
	if got, err := secretstore.New(root).Get(auth.MCPTokenSecretName); err != nil || got != "released-mcp-secret" {
		t.Fatalf("SQLite selected a stale concurrently-written credential: %v", err)
	}
}

func TestSQLiteActivationCannotCommitUnverifiedCredentialRecords(t *testing.T) {
	root := newSQLiteStageRoot(t)
	registry, err := secretstore.CreateCredentialRegistry(root)
	if err != nil {
		t.Fatal(err)
	}
	account := secretstore.AccountName(secretstore.DomainAuth, "unverified")
	if _, err := registry.PutCredential(t.Context(), secretstore.DomainAuth, account,
		"not-imported-from-source", 0, "unverified-staging-record-0001"); err != nil {
		t.Fatal(err)
	}
	manifest := sha256.Sum256([]byte("invented backup"))
	if err := registry.RecordVerifiedMigrationBatch(t.Context(), manifest[:],
		"source-aaaaaaaaaaaaaaaaaaaaaaaa", 0); err != nil {
		t.Fatal(err)
	}
	if err := secretstore.PublishSQLiteBackendSelection(root); err != nil {
		t.Fatal(err)
	}
	if err := registry.ActivateVerifiedMigrationBatches(t.Context()); !errors.Is(err, secretstore.ErrRegistryRecoveryRequired) {
		t.Fatalf("direct activation accepted SQLite credential without matching migration journal: %v", err)
	}
	if err := registry.Close(); err != nil {
		t.Fatal(err)
	}
	if _, err := secretstore.New(root).Get(account); !errors.Is(err, secretstore.ErrRegistryRecoveryRequired) {
		t.Fatalf("failed activation silently restored a credential authority: %v", err)
	}
}

func TestSQLiteInterruptedActivationCanSafelyReturnToFileAuthority(t *testing.T) {
	root := stagedSQLiteCutoverRoot(t)
	stale := secretstore.New(root)
	if err := secretstore.PublishSQLiteBackendSelection(root); err != nil {
		t.Fatal(err)
	}
	for _, gate := range []func(context.Context) error{
		nil,
		func(context.Context) error { return errors.New("runtime not drained") },
	} {
		if err := AbortInterruptedSQLiteActivation(t.Context(), root, gate); err == nil {
			t.Fatal("untrusted activation recovery removed the file-backend fence")
		}
		if selected, err := secretstore.SQLiteBackendSelected(root); err != nil || !selected {
			t.Fatalf("denied recovery changed backend authority: %v", err)
		}
	}
	if err := AbortInterruptedSQLiteActivation(t.Context(), root,
		func(context.Context) error { return nil }); err != nil {
		t.Fatalf("abort of a never-committed activation failed: %v", err)
	}
	if selected, err := secretstore.SQLiteBackendSelected(root); err != nil || selected {
		t.Fatalf("recovery left the pending activation marker: %v", err)
	}
	if _, err := os.Stat(filepath.Join(root, "state", "credentials.authority")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("recovery left a stale authority fence: %v", err)
	}
	if got, err := stale.Get(auth.MCPTokenSecretName); err != nil || got != "released-mcp-secret" {
		t.Fatalf("recovery did not restore the unchanged file authority: %v", err)
	}
	if ready, err := CheckSQLiteCutoverReadiness(t.Context(), root); err != nil || !ready.Ready {
		t.Fatalf("aborted cutover did not preserve its recoverable staged backup: %+v %v", ready, err)
	}
	if _, err := ActivateEncryptedSQLite(t.Context(), root,
		func(context.Context) error { return nil }); err != nil {
		t.Fatalf("recovered staging could not activate later: %v", err)
	}
}

func TestSQLiteActivationRecoveryRefusesCommittedDatabase(t *testing.T) {
	root := stagedSQLiteCutoverRoot(t)
	if _, err := ActivateEncryptedSQLite(t.Context(), root,
		func(context.Context) error { return nil }); err != nil {
		t.Fatal(err)
	}
	active := secretstore.New(root)
	if err := active.Put(auth.MCPTokenSecretName, "new-sqlite-only-value"); err != nil {
		t.Fatal(err)
	}
	if err := AbortInterruptedSQLiteActivation(t.Context(), root,
		func(context.Context) error { return nil }); !errors.Is(err, secretstore.ErrRegistryRecoveryRequired) {
		t.Fatalf("recovery silently reverted a committed SQLite database: %v", err)
	}
	if got, err := secretstore.New(root).Get(auth.MCPTokenSecretName); err != nil || got != "new-sqlite-only-value" {
		t.Fatalf("refused recovery discarded active SQLite changes: %v", err)
	}
}

func TestSQLiteActivationRecoveryRejectsChangedReleasedCiphertext(t *testing.T) {
	root := stagedSQLiteCutoverRoot(t)
	if err := secretstore.PublishSQLiteBackendSelection(root); err != nil {
		t.Fatal(err)
	}
	files, err := filepath.Glob(filepath.Join(root, "state", "secrets", "*.json"))
	if err != nil || len(files) == 0 {
		t.Fatalf("expected encrypted source files: %v", err)
	}
	original, err := os.ReadFile(files[0])
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(files[0], []byte("altered-encrypted-source"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := AbortInterruptedSQLiteActivation(t.Context(), root,
		func(context.Context) error { return nil }); !errors.Is(err, secretstore.ErrRegistryRecoveryRequired) {
		t.Fatalf("recovery accepted a changed released source: %v", err)
	}
	if active, err := secretstore.SQLiteBackendSelected(root); err != nil || !active {
		t.Fatalf("rejected recovery removed pending fence: %v", err)
	}
	if err := os.WriteFile(files[0], original, 0600); err != nil {
		t.Fatal(err)
	}
	if err := AbortInterruptedSQLiteActivation(t.Context(), root,
		func(context.Context) error { return nil }); err != nil {
		t.Fatalf("restored ciphertext could not be recovered: %v", err)
	}
}

func TestSQLiteActivationRecoveryRejectsCorruptEncryptedBackup(t *testing.T) {
	root := stagedSQLiteCutoverRoot(t)
	if err := secretstore.PublishSQLiteBackendSelection(root); err != nil {
		t.Fatal(err)
	}
	backupPaths, err := filepath.Glob(filepath.Join(root, "state", "credential-backups", "source-*", "manifest.json"))
	if err != nil || len(backupPaths) != 1 {
		t.Fatalf("expected one verified migration backup: %v", err)
	}
	if err := os.WriteFile(backupPaths[0], []byte("corrupt-manifest"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := AbortInterruptedSQLiteActivation(t.Context(), root,
		func(context.Context) error { return nil }); !errors.Is(err, secretstore.ErrRegistryRecoveryRequired) {
		t.Fatalf("recovery accepted corrupted encrypted backup: %v", err)
	}
	if active, err := secretstore.SQLiteBackendSelected(root); err != nil || !active {
		t.Fatalf("rejected recovery removed pending fence: %v", err)
	}
}

func TestSQLiteActivatedCredentialSurvivesColdProcessRestart(t *testing.T) {
	root := stagedSQLiteCutoverRoot(t)
	sourcePaths, err := filepath.Glob(filepath.Join(root, "state", "secrets", "*.json"))
	if err != nil || len(sourcePaths) != 2 {
		t.Fatalf("released encrypted source inventory unavailable: %v", err)
	}
	original := make(map[string]string, len(sourcePaths))
	for _, path := range sourcePaths {
		data, err := os.ReadFile(path)
		if err != nil {
			t.Fatal(err)
		}
		original[path] = string(data)
	}
	if _, err := ActivateEncryptedSQLite(t.Context(), root,
		func(context.Context) error { return nil }); err != nil {
		t.Fatal(err)
	}
	for _, stage := range []string{"one", "two"} {
		cmd := exec.CommandContext(t.Context(), os.Args[0], "-test.run=^TestSQLiteColdRestartHelperProcess$")
		cmd.Env = append(os.Environ(),
			"CM_CONFIG_DIR="+root,
			"CODEMCP_SQLITE_COLD_RESTART_HELPER="+stage)
		if output, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("cold restart subprocess failed: %v: %s", err, output)
		}
	}
	got, err := secretstore.New(root).Get(auth.MCPTokenSecretName)
	if err != nil || got != "sqlite-cold-restart-two" {
		t.Fatalf("fresh parent store lost committed child-process credential: %v", err)
	}
	if err := AbortInterruptedSQLiteActivation(t.Context(), root,
		func(context.Context) error { return nil }); !errors.Is(err, secretstore.ErrRegistryRecoveryRequired) {
		t.Fatalf("cold restart permitted rollback after SQLite-only writes: %v", err)
	}
	for _, path := range sourcePaths {
		data, err := os.ReadFile(path)
		if err != nil || string(data) != original[path] {
			t.Fatalf("cold process restart mutated released ciphertext source: %v", err)
		}
	}
	if err := os.Remove(filepath.Join(root, "state", "credentials.backend")); err != nil {
		t.Fatal(err)
	}
	cmd := exec.CommandContext(t.Context(), os.Args[0], "-test.run=^TestSQLiteColdRestartHelperProcess$")
	cmd.Env = append(os.Environ(),
		"CM_CONFIG_DIR="+root,
		"CODEMCP_SQLITE_COLD_RESTART_HELPER=marker-missing")
	if output, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("fresh process did not fail closed after marker removal: %v: %s", err, output)
	}
}

func TestSQLiteColdRestartHelperProcess(t *testing.T) {
	stage := os.Getenv("CODEMCP_SQLITE_COLD_RESTART_HELPER")
	if stage == "" {
		return
	}
	root := os.Getenv("CM_CONFIG_DIR")
	if root == "" {
		t.Fatal("cold restart helper has no isolated root")
	}
	store := secretstore.New(root)
	if stage == "marker-missing" {
		if _, err := store.Get(auth.MCPTokenSecretName); !errors.Is(err, secretstore.ErrRegistryRecoveryRequired) {
			t.Fatalf("restarted store recovered file authority without committed SQLite marker: %v", err)
		}
		return
	}
	expected, next := "released-mcp-secret", "sqlite-cold-restart-one"
	if stage == "two" {
		expected, next = "sqlite-cold-restart-one", "sqlite-cold-restart-two"
	} else if stage != "one" {
		t.Fatal("unknown cold restart stage")
	}
	actual, err := store.Get(auth.MCPTokenSecretName)
	if err != nil || actual != expected {
		t.Fatalf("cold restart could not reopen the latest SQLite revision: %v", err)
	}
	if err := store.Put(auth.MCPTokenSecretName, next); err != nil {
		t.Fatalf("cold restart could not durably commit SQLite revision: %v", err)
	}
}

func TestActivatedSQLiteSnapshotRestoresCommittedCredentialAfterCorruption(t *testing.T) {
	root := stagedSQLiteCutoverRoot(t)
	if _, err := ActivateEncryptedSQLite(t.Context(), root,
		func(context.Context) error { return nil }); err != nil {
		t.Fatal(err)
	}
	const committed = "sqlite-committed-before-backup"
	if err := secretstore.New(root).Put(auth.MCPTokenSecretName, committed); err != nil {
		t.Fatal(err)
	}
	registry, err := secretstore.OpenCredentialRegistry(root)
	if err != nil {
		t.Fatal(err)
	}
	snapshotPath, backupErr := registry.BackupEncryptedSnapshot(t.Context())
	closeErr := registry.Close()
	if backupErr != nil || closeErr != nil {
		t.Fatalf("cannot preserve committed SQLite authority: %v %v", backupErr, closeErr)
	}
	snapshot, err := os.ReadFile(snapshotPath)
	if err != nil {
		t.Fatal(err)
	}
	if bytes.Contains(snapshot, []byte(committed)) || bytes.Contains(snapshot, []byte(auth.MCPTokenSecretName)) {
		t.Fatal("encrypted snapshot exposed credential plaintext or account name")
	}
	databasePath := filepath.Join(root, "state", "credentials.sqlite")
	if err := os.WriteFile(databasePath, []byte("corrupted-active-sqlite"), 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := secretstore.New(root).Get(auth.MCPTokenSecretName); err == nil {
		t.Fatal("corrupt active database silently fell back to file authority")
	}
	if err := os.WriteFile(databasePath, snapshot, 0600); err != nil {
		t.Fatal(err)
	}
	if got, err := secretstore.New(root).Get(auth.MCPTokenSecretName); err != nil || got != committed {
		t.Fatalf("restored encrypted snapshot lost the latest committed credential: %v", err)
	}
	if err := AbortInterruptedSQLiteActivation(t.Context(), root,
		func(context.Context) error { return nil }); !errors.Is(err, secretstore.ErrRegistryRecoveryRequired) {
		t.Fatalf("restored active SQLite authority allowed downgrade to stale file: %v", err)
	}
}

func TestSQLiteAuthorityWitnessPreventsFileFallbackAfterDoubleFailure(t *testing.T) {
	root := stagedSQLiteCutoverRoot(t)
	if _, err := ActivateEncryptedSQLite(t.Context(), root,
		func(context.Context) error { return nil }); err != nil {
		t.Fatal(err)
	}
	if err := secretstore.New(root).Put(auth.MCPTokenSecretName, "newest-sqlite-only"); err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(filepath.Join(root, "state", "credentials.backend")); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "state", "credentials.sqlite"), []byte("corrupted-after-marker-loss"), 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := secretstore.SQLiteBackendSelected(root); !errors.Is(err, secretstore.ErrRegistryRecoveryRequired) {
		t.Fatalf("authority witness was ignored after marker and database loss: %v", err)
	}
	if _, err := secretstore.New(root).Get(auth.MCPTokenSecretName); !errors.Is(err, secretstore.ErrRegistryRecoveryRequired) {
		t.Fatalf("double failure restored stale file authority: %v", err)
	}
}

func TestSQLiteActivationRequiresBothAuthorityMarkers(t *testing.T) {
	root := stagedSQLiteCutoverRoot(t)
	if err := os.WriteFile(filepath.Join(root, "state", "credentials.backend"),
		[]byte("cm-credential-sqlite-active-v1\n"), 0600); err != nil {
		t.Fatal(err)
	}
	registry, err := secretstore.OpenCredentialRegistry(root)
	if err != nil {
		t.Fatal(err)
	}
	activateErr := registry.ActivateVerifiedMigrationBatches(t.Context())
	if err := registry.Close(); err != nil {
		t.Fatal(err)
	}
	if !errors.Is(activateErr, secretstore.ErrRegistryRecoveryRequired) {
		t.Fatalf("SQLite activation accepted missing authority witness: %v", activateErr)
	}
	if err := AbortInterruptedSQLiteActivation(t.Context(), root,
		func(context.Context) error { return nil }); err != nil {
		t.Fatalf("interrupted first-marker publication could not recover: %v", err)
	}
	if got, err := secretstore.New(root).Get(auth.MCPTokenSecretName); err != nil || got != "released-mcp-secret" {
		t.Fatalf("pending marker recovery lost released file credential: %v", err)
	}
}
