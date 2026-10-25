package service

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"crypto/subtle"
	"database/sql"
	"errors"
	"os"
	"sync"

	"go.mewis.me/codemcp/internal/credentialbroker/provision"
	"go.mewis.me/codemcp/internal/credentialbroker/vault"
)

type Operation string

const (
	OperationState    Operation = "state"
	OperationRegister Operation = "register"
	OperationKeep     Operation = "keep"
	OperationSet      Operation = "set"
	OperationClear    Operation = "clear"
	OperationRevoke   Operation = "revoke"
	OperationPin      Operation = "pin"
	OperationUnpin    Operation = "unpin"
)

// Authorizer must derive the actual caller identity from a trusted broker-side
// authentication boundary, not from agent-supplied context values or environment.
type Authorizer interface {
	AuthorizeScoped(context.Context, Operation, vault.Scope) error
}

// ScopedOperations is an in-process broker contract, not an IPC endpoint.
// Deliberately excludes vault.Selected and any plaintext-returning operation.
type ScopedOperations interface {
	State(context.Context) (vault.State, error)
	Register(context.Context, string) (vault.Result, error)
	Keep(context.Context, vault.Expected, string) (vault.Result, error)
	Set(context.Context, vault.Expected, string, vault.Secret) (vault.Result, error)
	Clear(context.Context, vault.Expected, string) (vault.Result, error)
	Revoke(context.Context, vault.Expected, string, int64) (vault.Result, error)
	Pin(context.Context, vault.Expected, string, int64) (vault.Result, error)
	Unpin(context.Context, vault.Expected, string) (vault.Result, error)
}

type ProvisionedProvider struct {
	mu               sync.Mutex
	cfg              provision.Config
	db               *sql.DB
	authorizer       Authorizer
	v                *vault.Vault
	bound            bool
	invalidated      bool
	keyIdentity      [32]byte
	databaseIdentity os.FileInfo
}

func NewProvisionedProvider(cfg provision.Config, db *sql.DB, authorizer Authorizer) (*ProvisionedProvider, error) {
	if db == nil || cfg.AllowMissingDatabase {
		return nil, ErrUnprovisioned
	}
	return &ProvisionedProvider{cfg: cfg, db: db, authorizer: authorizer}, nil
}

