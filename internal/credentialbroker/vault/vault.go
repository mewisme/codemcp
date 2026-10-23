package vault

import (
	"bytes"
	"context"
	"database/sql"
	"errors"
)

const (
	opRegister = iota + 1
	opKeep
	opSet
	opClear
	opRevoke
	opPin
	opUnpin
)

type entry struct {
	id           int64
	state        State
	nextRevision int64
}

func (v *Vault) readEntry(ctx context.Context, conn *sql.Conn, scope Scope) (entry, error) {
	var found entry
	var active sql.NullInt64
	var pinned sql.NullInt64
	var scopeVersion int
	var nonce, ciphertext []byte
	tag := v.lookupTag(scope)
	err := conn.QueryRowContext(ctx, `
SELECT e.entry_id, e.generation, e.next_revision, s.active_revision, s.pinned, e.scope_cipher_version,
       e.scope_nonce, e.scope_ciphertext
FROM vault_entries AS e LEFT JOIN vault_selection AS s ON s.entry_id = e.entry_id
WHERE e.scope_tag = ?`, tag[:]).Scan(
		&found.id, &found.state.Generation, &found.nextRevision, &active, &pinned, &scopeVersion, &nonce, &ciphertext,
	)
	if errors.Is(err, sql.ErrNoRows) {
		return entry{}, ErrNotFound
	}
	if err != nil {
		return entry{}, storageError(err)
	}
	if found.id < 1 || found.state.Generation < 1 || found.nextRevision < 1 || scopeVersion != CipherVersion ||
		!pinned.Valid || (pinned.Int64 != 0 && pinned.Int64 != 1) ||
		len(ciphertext) != len(encodeScope(scope))+16 {
		return entry{}, ErrIntegrity
	}
	var revisionCount, maxRevision int64
	if err := conn.QueryRowContext(ctx, `
SELECT COUNT(*), COALESCE(MAX(revision), 0) FROM vault_revisions WHERE entry_id = ?`, found.id).Scan(
		&revisionCount, &maxRevision,
	); err != nil {
		return entry{}, storageError(err)
	}
	if revisionCount != found.nextRevision-1 || maxRevision != found.nextRevision-1 {
		return entry{}, ErrIntegrity
	}
	if active.Valid {
		if active.Int64 < 1 || active.Int64 >= found.nextRevision {
			return entry{}, ErrIntegrity
		}
		var revoked sql.NullInt64
		err := conn.QueryRowContext(ctx,
			"SELECT revoked_ns FROM vault_revisions WHERE entry_id = ? AND revision = ?",
			found.id, active.Int64).Scan(&revoked)
		if errors.Is(err, sql.ErrNoRows) || revoked.Valid {
			return entry{}, ErrIntegrity
		}
		if err != nil {
			return entry{}, storageError(err)
		}
		found.state.Revision = active.Int64
	}
	found.state.Pinned = pinned.Int64 == 1
	if found.state.Pinned && found.state.Revision == 0 {
		return entry{}, ErrIntegrity
	}
	plaintext, err := v.open(scope, scopePurpose, 0, nonce, ciphertext)
	if err != nil {
		return entry{}, err
	}
	original := encodeScope(scope)
	valid := bytes.Equal(plaintext, original)
	for i := range original {
		original[i] = 0
	}
	for i := range plaintext {
		plaintext[i] = 0
	}
	if !valid {
		return entry{}, ErrIntegrity
	}
	return found, nil
}

func (v *Vault) readValidRevision(ctx context.Context, conn *sql.Conn, scope Scope, entryID, revision int64) ([]byte, error) {
	var version int
	var nonce, ciphertext, fingerprint []byte
	var revoked sql.NullInt64
	err := conn.QueryRowContext(ctx, `
SELECT cipher_version, nonce, ciphertext, fingerprint, revoked_ns
FROM vault_revisions WHERE entry_id = ? AND revision = ?`, entryID, revision).Scan(
		&version, &nonce, &ciphertext, &fingerprint, &revoked,
	)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, ErrNotFound
	}
	if err != nil {
		return nil, storageError(err)
	}
	if version != CipherVersion || len(ciphertext) < 17 || len(ciphertext) > maxSecretBytes+16 {
		return nil, ErrIntegrity
	}
	if revoked.Valid {
		return nil, ErrRevoked
	}
	plaintext, err := v.open(scope, valuePurpose, revision, nonce, ciphertext)
	if err != nil {
		return nil, err
	}
	digest := v.fingerprint(scope, plaintext)
	if len(plaintext) == 0 || len(plaintext) > maxSecretBytes || !equalTag(fingerprint, digest[:]) {
		for i := range plaintext {
			plaintext[i] = 0
		}
		return nil, ErrIntegrity
	}
	return plaintext, nil
}

