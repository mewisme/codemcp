package secretstore

import (
	"context"
	"crypto/hmac"
	"database/sql"
	"errors"
	"fmt"
	"math"
	"time"
)

type RegistryMutation struct {
	Scope            Domain
	Account          string
	Operation        MutationOperation
	Value            string
	ExpectedRevision int64
	RequestID        string
}

// ApplyRegistryMutation shares the explicit Keep/Set/Clear/Revoke contract with
// released SecretStore. Revoke refuses local deletion without a verified remote
// revocation workflow. A separate explicit Clear may be used after that work.
func (r *CredentialRegistry) ApplyRegistryMutation(ctx context.Context, mutation RegistryMutation) (CredentialReceipt, error) {
	if mutation.ExpectedRevision < 0 {
		return CredentialReceipt{}, ErrRegistryRevisionConflict
	}
	switch mutation.Operation {
	case MutationKeep:
		if mutation.Value != "" || mutation.RequestID != "" {
			return CredentialReceipt{}, errors.New("credential Keep must not carry a new value or mutation request")
		}
		revision, err := r.CredentialRevision(ctx, mutation.Scope, mutation.Account)
		if err != nil {
			return CredentialReceipt{}, err
		}
		if revision != mutation.ExpectedRevision {
			return CredentialReceipt{}, ErrRegistryRevisionConflict
		}
		return CredentialReceipt{Revision: revision}, nil
	case MutationSet:
		return r.PutCredential(ctx, mutation.Scope, mutation.Account, mutation.Value, mutation.ExpectedRevision, mutation.RequestID)
	case MutationClear:
		if mutation.Value != "" {
			return CredentialReceipt{}, errors.New("credential Clear must not carry a value")
		}
		return r.ClearCredential(ctx, mutation.Scope, mutation.Account, mutation.ExpectedRevision, mutation.RequestID)
	case MutationRevoke:
		return CredentialReceipt{}, errors.New("remote credential revocation must be verified before local Clear")
	default:
		return CredentialReceipt{}, fmt.Errorf("unsupported credential registry operation: %q", mutation.Operation)
	}
}

func (r *CredentialRegistry) CredentialRevision(ctx context.Context, scope Domain, account string) (int64, error) {
	if ctx == nil {
		return 0, errors.New("credential context is required")
	}
	accountKey, err := r.accountIdentity(scope, account)
	if err != nil {
		return 0, err
	}
	var revision int64
	err = r.db.QueryRowContext(ctx,
		"SELECT current_revision FROM credential_accounts WHERE scope=? AND account_key=?",
		scope, accountKey).Scan(&revision)
	if errors.Is(err, sql.ErrNoRows) {
		return 0, ErrNotFound
	}
	return revision, err
}

func (r *CredentialRegistry) readOperationReceipt(ctx context.Context, tx *sql.Conn, requestKey []byte, scope Domain, accountKey []byte, operation, argument string) (CredentialReceipt, bool, error) {
	var previousScope, previousOperation string
	var previousAccount, previousDigest []byte
	var previousRevision int64
	err := tx.QueryRowContext(ctx,
		"SELECT scope,account_key,revision,operation,payload_digest FROM credential_receipts WHERE request_key=?", requestKey).
		Scan(&previousScope, &previousAccount, &previousRevision, &previousOperation, &previousDigest)
	if errors.Is(err, sql.ErrNoRows) {
		return CredentialReceipt{}, false, nil
	}
	if err != nil {
		return CredentialReceipt{}, false, err
	}
	if previousScope != string(scope) || previousOperation != operation || !hmac.Equal(previousAccount, accountKey) {
		return CredentialReceipt{}, false, errors.New("credential request receipt reused with different parameters")
	}
	digest, err := r.registryFingerprint(scope, accountKey, previousRevision, []byte(argument))
	if err != nil {
		return CredentialReceipt{}, false, err
	}
	if !hmac.Equal(previousDigest, digest) {
		return CredentialReceipt{}, false, errors.New("credential request receipt reused with a different value")
	}
	return CredentialReceipt{Revision: previousRevision}, true, nil
}

