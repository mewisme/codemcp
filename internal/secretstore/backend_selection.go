package secretstore

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"

	"go.mewis.me/codemcp/internal/configformat"
)

const (
	credentialBackendMarker   = "state/credentials.backend"
	credentialAuthorityMarker = "state/credentials.authority"
	credentialSQLiteActive    = "cm-credential-sqlite-active-v1\n"
	credentialSQLiteAuthority = "cm-credential-sqlite-fence-v1\n"
)

func readSQLiteAuthorityMarker(root *os.Root) (bool, error) {
	data, err := readRootedSecretFile(root, credentialAuthorityMarker, 128)
	if errors.Is(err, os.ErrNotExist) {
		return false, nil
	}
	if err != nil || string(data) != credentialSQLiteAuthority {
		return false, fmt.Errorf("%w: invalid credential authority marker", ErrRegistryRecoveryRequired)
	}
	return true, nil
}

func SQLiteBackendSelected(root string) (bool, error) {
	if strings.TrimSpace(root) == "" {
		return false, ErrUnavailable
	}
	handle, selected, err := configformat.OpenSelectedRoot(root)
	if !selected {
		handle, err = os.OpenRoot(root)
	}
	if errors.Is(err, os.ErrNotExist) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	defer handle.Close()
	data, err := readRootedSecretFile(handle, credentialBackendMarker, 128)
	if errors.Is(err, os.ErrNotExist) {
		fenced, err := readSQLiteAuthorityMarker(handle)
		if err != nil {
			return false, err
		}
		if fenced {
			return false, fmt.Errorf("%w: credential backend selection marker missing behind committed authority fence", ErrRegistryRecoveryRequired)
		}
		return false, nil
	}
	if err != nil {
		return false, fmt.Errorf("%w: invalid credential backend marker: %v", ErrRegistryRecoveryRequired, err)
	}
	if string(data) != credentialSQLiteActive {
		return false, fmt.Errorf("%w: unsupported credential backend marker", ErrRegistryRecoveryRequired)
	}
	return true, nil
}

func requireFileCredentialBackend(root string) error {
	active, err := SQLiteBackendSelected(root)
	if err != nil {
		return err
	}
	if active {
		return fmt.Errorf("%w: file SecretStore is no longer authoritative", ErrRegistryRecoveryRequired)
	}
	active, err = activeSQLiteWithoutMarker(root)
	if err != nil {
		return err
	}
	if active {
		return fmt.Errorf("%w: SQLite activation exists without backend marker", ErrRegistryRecoveryRequired)
	}
	return nil
}

func activeSQLiteWithoutMarker(root string) (bool, error) {
	if _, err := os.Lstat(filepath.Join(root, "state", credentialRegistryName)); errors.Is(err, os.ErrNotExist) {
		return false, nil
	} else if err != nil {
		return false, err
	}
	registry, err := OpenCredentialRegistry(root)
	if err != nil {
		// A failed optional staged registry cannot replace the released
		// file authority without the durable activation marker.
		return false, nil
	}
	defer registry.Close()
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	count, err := registry.ActiveMigrationBatchCount(ctx)
	return count > 0, err
}

// PublishSQLiteBackendSelection must be called under both the configuration
// transaction lock and the released SecretStore writer lock, after the
// complete source and backup have been verified. A marker published before
// SQLite activation intentionally fences file clients after a crash.
func PublishSQLiteBackendSelection(root string) error {
	if !configformat.IsManagedRoot(root) {
		return ErrRegistryRecoveryRequired
	}
	handle, selected, err := configformat.OpenSelectedRoot(root)
	if !selected {
		handle, err = os.OpenRoot(root)
	}
	if err != nil {
		return err
	}
	defer handle.Close()
	if _, err := handle.Lstat(credentialBackendMarker); !errors.Is(err, os.ErrNotExist) {
		return fmt.Errorf("%w: credential backend marker already exists or is inaccessible", ErrRegistryRecoveryRequired)
	}
	if _, err := handle.Lstat(credentialAuthorityMarker); !errors.Is(err, os.ErrNotExist) {
		return fmt.Errorf("%w: credential authority fence already exists or is inaccessible", ErrRegistryRecoveryRequired)
	}
	if err := writeCredentialBackendMarker(handle, credentialBackendMarker, credentialSQLiteActive); err != nil {
		return err
	}
	if err := writeCredentialBackendMarker(handle, credentialAuthorityMarker, credentialSQLiteAuthority); err != nil {
		return err
	}
	return syncMasterKeyDirectories(handle, filepath.Dir(credentialBackendMarker))
}

