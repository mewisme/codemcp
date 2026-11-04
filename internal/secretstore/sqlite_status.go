package secretstore

import (
	"context"
	"database/sql"
	"encoding/hex"
	"errors"
	"time"
)

// CredentialStatus returns a redacted, integrity-verified view for one exact
// domain/account pair. Neither the raw account name nor credential value is
// returned to callers.
func (r *CredentialRegistry) CredentialStatus(ctx context.Context, scope Domain, account string) (CredentialInventoryItem, error) {
	if ctx == nil || r == nil || r.db == nil {
		return CredentialInventoryItem{}, ErrUnavailable
	}
	key, err := r.accountIdentity(scope, account)
	if err != nil {
		return CredentialInventoryItem{}, err
	}
	if _, err := r.VerifyIntegrity(ctx); err != nil {
		return CredentialInventoryItem{}, err
	}
	item := CredentialInventoryItem{Scope: scope, AccountHint: "account-" + hex.EncodeToString(key[:8])}
	var disabled, cleared int
	var expiry sql.NullInt64
	err = r.db.QueryRowContext(ctx,
		`SELECT current_revision,COALESCE(selected_revision,value_revision),disabled,cleared,expires_at
		 FROM credential_accounts WHERE scope=? AND account_key=?`,
		scope, key).Scan(&item.CurrentRevision, &item.SelectedRevision, &disabled, &cleared, &expiry)
	if errors.Is(err, sql.ErrNoRows) {
		return CredentialInventoryItem{}, ErrNotFound
	}
	if err != nil {
		return CredentialInventoryItem{}, err
	}
	item.Disabled, item.Cleared = disabled != 0, cleared != 0
	if expiry.Valid {
		at := time.Unix(expiry.Int64, 0).UTC()
		item.ExpiresAt = &at
	}
	return item, nil
}
