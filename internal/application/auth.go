package application

import (
	"context"
	"errors"
	"fmt"
	"strings"

	"go.mewis.me/codemcp/internal/auth"
	"go.mewis.me/codemcp/internal/capability"
	"go.mewis.me/codemcp/internal/config"
	"go.mewis.me/codemcp/internal/diagnostic"
	"go.mewis.me/codemcp/internal/secretstore"
	tracepkg "go.mewis.me/codemcp/internal/trace"
)

type AuthStatus struct {
	MCPEnabled              bool `json:"mcp_enabled"`
	MCPConfigured           bool `json:"mcp_configured"`
	MCPLegacyBearer         bool `json:"mcp_legacy_bearer"`
	CloudflareEnabled       bool `json:"cloudflare_enabled"`
	CloudflareConfigured    bool `json:"cloudflare_configured"`
	CloudflareLegacyBearer  bool `json:"cloudflare_legacy_bearer"`
	UnauthenticatedLoopback bool `json:"unauthenticated_loopback"`
	CleartextHTTP           bool `json:"cleartext_http"`
	RuntimeSyncPending      bool `json:"runtime_sync_pending,omitempty"`
}

type AuthRotationResult struct {
	Token  string     `json:"token"`
	Status AuthStatus `json:"status"`
}

func BindAuthOperations(dispatcher *Dispatcher) error {
	if dispatcher == nil {
		return errors.New("operation dispatcher is nil")
	}
	bindings := []struct {
		id      capability.ID
		handler OperationHandler
	}{
		{capability.AuthStatus, func(ctx context.Context, _ any) (any, error) {
			return GetAuthStatusContext(ctx)
		}},
		{capability.AuthMCPRotate, func(ctx context.Context, _ any) (any, error) {
			token, status, err := RotateAuthToken(ctx, "mcp")
			return AuthRotationResult{Token: token, Status: status}, err
		}},
		{capability.AuthMCPEnable, func(ctx context.Context, _ any) (any, error) {
			return SetAuthEnabled(ctx, "mcp", true)
		}},
		{capability.AuthMCPDisable, func(ctx context.Context, _ any) (any, error) {
			return SetAuthEnabled(ctx, "mcp", false)
		}},
	}
	for _, binding := range bindings {
		if err := dispatcher.Register(binding.id, binding.handler); err != nil {
			return err
		}
	}
	return nil
}

func GetAuthStatus() (AuthStatus, error) {
	return GetAuthStatusContext(context.Background())
}

func GetAuthStatusContext(ctx context.Context) (AuthStatus, error) {
	span := tracepkg.Start(ctx, "AUTH", "auth.status", "Loading authentication status")
	cfg, _, err := loadConfigTraced(ctx, "auth.status.config.load", "Loading configuration for authentication status")
	if err != nil {
		span.FailMessage("Authentication status load failed", err)
		return AuthStatus{}, err
	}
	status := authStatus(cfg)
	span.EndMessage("Authentication status loaded", tracepkg.Bool("mcp_enabled", status.MCPEnabled), tracepkg.Bool("mcp_configured", status.MCPConfigured), tracepkg.Bool("unauthenticated_loopback", status.UnauthenticatedLoopback), tracepkg.Bool("cleartext_http", status.CleartextHTTP))
	return status, nil
}

func RotateAuthToken(ctx context.Context, kind string) (string, AuthStatus, error) {
	return rotateAuthTokenWithSave(ctx, kind, nil)
}

func RecoverAuthToken(ctx context.Context, kind string) (string, AuthStatus, error) {
	return rotateAuthToken(ctx, kind, true, nil)
}

func rotateAuthTokenWithSave(ctx context.Context, kind string, save func(config.Config) error) (string, AuthStatus, error) {
	return rotateAuthToken(ctx, kind, false, save)
}