func writeCredentialBackendMarker(handle *os.Root, name, value string) error {
	file, err := handle.OpenFile(name, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
	if err != nil {
		return err
	}
	if _, err := file.WriteString(value); err != nil {
		_ = file.Close()
		return err
	}
	if err := file.Sync(); err != nil {
		_ = file.Close()
		return err
	}
	return file.Close()
}

func requireSQLiteAuthorityFence(root string) error {
	handle, err := os.OpenRoot(root)
	if err != nil {
		return err
	}
	defer handle.Close()
	fenced, err := readSQLiteAuthorityMarker(handle)
	if err != nil {
		return err
	}
	if !fenced {
		return fmt.Errorf("%w: SQLite authority fence is missing", ErrRegistryRecoveryRequired)
	}
	return nil
}

func VerifyActivatedSQLiteBackend(root string) error {
	active, err := SQLiteBackendSelected(root)
	if err != nil {
		return err
	}
	if !active {
		return fmt.Errorf("%w: SQLite backend activation marker is missing", ErrRegistryRecoveryRequired)
	}
	if err := requireSQLiteAuthorityFence(root); err != nil {
		return err
	}
	registry, err := OpenCredentialRegistry(root)
	if err != nil {
		return err
	}
	defer registry.Close()
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	if _, err := registry.VerifyIntegrity(ctx); err != nil {
		return err
	}
	count, err := registry.ActiveMigrationBatchCount(ctx)
	if err != nil {
		return err
	}
	if count == 0 {
		return fmt.Errorf("%w: SQLite backend activation is incomplete", ErrRegistryRecoveryRequired)
	}
	return nil
}

// AbortPendingSQLiteBackendSelection removes an uncommitted activation fence.
// The caller must hold the config transaction and file writer locks, and
// independently verify that no incompatible runtime is still running.
// An active SQLite migration can never be reverted by this method.
func AbortPendingSQLiteBackendSelection(ctx context.Context, root string) error {
	if ctx == nil {
		return ErrRegistryRecoveryRequired
	}
	selected, err := SQLiteBackendSelected(root)
	if err != nil || !selected {
		return fmt.Errorf("%w: pending SQLite activation marker is unavailable: %v", ErrRegistryRecoveryRequired, err)
	}
	registry, err := OpenCredentialRegistry(root)
	if err != nil {
		return err
	}
	defer registry.Close()
	if _, err := registry.VerifyIntegrity(ctx); err != nil {
		return err
	}
	active, err := registry.ActiveMigrationBatchCount(ctx)
	if err != nil {
		return err
	}
	verified, err := registry.VerifiedMigrationBatchCount(ctx)
	if err != nil {
		return err
	}
	var committed int
	if err := registry.db.QueryRowContext(ctx,
		"SELECT COUNT(*) FROM credential_migration_journal WHERE status='committed'").Scan(&committed); err != nil {
		return err
	}
	if active != 0 || verified == 0 || committed != 0 {
		return fmt.Errorf("%w: SQLite migration has committed or cannot be verified as pending", ErrRegistryRecoveryRequired)
	}
	if err := registry.VerifyReleasedSourceForRecovery(ctx); err != nil {
		return fmt.Errorf("%w: released ciphertext no longer matches verified backup: %v", ErrRegistryRecoveryRequired, err)
	}
	handle, pinned, err := configformat.OpenSelectedRoot(root)
	if !pinned {
		handle, err = os.OpenRoot(root)
	}
	if err != nil {
		return err
	}
	defer handle.Close()
	marker, err := readRootedSecretFile(handle, credentialBackendMarker, 128)
	if err != nil || string(marker) != credentialSQLiteActive {
		return ErrRegistryRecoveryRequired
	}
	fenced, err := readSQLiteAuthorityMarker(handle)
	if err != nil {
		return err
	}
	if fenced {
		if err := handle.Remove(credentialAuthorityMarker); err != nil {
			return err
		}
	}
	if err := handle.Remove(credentialBackendMarker); err != nil {
		return err
	}
	return syncMasterKeyDirectories(handle, filepath.Dir(credentialBackendMarker))
}
