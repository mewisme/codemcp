package secretstore

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"errors"
	"fmt"
	"strings"
	"time"
)

// StageLegacyCredential imports one independently verified released-file value
// into an inactive SQLite registry. It records a durable source ciphertext
// digest only AFTER the encrypted value survives a round-trip. Repeated calls
// accept only identical source and destination, never silently overwrite an
// existing SQLite account or activate the new registry.
func (r *CredentialRegistry) StageLegacyCredential(ctx context.Context, scope Domain, account, value string, sourceDigest []byte) (bool, error) {
	if ctx == nil || len(sourceDigest) != sha256.Size {
		return false, errors.New("staged import requires context and source ciphertext SHA-256")
	}
	if active, err := r.ActiveMigrationBatchCount(ctx); err != nil {
		return false, err
	} else if active > 0 {
		return false, ErrRegistryRecoveryRequired
	}
	key, err := r.accountIdentity(scope, account)
	if err != nil {
		return false, err
	}
	requestDigest := sha256.Sum256(append(append([]byte(nil), key...), sourceDigest...))
	requestID := "released-file-import-" + hex.EncodeToString(requestDigest[:])
	requestKey, err := r.receiptIdentity(requestID)
	if err != nil {
		return false, err
	}
	var previousDigest []byte
	var previousStatus string
	err = r.db.QueryRowContext(ctx,
		"SELECT source_digest,status FROM credential_migration_journal WHERE source_key=?", key).
		Scan(&previousDigest, &previousStatus)
	firstImport := errors.Is(err, sql.ErrNoRows)
	switch {
	case err == nil:
		if !bytes.Equal(previousDigest, sourceDigest) ||
			(previousStatus != "staged" && previousStatus != "verified") {
			return false, fmt.Errorf("%w: stored migration source conflicts with released ciphertext", ErrRegistryRecoveryRequired)
		}
	case !errors.Is(err, sql.ErrNoRows):
		return false, err
	}
	current, selected, err := r.GetCredential(ctx, scope, account)
	if errors.Is(err, ErrNotFound) {
		if !firstImport {
			return false, fmt.Errorf("%w: previously verified import is no longer readable", ErrRegistryRecoveryRequired)
		}
		// A partially imported source must never be restored through a
		// cleared/disabled account without explicit operator recovery.
		if rev, revisionErr := r.CredentialRevision(ctx, scope, account); revisionErr == nil && rev > 0 {
			return false, fmt.Errorf("%w: previously imported credential is disabled or cleared", ErrRegistryRecoveryRequired)
		} else if revisionErr != nil && !errors.Is(revisionErr, ErrNotFound) {
			return false, revisionErr
		}
		if _, err := r.PutCredential(ctx, scope, account, value, 0, requestID); err != nil {
			return false, err
		}
	} else if err != nil {
		return false, err
	} else {
		if current != value || selected != 1 {
			return false, fmt.Errorf("%w: staged SQLite credential differs from released source", ErrRegistryRecoveryRequired)
		}
		// If staging was interrupted after the encrypted Set but before the
		// migration journal commit, the deterministic original Set receipt is
		// the only acceptable proof that this registry value was imported.
		if firstImport {
			var previousScope, operation string
			var previousAccount, previousDigest []byte
			var revision int64
			err := r.db.QueryRowContext(ctx,
				"SELECT scope,account_key,revision,operation,payload_digest FROM credential_receipts WHERE request_key=?", requestKey).
				Scan(&previousScope, &previousAccount, &revision, &operation, &previousDigest)
			digest, digestErr := r.registryFingerprint(scope, key, 1, []byte(value))
			if err != nil || digestErr != nil || previousScope != string(scope) ||
				!hmac.Equal(previousAccount, key) || revision != 1 ||
				operation != "set" || !hmac.Equal(previousDigest, digest) {
				return false, fmt.Errorf("%w: pre-existing SQLite credential has no matching interrupted-import receipt", ErrRegistryRecoveryRequired)
			}
		}
	}
	verified, verifiedRevision, err := r.GetCredential(ctx, scope, account)
	accountRevision, revisionErr := r.CredentialRevision(ctx, scope, account)
	if err != nil || revisionErr != nil || verified != value || verifiedRevision != 1 || accountRevision != 1 {
		return false, fmt.Errorf("%w: staged import round-trip mismatch: %v", ErrRegistryRecoveryRequired, err)
	}
	tx, err := r.beginRegistryWrite(ctx)
	if err != nil {
		return false, err
	}
	defer rollbackRegistryWrite(tx)
	var latestDigest []byte
	err = tx.QueryRowContext(ctx,
		"SELECT source_digest FROM credential_migration_journal WHERE source_key=?", key).Scan(&latestDigest)
	if err == nil && !bytes.Equal(latestDigest, sourceDigest) {
		return false, fmt.Errorf("%w: concurrent migration changed source ciphertext digest", ErrRegistryRecoveryRequired)
	}
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return false, err
	}
	now := time.Now().Unix()
	if _, err := tx.ExecContext(ctx,
		`INSERT INTO credential_migration_journal(source_key,source_digest,status,created_at,updated_at)
		 VALUES(?,?,'verified',?,?)
		 ON CONFLICT(source_key) DO UPDATE SET status='verified',updated_at=excluded.updated_at`,
		key, sourceDigest, now, now); err != nil {
		return false, err
	}
	if _, err := tx.ExecContext(ctx, "COMMIT"); err != nil {
		return false, err
	}
	return firstImport, nil
}

