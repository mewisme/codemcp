package secretstore

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"fmt"
	"os"
	"path/filepath"

	"go.mewis.me/codemcp/internal/configformat"
)

type CredentialRegistryIntegrity struct {
	Accounts   int
	Revisions  int
	Receipts   int
	Migrations int
	Batches    int
}

func (r *CredentialRegistry) VerifyIntegrity(ctx context.Context) (CredentialRegistryIntegrity, error) {
	if ctx == nil || r == nil || r.db == nil {
		return CredentialRegistryIntegrity{}, ErrUnavailable
	}
	master, err := newFileBackend(r.root).(*fileBackend).masterKeyForRead()
	if err != nil || !bytes.Equal(master, r.key) {
		return CredentialRegistryIntegrity{}, fmt.Errorf("%w: master key identity changed: %v", ErrRegistryRecoveryRequired, err)
	}
	keyDigest := sha256.Sum256(master)
	expectedMarker := fmt.Sprintf("cm-credential-registry-v%d:%s\n", credentialRegistryVersion, hex.EncodeToString(keyDigest[:]))
	handle, selected, err := configformat.OpenSelectedRoot(r.root)
	if !selected {
		handle, err = os.OpenRoot(r.root)
	}
	if err != nil {
		return CredentialRegistryIntegrity{}, err
	}
	defer handle.Close()
	marker, err := readRootedRegularFile(handle, filepath.Join("state", credentialRegistryMarker))
	if err != nil || string(marker) != expectedMarker {
		return CredentialRegistryIntegrity{}, fmt.Errorf("%w: registry marker is missing or inconsistent: %v", ErrRegistryRecoveryRequired, err)
	}
	return r.verifyRegistryRows(ctx, r.db)
}

