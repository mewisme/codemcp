package secretstore

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"errors"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"time"

	"go.mewis.me/codemcp/internal/configformat"

	_ "modernc.org/sqlite"
)

const (
	credentialRegistryName    = "credentials.sqlite"
	credentialRegistryMarker  = "credentials.initialized"
	credentialRegistryVersion = 1
)

var ErrRegistryRecoveryRequired = errors.New("credential registry requires explicit recovery")

type CredentialRegistry struct {
	db   *sql.DB
	root string
	key  []byte
}

// OpenCredentialRegistry opens an existing vault without creating new state.
// CreateCredentialRegistry explicitly initializes a vault in an already
// managed configuration root. Neither API migrates or deletes legacy secrets.
func OpenCredentialRegistry(root string) (*CredentialRegistry, error) {
	return openCredentialRegistry(root, false)
}

func CreateCredentialRegistry(root string) (*CredentialRegistry, error) {
	return openCredentialRegistry(root, true)
}

func openCredentialRegistry(root string, create bool) (*CredentialRegistry, error) {
	if strings.TrimSpace(root) == "" {
		return nil, errors.New("credential registry root is required")
	}
	absolute, err := filepath.Abs(root)
	if err != nil {
		return nil, err
	}
	root = filepath.Clean(absolute)
	if !configformat.IsManagedRoot(root) {
		return nil, fmt.Errorf("%w: configuration root is not initialized", ErrRegistryRecoveryRequired)
	}
	opened, selected, err := configformat.OpenSelectedRoot(root)
	if !selected {
		info, statErr := os.Lstat(root)
		if statErr != nil || !info.IsDir() || info.Mode()&os.ModeSymlink != 0 {
			return nil, fmt.Errorf("%w: configuration root is not a physical directory: %v", ErrRegistryRecoveryRequired, statErr)
		}
		opened, err = os.OpenRoot(root)
	}
	if err != nil {
		return nil, err
	}
	defer opened.Close()

	if create {
		if err := opened.MkdirAll("state", 0700); err != nil {
			return nil, err
		}
	}
	stateInfo, err := opened.Lstat("state")
	if err != nil {
		return nil, fmt.Errorf("%w: credential state directory is unavailable: %v", ErrRegistryRecoveryRequired, err)
	}
	if !stateInfo.IsDir() || stateInfo.Mode()&os.ModeSymlink != 0 ||
		(runtime.GOOS != "windows" && stateInfo.Mode().Perm()&0077 != 0) {
		return nil, fmt.Errorf("%w: credential state directory is unsafe", ErrRegistryRecoveryRequired)
	}

	markerRelative := filepath.Join("state", credentialRegistryMarker)
	markerInfo, markerErr := opened.Lstat(markerRelative)
	markerPresent := markerErr == nil
	if markerPresent && (!markerInfo.Mode().IsRegular() ||
		(runtime.GOOS != "windows" && markerInfo.Mode().Perm()&0077 != 0)) {
		return nil, fmt.Errorf("%w: credential registry marker is unsafe", ErrRegistryRecoveryRequired)
	}
	if markerErr != nil && !errors.Is(markerErr, os.ErrNotExist) {
		return nil, markerErr
	}
	relative := filepath.Join("state", credentialRegistryName)
	_, err = opened.Lstat(relative)
	newFile := false
	switch {
	case errors.Is(err, os.ErrNotExist) && create:
		if markerPresent {
			return nil, fmt.Errorf("%w: initialized credential registry disappeared", ErrRegistryRecoveryRequired)
		}
		file, openErr := opened.OpenFile(relative, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
		if openErr != nil {
			return nil, openErr
		}
		if syncErr := file.Sync(); syncErr != nil {
			_ = file.Close()
			return nil, syncErr
		}
		if err := file.Close(); err != nil {
			return nil, err
		}
		newFile = true
	case err != nil:
		return nil, fmt.Errorf("%w: credential database missing or inaccessible: %v", ErrRegistryRecoveryRequired, err)
	}
	if !newFile && !markerPresent {
		return nil, fmt.Errorf("%w: credential registry marker is missing", ErrRegistryRecoveryRequired)
	}

	info, err := opened.Lstat(relative)
	if err != nil || !info.Mode().IsRegular() ||
		(runtime.GOOS != "windows" && info.Mode().Perm()&0077 != 0) {
		return nil, fmt.Errorf("%w: credential database is not a private regular file: %v", ErrRegistryRecoveryRequired, err)
	}
	for _, suffix := range []string{"-wal", "-shm", "-journal"} {
		sidecar, sidecarErr := opened.Lstat(relative + suffix)
		if errors.Is(sidecarErr, os.ErrNotExist) {
			continue
		}
		if sidecarErr != nil || !sidecar.Mode().IsRegular() ||
			(runtime.GOOS != "windows" && sidecar.Mode().Perm()&0077 != 0) {
			return nil, fmt.Errorf("%w: credential SQLite sidecar is not a private regular file: %v", ErrRegistryRecoveryRequired, sidecarErr)
		}
	}
	backend := newFileBackend(root).(*fileBackend)
	var master []byte
	if newFile {
		master, err = backend.masterKey()
	} else {
		master, err = backend.masterKeyForRead()
	}
	if err != nil {
		return nil, fmt.Errorf("%w: master key unavailable or inconsistent: %v", ErrRegistryRecoveryRequired, err)
	}

	db, err := sql.Open("sqlite", registrySQLiteURI(filepath.Join(root, relative), false))
	if err != nil {
		return nil, err
	}
	db.SetMaxOpenConns(1)
	db.SetMaxIdleConns(1)
	registry := &CredentialRegistry{db: db, root: root, key: append([]byte(nil), master...)}
	success := false
	defer func() {
		if !success {
			_ = registry.Close()
		}
	}()
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	if err := configureRegistry(ctx, db); err != nil {
		return nil, err
	}
	digest := sha256.Sum256(master)
	if newFile {
		if err := createRegistrySchema(ctx, db, hex.EncodeToString(digest[:])); err != nil {
			return nil, err
		}
	}
	var version int
	var storedDigest string
	if err := db.QueryRowContext(ctx, "SELECT schema_version, master_key_digest FROM registry_meta WHERE singleton = 1").Scan(&version, &storedDigest); err != nil {
		return nil, fmt.Errorf("%w: missing or corrupt credential registry metadata: %v", ErrRegistryRecoveryRequired, err)
	}
	if version != credentialRegistryVersion || storedDigest != hex.EncodeToString(digest[:]) {
		return nil, fmt.Errorf("%w: unsupported schema or mismatched pinned master key", ErrRegistryRecoveryRequired)
	}
	markerText := fmt.Sprintf("cm-credential-registry-v%d:%s\n", credentialRegistryVersion, storedDigest)
	if newFile {
		file, err := opened.OpenFile(markerRelative, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
		if err != nil {
			return nil, fmt.Errorf("%w: publish registry marker: %v", ErrRegistryRecoveryRequired, err)
		}
		if _, err := file.Write([]byte(markerText)); err != nil {
			_ = file.Close()
			return nil, err
		}
		if err := file.Sync(); err != nil {
			_ = file.Close()
			return nil, err
		}
		if err := file.Close(); err != nil {
			return nil, err
		}
		if err := syncMasterKeyDirectories(opened, "state"); err != nil {
			return nil, fmt.Errorf("%w: sync registry marker directory: %v", ErrRegistryRecoveryRequired, err)
		}
	}
	confirmedMarker, err := readRootedRegularFile(opened, markerRelative)
	if err != nil || string(confirmedMarker) != markerText {
		return nil, fmt.Errorf("%w: registry marker changed: %v", ErrRegistryRecoveryRequired, err)
	}
	if !configformat.IsManagedRoot(root) {
		return nil, fmt.Errorf("%w: configuration root changed during database open", ErrRegistryRecoveryRequired)
	}
	success = true
	return registry, nil
}

func configureRegistry(ctx context.Context, db *sql.DB) error {
	for _, statement := range []string{
		"PRAGMA busy_timeout = 5000",
		"PRAGMA foreign_keys = ON",
		"PRAGMA trusted_schema = OFF",
		"PRAGMA synchronous = FULL",
	} {
		if _, err := db.ExecContext(ctx, statement); err != nil {
			return fmt.Errorf("configure credential registry: %w", err)
		}
	}
	var journal string
	if err := db.QueryRowContext(ctx, "PRAGMA journal_mode = WAL").Scan(&journal); err != nil {
		return err
	}
	if journal != "wal" {
		return fmt.Errorf("credential registry requires WAL journal, got %q", journal)
	}
	return nil
}

func createRegistrySchema(ctx context.Context, db *sql.DB, keyDigest string) error {
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	for _, statement := range []string{
		`CREATE TABLE registry_meta (
			singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
			schema_version INTEGER NOT NULL,
			master_key_digest TEXT NOT NULL,
			created_at INTEGER NOT NULL
		)`,
		`CREATE TABLE credential_accounts (
			scope TEXT NOT NULL,
			account_key BLOB NOT NULL,
			current_revision INTEGER NOT NULL DEFAULT 0,
			value_revision INTEGER NOT NULL DEFAULT 0,
			selected_revision INTEGER,
			disabled INTEGER NOT NULL DEFAULT 0 CHECK (disabled IN (0,1)),
			cleared INTEGER NOT NULL DEFAULT 0 CHECK (cleared IN (0,1)),
			expires_at INTEGER,
			updated_at INTEGER NOT NULL,
			PRIMARY KEY (scope, account_key)
		)`,
		`CREATE TABLE credential_revisions (
			scope TEXT NOT NULL,
			account_key BLOB NOT NULL,
			revision INTEGER NOT NULL CHECK (revision > 0),
			nonce BLOB NOT NULL,
			ciphertext BLOB NOT NULL,
			fingerprint BLOB NOT NULL,
			created_at INTEGER NOT NULL,
			PRIMARY KEY (scope, account_key, revision),
			FOREIGN KEY (scope, account_key) REFERENCES credential_accounts(scope, account_key)
		)`,
		`CREATE TRIGGER credential_revision_immutable_update
			BEFORE UPDATE ON credential_revisions BEGIN SELECT RAISE(ABORT, 'credential revisions are immutable'); END`,
		`CREATE TRIGGER credential_revision_immutable_delete
			BEFORE DELETE ON credential_revisions BEGIN SELECT RAISE(ABORT, 'credential revisions are immutable'); END`,
		`CREATE TABLE credential_receipts (
			request_key BLOB PRIMARY KEY,
			scope TEXT NOT NULL,
			account_key BLOB NOT NULL,
			revision INTEGER NOT NULL,
			operation TEXT NOT NULL,
			payload_digest BLOB NOT NULL,
			created_at INTEGER NOT NULL,
			FOREIGN KEY (scope,account_key) REFERENCES credential_accounts(scope,account_key)
		)`,
		`CREATE TABLE credential_migration_journal (
			source_key BLOB PRIMARY KEY,
			source_digest BLOB NOT NULL,
			status TEXT NOT NULL CHECK (status IN ('staged', 'verified', 'committed')),
			created_at INTEGER NOT NULL,
			updated_at INTEGER NOT NULL
		)`,
		`CREATE TABLE credential_migration_batches (
			manifest_digest BLOB PRIMARY KEY,
			backup_label TEXT NOT NULL,
			source_count INTEGER NOT NULL CHECK (source_count >= 0),
			status TEXT NOT NULL CHECK (status IN ('staged', 'verified', 'active')),
			created_at INTEGER NOT NULL,
			updated_at INTEGER NOT NULL
		)`,
	} {
		if _, err := tx.ExecContext(ctx, statement); err != nil {
			return fmt.Errorf("create credential registry schema: %w", err)
		}
	}
	if _, err := tx.ExecContext(ctx,
		"INSERT INTO registry_meta(singleton,schema_version,master_key_digest,created_at) VALUES(1,?,?,?)",
		credentialRegistryVersion, keyDigest, time.Now().Unix()); err != nil {
		return err
	}
	return tx.Commit()
}

func (r *CredentialRegistry) Close() error {
	if r == nil {
		return nil
	}
	for index := range r.key {
		r.key[index] = 0
	}
	r.key = nil
	if r.db == nil {
		return nil
	}
	err := r.db.Close()
	r.db = nil
	return err
}

func registrySQLiteURI(path string, readonly bool) string {
	uriPath := filepath.ToSlash(path)
	if runtime.GOOS == "windows" {
		uriPath = "/" + uriPath
	}
	uri := &url.URL{Scheme: "file", Path: uriPath}
	if readonly {
		uri.RawQuery = "mode=ro"
	}
	return uri.String()
}
