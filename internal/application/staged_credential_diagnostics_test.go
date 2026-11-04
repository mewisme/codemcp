package application

import (
	"bytes"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"testing"

	"go.mewis.me/codemcp/internal/config"
	"go.mewis.me/codemcp/internal/configformat"
	"go.mewis.me/codemcp/internal/secretstore"
)

func newStagedDiagnosticRoot(t *testing.T) string {
	t.Helper()
	root := t.TempDir()
	if err := config.SaveAt(root, config.Default()); err != nil {
		t.Fatal(err)
	}
	if err := configformat.MarkRoot(root); err != nil {
		t.Fatal(err)
	}
	return root
}

func TestStagedCredentialDiagnosticsReportHealthyWithoutRevealingValues(t *testing.T) {
	root := newStagedDiagnosticRoot(t)
	absent, err := DiagnoseStagedCredentialRegistry(t.Context(), root)
	if err != nil || absent.Present || absent.RecoveryRequired || !absent.RootManaged {
		t.Fatalf("absent staging was treated as a broken credential authority: %+v err=%v", absent, err)
	}
	if _, err := os.Lstat(filepath.Join(root, "state", "credentials.sqlite")); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("read-only diagnostics initialized SQLite")
	}
	registry, err := secretstore.CreateCredentialRegistry(root)
	if err != nil {
		t.Fatal(err)
	}
	account := secretstore.AccountName(secretstore.DomainOAuth, "private-user@example.invalid")
	const token = "private-diagnostic-credential"
	if _, err := registry.PutCredential(t.Context(), secretstore.DomainOAuth, account, token, 0, "diagnostic-fixture-request-0001"); err != nil {
		t.Fatal(err)
	}
	if err := registry.Close(); err != nil {
		t.Fatal(err)
	}
	healthy, err := DiagnoseStagedCredentialRegistry(t.Context(), root)
	if err != nil || !healthy.Present || !healthy.Healthy || healthy.RecoveryRequired ||
		!healthy.MasterKeyPresent || healthy.Accounts != 1 || healthy.Revisions != 1 || healthy.Active {
		t.Fatalf("initialized SQLite registry not reported healthy: %+v err=%v", healthy, err)
	}
	encoded, err := json.Marshal(healthy)
	if err != nil {
		t.Fatal(err)
	}
	for _, forbidden := range []string{token, account, "private-user", "diagnostic-fixture-request"} {
		if bytes.Contains(encoded, []byte(forbidden)) {
			t.Fatal("diagnostic output exposed protected values")
		}
	}
}

func TestStagedCredentialDiagnosticsExplainRecoveryWithoutMutation(t *testing.T) {
	for _, situation := range []struct {
		name   string
		path   string
		change func(string) error
		reason string
	}{
		{"database-missing", "state/credentials.sqlite", os.Remove, "registry_database_missing"},
		{"marker-missing", "state/credentials.initialized", os.Remove, "registry_marker_missing"},
		{"master-key-missing", "state/secrets/.master.key", os.Remove, "master_key_missing"},
		{"master-key-substituted", "state/secrets/.master.key", func(path string) error {
			return os.WriteFile(path, bytes.Repeat([]byte{0x43}, 32), 0600)
		}, "registry_identity_or_schema_invalid"},
		{"database-corrupt", "state/credentials.sqlite", func(path string) error {
			return os.WriteFile(path, []byte("damaged-database-not-sqlite"), 0600)
		}, "registry_identity_or_schema_invalid"},
	} {
		t.Run(situation.name, func(t *testing.T) {
			root := newStagedDiagnosticRoot(t)
			registry, err := secretstore.CreateCredentialRegistry(root)
			if err != nil {
				t.Fatal(err)
			}
			if err := registry.Close(); err != nil {
				t.Fatal(err)
			}
			target := filepath.Join(root, filepath.FromSlash(situation.path))
			if err := situation.change(target); err != nil {
				t.Fatal(err)
			}
			before, readErr := os.ReadFile(target)
			if readErr != nil && !errors.Is(readErr, os.ErrNotExist) {
				t.Fatal(readErr)
			}
			status, err := DiagnoseStagedCredentialRegistry(t.Context(), root)
			if err != nil || !status.Present || !status.RecoveryRequired || status.Healthy ||
				status.Reason != situation.reason || status.Active {
				t.Fatalf("diagnostic failed to classify recovery: %+v err=%v", status, err)
			}
			after, afterErr := os.ReadFile(target)
			if errors.Is(readErr, os.ErrNotExist) {
				if !errors.Is(afterErr, os.ErrNotExist) {
					t.Fatalf("diagnostics unexpectedly recreated missing artifact: %v", afterErr)
				}
			} else if afterErr != nil || !bytes.Equal(before, after) {
				t.Fatalf("read-only diagnostic altered damaged or missing credential artifact: %v -> %v", readErr, afterErr)
			}
		})
	}
}

func TestStagedCredentialDiagnosticsRejectOrphanedBackendSelection(t *testing.T) {
	root := newStagedDiagnosticRoot(t)
	if err := os.MkdirAll(filepath.Join(root, "state"), 0700); err != nil {
		t.Fatal(err)
	}
	if err := secretstore.PublishSQLiteBackendSelection(root); err != nil {
		t.Fatal(err)
	}
	for _, item := range []struct {
		name   string
		reason string
	}{
		{"activated-registry-missing", "backend_registry_missing"},
		{"invalid-activation-marker", "backend_marker_invalid"},
	} {
		t.Run(item.name, func(t *testing.T) {
			if item.name == "invalid-activation-marker" {
				if err := os.WriteFile(filepath.Join(root, "state", "credentials.backend"), []byte("invalid"), 0600); err != nil {
					t.Fatal(err)
				}
			}
			got, err := DiagnoseStagedCredentialRegistry(t.Context(), root)
			if err != nil || !got.Present || !got.RecoveryRequired || got.Healthy ||
				got.Active || got.Reason != item.reason {
				t.Fatalf("orphaned active backend was classified as absent: %+v err=%v", got, err)
			}
			if _, err := os.Stat(filepath.Join(root, "state", "credentials.sqlite")); !errors.Is(err, os.ErrNotExist) {
				t.Fatalf("read-only diagnostic created missing SQLite database: %v", err)
			}
			if err := secretstore.New(root).Put(secretstore.AccountName(secretstore.DomainAuth, "mcp"), "must-not-create"); !errors.Is(err, secretstore.ErrRegistryRecoveryRequired) {
				t.Fatalf("orphaned backend allowed file credential mutation: %v", err)
			}
		})
	}
}
