package vault

import (
	"context"
	"database/sql"
	"errors"
	"strings"
	"time"
)

const (
	schemaVersion      = 1
	scopePurpose  byte = 1
	valuePurpose  byte = 2
)

const createMeta = `
CREATE TABLE IF NOT EXISTS vault_meta (
	id INTEGER PRIMARY KEY CHECK (id = 1),
	schema_version INTEGER NOT NULL CHECK (schema_version > 0),
	key_verifier BLOB NOT NULL CHECK (length(key_verifier) = 32)
)`

const createEntries = `
CREATE TABLE IF NOT EXISTS vault_entries (
	entry_id INTEGER PRIMARY KEY,
	scope_tag BLOB NOT NULL UNIQUE CHECK (length(scope_tag) = 32),
	scope_cipher_version INTEGER NOT NULL CHECK (scope_cipher_version >= 1),
	scope_nonce BLOB NOT NULL CHECK (length(scope_nonce) = 12),
	scope_ciphertext BLOB NOT NULL CHECK (length(scope_ciphertext) >= 16),
	generation INTEGER NOT NULL CHECK (generation >= 1),
	next_revision INTEGER NOT NULL CHECK (next_revision >= 1),
	created_ns INTEGER NOT NULL,
	updated_ns INTEGER NOT NULL
)`

const createRevisions = `
CREATE TABLE IF NOT EXISTS vault_revisions (
	entry_id INTEGER NOT NULL,
	revision INTEGER NOT NULL CHECK (revision >= 1),
	fingerprint BLOB NOT NULL CHECK (length(fingerprint) = 32),
	cipher_version INTEGER NOT NULL CHECK (cipher_version >= 1),
	nonce BLOB NOT NULL CHECK (length(nonce) = 12),
	ciphertext BLOB NOT NULL CHECK (length(ciphertext) >= 16),
	created_ns INTEGER NOT NULL,
	last_seen_ns INTEGER NOT NULL,
	revoked_ns INTEGER,
	PRIMARY KEY (entry_id, revision),
	UNIQUE (entry_id, fingerprint),
	FOREIGN KEY (entry_id) REFERENCES vault_entries (entry_id) ON DELETE RESTRICT
)`

const createSelections = `
CREATE TABLE IF NOT EXISTS vault_selection (
	entry_id INTEGER PRIMARY KEY,
	active_revision INTEGER,
	pinned INTEGER NOT NULL CHECK (pinned IN (0, 1)),
	modified_ns INTEGER NOT NULL,
	CHECK (active_revision IS NOT NULL OR pinned = 0),
	FOREIGN KEY (entry_id) REFERENCES vault_entries (entry_id) ON DELETE RESTRICT,
	FOREIGN KEY (entry_id, active_revision) REFERENCES vault_revisions (entry_id, revision)
)`

const createReceipts = `
CREATE TABLE IF NOT EXISTS vault_mutation_receipts (
	receipt_tag BLOB PRIMARY KEY CHECK (length(receipt_tag) = 32),
	request_digest BLOB NOT NULL CHECK (length(request_digest) = 32),
	result_authenticator BLOB NOT NULL CHECK (length(result_authenticator) = 32),
	entry_id INTEGER NOT NULL,
	operation INTEGER NOT NULL CHECK (operation >= 1),
	generation INTEGER NOT NULL CHECK (generation >= 1),
	selected_revision INTEGER NOT NULL CHECK (selected_revision >= 0),
	pinned INTEGER NOT NULL CHECK (pinned IN (0, 1)),
	value_revision INTEGER NOT NULL CHECK (value_revision >= 0),
	changed INTEGER NOT NULL CHECK (changed IN (0, 1)),
	created INTEGER NOT NULL CHECK (created IN (0, 1)),
	committed_ns INTEGER NOT NULL,
	FOREIGN KEY (entry_id) REFERENCES vault_entries (entry_id) ON DELETE RESTRICT
)`

var schemaDefinitions = []struct {
	name string
	ddl  string
}{
	{"vault_meta", createMeta},
	{"vault_entries", createEntries},
	{"vault_revisions", createRevisions},
	{"vault_selection", createSelections},
	{"vault_mutation_receipts", createReceipts},
}

