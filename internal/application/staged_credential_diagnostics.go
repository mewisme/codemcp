package application

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"

	"go.mewis.me/codemcp/internal/configformat"
	"go.mewis.me/codemcp/internal/secretstore"
)

type StagedCredentialDiagnostic struct {
	Present          bool   `json:"present"`
	RootManaged      bool   `json:"root_managed"`
	MasterKeyPresent bool   `json:"master_key_present"`
	Healthy          bool   `json:"healthy"`
	RecoveryRequired bool   `json:"recovery_required"`
	Reason           string `json:"reason,omitempty"`
	Accounts         int    `json:"accounts,omitempty"`
	Revisions        int    `json:"revisions,omitempty"`
	VerifiedBatches  int    `json:"verified_batches,omitempty"`
	Active           bool   `json:"active"`
}

// DiagnoseStagedCredentialRegistry is read-only with respect to credential
// values and never initializes, migrates, repairs or activates the SQLite
// registry. Diagnostic reason codes contain no paths, keys or secret values.
func DiagnoseStagedCredentialRegistry(ctx context.Context, root string) (StagedCredentialDiagnostic, error) {
	if ctx == nil || strings.TrimSpace(root) == "" {
		return StagedCredentialDiagnostic{}, errors.New("credential diagnostics requires context and config root")
	}
	if err := ctx.Err(); err != nil {
		return StagedCredentialDiagnostic{}, err
	}
	absolute, err := filepath.Abs(root)
	if err != nil {
		return StagedCredentialDiagnostic{}, err
	}
	root = filepath.Clean(absolute)
	result := StagedCredentialDiagnostic{RootManaged: configformat.IsManagedRoot(root)}
	db, dbErr := os.Lstat(filepath.Join(root, "state", "credentials.sqlite"))
	marker, markerErr := os.Lstat(filepath.Join(root, "state", "credentials.initialized"))
	missingDB := errors.Is(dbErr, os.ErrNotExist)
	missingMarker := errors.Is(markerErr, os.ErrNotExist)
	selected, selectionErr := secretstore.SQLiteBackendSelected(root)
	if selectionErr != nil {
		result.Present = true
		result.RecoveryRequired, result.Reason = true, "backend_marker_invalid"
		return result, nil
	}
	if missingDB && missingMarker {
		if selected {
			result.Present = true
			result.RecoveryRequired, result.Reason = true, "backend_registry_missing"
		}
		return result, nil
	}
	result.Present = true
	recovery := func(reason string) (StagedCredentialDiagnostic, error) {
		result.RecoveryRequired, result.Reason = true, reason
		return result, nil
	}
	if !result.RootManaged {
		return recovery("unmanaged_config_root")
	}
	if dbErr != nil && !missingDB || markerErr != nil && !missingMarker {
		return recovery("registry_path_unreadable")
	}
	if missingDB {
		return recovery("registry_database_missing")
	}
	if missingMarker {
		return recovery("registry_marker_missing")
	}
	if !db.Mode().IsRegular() || !marker.Mode().IsRegular() {
		return recovery("unsafe_registry_file")
	}
	key, keyErr := os.Lstat(filepath.Join(root, "state", "secrets", ".master.key"))
	if errors.Is(keyErr, os.ErrNotExist) {
		return recovery("master_key_missing")
	}
	if keyErr != nil || !key.Mode().IsRegular() {
		return recovery("master_key_unavailable")
	}
	result.MasterKeyPresent = true
	registry, err := secretstore.OpenCredentialRegistry(root)
	if err != nil {
		return recovery("registry_identity_or_schema_invalid")
	}
	defer registry.Close()
	report, err := registry.VerifyIntegrity(ctx)
	if err != nil {
		return recovery("registry_integrity_failed")
	}
	batches, err := registry.VerifiedMigrationBatchCount(ctx)
	if err != nil {
		return recovery("migration_journal_unreadable")
	}
	result.Accounts = report.Accounts
	result.Revisions = report.Revisions
	result.VerifiedBatches = batches
	if selected {
		if err := secretstore.VerifyActivatedSQLiteBackend(root); err != nil {
			return recovery("backend_activation_incomplete")
		}
		result.Active = true
	} else if active, err := registry.ActiveMigrationBatchCount(ctx); err != nil || active != 0 {
		return recovery("backend_activation_marker_missing")
	}
	result.Healthy = true
	return result, nil
}
