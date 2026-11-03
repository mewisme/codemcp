package secretstore

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"fmt"
	"time"
)

type CredentialInventoryItem struct {
	Scope            Domain     `json:"scope"`
	AccountHint      string     `json:"account_hint"`
	CurrentRevision  int64      `json:"current_revision"`
	SelectedRevision int64      `json:"selected_revision,omitempty"`
	Disabled         bool       `json:"disabled"`
	Cleared          bool       `json:"cleared"`
	ExpiresAt        *time.Time `json:"expires_at,omitempty"`
}

// Inventory reports only keyed account hints and nonsecret state. It does not
// return account identifiers, ciphertext, fingerprints or credential values.
func (r *CredentialRegistry) Inventory(ctx context.Context) ([]CredentialInventoryItem, error) {
	if ctx == nil || r == nil || r.db == nil {
		return nil, ErrUnavailable
	}
	if _, err := r.VerifyIntegrity(ctx); err != nil {
		return nil, err
	}
	rows, err := r.db.QueryContext(ctx,
		`SELECT scope,account_key,current_revision,COALESCE(selected_revision,value_revision),
			disabled,cleared,expires_at FROM credential_accounts ORDER BY scope,account_key`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	items := make([]CredentialInventoryItem, 0)
	for rows.Next() {
		var item CredentialInventoryItem
		var key []byte
		var disabled, cleared int
		var expiry sql.NullInt64
		if err := rows.Scan(&item.Scope, &key, &item.CurrentRevision, &item.SelectedRevision,
			&disabled, &cleared, &expiry); err != nil {
			return nil, err
		}
		if len(key) != sha256.Size {
			return nil, fmt.Errorf("%w: corrupt credential account fingerprint", ErrRegistryRecoveryRequired)
		}
		item.AccountHint = "account-" + hex.EncodeToString(key[:8])
		item.Disabled, item.Cleared = disabled != 0, cleared != 0
		if expiry.Valid {
			at := time.Unix(expiry.Int64, 0).UTC()
			item.ExpiresAt = &at
		}
		items = append(items, item)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	return items, nil
}
