package cli

import (
	"bytes"
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/spf13/cobra"

	"go.mewis.me/codemcp/internal/auth"
	"go.mewis.me/codemcp/internal/config"
	"go.mewis.me/codemcp/internal/configformat"
	runtimecontrol "go.mewis.me/codemcp/internal/runtime/control"
	"go.mewis.me/codemcp/internal/secretinventory"
	"go.mewis.me/codemcp/internal/secretstore"
	managed "go.mewis.me/codemcp/internal/service"
)

func sqliteOperatorRoot(t *testing.T) string {
	t.Helper()
	restoreBackend := secretstore.UseFileForTesting()
	t.Cleanup(restoreBackend)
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
	if err := auth.StoreToken(root, "mcp", "released-synthetic-token"); err != nil {
		t.Fatal(err)
	}
	return root
}

func runSQLiteOperatorCommand(root string, drain func(context.Context, string) error, args ...string) (string, error) {
	cmd := &cobra.Command{Use: "cm", PersistentPreRunE: func(cmd *cobra.Command, _ []string) error {
		return configureConfigDir(cmd)
	}}
	addConfigDirFlag(cmd)
	configCmd := &cobra.Command{Use: "config"}
	configCmd.AddCommand(configSQLiteCommandWithDrain(drain))
	cmd.AddCommand(configCmd)
	var output bytes.Buffer
	cmd.SetOut(&output)
	cmd.SetErr(&output)
	cmd.SetArgs(args)
	err := cmd.Execute()
	_ = configformat.SetRootPath("")
	return output.String(), err
}

func TestSQLiteOperatorRequiresExplicitRootDrainAndBackup(t *testing.T) {
	root := sqliteOperatorRoot(t)
	goodDrain := func(_ context.Context, got string) error {
		if got != root {
			t.Fatalf("drain received incorrect credential root: %q", got)
		}
		return nil
	}
	for _, test := range []struct {
		name string
		args []string
		want string
	}{
		{"implicit-root", []string{"config", "sqlite", "stage", "--confirm-root", root, "--confirm-drained"}, "explicit --config-dir"},
		{"missing-root-ack", []string{"--config-dir", root, "config", "sqlite", "stage", "--confirm-drained"}, "--confirm-root"},
		{"wrong-root", []string{"--config-dir", root, "config", "sqlite", "stage", "--confirm-root", t.TempDir(), "--confirm-drained"}, "--confirm-root"},
		{"missing-drain-ack", []string{"--config-dir", root, "config", "sqlite", "stage", "--confirm-root", root}, "--confirm-drained"},
		{"missing-backup-ack", []string{"--config-dir", root, "config", "sqlite", "activate", "--confirm-root", root, "--confirm-drained"}, "--confirm-backup-preserved"},
		{"snapshot-implicit-root", []string{"config", "sqlite", "snapshot", "--confirm-root", root}, "explicit --config-dir"},
		{"snapshot-missing-root-ack", []string{"--config-dir", root, "config", "sqlite", "snapshot"}, "--confirm-root"},
	} {
		t.Run(test.name, func(t *testing.T) {
			_, err := runSQLiteOperatorCommand(root, goodDrain, test.args...)
			if err == nil || !strings.Contains(err.Error(), test.want) {
				t.Fatalf("mutation not refused as expected: %v", err)
			}
		})
	}
	if _, err := os.Stat(filepath.Join(root, "state", "credentials.sqlite")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("refused operator command created a registry: %v", err)
	}
}

func TestSQLiteOperatorStatusAndVerifyDoNotInitializeStaging(t *testing.T) {
	root := sqliteOperatorRoot(t)
	_, err := runSQLiteOperatorCommand(root, nil, "--config-dir", root, "config", "sqlite", "status")
	if err != nil {
		t.Fatalf("read-only status failed: %v", err)
	}
	_, err = runSQLiteOperatorCommand(root, nil, "--config-dir", root, "config", "sqlite", "verify")
	if err == nil {
		t.Fatal("verify accepted a registry that was never activated")
	}
	_, err = runSQLiteOperatorCommand(root, nil, "--config-dir", root, "config", "sqlite", "snapshot", "--confirm-root", root)
	if err == nil {
		t.Fatal("snapshot accepted a registry that was never activated")
	}
	for _, marker := range []string{"credentials.sqlite", "credentials.initialized", "credentials.backend", "credentials.authority"} {
		if _, err := os.Stat(filepath.Join(root, "state", marker)); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("read-only operator commands unexpectedly wrote %s: %v", marker, err)
		}
	}
}