func canonicalDDL(ddl string) string {
	value := strings.ToUpper(strings.Join(strings.Fields(ddl), " "))
	return strings.Replace(value, "CREATE TABLE IF NOT EXISTS ", "CREATE TABLE ", 1)
}

func inspectSchema(ctx context.Context, conn *sql.Conn) (int, error) {
	rows, err := conn.QueryContext(ctx, "SELECT type, name, sql FROM sqlite_master")
	if err != nil {
		return 0, storageError(err)
	}
	defer rows.Close()
	seen := make(map[string]bool, len(schemaDefinitions))
	auxiliaryObjects := 0
	for rows.Next() {
		var kind, name string
		var ddl sql.NullString
		if err := rows.Scan(&kind, &name, &ddl); err != nil {
			return 0, storageError(err)
		}
		if strings.HasPrefix(name, "sqlite_") {
			auxiliaryObjects++
			continue
		}
		valid := false
		for _, definition := range schemaDefinitions {
			if name == definition.name && kind == "table" && ddl.Valid &&
				canonicalDDL(ddl.String) == canonicalDDL(definition.ddl) && !seen[name] {
				valid = true
				break
			}
		}
		if !valid {
			return 0, ErrIncompatible
		}
		seen[name] = true
	}
	if err := rows.Err(); err != nil {
		return 0, storageError(err)
	}
	if len(seen) != 0 && len(seen) != len(schemaDefinitions) {
		return 0, ErrIncompatible
	}
	if len(seen) == 0 && auxiliaryObjects != 0 {
		return 0, ErrIncompatible
	}
	return len(seen), nil
}

func checkDatabaseIntegrity(ctx context.Context, conn *sql.Conn) error {
	var quickCheck string
	if err := conn.QueryRowContext(ctx, "PRAGMA integrity_check(1)").Scan(&quickCheck); err != nil {
		return storageError(err)
	}
	if quickCheck != "ok" {
		return ErrIntegrity
	}
	rows, err := conn.QueryContext(ctx, "PRAGMA foreign_key_check")
	if err != nil {
		return storageError(err)
	}
	defer rows.Close()
	if rows.Next() {
		return ErrIntegrity
	}
	if err := rows.Err(); err != nil {
		return storageError(err)
	}
	return nil
}

func (v *Vault) verifyMeta(ctx context.Context, conn *sql.Conn) error {
	var version int
	var verifier []byte
	err := conn.QueryRowContext(ctx, "SELECT schema_version, key_verifier FROM vault_meta WHERE id = 1").Scan(&version, &verifier)
	if errors.Is(err, sql.ErrNoRows) {
		return ErrIncompatible
	}
	if err != nil {
		return storageError(err)
	}
	check := v.verifier()
	if version != schemaVersion || !equalTag(verifier, check[:]) {
		return ErrIncompatible
	}
	var count int
	if err := conn.QueryRowContext(ctx, "SELECT COUNT(*) FROM vault_meta").Scan(&count); err != nil {
		return storageError(err)
	}
	if count != 1 {
		return ErrIncompatible
	}
	return nil
}

func (v *Vault) InitializeSchema(ctx context.Context) error {
	if v == nil || v.db == nil {
		return ErrUnprovisioned
	}
	conn, err := v.connection(ctx, false)
	if err != nil {
		return err
	}
	defer conn.Close()

	return transact(ctx, conn, true, func() error {
		found, err := inspectSchema(ctx, conn)
		if err != nil {
			return err
		}
		if found == 0 {
			for _, definition := range schemaDefinitions {
				if _, err := conn.ExecContext(ctx, definition.ddl); err != nil {
					return storageError(err)
				}
			}
			if found, err = inspectSchema(ctx, conn); err != nil || found != len(schemaDefinitions) {
				if err != nil {
					return err
				}
				return ErrIncompatible
			}
			check := v.verifier()
			if _, err := conn.ExecContext(ctx, "INSERT INTO vault_meta (id, schema_version, key_verifier) VALUES (1, ?, ?)", schemaVersion, check[:]); err != nil {
				return storageError(err)
			}
		}
		if err := v.verifyMeta(ctx, conn); err != nil {
			return err
		}
		return checkDatabaseIntegrity(ctx, conn)
	})
}

