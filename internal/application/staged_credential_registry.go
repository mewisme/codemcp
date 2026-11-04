package application

import (
	"context"
	"errors"
	"fmt"
	"path/filepath"
	"strings"

	"go.mewis.me/codemcp/internal/configformat"
	"go.mewis.me/codemcp/internal/secretstore"
	tracepkg "go.mewis.me/codemcp/internal/trace"
)

// StagedCredentialAuthorization must be supplied by a trusted Go caller that
// has already enforced the principal, approval and account scope. No default
// permissive policy exists, and this opt-in API is not a transport endpoint.
type StagedCredentialAuthorization func(context.Context, string, secretstore.Domain, string) error

var ErrStagedCredentialApproval = errors.New("credential registry operation requires trusted approval")

type StagedCredentialService struct {
	root      string
	authorize StagedCredentialAuthorization
}

type StagedCredentialOverview struct {
	SchemaVersion   int  `json:"schema_version"`
	Accounts        int  `json:"accounts"`
	Revisions       int  `json:"revisions"`
	VerifiedBatches int  `json:"verified_batches"`
	Active          bool `json:"active"`
}

func NewStagedCredentialService(root string, authorization StagedCredentialAuthorization) (*StagedCredentialService, error) {
	if authorization == nil {
		return nil, ErrStagedCredentialApproval
	}
	if strings.TrimSpace(root) == "" {
		return nil, errors.New("credential registry root is required")
	}
	absolute, err := filepath.Abs(root)
	if err != nil {
		return nil, err
	}
	if !configformat.IsManagedRoot(absolute) {
		return nil, fmt.Errorf("%w: managed configuration root is unavailable", secretstore.ErrRegistryRecoveryRequired)
	}
	return &StagedCredentialService{root: filepath.Clean(absolute), authorize: authorization}, nil
}

func (s *StagedCredentialService) open(ctx context.Context, operation string, scope secretstore.Domain, account string) (*secretstore.CredentialRegistry, error) {
	if s == nil || s.authorize == nil || ctx == nil {
		auditStagedCredentialEvent(ctx, operation, "denied", 0)
		return nil, ErrStagedCredentialApproval
	}
	if err := s.authorize(ctx, operation, scope, account); err != nil {
		// Do not propagate arbitrary authorization error text, which might
		// contain a secret, principal name or external approval payload.
		auditStagedCredentialEvent(ctx, operation, "denied", 0)
		return nil, ErrStagedCredentialApproval
	}
	auditStagedCredentialEvent(ctx, operation, "authorized", 0)
	registry, err := secretstore.OpenCredentialRegistry(s.root)
	if err != nil {
		auditStagedCredentialEvent(ctx, operation, "unavailable", 0)
		return nil, err
	}
	if _, err := registry.VerifyIntegrity(ctx); err != nil {
		_ = registry.Close()
		auditStagedCredentialEvent(ctx, operation, "unavailable", 0)
		return nil, err
	}
	selected, err := secretstore.SQLiteBackendSelected(s.root)
	if err != nil {
		_ = registry.Close()
		return nil, err
	}
	active, err := registry.ActiveMigrationBatchCount(ctx)
	if err != nil || selected != (active > 0) {
		_ = registry.Close()
		return nil, fmt.Errorf("%w: credential backend selection is incomplete: %v", secretstore.ErrRegistryRecoveryRequired, err)
	}
	return registry, nil
}

// Staged operation traces intentionally contain no raw scope, account,
// value, request ID or arbitrary error text. Successful SQLite mutations
// additionally persist HMAC-keyed, timestamped revision receipts.
func auditStagedCredentialEvent(ctx context.Context, operation, outcome string, revision int64) {
	fields := []tracepkg.Field{tracepkg.String("operation", operation), tracepkg.String("outcome", outcome)}
	if revision > 0 {
		fields = append(fields, tracepkg.Int64("revision", revision))
	}
	tracepkg.Emit(ctx, "CREDENTIAL", "credential.staged.audit", "Staged credential operation", fields...)
}

