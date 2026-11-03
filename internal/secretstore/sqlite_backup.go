package secretstore

import (
	"context"
	"crypto/rand"
	"database/sql"
	"encoding/hex"
	"fmt"
	"os"
	"path/filepath"
	"runtime"

	"go.mewis.me/codemcp/internal/configformat"
)

const credentialBackupDirectory = "state/credential-backups"

// BackupEncryptedSnapshot creates a consistent SQLite snapshot inside the
// managed configuration root. It never copies or regenerates the master key;
// restoring the snapshot requires the matching protected key and root marker.
func (r *CredentialRegistry) BackupEncryptedSnapshot(ctx context.Context) (string, error) {
	if ctx == nil || r == nil || r.db == nil {
		return "", ErrUnavailable
	}
	if _, err := r.VerifyIntegrity(ctx); err != nil {
		return "", err
	}
	root, selected, err := configformat.OpenSelectedRoot(r.root)
	if !selected {
		root, err = os.OpenRoot(r.root)
	}
	if err != nil {
		return "", err
	}
	defer root.Close()
	if err := root.MkdirAll(credentialBackupDirectory, 0700); err != nil {
		return "", err
	}
	info, err := root.Lstat(credentialBackupDirectory)
	if err != nil || !info.IsDir() || info.Mode()&os.ModeSymlink != 0 ||
		(runtime.GOOS != "windows" && info.Mode().Perm()&0077 != 0) {
		return "", fmt.Errorf("%w: credential backup directory is unsafe: %v", ErrRegistryRecoveryRequired, err)
	}
	var random [12]byte
	if _, err := rand.Read(random[:]); err != nil {
		return "", err
	}
	name := "credentials-" + hex.EncodeToString(random[:]) + ".sqlite"
	relative := filepath.Join(credentialBackupDirectory, name)
	file, err := root.OpenFile(relative, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
	if err != nil {
		return "", err
	}
	if err := file.Sync(); err != nil {
		_ = file.Close()
		return "", err
	}
	if err := file.Close(); err != nil {
		return "", err
	}
	path := filepath.Join(r.root, relative)
	if _, err := r.db.ExecContext(ctx, "VACUUM INTO ?", path); err != nil {
		return "", fmt.Errorf("create consistent encrypted credential snapshot: %w", err)
	}
	snapshot, err := root.OpenFile(relative, os.O_RDWR, 0)
	if err != nil {
		return "", err
	}
	if err := snapshot.Chmod(0600); err != nil {
		_ = snapshot.Close()
		return "", err
	}
	if err := snapshot.Sync(); err != nil {
		_ = snapshot.Close()
		return "", err
	}
	if err := snapshot.Close(); err != nil {
		return "", err
	}
	if err := syncMasterKeyDirectories(root, credentialBackupDirectory); err != nil {
		return "", fmt.Errorf("durably publish credential backup: %w", err)
	}
	backup, err := sql.Open("sqlite", registrySQLiteURI(path, true))
	if err != nil {
		return "", err
	}
	defer backup.Close()
	backup.SetMaxOpenConns(1)
	if _, err := r.verifyRegistryRows(ctx, backup); err != nil {
		return "", fmt.Errorf("%w: encrypted backup integrity check failed: %v", ErrRegistryRecoveryRequired, err)
	}
	var version int
	var keyDigest string
	if err := backup.QueryRowContext(ctx,
		"SELECT schema_version,master_key_digest FROM registry_meta WHERE singleton=1").Scan(&version, &keyDigest); err != nil {
		return "", err
	}
	if version != credentialRegistryVersion {
		return "", fmt.Errorf("%w: backup schema version mismatch", ErrRegistryRecoveryRequired)
	}
	var activeDigest string
	if err := r.db.QueryRowContext(ctx, "SELECT master_key_digest FROM registry_meta WHERE singleton=1").Scan(&activeDigest); err != nil {
		return "", err
	}
	if keyDigest != activeDigest {
		return "", fmt.Errorf("%w: backup key identity differs from active registry", ErrRegistryRecoveryRequired)
	}
	if !configformat.IsManagedRoot(r.root) {
		return "", fmt.Errorf("%w: configuration root changed during backup", ErrRegistryRecoveryRequired)
	}
	return path, nil
}
