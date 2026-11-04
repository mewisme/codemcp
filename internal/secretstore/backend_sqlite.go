package secretstore

import (
	"context"
	"database/sql"
	"encoding/base64"
	"errors"
	"fmt"
	"math"
	"path/filepath"
	"strings"
	"time"
)

type sqliteCredentialBackend struct {
	root          string
	requireActive bool
}

// NewSQLiteCredentialStore opens an explicit SQLite-backed SecretStore
// adapter. It does not change the production backend or activate migration.
func NewSQLiteCredentialStore(root string) (*Store, error) {
	store := New(root)
	if err := store.ready("initialize", ""); err != nil {
		return nil, err
	}
	registry, err := OpenCredentialRegistry(root)
	if err != nil {
		return nil, err
	}
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	_, verifyErr := registry.VerifyIntegrity(ctx)
	closeErr := registry.Close()
	if err := errors.Join(verifyErr, closeErr); err != nil {
		return nil, err
	}
	absolute, err := filepath.Abs(root)
	if err != nil {
		return nil, err
	}
	selected, err := SQLiteBackendSelected(absolute)
	if err != nil {
		return nil, err
	}
	store.backend = &sqliteCredentialBackend{root: filepath.Clean(absolute), requireActive: selected}
	return store, nil
}

func sqliteAccountScope(name string) (Domain, error) {
	parts := strings.SplitN(name, "/", 2)
	if len(parts) != 2 || parts[1] == "" {
		return "", errors.New("SQLite credential requires a domain-scoped account")
	}
	for _, part := range strings.Split(name, "/") {
		decoded, err := base64.RawURLEncoding.DecodeString(part)
		if err != nil || base64.RawURLEncoding.EncodeToString(decoded) != part {
			return "", errors.New("SQLite credential requires a canonical encoded account")
		}
	}
	decoded, err := base64.RawURLEncoding.DecodeString(parts[0])
	if err != nil {
		return "", errors.New("SQLite credential account scope is invalid")
	}
	scope := Domain(decoded)
	switch scope {
	case DomainAuth, DomainTunnel, DomainOAuth, DomainUpstream, DomainCluster, DomainTelegram, DomainTypeSafe, DomainLLM:
		return scope, nil
	default:
		return "", errors.New("SQLite credential account scope is unsupported")
	}
}

func (b *sqliteCredentialBackend) withRegistry(run func(context.Context, *CredentialRegistry) error) error {
	if b.requireActive {
		if err := VerifyActivatedSQLiteBackend(b.root); err != nil {
			return err
		}
	}
	registry, err := OpenCredentialRegistry(b.root)
	if err != nil {
		return err
	}
	defer registry.Close()
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	if _, err := registry.VerifyIntegrity(ctx); err != nil {
		return err
	}
	return run(ctx, registry)
}

func (b *sqliteCredentialBackend) Get(_ string, account string) (string, error) {
	scope, err := sqliteAccountScope(account)
	if err != nil {
		return "", err
	}
	var value string
	err = b.withRegistry(func(ctx context.Context, registry *CredentialRegistry) error {
		var readErr error
		value, _, readErr = registry.GetCredential(ctx, scope, account)
		return readErr
	})
	return value, err
}

func (b *sqliteCredentialBackend) Set(service, account, value string) error {
	return b.Apply(service, []Change{{Name: account, Value: value}})
}

func (b *sqliteCredentialBackend) Delete(service, account string) error {
	return b.Apply(service, []Change{{Name: account}})
}

func (b *sqliteCredentialBackend) Apply(_ string, changes []Change) error {
	if len(changes) == 0 {
		return nil
	}
	file := newFileBackend(b.root).(*fileBackend)
	return file.withWriteLock(func() error {
		return b.withRegistry(func(ctx context.Context, registry *CredentialRegistry) error {
			conn, err := registry.beginRegistryWrite(ctx)
			if err != nil {
				return err
			}
			defer rollbackRegistryWrite(conn)
			for _, change := range changes {
				if err := applySQLiteCredentialChange(ctx, registry, conn, change); err != nil {
					return err
				}
			}
			_, err = conn.ExecContext(ctx, "COMMIT")
			return err
		})
	})
}

func applySQLiteCredentialChange(ctx context.Context, registry *CredentialRegistry, conn *sql.Conn, change Change) error {
	scope, err := sqliteAccountScope(change.Name)
	if err != nil {
		return err
	}
	key, err := registry.accountIdentity(scope, change.Name)
	if err != nil {
		return err
	}
	if change.Value != "" && (strings.TrimSpace(change.Value) == "" || IsMarker(change.Value) ||
		strings.ContainsRune(change.Value, 0) || len(change.Value) > maxRegistrySecretBytes) {
		return errors.New("SQLite credential Set requires a nonempty valid value")
	}
	var current int64
	err = conn.QueryRowContext(ctx,
		"SELECT current_revision FROM credential_accounts WHERE scope=? AND account_key=?", scope, key).Scan(&current)
	if errors.Is(err, sql.ErrNoRows) {
		if change.Value == "" {
			return nil
		}
		if _, err := conn.ExecContext(ctx,
			"INSERT INTO credential_accounts(scope,account_key,updated_at) VALUES(?,?,?)",
			scope, key, time.Now().Unix()); err != nil {
			return err
		}
		current = 0
	} else if err != nil {
		return err
	}
	if current == math.MaxInt64 {
		return errors.New("SQLite credential revision exhausted")
	}
	next := current + 1
	now := time.Now().Unix()
	if change.Value == "" {
		_, err = conn.ExecContext(ctx,
			"UPDATE credential_accounts SET current_revision=?,selected_revision=NULL,disabled=1,cleared=1,expires_at=NULL,updated_at=? WHERE scope=? AND account_key=?",
			next, now, scope, key)
		return err
	}
	nonce, ciphertext, fingerprint, err := registry.sealRegistryValue(scope, key, next, []byte(change.Value))
	if err != nil {
		return err
	}
	if _, err := conn.ExecContext(ctx,
		"INSERT INTO credential_revisions(scope,account_key,revision,nonce,ciphertext,fingerprint,created_at) VALUES(?,?,?,?,?,?,?)",
		scope, key, next, nonce, ciphertext, fingerprint, now); err != nil {
		return err
	}
	_, err = conn.ExecContext(ctx,
		"UPDATE credential_accounts SET current_revision=?,value_revision=?,selected_revision=NULL,disabled=0,cleared=0,expires_at=NULL,updated_at=? WHERE scope=? AND account_key=?",
		next, next, now, scope, key)
	if err != nil {
		return fmt.Errorf("update SQLite credential account: %w", err)
	}
	return nil
}