func (r *CredentialRegistry) ClearCredential(ctx context.Context, scope Domain, account string, expected int64, requestID string) (CredentialReceipt, error) {
	if ctx == nil || expected < 0 {
		return CredentialReceipt{}, errors.New("credential Clear requires context and expected revision")
	}
	accountKey, err := r.accountIdentity(scope, account)
	if err != nil {
		return CredentialReceipt{}, err
	}
	requestKey, err := r.receiptIdentity(requestID)
	if err != nil {
		return CredentialReceipt{}, err
	}
	tx, err := r.beginRegistryWrite(ctx)
	if err != nil {
		return CredentialReceipt{}, err
	}
	defer rollbackRegistryWrite(tx)
	if receipt, found, err := r.readOperationReceipt(ctx, tx, requestKey, scope, accountKey, "clear", "clear"); err != nil {
		return CredentialReceipt{}, err
	} else if found {
		return receipt, nil
	}
	var current int64
	err = tx.QueryRowContext(ctx,
		"SELECT current_revision FROM credential_accounts WHERE scope=? AND account_key=?", scope, accountKey).Scan(&current)
	if errors.Is(err, sql.ErrNoRows) {
		return CredentialReceipt{}, ErrNotFound
	}
	if err != nil {
		return CredentialReceipt{}, err
	}
	if current != expected {
		return CredentialReceipt{}, ErrRegistryRevisionConflict
	}
	if current == math.MaxInt64 {
		return CredentialReceipt{}, errors.New("credential revision exhausted")
	}
	next := current + 1
	now := time.Now().Unix()
	if _, err := tx.ExecContext(ctx,
		"UPDATE credential_accounts SET current_revision=?,selected_revision=NULL,disabled=1,cleared=1,expires_at=NULL,updated_at=? WHERE scope=? AND account_key=?",
		next, now, scope, accountKey); err != nil {
		return CredentialReceipt{}, err
	}
	digest, err := r.registryFingerprint(scope, accountKey, next, []byte("clear"))
	if err != nil {
		return CredentialReceipt{}, err
	}
	if _, err := tx.ExecContext(ctx,
		"INSERT INTO credential_receipts(request_key,scope,account_key,revision,operation,payload_digest,created_at) VALUES(?,?,?,?,?,?,?)",
		requestKey, scope, accountKey, next, "clear", digest, now); err != nil {
		return CredentialReceipt{}, err
	}
	if _, err := tx.ExecContext(ctx, "COMMIT"); err != nil {
		return CredentialReceipt{}, err
	}
	return CredentialReceipt{Revision: next}, nil
}

// PinCredentialRevision selects one prior immutable value revision. A target
// revision of zero removes the pin and selects the newest encrypted value.
func (r *CredentialRegistry) PinCredentialRevision(ctx context.Context, scope Domain, account string, target, expected int64, requestID string) (CredentialReceipt, error) {
	if ctx == nil || target < 0 || expected < 0 {
		return CredentialReceipt{}, errors.New("pin requires context and nonnegative revisions")
	}
	accountKey, err := r.accountIdentity(scope, account)
	if err != nil {
		return CredentialReceipt{}, err
	}
	requestKey, err := r.receiptIdentity(requestID)
	if err != nil {
		return CredentialReceipt{}, err
	}
	operation := "pin"
	if target == 0 {
		operation = "unpin"
	}
	argument := fmt.Sprintf("%s:%d", operation, target)
	tx, err := r.beginRegistryWrite(ctx)
	if err != nil {
		return CredentialReceipt{}, err
	}
	defer rollbackRegistryWrite(tx)
	if receipt, found, err := r.readOperationReceipt(ctx, tx, requestKey, scope, accountKey, operation, argument); err != nil {
		return CredentialReceipt{}, err
	} else if found {
		return receipt, nil
	}
	var current int64
	var disabled int
	err = tx.QueryRowContext(ctx,
		"SELECT current_revision,disabled FROM credential_accounts WHERE scope=? AND account_key=?",
		scope, accountKey).Scan(&current, &disabled)
	if errors.Is(err, sql.ErrNoRows) {
		return CredentialReceipt{}, ErrNotFound
	}
	if err != nil {
		return CredentialReceipt{}, err
	}
	if current != expected {
		return CredentialReceipt{}, ErrRegistryRevisionConflict
	}
	if disabled != 0 {
		return CredentialReceipt{}, errors.New("cannot pin a disabled credential")
	}
	if current == math.MaxInt64 {
		return CredentialReceipt{}, errors.New("credential revision exhausted")
	}
	var selected any
	if target != 0 {
		var present int
		err := tx.QueryRowContext(ctx,
			"SELECT 1 FROM credential_revisions WHERE scope=? AND account_key=? AND revision=?",
			scope, accountKey, target).Scan(&present)
		if errors.Is(err, sql.ErrNoRows) {
			return CredentialReceipt{}, ErrNotFound
		}
		if err != nil {
			return CredentialReceipt{}, err
		}
		selected = target
	}
	next := current + 1
	now := time.Now().Unix()
	if _, err := tx.ExecContext(ctx,
		"UPDATE credential_accounts SET current_revision=?,selected_revision=?,updated_at=? WHERE scope=? AND account_key=?",
		next, selected, now, scope, accountKey); err != nil {
		return CredentialReceipt{}, err
	}
	digest, err := r.registryFingerprint(scope, accountKey, next, []byte(argument))
	if err != nil {
		return CredentialReceipt{}, err
	}
	if _, err := tx.ExecContext(ctx,
		"INSERT INTO credential_receipts(request_key,scope,account_key,revision,operation,payload_digest,created_at) VALUES(?,?,?,?,?,?,?)",
		requestKey, scope, accountKey, next, operation, digest, now); err != nil {
		return CredentialReceipt{}, err
	}
	if _, err := tx.ExecContext(ctx, "COMMIT"); err != nil {
		return CredentialReceipt{}, err
	}
	return CredentialReceipt{Revision: next}, nil
}