func TestSQLiteOperatorStageAndActivateSyntheticCredentials(t *testing.T) {
	root := sqliteOperatorRoot(t)
	if err := secretstore.WithExclusiveFileSnapshot(root, func(*secretstore.Store) error { return nil }); err != nil {
		t.Fatalf("released file authority unavailable before CLI stage: %v", err)
	}
	var drains int
	drain := func(_ context.Context, got string) error {
		if got != root {
			t.Fatalf("different root in drain: %q", got)
		}
		drains++
		return nil
	}
	_, err := runSQLiteOperatorCommand(root, drain,
		"--config-dir", root, "config", "sqlite", "stage", "--confirm-root", root, "--confirm-drained")
	if err != nil {
		t.Fatal(err)
	}
	ready, err := secretinventory.CheckSQLiteCutoverReadiness(t.Context(), root)
	if err != nil || !ready.Ready || ready.SourceFiles != 1 {
		t.Fatalf("staging did not verify encrypted source: %+v %v", ready, err)
	}
	snapshots, err := filepath.Glob(filepath.Join(root, "state", "credential-backups", "credentials-*.sqlite"))
	if err != nil || len(snapshots) != 1 {
		t.Fatalf("staging did not preserve a verified encrypted SQLite snapshot: %d %v", len(snapshots), err)
	}
	if got, err := secretstore.New(root).Get(auth.MCPTokenSecretName); err != nil || got != "released-synthetic-token" {
		t.Fatalf("staging replaced released authority: %v", err)
	}
	_, err = runSQLiteOperatorCommand(root, drain,
		"--config-dir", root, "config", "sqlite", "activate", "--confirm-root", root, "--confirm-drained", "--confirm-backup-preserved")
	if err != nil {
		t.Fatal(err)
	}
	snapshots, err = filepath.Glob(filepath.Join(root, "state", "credential-backups", "credentials-*.sqlite"))
	if err != nil || len(snapshots) != 3 {
		t.Fatalf("activation did not preserve pre-commit and active encrypted SQLite snapshots: %d %v", len(snapshots), err)
	}
	if drains < 3 {
		t.Fatalf("activation skipped a protected runtime-drain check (%d)", drains)
	}
	_, err = runSQLiteOperatorCommand(root, drain, "--config-dir", root, "config", "sqlite", "verify")
	if err != nil {
		t.Fatal(err)
	}
	if err := secretstore.New(root).Put(auth.MCPTokenSecretName, "sqlite-only-revision"); err != nil {
		t.Fatal(err)
	}
	if got, err := secretstore.New(root).Get(auth.MCPTokenSecretName); err != nil || got != "sqlite-only-revision" {
		t.Fatalf("post-cutover value missing: %q %v", got, err)
	}
	if _, err := runSQLiteOperatorCommand(root, nil, "--config-dir", root, "config", "sqlite", "snapshot", "--confirm-root", root); err != nil {
		t.Fatalf("active SQLite backup failed: %v", err)
	}
	snapshots, err = filepath.Glob(filepath.Join(root, "state", "credential-backups", "credentials-*.sqlite"))
	if err != nil || len(snapshots) != 4 {
		t.Fatalf("SQLite-only credential revision not backed up: %d %v", len(snapshots), err)
	}
	if err := secretstore.VerifyActivatedSQLiteBackend(root); err != nil {
		t.Fatal(err)
	}
}