func (v *Vault) connection(ctx context.Context, requireInitialized bool) (*sql.Conn, error) {
	if v == nil || v.db == nil {
		return nil, ErrUnprovisioned
	}
	conn, err := v.db.Conn(ctx)
	if err != nil {
		return nil, storageError(err)
	}
	release := func(err error) (*sql.Conn, error) {
		_ = conn.Close()
		return nil, err
	}
	if v.expectedDatabasePath != "" {
		if err := validateSQLiteConnectionPath(ctx, conn, v.expectedDatabasePath); err != nil {
			return release(err)
		}
	}
	for _, statement := range []string{
		"PRAGMA foreign_keys = ON",
		"PRAGMA busy_timeout = 5000",
		"PRAGMA synchronous = FULL",
		"PRAGMA read_uncommitted = OFF",
		"PRAGMA writable_schema = OFF",
		"PRAGMA trusted_schema = OFF",
		"PRAGMA temp_store = MEMORY",
	} {
		if _, err := conn.ExecContext(ctx, statement); err != nil {
			return release(storageError(err))
		}
	}
	var enabled int
	if err := conn.QueryRowContext(ctx, "PRAGMA foreign_keys").Scan(&enabled); err != nil || enabled != 1 {
		return release(ErrIncompatible)
	}
	var synchronous int
	if err := conn.QueryRowContext(ctx, "PRAGMA synchronous").Scan(&synchronous); err != nil || synchronous < 2 {
		return release(ErrIncompatible)
	}
	for _, pragma := range []string{"PRAGMA read_uncommitted", "PRAGMA writable_schema", "PRAGMA trusted_schema"} {
		var value int
		if err := conn.QueryRowContext(ctx, pragma).Scan(&value); err != nil || value != 0 {
			return release(ErrIncompatible)
		}
	}
	var tempStore int
	if err := conn.QueryRowContext(ctx, "PRAGMA temp_store").Scan(&tempStore); err != nil || tempStore != 2 {
		return release(ErrIncompatible)
	}
	var journal string
	if err := conn.QueryRowContext(ctx, "PRAGMA journal_mode").Scan(&journal); err != nil {
		return release(ErrIncompatible)
	}
	switch journal {
	case "delete", "truncate", "persist", "wal":
	default:
		return release(ErrIncompatible)
	}
	if requireInitialized {
		found, err := inspectSchema(ctx, conn)
		if err != nil {
			return release(err)
		}
		if found == 0 {
			return release(ErrNotInitialized)
		}
		if err := v.verifyMeta(ctx, conn); err != nil {
			return release(err)
		}
	}
	return conn, nil
}

func transact(ctx context.Context, conn *sql.Conn, write bool, operation func() error) error {
	statement := "BEGIN"
	if write {
		statement = "BEGIN IMMEDIATE"
	}
	if _, err := conn.ExecContext(ctx, statement); err != nil {
		return storageError(err)
	}
	committed := false
	defer func() {
		if !committed {
			_, _ = conn.ExecContext(context.Background(), "ROLLBACK")
		}
	}()
	if err := operation(); err != nil {
		return err
	}
	if _, err := conn.ExecContext(ctx, "COMMIT"); err != nil {
		return storageError(err)
	}
	committed = true
	return nil
}

func (v *Vault) withTransaction(ctx context.Context, write bool, operation func(*sql.Conn) error) error {
	conn, err := v.connection(ctx, true)
	if err != nil {
		return err
	}
	defer conn.Close()
	return transact(ctx, conn, write, func() error { return operation(conn) })
}

func storageError(err error) error {
	if err == nil {
		return nil
	}
	if errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded) {
		return err
	}
	return ErrStorage
}

func nowNS() int64 {
	return time.Now().UTC().UnixNano()
}