// RecordVerifiedMigrationBatch records that a complete encrypted source
// backup and all of its referenced credential records passed round-trip
// verification. This does not activate SQLite; a separately authorized
// cutover must publish the durable backend fence before database activation.
func (r *CredentialRegistry) RecordVerifiedMigrationBatch(ctx context.Context, manifestDigest []byte, backupLabel string, sourceCount int) error {
	if ctx == nil || len(manifestDigest) != sha256.Size || sourceCount < 0 ||
		!strings.HasPrefix(backupLabel, "source-") || len(backupLabel) != len("source-")+24 {
		return errors.New("verified migration batch requires a ciphertext manifest digest and a sanitized backup label")
	}
	if _, err := hex.DecodeString(strings.TrimPrefix(backupLabel, "source-")); err != nil {
		return errors.New("invalid encrypted source backup label")
	}
	conn, err := r.beginRegistryWrite(ctx)
	if err != nil {
		return err
	}
	defer rollbackRegistryWrite(conn)
	var oldCount int
	var oldStatus string
	err = conn.QueryRowContext(ctx,
		"SELECT source_count,status FROM credential_migration_batches WHERE manifest_digest=?",
		manifestDigest).Scan(&oldCount, &oldStatus)
	if err == nil && (oldCount != sourceCount || oldStatus != "verified") {
		return fmt.Errorf("%w: staged migration batch conflicts with previously recorded activation state", ErrRegistryRecoveryRequired)
	}
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return err
	}
	var activated int
	if err := conn.QueryRowContext(ctx,
		"SELECT COUNT(*) FROM credential_migration_batches WHERE status='active'").Scan(&activated); err != nil {
		return err
	}
	if activated != 0 {
		return fmt.Errorf("%w: active credential migration already exists; staging is not a cutover operation", ErrRegistryRecoveryRequired)
	}
	var sourceRows int
	if err := conn.QueryRowContext(ctx,
		"SELECT COUNT(*) FROM credential_migration_journal WHERE status IN ('verified','committed')").
		Scan(&sourceRows); err != nil {
		return err
	}
	if sourceRows != sourceCount {
		return fmt.Errorf("%w: verified source count differs from committed credential journal", ErrRegistryRecoveryRequired)
	}
	now := time.Now().Unix()
	if errors.Is(err, sql.ErrNoRows) {
		if _, err := conn.ExecContext(ctx,
			`INSERT INTO credential_migration_batches(manifest_digest,backup_label,source_count,status,created_at,updated_at)
			 VALUES(?,?,?,'verified',?,?)`,
			manifestDigest, backupLabel, sourceCount, now, now); err != nil {
			return err
		}
	}
	_, err = conn.ExecContext(ctx, "COMMIT")
	return err
}

func (r *CredentialRegistry) VerifiedMigrationBatchCount(ctx context.Context) (int, error) {
	if ctx == nil || r == nil || r.db == nil {
		return 0, ErrUnavailable
	}
	var count int
	err := r.db.QueryRowContext(ctx,
		"SELECT COUNT(*) FROM credential_migration_batches WHERE status='verified'").Scan(&count)
	return count, err
}

func (r *CredentialRegistry) ActiveMigrationBatchCount(ctx context.Context) (int, error) {
	if ctx == nil || r == nil || r.db == nil {
		return 0, ErrUnavailable
	}
	var count int
	err := r.db.QueryRowContext(ctx,
		"SELECT COUNT(*) FROM credential_migration_batches WHERE status='active'").Scan(&count)
	return count, err
}

// ActivateVerifiedMigrationBatches is the final database-side step of an
// externally fenced cutover. The durable file-backend fence must already
// exist; failures after fence publication require explicit recovery.
func (r *CredentialRegistry) ActivateVerifiedMigrationBatches(ctx context.Context) error {
	if ctx == nil || r == nil || r.db == nil {
		return ErrUnavailable
	}
	if active, err := SQLiteBackendSelected(r.root); err != nil || !active {
		return fmt.Errorf("%w: credential file-backend fence is missing or invalid: %v", ErrRegistryRecoveryRequired, err)
	}
	if err := requireSQLiteAuthorityFence(r.root); err != nil {
		return err
	}
	integrity, err := r.VerifyIntegrity(ctx)
	if err != nil {
		return err
	}
	if integrity.Accounts != integrity.Migrations || integrity.Revisions != integrity.Migrations {
		return fmt.Errorf("%w: SQLite records differ from verified migration journal", ErrRegistryRecoveryRequired)
	}
	conn, err := r.beginRegistryWrite(ctx)
	if err != nil {
		return err
	}
	defer rollbackRegistryWrite(conn)
	var batches, committed int
	if err := conn.QueryRowContext(ctx,
		"SELECT COUNT(*) FROM credential_migration_batches WHERE status='verified'").Scan(&batches); err != nil {
		return err
	}
	if err := conn.QueryRowContext(ctx,
		"SELECT COUNT(*) FROM credential_migration_batches WHERE status='active'").Scan(&committed); err != nil {
		return err
	}
	if batches == 0 || committed != 0 {
		return ErrRegistryRecoveryRequired
	}
	var invalid int
	if err := conn.QueryRowContext(ctx,
		"SELECT COUNT(*) FROM credential_migration_batches WHERE status='verified' AND source_count != ?",
		integrity.Migrations).Scan(&invalid); err != nil {
		return err
	}
	if invalid != 0 {
		return ErrRegistryRecoveryRequired
	}
	if _, err := conn.ExecContext(ctx,
		"UPDATE credential_migration_batches SET status='active',updated_at=? WHERE status='verified'",
		time.Now().Unix()); err != nil {
		return err
	}
	if _, err := conn.ExecContext(ctx,
		"UPDATE credential_migration_journal SET status='committed',updated_at=? WHERE status='verified'",
		time.Now().Unix()); err != nil {
		return err
	}
	_, err = conn.ExecContext(ctx, "COMMIT")
	return err
}
