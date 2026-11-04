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
	credentialBackendMarker = "state/credentials.backend"
	credentialSQLiteActive  = "cm-credential-sqlite-active-v1\n"
)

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
	file, err := handle.OpenFile(credentialBackendMarker, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
	if err != nil {
		return err
	}
	if _, err := file.WriteString(credentialSQLiteActive); err != nil {
		_ = file.Close()
		return err
	}
	if err := file.Sync(); err != nil {
		_ = file.Close()
		return err
	}
	if err := file.Close(); err != nil {
		return err
	}
	return syncMasterKeyDirectories(handle, filepath.Dir(credentialBackendMarker))
}

func VerifyActivatedSQLiteBackend(root string) error {
	active, err := SQLiteBackendSelected(root)
	if err != nil {
		return err
	}
	if !active {
		return fmt.Errorf("%w: SQLite backend activation marker is missing", ErrRegistryRecoveryRequired)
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