func rotateAuthToken(ctx context.Context, kind string, recoverCredential bool, save func(config.Config) error) (string, AuthStatus, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	span := tracepkg.Start(ctx, "AUTH", "auth.token.rotate", "Rotating authentication token", tracepkg.String("requested_kind", kind))
	normalizeSpan := tracepkg.Start(ctx, "AUTH", "auth.kind.normalize", "Normalizing authentication kind", tracepkg.String("input", kind))
	kind, err := normalizeAuthKind(kind)
	if err != nil {
		normalizeSpan.FailMessage("Authentication kind normalization failed", err)
		span.FailMessage("Authentication token rotation failed", err)
		return "", AuthStatus{}, err
	}
	normalizeSpan.EndMessage("Authentication kind normalized", tracepkg.String("kind", kind))
	root := config.RootPath()
	if err := config.ValidateExistingRootState(root); err != nil {
		span.FailMessage("Authentication token rotation failed", err)
		return "", AuthStatus{}, err
	}
	var token string
	var status AuthStatus
	err = withStaticSettingTransaction(func() error {
		if err := config.ValidateExistingRootState(root); err != nil {
			return err
		}
		loader := config.Load
		if recoverCredential && kind == "cloudflare" {
			loader = config.LoadForCloudflareAuthRecovery
		}
		previous, _, err := loadConfigWithTracedLoader(ctx, "auth.config.load", "Loading configuration for authentication", loader)
		if err != nil {
			return err
		}
		current, currentErr := auth.LoadToken(root, kind)
		if currentErr != nil && !errors.Is(currentErr, secretstore.ErrNotFound) {
			return currentErr
		}
		expectedHash := authTokenHash(previous, kind)
		if expectedHash != "" {
			if (currentErr != nil || !auth.VerifyToken(current, expectedHash)) && !recoverCredential {
				return credentialRecoveryDiagnostic(kind, false, currentErr)
			}
		} else if currentErr == nil && !recoverCredential {
			return credentialRecoveryDiagnostic(kind, true, nil)
		}
		observedHash := ""
		if currentErr == nil {
			observedHash = auth.HashToken(current)
		}
		cfg := previous
		generateSpan := tracepkg.Start(ctx, "AUTH", "auth.token.generate", "Generating authentication token", tracepkg.String("kind", kind))
		token = auth.GenerateToken(kind)
		generateSpan.EndMessage("Authentication token generated", tracepkg.String("kind", kind), tracepkg.Bool("generated", true))
		hashSpan := tracepkg.Start(ctx, "AUTH", "auth.token.hash", "Hashing authentication token", tracepkg.String("kind", kind))
		hash := auth.HashToken(token)
		hashSpan.EndMessage("Authentication token hashed", tracepkg.String("kind", kind))
		setAuthToken(&cfg, kind, hash)
		validateSpan := tracepkg.Start(ctx, "AUTH", "auth.config.validate", "Validating authentication configuration", tracepkg.String("kind", kind))
		if err := config.Validate(cfg); err != nil {
			validateSpan.FailMessage("Authentication configuration validation failed", err)
			return err
		}
		validateSpan.EndMessage("Authentication configuration validated", tracepkg.String("kind", kind))
		if err := auth.MutateToken(root, kind, auth.TokenMutation{
			Operation: secretstore.MutationSet, Value: token, ExpectedHash: observedHash,
		}); err != nil {
			return err
		}
		if _, _, err := saveConfigMutation(ctx, previous, cfg, save); err != nil {
			committed, loadErr := config.Load()
			if loadErr != nil {
				return errors.Join(err, fmt.Errorf("verify persisted MCP credential revision: %w", loadErr), ErrConfigReconciliationRequired)
			}
			if authTokenHash(committed, kind) == hash {
				stored, credentialErr := auth.LoadToken(root, kind)
				if credentialErr != nil || stored != token {
					return errors.Join(err, credentialErr, errors.New("persisted MCP credential cannot be verified"), ErrConfigReconciliationRequired)
				}
				status = authStatus(committed)
				status.RuntimeSyncPending = true
				return nil
			}
			if authTokenHash(committed, kind) != expectedHash {
				return errors.Join(err, fmt.Errorf("%s credential revision changed during persistence", kind), ErrConfigReconciliationRequired)
			}
			rollback := auth.TokenMutation{Operation: secretstore.MutationClear, ExpectedHash: hash}
			if currentErr == nil {
				rollback.Operation = secretstore.MutationSet
				rollback.Value = current
			}
			return errors.Join(err, auth.MutateToken(root, kind, rollback))
		}
		status = authStatus(cfg)
		return nil
	})
	if err != nil {
		span.FailMessage("Authentication token rotation failed", err)
		if status.MCPConfigured {
			return token, status, err
		}
		return "", AuthStatus{}, err
	}
	span.EndMessage("Authentication token persisted", tracepkg.String("kind", kind), tracepkg.Bool("enabled", authEnabled(status, kind)), tracepkg.Bool("configured", authConfigured(status, kind)), tracepkg.Bool("runtime_sync_pending", status.RuntimeSyncPending))
	return token, status, nil
}

func credentialRecoveryDiagnostic(kind string, orphaned bool, cause error) error {
	label := "MCP"
	command := "cm transport http auth rotate --recover"
	if kind == "cloudflare" {
		label = "cloudflare"
		command = "cm transport cloudflare auth rotate --recover"
	}
	summary := fmt.Sprintf("configured %s credential is missing or inconsistent", label)
	legacy := fmt.Sprintf("configured %s credential is missing or inconsistent; explicit recovery required", label)
	if kind == "mcp" {
		legacy = "configured MCP credential is missing or inconsistent; run cm auth mcp create --recover to explicitly replace it"
	}
	if orphaned {
		summary = fmt.Sprintf("orphaned %s credential exists", label)
		legacy = fmt.Sprintf("orphaned %s credential exists; explicit recovery required", label)
		if kind == "mcp" {
			legacy = "orphaned MCP credential exists; run cm auth mcp create --recover to explicitly replace it"
		}
	}
	return &diagnostic.Error{
		Title:   "Authentication credential recovery required",
		Summary: summary,
		Details: []string{"Recovery replaces the current credential; clients using the previous credential must be reconfigured."},
		Actions: []diagnostic.Action{{Title: "Explicitly replace the credential", Command: command}},
		Cause:   errors.Join(errors.New(legacy), cause),
	}
}