func (v *Vault) State(ctx context.Context, scope Scope) (State, error) {
	if err := validateScope(scope); err != nil {
		return State{}, err
	}
	var state State
	err := v.withTransaction(ctx, false, func(conn *sql.Conn) error {
		found, err := v.readEntry(ctx, conn, scope)
		state = found.state
		return err
	})
	if err != nil {
		return State{}, err
	}
	return state, nil
}

// Selected decrypts only inside the caller's process; authorization and caller isolation belong to the broker.
func (v *Vault) Selected(ctx context.Context, scope Scope) (Secret, State, error) {
	if err := validateScope(scope); err != nil {
		return Secret{}, State{}, err
	}
	var selected Secret
	var state State
	err := v.withTransaction(ctx, false, func(conn *sql.Conn) error {
		found, err := v.readEntry(ctx, conn, scope)
		if err != nil {
			return err
		}
		if found.state.Revision == 0 {
			return ErrNotFound
		}
		plaintext, err := v.readValidRevision(ctx, conn, scope, found.id, found.state.Revision)
		if err != nil {
			if errors.Is(err, ErrNotFound) || errors.Is(err, ErrRevoked) {
				return ErrIntegrity
			}
			return err
		}
		selected = NewSecret(plaintext)
		for i := range plaintext {
			plaintext[i] = 0
		}
		state = found.state
		return nil
	})
	if err != nil {
		selected.Erase()
		return Secret{}, State{}, err
	}
	return selected, state, nil
}

func (v *Vault) readReceipt(ctx context.Context, conn *sql.Conn, tag, digest [32]byte, operation int) (Result, bool, error) {
	var actualDigest, authenticator []byte
	var entryID, committedNS int64
	var storedOperation, pinned, changed, created int
	var result Result
	err := conn.QueryRowContext(ctx, `
SELECT request_digest, result_authenticator, entry_id, operation, generation, selected_revision, pinned,
       value_revision, changed, created, committed_ns
FROM vault_mutation_receipts WHERE receipt_tag = ?`, tag[:]).Scan(
		&actualDigest, &authenticator, &entryID, &storedOperation,
		&result.State.Generation, &result.State.Revision, &pinned,
		&result.ValueRevision, &changed, &created, &committedNS,
	)
	if errors.Is(err, sql.ErrNoRows) {
		return Result{}, false, nil
	}
	if err != nil {
		return Result{}, false, storageError(err)
	}
	if entryID < 1 || committedNS < 1 || storedOperation < 1 ||
		result.State.Generation < 1 || result.State.Revision < 0 || result.ValueRevision < 0 ||
		(pinned != 0 && pinned != 1) || (changed != 0 && changed != 1) || (created != 0 && created != 1) {
		return Result{}, false, ErrIntegrity
	}
	result.State.Pinned = pinned == 1
	result.Changed = changed == 1
	result.Created = created == 1
	if len(actualDigest) != 32 {
		return Result{}, false, ErrIntegrity
	}
	var storedDigest [32]byte
	copy(storedDigest[:], actualDigest)
	check := v.receiptAuthenticator(tag, storedDigest, entryID, storedOperation, result, committedNS)
	if !equalTag(authenticator, check[:]) {
		return Result{}, false, ErrIntegrity
	}
	if storedOperation != operation || !equalTag(actualDigest, digest[:]) {
		return Result{}, false, ErrReceiptConflict
	}
	return result, true, nil
}

