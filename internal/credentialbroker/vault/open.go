package vault

import (
	"context"
	"database/sql"
	"path/filepath"
	"strings"

	"go.mewis.me/codemcp/internal/credentialbroker/provision"
)

func OpenProvisioned(ctx context.Context, cfg provision.Config, db *sql.DB) (*Vault, error) {
	if db == nil || cfg.AllowMissingDatabase {
		return nil, ErrUnprovisioned
	}
	if err := provision.ValidateStorage(cfg); err != nil {
		return nil, err
	}
	if err := validateSQLiteDatabasePath(ctx, db, cfg.DatabasePath); err != nil {
		return nil, err
	}
	key, err := provision.LoadBrokerKey(cfg)
	if err != nil {
		for i := range key {
			key[i] = 0
		}
		return nil, err
	}
	v, createErr := New(db, key[:])
	for i := range key {
		key[i] = 0
	}
	if createErr != nil {
		return nil, createErr
	}
	v.expectedDatabasePath = cfg.DatabasePath
	conn, err := v.connection(ctx, true)
	if err != nil {
		v.eraseKeyMaterial()
		return nil, err
	}
	checkErr := checkDatabaseIntegrity(ctx, conn)
	closeErr := conn.Close()
	if checkErr != nil {
		v.eraseKeyMaterial()
		return nil, checkErr
	}
	if closeErr != nil {
		v.eraseKeyMaterial()
		return nil, ErrStorage
	}
	if err := provision.ValidateStorage(cfg); err != nil {
		v.eraseKeyMaterial()
		return nil, err
	}
	return v, nil
}

func validateSQLiteDatabasePath(ctx context.Context, db *sql.DB, expected string) error {
	if expected == "" || strings.IndexByte(expected, 0) >= 0 ||
		!filepath.IsAbs(expected) || filepath.Clean(expected) != expected {
		return ErrIncompatible
	}
	if db == nil {
		return ErrUnprovisioned
	}
	conn, err := db.Conn(ctx)
	if err != nil {
		return storageError(err)
	}
	defer conn.Close()
	return validateSQLiteConnectionPath(ctx, conn, expected)
}

func validateSQLiteConnectionPath(ctx context.Context, conn *sql.Conn, expected string) error {
	rows, err := conn.QueryContext(ctx, "PRAGMA database_list")
	if err != nil {
		return storageError(err)
	}
	defer rows.Close()
	mainFound := false
	for rows.Next() {
		var sequence int64
		var name, path string
		if err := rows.Scan(&sequence, &name, &path); err != nil {
			return storageError(err)
		}
		if name != "main" || mainFound || !filepath.IsAbs(path) ||
			filepath.Clean(path) != expected {
			return ErrIncompatible
		}
		mainFound = true
	}
	if err := rows.Err(); err != nil {
		return storageError(err)
	}
	if !mainFound {
		return ErrIncompatible
	}
	return nil
}

func (v *Vault) eraseKeyMaterial() {
	if v == nil {
		return
	}
	for _, material := range []*[32]byte{
		&v.encryptionKey, &v.indexKey, &v.receiptKey, &v.verifierKey,
	} {
		for i := range material {
			material[i] = 0
		}
	}
}