func (p *ProvisionedProvider) Verify(ctx context.Context) error {
	if p == nil {
		return ErrUnprovisioned
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.verifyLocked(ctx)
}

func (p *ProvisionedProvider) verifyLocked(ctx context.Context) error {
	if p.invalidated {
		return ErrIncompatible
	}
	p.v = nil
	if ctx == nil || ctx.Err() != nil {
		return ErrUnavailable
	}
	initialKey, err := provision.LoadBrokerKey(p.cfg)
	if err != nil {
		return classifyStorageError(err)
	}
	beforeKeyIdentity := keyIdentity(&initialKey)
	clearKey(&initialKey)
	beforeDB, err := os.Lstat(p.cfg.DatabasePath)
	if err != nil || !beforeDB.Mode().IsRegular() {
		return ErrUnavailable
	}
	opened, err := vault.OpenProvisioned(ctx, p.cfg, p.db)
	if err != nil {
		return classifyStorageError(err)
	}
	finalKey, err := provision.LoadBrokerKey(p.cfg)
	if err != nil {
		return classifyStorageError(err)
	}
	afterKeyIdentity := keyIdentity(&finalKey)
	clearKey(&finalKey)
	afterDB, err := os.Lstat(p.cfg.DatabasePath)
	if err != nil || !afterDB.Mode().IsRegular() {
		return ErrUnavailable
	}
	if ctx.Err() != nil {
		return ErrUnavailable
	}
	if subtle.ConstantTimeCompare(beforeKeyIdentity[:], afterKeyIdentity[:]) != 1 || !os.SameFile(beforeDB, afterDB) {
		p.invalidated = true
		return ErrIncompatible
	}
	if err := p.acceptIdentity(afterKeyIdentity, afterDB); err != nil {
		return err
	}
	p.v = opened
	return nil
}

func (p *ProvisionedProvider) acceptIdentity(key [32]byte, database os.FileInfo) error {
	if p.invalidated || database == nil {
		return ErrIncompatible
	}
	if p.bound {
		if subtle.ConstantTimeCompare(p.keyIdentity[:], key[:]) != 1 || !os.SameFile(p.databaseIdentity, database) {
			p.invalidated = true
			return ErrIncompatible
		}
		return nil
	}
	p.keyIdentity = key
	p.databaseIdentity = database
	p.bound = true
	return nil
}

func keyIdentity(key *[32]byte) [32]byte {
	mac := hmac.New(sha256.New, key[:])
	_, _ = mac.Write([]byte("cm/credentialbroker/service/key-identity/v1"))
	var tag [32]byte
	copy(tag[:], mac.Sum(nil))
	return tag
}

func clearKey(key *[32]byte) {
	for i := range key {
		key[i] = 0
	}
}

func (p *ProvisionedProvider) BindScope(scope vault.Scope) (ScopedOperations, error) {
	if p == nil || p.authorizer == nil {
		return nil, ErrUnauthorized
	}
	if scope.Domain == "" || scope.Account == "" || scope.Name == "" {
		return nil, vault.ErrInvalidRequest
	}
	return &scopedOperations{provider: p, scope: scope}, nil
}

type scopedOperations struct {
	provider *ProvisionedProvider
	scope    vault.Scope
}

func (s *scopedOperations) perform(ctx context.Context, operation Operation, fn func(*vault.Vault) error) error {
	if s == nil || s.provider == nil || s.provider.authorizer == nil || ctx == nil || ctx.Err() != nil {
		return ErrUnauthorized
	}
	if err := s.provider.authorizer.AuthorizeScoped(ctx, operation, s.scope); err != nil {
		return ErrUnauthorized
	}
	if ctx.Err() != nil {
		return ErrUnauthorized
	}
	s.provider.mu.Lock()
	defer s.provider.mu.Unlock()
	if ctx.Err() != nil {
		return ErrUnauthorized
	}
	if err := s.provider.verifyLocked(ctx); err != nil {
		return err
	}
	if ctx.Err() != nil {
		return ErrUnavailable
	}
	if s.provider.v == nil {
		return ErrUnavailable
	}
	err := fn(s.provider.v)
	if errors.Is(err, vault.ErrStorage) || errors.Is(err, vault.ErrIntegrity) || errors.Is(err, vault.ErrIncompatible) {
		s.provider.v = nil
		if errors.Is(err, vault.ErrIntegrity) || errors.Is(err, vault.ErrIncompatible) {
			s.provider.invalidated = true
		}
		return classifyStorageError(err)
	}
	return err
}

func (s *scopedOperations) State(ctx context.Context) (vault.State, error) {
	var state vault.State
	err := s.perform(ctx, OperationState, func(v *vault.Vault) (err error) {
		state, err = v.State(ctx, s.scope)
		return err
	})
	if err != nil {
		return vault.State{}, err
	}
	return state, err
}

func (s *scopedOperations) mutate(ctx context.Context, operation Operation, fn func(*vault.Vault) (vault.Result, error)) (vault.Result, error) {
	var result vault.Result
	err := s.perform(ctx, operation, func(v *vault.Vault) (err error) {
		result, err = fn(v)
		return err
	})
	if err != nil {
		return vault.Result{}, err
	}
	return result, err
}

func (s *scopedOperations) Register(ctx context.Context, requestID string) (vault.Result, error) {
	return s.mutate(ctx, OperationRegister, func(v *vault.Vault) (vault.Result, error) {
		return v.Register(ctx, s.scope, requestID)
	})
}

func (s *scopedOperations) Keep(ctx context.Context, expected vault.Expected, requestID string) (vault.Result, error) {
	return s.mutate(ctx, OperationKeep, func(v *vault.Vault) (vault.Result, error) {
		return v.Keep(ctx, s.scope, expected, requestID)
	})
}

func (s *scopedOperations) Set(ctx context.Context, expected vault.Expected, requestID string, secret vault.Secret) (vault.Result, error) {
	return s.mutate(ctx, OperationSet, func(v *vault.Vault) (vault.Result, error) {
		return v.Set(ctx, s.scope, expected, requestID, secret)
	})
}

func (s *scopedOperations) Clear(ctx context.Context, expected vault.Expected, requestID string) (vault.Result, error) {
	return s.mutate(ctx, OperationClear, func(v *vault.Vault) (vault.Result, error) {
		return v.Clear(ctx, s.scope, expected, requestID)
	})
}

func (s *scopedOperations) Revoke(ctx context.Context, expected vault.Expected, requestID string, revision int64) (vault.Result, error) {
	return s.mutate(ctx, OperationRevoke, func(v *vault.Vault) (vault.Result, error) {
		return v.Revoke(ctx, s.scope, expected, requestID, revision)
	})
}

func (s *scopedOperations) Pin(ctx context.Context, expected vault.Expected, requestID string, revision int64) (vault.Result, error) {
	return s.mutate(ctx, OperationPin, func(v *vault.Vault) (vault.Result, error) {
		return v.Pin(ctx, s.scope, expected, requestID, revision)
	})
}

func (s *scopedOperations) Unpin(ctx context.Context, expected vault.Expected, requestID string) (vault.Result, error) {
	return s.mutate(ctx, OperationUnpin, func(v *vault.Vault) (vault.Result, error) {
		return v.Unpin(ctx, s.scope, expected, requestID)
	})
}