func (v *Vault) saveReceipt(ctx context.Context, conn *sql.Conn, entryID int64, operation int, tag, digest [32]byte, result Result) error {
	committedNS := nowNS()
	authenticator := v.receiptAuthenticator(tag, digest, entryID, operation, result, committedNS)
	_, err := conn.ExecContext(ctx, `
INSERT INTO vault_mutation_receipts
(receipt_tag, request_digest, result_authenticator, entry_id, operation, generation, selected_revision,
 pinned, value_revision, changed, created, committed_ns)
VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		tag[:], digest[:], authenticator[:], entryID, operation, result.State.Generation, result.State.Revision,
		boolInt(result.State.Pinned), result.ValueRevision, boolInt(result.Changed), boolInt(result.Created), committedNS,
	)
	return storageError(err)
}

func boolInt(value bool) int {
	if value {
		return 1
	}
	return 0
}

func nullableRevision(revision int64) any {
	if revision == 0 {
		return nil
	}
	return revision
}

// Register explicitly creates an empty credential identity. Set never auto-registers one.
func (v *Vault) Register(ctx context.Context, scope Scope, requestID string) (Result, error) {
	if v == nil {
		return Result{}, ErrUnprovisioned
	}
	if err := validateScope(scope); err != nil {
		return Result{}, err
	}
	if err := validateRequestID(requestID); err != nil {
		return Result{}, err
	}
	tag := v.receiptTag(scope, requestID)
	digest := v.requestDigest(scope, opRegister, Expected{}, 0, [32]byte{})
	var result Result
	err := v.withTransaction(ctx, true, func(conn *sql.Conn) error {
		receipt, found, err := v.readReceipt(ctx, conn, tag, digest, opRegister)
		if err != nil {
			return err
		}
		if found {
			result = receipt
			return nil
		}
		_, err = v.readEntry(ctx, conn, scope)
		if err == nil {
			return ErrExists
		}
		if !errors.Is(err, ErrNotFound) {
			return err
		}
		encoded := encodeScope(scope)
		nonce, ciphertext, err := v.seal(scope, scopePurpose, 0, encoded)
		for i := range encoded {
			encoded[i] = 0
		}
		if err != nil {
			return err
		}
		scopeTag := v.lookupTag(scope)
		timeNS := nowNS()
		added, err := conn.ExecContext(ctx, `
INSERT INTO vault_entries
(scope_tag, scope_cipher_version, scope_nonce, scope_ciphertext, generation, next_revision, created_ns, updated_ns)
VALUES (?, ?, ?, ?, 1, 1, ?, ?)`, scopeTag[:], CipherVersion, nonce, ciphertext, timeNS, timeNS)
		if err != nil {
			return storageError(err)
		}
		entryID, err := added.LastInsertId()
		if err != nil || entryID < 1 {
			return ErrStorage
		}
		_, err = conn.ExecContext(ctx, `
INSERT INTO vault_selection (entry_id, active_revision, pinned, modified_ns)
VALUES (?, NULL, 0, ?)`, entryID, timeNS)
		if err != nil {
			return storageError(err)
		}
		result = Result{State: State{Generation: 1}, Changed: true, Created: true}
		return v.saveReceipt(ctx, conn, entryID, opRegister, tag, digest, result)
	})
	if err != nil {
		return Result{}, err
	}
	return result, nil
}

func (v *Vault) Keep(ctx context.Context, scope Scope, expected Expected, requestID string) (Result, error) {
	return v.mutate(ctx, scope, opKeep, expected, requestID, Secret{}, 0)
}

func (v *Vault) Set(ctx context.Context, scope Scope, expected Expected, requestID string, secret Secret) (Result, error) {
	return v.mutate(ctx, scope, opSet, expected, requestID, secret, 0)
}

func (v *Vault) Clear(ctx context.Context, scope Scope, expected Expected, requestID string) (Result, error) {
	return v.mutate(ctx, scope, opClear, expected, requestID, Secret{}, 0)
}

func (v *Vault) Revoke(ctx context.Context, scope Scope, expected Expected, requestID string, revision int64) (Result, error) {
	return v.mutate(ctx, scope, opRevoke, expected, requestID, Secret{}, revision)
}

func (v *Vault) Pin(ctx context.Context, scope Scope, expected Expected, requestID string, revision int64) (Result, error) {
	return v.mutate(ctx, scope, opPin, expected, requestID, Secret{}, revision)
}

func (v *Vault) Unpin(ctx context.Context, scope Scope, expected Expected, requestID string) (Result, error) {
	return v.mutate(ctx, scope, opUnpin, expected, requestID, Secret{}, 0)
}

func (v *Vault) mutate(ctx context.Context, scope Scope, operation int, expected Expected, requestID string, secret Secret, target int64) (Result, error) {
	if v == nil {
		return Result{}, ErrUnprovisioned
	}
	if err := validateScope(scope); err != nil {
		return Result{}, err
	}
	if err := validateExpected(expected); err != nil {
		return Result{}, err
	}
	if err := validateRequestID(requestID); err != nil {
		return Result{}, err
	}
	if (operation == opPin || operation == opRevoke) && target < 1 {
		return Result{}, ErrInvalidRequest
	}
	if operation == opSet && (len(secret.value) == 0 || len(secret.value) > maxSecretBytes) {
		return Result{}, ErrInvalidRequest
	}
	var fingerprint [32]byte
	if operation == opSet {
		snapshot := append([]byte(nil), secret.value...)
		defer func() {
			for i := range snapshot {
				snapshot[i] = 0
			}
		}()
		secret = Secret{value: snapshot}
		fingerprint = v.fingerprint(scope, secret.value)
	}
	receiptTag := v.receiptTag(scope, requestID)
	requestDigest := v.requestDigest(scope, operation, expected, target, fingerprint)
	var result Result
	err := v.withTransaction(ctx, true, func(conn *sql.Conn) error {
		receipt, found, err := v.readReceipt(ctx, conn, receiptTag, requestDigest, operation)
		if err != nil {
			return err
		}
		if found {
			result = receipt
			return nil
		}
		record, err := v.readEntry(ctx, conn, scope)
		if err != nil {
			return err
		}
		if record.state.Generation != expected.Generation || record.state.Revision != expected.Revision {
			return ErrConflict
		}
		original := record.state
		valueRevision, changed, err := v.applyOperation(ctx, conn, scope, operation, secret, fingerprint, target, &record)
		if err != nil {
			return err
		}
		selectionChanged := record.state.Revision != original.Revision || record.state.Pinned != original.Pinned
		if changed || selectionChanged {
			if record.state.Generation == int64(^uint64(0)>>1) {
				return ErrIntegrity
			}
			record.state.Generation++
			now := nowNS()
			updated, err := conn.ExecContext(ctx, `
UPDATE vault_entries SET generation = ?, next_revision = ?, updated_ns = ?
WHERE entry_id = ? AND generation = ?`,
				record.state.Generation, record.nextRevision, now, record.id, original.Generation,
			)
			if err != nil {
				return storageError(err)
			}
			affected, err := updated.RowsAffected()
			if err != nil || affected != 1 {
				return ErrConflict
			}
			if selectionChanged {
				selected, err := conn.ExecContext(ctx, `
UPDATE vault_selection SET active_revision = ?, pinned = ?, modified_ns = ? WHERE entry_id = ?`,
					nullableRevision(record.state.Revision), boolInt(record.state.Pinned), now, record.id,
				)
				if err != nil {
					return storageError(err)
				}
				affected, err := selected.RowsAffected()
				if err != nil || affected != 1 {
					return ErrIntegrity
				}
			}
		}
		result = Result{
			State:         record.state,
			ValueRevision: valueRevision,
			Changed:       changed || selectionChanged,
		}
		return v.saveReceipt(ctx, conn, record.id, operation, receiptTag, requestDigest, result)
	})
	if err != nil {
		return Result{}, err
	}
	return result, nil
}

func (v *Vault) applyOperation(ctx context.Context, conn *sql.Conn, scope Scope, operation int, secret Secret, fingerprint [32]byte, target int64, record *entry) (int64, bool, error) {
	switch operation {
	case opKeep:
		return 0, false, nil
	case opSet:
		return v.setRevision(ctx, conn, scope, secret, fingerprint, record)
	case opClear:
		record.state.Revision = 0
		record.state.Pinned = false
		return 0, false, nil
	case opRevoke:
		var revoked sql.NullInt64
		err := conn.QueryRowContext(ctx, "SELECT revoked_ns FROM vault_revisions WHERE entry_id = ? AND revision = ?", record.id, target).Scan(&revoked)
		if errors.Is(err, sql.ErrNoRows) {
			return 0, false, ErrNotFound
		}
		if err != nil {
			return 0, false, storageError(err)
		}
		if revoked.Valid {
			return 0, false, ErrRevoked
		}
		updated, err := conn.ExecContext(ctx, "UPDATE vault_revisions SET revoked_ns = ? WHERE entry_id = ? AND revision = ? AND revoked_ns IS NULL", nowNS(), record.id, target)
		if err != nil {
			return 0, false, storageError(err)
		}
		affected, err := updated.RowsAffected()
		if err != nil || affected != 1 {
			return 0, false, ErrConflict
		}
		if record.state.Revision == target {
			record.state.Revision = 0
			record.state.Pinned = false
		}
		return target, true, nil
	case opPin:
		plaintext, err := v.readValidRevision(ctx, conn, scope, record.id, target)
		if err != nil {
			return 0, false, err
		}
		for i := range plaintext {
			plaintext[i] = 0
		}
		record.state.Revision = target
		record.state.Pinned = true
		return target, false, nil
	case opUnpin:
		if !record.state.Pinned {
			return 0, false, nil
		}
		var latest sql.NullInt64
		err := conn.QueryRowContext(ctx, "SELECT MAX(revision) FROM vault_revisions WHERE entry_id = ? AND revoked_ns IS NULL", record.id).Scan(&latest)
		if err != nil {
			return 0, false, storageError(err)
		}
		record.state.Revision = 0
		if latest.Valid {
			plaintext, err := v.readValidRevision(ctx, conn, scope, record.id, latest.Int64)
			if err != nil {
				return 0, false, err
			}
			for i := range plaintext {
				plaintext[i] = 0
			}
			record.state.Revision = latest.Int64
		}
		record.state.Pinned = false
		return record.state.Revision, false, nil
	default:
		return 0, false, ErrInvalidRequest
	}
}

func (v *Vault) setRevision(ctx context.Context, conn *sql.Conn, scope Scope, secret Secret, fingerprint [32]byte, record *entry) (int64, bool, error) {
	var valueRevision int64
	var revoked sql.NullInt64
	err := conn.QueryRowContext(ctx, `
SELECT revision, revoked_ns FROM vault_revisions
WHERE entry_id = ? AND fingerprint = ?`, record.id, fingerprint[:]).Scan(&valueRevision, &revoked)
	newRevision := false
	switch {
	case err == nil:
		if revoked.Valid {
			return 0, false, ErrRevoked
		}
		plaintext, err := v.readValidRevision(ctx, conn, scope, record.id, valueRevision)
		if err != nil {
			return 0, false, err
		}
		matches := bytes.Equal(plaintext, secret.value)
		for i := range plaintext {
			plaintext[i] = 0
		}
		if !matches {
			return 0, false, ErrIntegrity
		}
		now := nowNS()
		_, err = conn.ExecContext(ctx, `
UPDATE vault_revisions SET last_seen_ns = CASE WHEN last_seen_ns < ? THEN ? ELSE last_seen_ns END
WHERE entry_id = ? AND revision = ?`, now, now, record.id, valueRevision)
		if err != nil {
			return 0, false, storageError(err)
		}
	case errors.Is(err, sql.ErrNoRows):
		valueRevision = record.nextRevision
		if valueRevision < 1 || valueRevision == int64(^uint64(0)>>1) {
			return 0, false, ErrIntegrity
		}
		nonce, ciphertext, err := v.seal(scope, valuePurpose, valueRevision, secret.value)
		if err != nil {
			return 0, false, err
		}
		now := nowNS()
		_, err = conn.ExecContext(ctx, `
INSERT INTO vault_revisions
(entry_id, revision, fingerprint, cipher_version, nonce, ciphertext, created_ns, last_seen_ns)
VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
			record.id, valueRevision, fingerprint[:], CipherVersion, nonce, ciphertext, now, now,
		)
		if err != nil {
			return 0, false, storageError(err)
		}
		record.nextRevision++
		newRevision = true
	default:
		return 0, false, storageError(err)
	}
	if !record.state.Pinned {
		record.state.Revision = valueRevision
	}
	return valueRevision, newRevision, nil
}