type CredentialPolicy struct {
	Disabled  bool
	ExpiresAt *time.Time
}

// SetCredentialPolicy uses the same monotonic account generation and
// idempotency receipts as secret rotation. Nil expiry clears the deadline.
func (r *CredentialRegistry) SetCredentialPolicy(ctx context.Context, scope Domain, account string, policy CredentialPolicy, expected int64, requestID string) (CredentialReceipt, error) {
	if ctx == nil || expected < 0 {
		return CredentialReceipt{}, errors.New("credential policy requires context and nonnegative expected revision")
	}
	var expiry any
	var expiresUnix int64
	if policy.ExpiresAt != nil {
		expiresUnix = policy.ExpiresAt.Unix()
		if expiresUnix < 1 {
			return CredentialReceipt{}, errors.New("credential expiry must be after the Unix epoch")
		}
		expiry = expiresUnix
	}
	accountKey, err := r.accountIdentity(scope, account)
	if err != nil {
		return CredentialReceipt{}, err
	}
	requestKey, err := r.receiptIdentity(requestID)
	if err != nil {
		return CredentialReceipt{}, err
	}
	argument := fmt.Sprintf("disabled=%t:expires=%d", policy.Disabled, expiresUnix)
	tx, err := r.beginRegistryWrite(ctx)
	if err != nil {
		return CredentialReceipt{}, err
	}
	defer rollbackRegistryWrite(tx)
	if receipt, found, err := r.readOperationReceipt(ctx, tx, requestKey, scope, accountKey, "policy", argument); err != nil {
		return CredentialReceipt{}, err
	} else if found {
		return receipt, nil
	}
	var current, valueRevision int64
	var cleared int
	err = tx.QueryRowContext(ctx,
		"SELECT current_revision,value_revision,cleared FROM credential_accounts WHERE scope=? AND account_key=?",
		scope, accountKey).Scan(&current, &valueRevision, &cleared)
	if errors.Is(err, sql.ErrNoRows) {
		return CredentialReceipt{}, ErrNotFound
	}
	if err != nil {
		return CredentialReceipt{}, err
	}
	if current != expected {
		return CredentialReceipt{}, ErrRegistryRevisionConflict
	}
	if current == math.MaxInt64 {
		return CredentialReceipt{}, errors.New("credential revision exhausted")
	}
	if !policy.Disabled && (valueRevision < 1 || cleared != 0) {
		return CredentialReceipt{}, errors.New("cannot enable a cleared credential without an explicit new Set")
	}
	next := current + 1
	disabled := 0
	if policy.Disabled {
		disabled = 1
	}
	now := time.Now().Unix()
	if _, err := tx.ExecContext(ctx,
		"UPDATE credential_accounts SET current_revision=?,disabled=?,expires_at=?,updated_at=? WHERE scope=? AND account_key=?",
		next, disabled, expiry, now, scope, accountKey); err != nil {
		return CredentialReceipt{}, err
	}
	digest, err := r.registryFingerprint(scope, accountKey, next, []byte(argument))
	if err != nil {
		return CredentialReceipt{}, err
	}
	if _, err := tx.ExecContext(ctx,
		"INSERT INTO credential_receipts(request_key,scope,account_key,revision,operation,payload_digest,created_at) VALUES(?,?,?,?,?,?,?)",
		requestKey, scope, accountKey, next, "policy", digest, now); err != nil {
		return CredentialReceipt{}, err
	}
	if _, err := tx.ExecContext(ctx, "COMMIT"); err != nil {
		return CredentialReceipt{}, err
	}
	return CredentialReceipt{Revision: next}, nil
}