func (r *CredentialRegistry) verifyRegistryRows(ctx context.Context, db *sql.DB) (CredentialRegistryIntegrity, error) {
	var result CredentialRegistryIntegrity
	var version int
	var storedKeyDigest string
	if err := db.QueryRowContext(ctx,
		"SELECT schema_version,master_key_digest FROM registry_meta WHERE singleton=1").
		Scan(&version, &storedKeyDigest); err != nil {
		return result, err
	}
	digest := sha256.Sum256(r.key)
	if version != credentialRegistryVersion || storedKeyDigest != hex.EncodeToString(digest[:]) {
		return result, fmt.Errorf("%w: credential schema or key identity does not match", ErrRegistryRecoveryRequired)
	}
	var status string
	if err := db.QueryRowContext(ctx, "PRAGMA integrity_check").Scan(&status); err != nil {
		return result, err
	}
	if status != "ok" {
		return result, fmt.Errorf("%w: SQLite integrity check failed", ErrRegistryRecoveryRequired)
	}
	foreignKeys, err := db.QueryContext(ctx, "PRAGMA foreign_key_check")
	if err != nil {
		return result, err
	}
	invalidForeignKey := foreignKeys.Next()
	if err := foreignKeys.Err(); err != nil {
		_ = foreignKeys.Close()
		return result, err
	}
	if err := foreignKeys.Close(); err != nil {
		return result, err
	}
	if invalidForeignKey {
		return result, fmt.Errorf("%w: SQLite foreign key integrity failed", ErrRegistryRecoveryRequired)
	}
	var immutableTriggers int
	if err := db.QueryRowContext(ctx,
		"SELECT COUNT(*) FROM sqlite_master WHERE type='trigger' AND name IN ('credential_revision_immutable_update','credential_revision_immutable_delete')").
		Scan(&immutableTriggers); err != nil {
		return result, err
	}
	if immutableTriggers != 2 {
		return result, fmt.Errorf("%w: immutable revision protection missing", ErrRegistryRecoveryRequired)
	}
	rows, err := db.QueryContext(ctx,
		`SELECT scope,account_key,current_revision,value_revision,
			COALESCE(selected_revision,0),disabled,cleared,
			EXISTS(SELECT 1 FROM credential_revisions v WHERE
				v.scope=a.scope AND v.account_key=a.account_key AND v.revision=a.value_revision),
			EXISTS(SELECT 1 FROM credential_revisions v WHERE
				v.scope=a.scope AND v.account_key=a.account_key AND v.revision=a.selected_revision)
		 FROM credential_accounts a`)
	if err != nil {
		return result, err
	}
	for rows.Next() {
		var scope string
		var key []byte
		var current, valueRevision, selected int64
		var disabled, cleared, valueExists, selectedExists int
		if err := rows.Scan(&scope, &key, &current, &valueRevision, &selected, &disabled, &cleared, &valueExists, &selectedExists); err != nil {
			_ = rows.Close()
			return result, err
		}
		if scope == "" || len(key) != sha256.Size || current < 0 || valueRevision < 0 ||
			current < valueRevision || (valueRevision > 0 && valueExists != 1) ||
			(selected > 0 && selectedExists != 1) ||
			(cleared != 0 && disabled != 1) || (cleared == 0 && valueRevision < 1) {
			_ = rows.Close()
			return result, fmt.Errorf("%w: invalid credential account revision or status", ErrRegistryRecoveryRequired)
		}
		result.Accounts++
	}
	if err := rows.Err(); err != nil {
		_ = rows.Close()
		return result, err
	}
	if err := rows.Close(); err != nil {
		return result, err
	}
	rows, err = db.QueryContext(ctx,
		"SELECT scope,account_key,revision,nonce,ciphertext,fingerprint FROM credential_revisions")
	if err != nil {
		return result, err
	}
	for rows.Next() {
		var scope string
		var key, nonce, ciphertext, fingerprint []byte
		var revision int64
		if err := rows.Scan(&scope, &key, &revision, &nonce, &ciphertext, &fingerprint); err != nil {
			_ = rows.Close()
			return result, err
		}
		plaintext, err := r.openRegistryValue(Domain(scope), key, revision, nonce, ciphertext)
		if err != nil {
			_ = rows.Close()
			return result, fmt.Errorf("%w: invalid encrypted credential revision: %v", ErrRegistryRecoveryRequired, err)
		}
		expected, err := r.registryFingerprint(Domain(scope), key, revision, plaintext)
		for i := range plaintext {
			plaintext[i] = 0
		}
		if err != nil || !hmac.Equal(fingerprint, expected) {
			_ = rows.Close()
			return result, fmt.Errorf("%w: credential fingerprint mismatch", ErrRegistryRecoveryRequired)
		}
		result.Revisions++
	}
	if err := rows.Err(); err != nil {
		_ = rows.Close()
		return result, err
	}
	if err := rows.Close(); err != nil {
		return result, err
	}
	for _, table := range []struct {
		name string
		dst  *int
	}{
		{"credential_receipts", &result.Receipts},
		{"credential_migration_journal", &result.Migrations},
		{"credential_migration_batches", &result.Batches},
	} {
		if err := db.QueryRowContext(ctx, "SELECT COUNT(*) FROM "+table.name).Scan(table.dst); err != nil {
			return result, err
		}
	}
	var malformedReceipts int
	if err := db.QueryRowContext(ctx,
		"SELECT COUNT(*) FROM credential_receipts WHERE length(request_key)!=32 OR length(account_key)!=32 OR length(payload_digest)!=32 OR operation NOT IN ('set','clear','pin','unpin','policy')").
		Scan(&malformedReceipts); err != nil {
		return result, err
	}
	if malformedReceipts != 0 {
		return result, fmt.Errorf("%w: malformed credential receipts", ErrRegistryRecoveryRequired)
	}
	var malformedMigrations int
	if err := db.QueryRowContext(ctx,
		`SELECT COUNT(*) FROM credential_migration_journal j
		 LEFT JOIN credential_accounts a ON a.account_key=j.source_key
		 WHERE length(j.source_key)!=32 OR length(j.source_digest)!=32 OR a.account_key IS NULL`).
		Scan(&malformedMigrations); err != nil {
		return result, err
	}
	if malformedMigrations != 0 {
		return result, fmt.Errorf("%w: orphaned or malformed released migration records", ErrRegistryRecoveryRequired)
	}
	var malformedBatches int
	if err := db.QueryRowContext(ctx,
		`SELECT COUNT(*) FROM credential_migration_batches
		 WHERE length(manifest_digest)!=32 OR source_count>?
		 OR length(backup_label)!=31 OR backup_label NOT GLOB 'source-[0-9a-f]*'`,
		result.Migrations).Scan(&malformedBatches); err != nil {
		return result, err
	}
	if malformedBatches != 0 {
		return result, fmt.Errorf("%w: invalid staged migration batch metadata", ErrRegistryRecoveryRequired)
	}
	return result, nil
}