func (s *StagedCredentialService) Overview(ctx context.Context) (StagedCredentialOverview, error) {
	registry, err := s.open(ctx, "overview", "", "")
	if err != nil {
		return StagedCredentialOverview{}, err
	}
	defer registry.Close()
	integrity, err := registry.VerifyIntegrity(ctx)
	if err != nil {
		return StagedCredentialOverview{}, err
	}
	count, err := registry.VerifiedMigrationBatchCount(ctx)
	if err != nil {
		return StagedCredentialOverview{}, err
	}
	active, err := registry.ActiveMigrationBatchCount(ctx)
	if err != nil {
		return StagedCredentialOverview{}, err
	}
	if active > 0 {
		if err := secretstore.VerifyActivatedSQLiteBackend(s.root); err != nil {
			return StagedCredentialOverview{}, err
		}
	}
	return StagedCredentialOverview{SchemaVersion: 1, Accounts: integrity.Accounts, Revisions: integrity.Revisions, VerifiedBatches: count, Active: active > 0}, nil
}

func (s *StagedCredentialService) List(ctx context.Context, scope secretstore.Domain) ([]secretstore.CredentialInventoryItem, error) {
	registry, err := s.open(ctx, "list", scope, "")
	if err != nil {
		return nil, err
	}
	defer registry.Close()
	all, err := registry.Inventory(ctx)
	if err != nil {
		return nil, err
	}
	if scope == "" {
		return all, nil
	}
	filtered := make([]secretstore.CredentialInventoryItem, 0)
	for _, item := range all {
		if item.Scope == scope {
			filtered = append(filtered, item)
		}
	}
	return filtered, nil
}

func (s *StagedCredentialService) Status(ctx context.Context, scope secretstore.Domain, account string) (secretstore.CredentialInventoryItem, error) {
	registry, err := s.open(ctx, "status", scope, account)
	if err != nil {
		return secretstore.CredentialInventoryItem{}, err
	}
	defer registry.Close()
	return registry.CredentialStatus(ctx, scope, account)
}

func (s *StagedCredentialService) Rotate(ctx context.Context, scope secretstore.Domain, account, value string, expected int64, requestID string) (secretstore.CredentialReceipt, error) {
	registry, err := s.open(ctx, "rotate", scope, account)
	if err != nil {
		return secretstore.CredentialReceipt{}, err
	}
	defer registry.Close()
	receipt, err := registry.PutCredential(ctx, scope, account, value, expected, requestID)
	if err != nil {
		auditStagedCredentialEvent(ctx, "rotate", "rejected", 0)
	} else {
		auditStagedCredentialEvent(ctx, "rotate", "committed", receipt.Revision)
	}
	return receipt, err
}

func (s *StagedCredentialService) Pin(ctx context.Context, scope secretstore.Domain, account string, revision, expected int64, requestID string) (secretstore.CredentialReceipt, error) {
	registry, err := s.open(ctx, "pin", scope, account)
	if err != nil {
		return secretstore.CredentialReceipt{}, err
	}
	defer registry.Close()
	receipt, err := registry.PinCredentialRevision(ctx, scope, account, revision, expected, requestID)
	if err != nil {
		auditStagedCredentialEvent(ctx, "pin", "rejected", 0)
	} else {
		auditStagedCredentialEvent(ctx, "pin", "committed", receipt.Revision)
	}
	return receipt, err
}

func (s *StagedCredentialService) Clear(ctx context.Context, scope secretstore.Domain, account string, expected int64, requestID string) (secretstore.CredentialReceipt, error) {
	registry, err := s.open(ctx, "clear", scope, account)
	if err != nil {
		return secretstore.CredentialReceipt{}, err
	}
	defer registry.Close()
	receipt, err := registry.ClearCredential(ctx, scope, account, expected, requestID)
	if err != nil {
		auditStagedCredentialEvent(ctx, "clear", "rejected", 0)
	} else {
		auditStagedCredentialEvent(ctx, "clear", "committed", receipt.Revision)
	}
	return receipt, err
}

func (s *StagedCredentialService) Revoke(ctx context.Context, scope secretstore.Domain, account string, expected int64, requestID string) error {
	registry, err := s.open(ctx, "revoke", scope, account)
	if err != nil {
		return err
	}
	defer registry.Close()
	auditStagedCredentialEvent(ctx, "revoke", "remote_verification_required", 0)
	return errors.New("remote revocation must be verified independently before an explicit local Clear")
}