func SetAuthEnabled(ctx context.Context, kind string, enabled bool) (AuthStatus, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	span := tracepkg.Start(ctx, "AUTH", "auth.state.set", "Setting authentication state", tracepkg.String("requested_kind", kind), tracepkg.Bool("enabled", enabled))
	normalizeSpan := tracepkg.Start(ctx, "AUTH", "auth.kind.normalize", "Normalizing authentication kind", tracepkg.String("input", kind))
	kind, err := normalizeAuthKind(kind)
	if err != nil {
		normalizeSpan.FailMessage("Authentication kind normalization failed", err)
		span.FailMessage("Authentication state update failed", err)
		return AuthStatus{}, err
	}
	normalizeSpan.EndMessage("Authentication kind normalized", tracepkg.String("kind", kind))
	if err := config.ValidateExistingRootState(config.RootPath()); err != nil {
		span.FailMessage("Authentication state update failed", err)
		return AuthStatus{}, err
	}
	if enabled {
		cfg, _, err := loadConfigTraced(ctx, "auth.state.config.load", "Loading configuration before authentication enable")
		if err != nil {
			span.FailMessage("Authentication state update failed", err)
			return AuthStatus{}, err
		}
		if err := validateStoredAuthToken(config.RootPath(), kind, authTokenHash(cfg, kind)); err != nil {
			span.FailMessage("Authentication state update failed", err)
			return AuthStatus{}, err
		}
	}
	key := "transports.http.mcp.auth.enabled"
	if kind == "cloudflare" {
		key = "transports.cloudflare.auth.enabled"
	}
	applied, err := NewSettingService().Apply(ctx, []SettingChange{{Key: key, Value: fmt.Sprint(enabled)}})
	if err != nil {
		span.FailMessage("Authentication state update failed", err)
		return AuthStatus{}, err
	}
	status := authStatus(applied.Config)
	span.EndMessage("Authentication state updated", tracepkg.String("kind", kind), tracepkg.Bool("enabled", authEnabled(status, kind)), tracepkg.Bool("configured", authConfigured(status, kind)), tracepkg.Bool("runtime_reloaded", applied.RuntimeReloaded))
	return status, nil
}

func normalizeAuthKind(kind string) (string, error) {
	kind = strings.ToLower(strings.TrimSpace(kind))
	if kind != "mcp" && kind != "cloudflare" {
		return "", fmt.Errorf("unsupported auth kind: %s", kind)
	}
	return kind, nil
}

func authStatus(cfg config.Config) AuthStatus {
	return AuthStatus{
		MCPEnabled: cfg.HTTP.MCP.Auth.Enabled, MCPConfigured: cfg.HTTP.MCP.Auth.TokenHash != "", MCPLegacyBearer: cfg.HTTP.MCP.Auth.LegacyBearer,
		CloudflareEnabled: cfg.Integrations.Cloudflare.Auth.Enabled, CloudflareConfigured: cfg.Integrations.Cloudflare.Auth.TokenHash != "", CloudflareLegacyBearer: cfg.Integrations.Cloudflare.Auth.LegacyBearer,
		UnauthenticatedLoopback: config.UnauthenticatedLoopbackActive(cfg),
		CleartextHTTP:           config.CleartextHTTPActive(cfg),
	}
}

func authEnabled(status AuthStatus, kind string) bool {
	if kind == "cloudflare" {
		return status.CloudflareEnabled
	}
	return status.MCPEnabled
}

func authConfigured(status AuthStatus, kind string) bool {
	if kind == "cloudflare" {
		return status.CloudflareConfigured
	}
	return status.MCPConfigured
}

func authTokenHash(cfg config.Config, kind string) string {
	if kind == "cloudflare" {
		return cfg.Integrations.Cloudflare.Auth.TokenHash
	}
	return cfg.HTTP.MCP.Auth.TokenHash
}

func setAuthToken(cfg *config.Config, kind, hash string) {
	if kind == "cloudflare" {
		cfg.Integrations.Cloudflare.Auth.TokenHash = hash
		cfg.Integrations.Cloudflare.Auth.Enabled = true
		return
	}
	cfg.HTTP.MCP.Auth.TokenHash = hash
	cfg.HTTP.MCP.Auth.Enabled = true
}