func TestSQLiteOperatorRejectsFailedDrainWithoutPublishingMarkers(t *testing.T) {
	root := sqliteOperatorRoot(t)
	_, err := runSQLiteOperatorCommand(root, func(context.Context, string) error {
		return errors.New("external writer still running")
	}, "--config-dir", root, "config", "sqlite", "stage", "--confirm-root", root, "--confirm-drained")
	if err == nil || !strings.Contains(err.Error(), "external writer") {
		t.Fatalf("stage did not refuse active writer: %v", err)
	}
	if _, err := os.Stat(filepath.Join(root, "state", "credentials.sqlite")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("failed drain mutated SQLite state: %v", err)
	}
	if _, err := secretinventory.StageEncryptedSQLite(t.Context(), root); err != nil {
		t.Fatal(err)
	}
	_, err = runSQLiteOperatorCommand(root, func(context.Context, string) error {
		return errors.New("external writer still running")
	}, "--config-dir", root, "config", "sqlite", "activate", "--confirm-root", root, "--confirm-drained", "--confirm-backup-preserved")
	if err == nil || !strings.Contains(err.Error(), "external writer") {
		t.Fatalf("activation did not refuse active writer: %v", err)
	}
	for _, marker := range []string{"credentials.backend", "credentials.authority"} {
		if _, err := os.Stat(filepath.Join(root, "state", marker)); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("failed activation published %s: %v", marker, err)
		}
	}
}

func TestSQLiteOperatorRechecksDrainInsideActivationTransaction(t *testing.T) {
	root := sqliteOperatorRoot(t)
	if _, err := secretinventory.StageEncryptedSQLite(t.Context(), root); err != nil {
		t.Fatal(err)
	}
	checks := 0
	_, err := runSQLiteOperatorCommand(root, func(context.Context, string) error {
		checks++
		if checks == 2 {
			return errors.New("new runtime appeared before commit")
		}
		return nil
	}, "--config-dir", root, "config", "sqlite", "activate", "--confirm-root", root, "--confirm-drained", "--confirm-backup-preserved")
	if err == nil || !strings.Contains(err.Error(), "new runtime appeared") || checks != 2 {
		t.Fatalf("activation did not recheck runtime drain inside the transaction: checks=%d err=%v", checks, err)
	}
	for _, marker := range []string{"credentials.backend", "credentials.authority"} {
		if _, err := os.Stat(filepath.Join(root, "state", marker)); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("failed activation published %s: %v", marker, err)
		}
	}
	if got, err := secretstore.New(root).Get(auth.MCPTokenSecretName); err != nil || got != "released-synthetic-token" {
		t.Fatalf("failed activation modified original ciphertext source: %v", err)
	}
}

func TestSQLiteOperatorDrainRejectsRuntimeControlState(t *testing.T) {
	root := sqliteOperatorRoot(t)
	if err := os.WriteFile(runtimecontrol.PathAt(root), []byte("stale or active"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := verifySQLiteRuntimeDrained(t.Context(), root); err == nil || !strings.Contains(err.Error(), "runtime control") {
		t.Fatalf("live or stale control record did not block cutover: %v", err)
	}
}

func TestSQLiteOperatorRejectsRunningUnknownAndFailedServiceInspections(t *testing.T) {
	for _, test := range []struct {
		name    string
		status  managed.Status
		err     error
		blocked bool
	}{
		{"not-installed", managed.Status{}, nil, false},
		{"installed-stopped", managed.Status{Installed: true}, nil, false},
		{"running", managed.Status{Installed: true, Running: true}, nil, true},
		{"stale-pid", managed.Status{Installed: true, PID: 1122}, nil, true},
		{"unknown-state", managed.Status{Installed: true, RuntimeStateUnknown: true}, nil, true},
		{"service-status-error", managed.Status{}, errors.New("cannot query service"), true},
	} {
		t.Run(test.name, func(t *testing.T) {
			err := requireSQLiteManagedRuntimeStopped(managed.ScopeUser, test.status, test.err)
			if (err != nil) != test.blocked {
				t.Fatalf("unexpected managed service drain result: %v", err)
			}
		})
	}
}
