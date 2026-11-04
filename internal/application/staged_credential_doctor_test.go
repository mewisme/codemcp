package application

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"go.mewis.me/codemcp/internal/config"
	"go.mewis.me/codemcp/internal/configformat"
	"go.mewis.me/codemcp/internal/doctor"
	"go.mewis.me/codemcp/internal/secretstore"
)

func TestDoctorSecretInventoryReportsStagedSQLiteWithoutActivatingIt(t *testing.T) {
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
	var provider doctor.Provider
	for _, candidate := range defaultDoctorProviders(DoctorDependencies{InspectConfig: config.Inspect}) {
		if candidate.Spec().ID == doctor.ComponentSecretInventory {
			provider = candidate
			break
		}
	}
	if provider == nil {
		t.Fatal("secretstore doctor provider missing")
	}
	inspect := func() doctor.Component {
		t.Helper()
		component, err := provider.Diagnose(context.Background())
		if err != nil {
			t.Fatal(err)
		}
		return component
	}
	before := inspect()
	for _, flag := range before.Flags {
		if strings.HasPrefix(flag.ID, "sqlite_") {
			t.Fatal("doctor changed released credential status merely because no staging registry exists")
		}
	}
	registry, err := secretstore.CreateCredentialRegistry(root)
	if err != nil {
		t.Fatal(err)
	}
	account := secretstore.AccountName(secretstore.DomainOAuth, "very-private-identity")
	const value = "sensitive-doctor-credential"
	if _, err := registry.PutCredential(t.Context(), secretstore.DomainOAuth, account, value, 0, "doctor-staging-mutation-0001"); err != nil {
		t.Fatal(err)
	}
	if err := registry.Close(); err != nil {
		t.Fatal(err)
	}
	healthy := inspect()
	if healthy.State != doctor.StateHealthy {
		t.Fatalf("verified staging registry degraded released doctor: %+v", healthy)
	}
	flag := func(component doctor.Component, id string) bool {
		t.Helper()
		for _, item := range component.Flags {
			if item.ID == id {
				return item.Value
			}
		}
		return false
	}
	if !flag(healthy, "sqlite_healthy") || flag(healthy, "sqlite_active") || flag(healthy, "sqlite_recovery_required") {
		t.Fatalf("staged registry flags incorrectly implied active production credentials: %+v", healthy.Flags)
	}
	encoded, err := json.Marshal(healthy)
	if err != nil {
		t.Fatal(err)
	}
	for _, forbidden := range []string{value, account, "very-private-identity", "doctor-staging-mutation"} {
		if strings.Contains(string(encoded), forbidden) {
			t.Fatal("doctor exposed sensitive staging values or account identity")
		}
	}
	if err := os.Remove(filepath.Join(root, "state", "credentials.sqlite")); err != nil {
		t.Fatal(err)
	}
	recovery := inspect()
	if recovery.State != doctor.StateDegraded || recovery.Severity != doctor.SeverityWarning ||
		!flag(recovery, "sqlite_recovery_required") || flag(recovery, "sqlite_active") ||
		!strings.Contains(recovery.Summary, "registry_database_missing") ||
		len(recovery.Remediations) == 0 {
		t.Fatalf("initialized missing SQLite database was not reported as recovery required: %+v", recovery)
	}
	if _, err := os.Stat(filepath.Join(root, "state", "credentials.sqlite")); !os.IsNotExist(err) {
		t.Fatalf("doctor silently recreated deleted registry: %v", err)
	}
	if err := os.Remove(filepath.Join(root, "state", "credentials.initialized")); err != nil {
		t.Fatal(err)
	}
	if err := secretstore.PublishSQLiteBackendSelection(root); err != nil {
		t.Fatal(err)
	}
	orphanedAuthority := inspect()
	if orphanedAuthority.State != doctor.StateDegraded || orphanedAuthority.Severity != doctor.SeverityWarning ||
		!flag(orphanedAuthority, "sqlite_recovery_required") ||
		!strings.Contains(orphanedAuthority.Summary, "backend_registry_missing") ||
		len(orphanedAuthority.Remediations) == 0 {
		t.Fatalf("doctor failed to report orphaned active backend selection: %+v", orphanedAuthority)
	}
	if _, err := os.Stat(filepath.Join(root, "state", "credentials.sqlite")); !os.IsNotExist(err) {
		t.Fatalf("doctor recreated missing active SQLite database: %v", err)
	}
}
