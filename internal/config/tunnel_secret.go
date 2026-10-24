package config

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"

	"go.mewis.me/codemcp/internal/configformat"
	"go.mewis.me/codemcp/internal/secretstore"
	"go.mewis.me/codemcp/internal/tunnel"
)

type tunnelSecret struct {
	Version              int                `json:"version"`
	RuntimeKeyConfigured bool               `json:"runtime_key_configured,omitempty"`
	APIKey               string             `json:"api_key,omitempty"`
	Admin                *tunnelAdminSecret `json:"admin,omitempty"`
}

type tunnelAdminSecret struct {
	KeyConfigured  bool   `json:"key_configured,omitempty"`
	Enabled        *bool  `json:"enabled,omitempty"`
	OrganizationID string `json:"organization_id,omitempty"`
	WorkspaceID    string `json:"workspace_id,omitempty"`
	TenantID       string `json:"tenant_id,omitempty"`
	Verified       bool   `json:"verified,omitempty"`
	ReadAccess     bool   `json:"read_access,omitempty"`
	ManageAccess   bool   `json:"manage_access,omitempty"`
}

const tunnelSecretVersion = 1

type TunnelCredentialOperation string

const (
	TunnelCredentialKeep   TunnelCredentialOperation = "keep"
	TunnelCredentialSet    TunnelCredentialOperation = "set"
	TunnelCredentialClear  TunnelCredentialOperation = "clear"
	TunnelCredentialRevoke TunnelCredentialOperation = "revoke"
)

type TunnelCredentialMutation struct {
	Operation TunnelCredentialOperation
	Value     string
}

type TunnelCredentialMutations struct {
	RuntimeKey TunnelCredentialMutation
	AdminKey   TunnelCredentialMutation
}

var (
	tunnelRuntimeSecretName = secretstore.AccountName(secretstore.DomainTunnel, "runtime-key")
	tunnelAdminSecretName   = secretstore.AccountName(secretstore.DomainTunnel, "admin-key")
)

func TunnelSecretPath() string { return configformat.StructuredPath(RootPath(), "tunnel") }

func TunnelSecretEntries(root string) ([]string, error) {
	stored, err := loadTunnelSecretAt(configformat.StructuredPath(root, "tunnel"))
	if err != nil {
		return nil, err
	}
	entries := []string{}
	if stored.RuntimeKeyConfigured {
		entries = append(entries, tunnelRuntimeSecretName)
	}
	if stored.Admin != nil && stored.Admin.KeyConfigured {
		entries = append(entries, tunnelAdminSecretName)
	}
	return entries, nil
}

func loadTunnelSecretAt(path string) (tunnelSecret, error) {
	data, _, err := readConfigFile(path)
	if err != nil {
		if os.IsNotExist(err) {
			return tunnelSecret{}, nil
		}
		return tunnelSecret{}, err
	}
	var secret tunnelSecret
	if err := configformat.Unmarshal(configformat.JSON, data, &secret); err != nil {
		return tunnelSecret{}, err
	}
	if secret.Version != 0 && secret.Version != tunnelSecretVersion {
		return tunnelSecret{}, fmt.Errorf("unsupported tunnel state version: %d", secret.Version)
	}
	store := secretstore.New(filepath.Dir(path))
	for _, item := range []struct {
		name       string
		configured bool
		legacy     string
	}{
		{tunnelRuntimeSecretName, secret.RuntimeKeyConfigured, secret.APIKey},
		{tunnelAdminSecretName, secret.Admin != nil && secret.Admin.KeyConfigured, ""},
	} {
		if item.configured {
			continue
		}
		if value, err := store.Get(item.name); err == nil {
			if item.legacy != "" && !secretstore.IsMarker(item.legacy) && value == item.legacy {
				continue
			}
			return tunnelSecret{}, fmt.Errorf("tunnel credential metadata is reset while %s remains; explicit recovery required", item.name)
		} else if !errors.Is(err, secretstore.ErrNotFound) {
			return tunnelSecret{}, fmt.Errorf("inspect unconfigured tunnel credential %s: %w", item.name, err)
		}
	}
	secret.Version = tunnelSecretVersion
	if secret.Admin != nil && !tunnelAdminProofScopeValid(secret.Admin) {
		secret.Admin.Verified = false
		secret.Admin.ReadAccess = false
		secret.Admin.ManageAccess = false
	}
	return secret, nil
}

func tunnelAdminProofScopeValid(admin *tunnelAdminSecret) bool {
	if admin == nil || !admin.KeyConfigured {
		return false
	}
	return tunnel.ValidateAdminScope(tunnel.AdminScope{
		OrganizationID: admin.OrganizationID,
		WorkspaceID:    admin.WorkspaceID,
		TenantID:       admin.TenantID,
	}) == nil
}

func requireMatchingTunnelAdminVerification(path string, cfg tunnel.Config) error {
	stored, err := loadTunnelSecretAt(path)
	if err != nil {
		return err
	}
	if !cfg.Admin.Verified || stored.Admin == nil || !tunnelAdminProofScopeValid(stored.Admin) ||
		tunnel.AdminScopeFromConfig(cfg) != (tunnel.AdminScope{
			OrganizationID: stored.Admin.OrganizationID,
			WorkspaceID:    stored.Admin.WorkspaceID,
			TenantID:       stored.Admin.TenantID,
		}) {
		return errors.New("tunnel admin verification requires the configured credential and unchanged scope")
	}
	key, err := secretstore.New(filepath.Dir(path)).Get(tunnelAdminSecretName)
	if err != nil {
		return fmt.Errorf("inspect tunnel admin credential before verification persistence: %w", err)
	}
	if strings.TrimSpace(cfg.Admin.Key) == "" || cfg.Admin.Key != key {
		return errors.New("tunnel admin verification credential changed since remote verification")
	}
	return nil
}

type tunnelSecretLoadPolicy struct {
	allowMissingRuntime bool
	allowMissingAdmin   bool
}

func loadTunnelSecretsWithPolicy(path string, cfg *tunnel.Config, legacyRuntime, legacyAdmin string, legacyRuntimeConfigured, legacyAdminConfigured bool, policy tunnelSecretLoadPolicy) (bool, error) {
	stored, err := loadTunnelSecretAt(path)
	if err != nil {
		return false, err
	}
	tunnel.InvalidateAdminVerification(cfg)
	if stored.APIKey == secretFileMarker {
		stored.APIKey = ""
	}
	if stored.Admin != nil {
		if stored.Admin.Enabled != nil {
			tunnel.SetAdminEnabled(cfg, *stored.Admin.Enabled)
		}
		cfg.Admin.OrganizationID = stored.Admin.OrganizationID
		cfg.Admin.WorkspaceID = stored.Admin.WorkspaceID
		cfg.Admin.TenantID = stored.Admin.TenantID
		cfg.Admin.Verified = stored.Admin.Verified || stored.Admin.ReadAccess || stored.Admin.ManageAccess
		cfg.Admin.ReadAccess = stored.Admin.ReadAccess
		cfg.Admin.ManageAccess = stored.Admin.ManageAccess
	}
	if stored.APIKey != "" {
		legacyRuntime = stored.APIKey
	}
	store := secretstore.New(filepath.Dir(path))
	runtimeConfigured := stored.RuntimeKeyConfigured || legacyRuntimeConfigured
	runtimeKey, runtimeMigration, err := resolveStoredSecret(store, tunnelRuntimeSecretName, runtimeConfigured, legacyRuntime, "tunnel runtime key", policy.allowMissingRuntime)
	if err != nil {
		return false, err
	}
	adminConfigured := (stored.Admin != nil && stored.Admin.KeyConfigured) || legacyAdminConfigured
	adminKey, adminMigration, err := resolveStoredSecret(store, tunnelAdminSecretName, adminConfigured, legacyAdmin, "tunnel admin key", policy.allowMissingAdmin)
	if err != nil {
		return false, err
	}
	cfg.APIKey = runtimeKey
	cfg.Admin.Key = adminKey
	if strings.TrimSpace(adminKey) == "" || tunnel.ValidateAdminScope(tunnel.AdminScopeFromConfig(*cfg)) != nil {
		tunnel.InvalidateAdminVerification(cfg)
	}
	return runtimeMigration || adminMigration || stored.APIKey != "" || legacyRuntimeConfigured || legacyAdminConfigured, nil
}

func resolveStoredSecret(store *secretstore.Store, name string, configured bool, legacy, label string, allowMissing bool) (string, bool, error) {
	if configured {
		value, err := store.Get(name)
		if err == nil {
			return value, legacy != "", nil
		}
		if !errors.Is(err, secretstore.ErrNotFound) {
			return "", false, fmt.Errorf("load %s from secret file store: %w", label, err)
		}
		if legacy == "" {
			if allowMissing {
				return "", false, nil
			}
			return "", false, fmt.Errorf("%s is configured but missing from secret file store", label)
		}
	}
	if legacy != "" {
		return legacy, true, nil
	}
	return "", false, nil
}

func saveTunnelSecretAt(path string, cfg tunnel.Config) error {
	previous, err := loadTunnelSecretAt(path)
	if err != nil {
		return err
	}
	mutations := TunnelCredentialMutations{}
	if _, _, err := readConfigFile(path); err == nil {
		if cfg.APIKey != "" && !previous.RuntimeKeyConfigured && previous.APIKey == "" {
			return errors.New("tunnel runtime key is not configured; use an explicit Set operation")
		}
		if cfg.Admin.Key != "" && (previous.Admin == nil || !previous.Admin.KeyConfigured) {
			return errors.New("tunnel admin key is not configured; use an explicit Set operation")
		}
		mutations.RuntimeKey.Operation = TunnelCredentialKeep
		mutations.AdminKey.Operation = TunnelCredentialKeep
	} else if errors.Is(err, os.ErrNotExist) {
		store := secretstore.New(filepath.Dir(path))
		for _, item := range []struct{ name, value string }{
			{tunnelRuntimeSecretName, cfg.APIKey},
			{tunnelAdminSecretName, cfg.Admin.Key},
		} {
			if existing, getErr := store.Get(item.name); getErr == nil {
				if item.value == "" || existing != item.value {
					return fmt.Errorf("tunnel credential %s exists without matching state; explicit recovery required", item.name)
				}
			} else if !errors.Is(getErr, secretstore.ErrNotFound) {
				return fmt.Errorf("inspect tunnel credential %s before initialization: %w", item.name, getErr)
			}
		}
		mutations.RuntimeKey = implicitTunnelCredentialMutation(cfg.APIKey)
		mutations.AdminKey = implicitTunnelCredentialMutation(cfg.Admin.Key)
	} else {
		return err
	}
	return saveTunnelSecretAtWithMutations(path, cfg, mutations)
}

func implicitTunnelCredentialMutation(value string) TunnelCredentialMutation {
	if strings.TrimSpace(value) == "" {
		return TunnelCredentialMutation{Operation: TunnelCredentialKeep}
	}
	return TunnelCredentialMutation{Operation: TunnelCredentialSet, Value: value}
}

func validateTunnelCredentialMutation(name string, mutation TunnelCredentialMutation) error {
	switch mutation.Operation {
	case "", TunnelCredentialKeep:
		if mutation.Value == "" {
			return nil
		}
	case TunnelCredentialSet:
		if strings.TrimSpace(mutation.Value) != "" && !secretstore.IsMarker(mutation.Value) && !strings.ContainsRune(mutation.Value, '\x00') {
			return nil
		}
	case TunnelCredentialClear:
		if mutation.Value == "" {
			return nil
		}
	case TunnelCredentialRevoke:
		return fmt.Errorf("%s revocation requires an explicit remote revoke operation before local clear", name)
	}
	return fmt.Errorf("invalid %s credential mutation: %q", name, mutation.Operation)
}

func saveTunnelSecretAtWithMutations(path string, cfg tunnel.Config, mutations TunnelCredentialMutations) error {
	return saveTunnelSecretAtWithVerification(path, cfg, mutations, false)
}

func saveTunnelSecretAtWithVerification(path string, cfg tunnel.Config, mutations TunnelCredentialMutations, verified bool) error {
	if err := validateTunnelCredentialMutation("tunnel runtime key", mutations.RuntimeKey); err != nil {
		return err
	}
	if err := validateTunnelCredentialMutation("tunnel admin key", mutations.AdminKey); err != nil {
		return err
	}
	if (mutations.RuntimeKey.Operation == TunnelCredentialSet && cfg.APIKey != mutations.RuntimeKey.Value) ||
		(mutations.RuntimeKey.Operation == TunnelCredentialClear && cfg.APIKey != "") {
		return errors.New("tunnel runtime credential value does not match explicit mutation")
	}
	if (mutations.AdminKey.Operation == TunnelCredentialSet && cfg.Admin.Key != mutations.AdminKey.Value) ||
		(mutations.AdminKey.Operation == TunnelCredentialClear && cfg.Admin.Key != "") {
		return errors.New("tunnel admin credential value does not match explicit mutation")
	}
	previous, err := loadTunnelSecretAt(path)
	if err != nil {
		return err
	}
	if (mutations.RuntimeKey.Operation == "" || mutations.RuntimeKey.Operation == TunnelCredentialKeep) && cfg.APIKey != "" && !previous.RuntimeKeyConfigured && previous.APIKey == "" {
		return errors.New("tunnel runtime key is not configured; use an explicit Set operation")
	}
	if (mutations.AdminKey.Operation == "" || mutations.AdminKey.Operation == TunnelCredentialKeep) && cfg.Admin.Key != "" && (previous.Admin == nil || !previous.Admin.KeyConfigured) {
		return errors.New("tunnel admin key is not configured; use an explicit Set operation")
	}
	store := secretstore.New(filepath.Dir(path))
	if mutations.RuntimeKey.Operation == "" || mutations.RuntimeKey.Operation == TunnelCredentialKeep {
		if previous.RuntimeKeyConfigured {
			if _, getErr := store.Get(tunnelRuntimeSecretName); errors.Is(getErr, secretstore.ErrNotFound) && previous.APIKey == "" {
				return errors.New("configured tunnel runtime key is missing; explicit set or clear required")
			} else if getErr != nil && !errors.Is(getErr, secretstore.ErrNotFound) {
				return fmt.Errorf("inspect existing tunnel runtime key: %w", getErr)
			}
		} else if previous.APIKey == "" {
			if _, getErr := store.Get(tunnelRuntimeSecretName); getErr == nil {
				return errors.New("orphaned tunnel runtime key exists; explicit set or clear required")
			} else if !errors.Is(getErr, secretstore.ErrNotFound) {
				return fmt.Errorf("inspect unconfigured tunnel runtime key: %w", getErr)
			}
		}
	}
	var currentAdminKey string
	if mutations.AdminKey.Operation == "" || mutations.AdminKey.Operation == TunnelCredentialKeep {
		if previous.Admin != nil && previous.Admin.KeyConfigured {
			currentAdminKey, err = store.Get(tunnelAdminSecretName)
			if errors.Is(err, secretstore.ErrNotFound) {
				return errors.New("configured tunnel admin key is missing; explicit set or clear required")
			}
			if err != nil {
				return fmt.Errorf("inspect existing tunnel admin key: %w", err)
			}
		} else {
			if _, getErr := store.Get(tunnelAdminSecretName); getErr == nil {
				return errors.New("orphaned tunnel admin key exists; explicit set or clear required")
			} else if !errors.Is(getErr, secretstore.ErrNotFound) {
				return fmt.Errorf("inspect unconfigured tunnel admin key: %w", getErr)
			}
		}
	}
	runtimeConfigured := previous.RuntimeKeyConfigured || previous.APIKey != ""
	adminConfigured := previous.Admin != nil && previous.Admin.KeyConfigured
	switch mutations.RuntimeKey.Operation {
	case TunnelCredentialSet:
		runtimeConfigured = true
	case TunnelCredentialClear:
		runtimeConfigured = false
	}
	switch mutations.AdminKey.Operation {
	case TunnelCredentialSet:
		adminConfigured = true
	case TunnelCredentialClear:
		adminConfigured = false
	}
	changes := make([]secretstore.Mutation, 0, 2)
	switch mutations.RuntimeKey.Operation {
	case TunnelCredentialSet:
		changes = append(changes, secretstore.Mutation{Name: tunnelRuntimeSecretName, Operation: secretstore.MutationSet, Value: mutations.RuntimeKey.Value})
	case TunnelCredentialClear:
		changes = append(changes, secretstore.Mutation{Name: tunnelRuntimeSecretName, Operation: secretstore.MutationClear})
	default:
		if previous.APIKey != "" && !secretstore.IsMarker(previous.APIKey) {
			_, getErr := secretstore.New(filepath.Dir(path)).Get(tunnelRuntimeSecretName)
			if errors.Is(getErr, secretstore.ErrNotFound) {
				changes = append(changes, secretstore.Mutation{Name: tunnelRuntimeSecretName, Operation: secretstore.MutationSet, Value: previous.APIKey})
			} else if getErr != nil {
				return fmt.Errorf("read existing tunnel runtime key before legacy migration: %w", getErr)
			}
		}
	}
	switch mutations.AdminKey.Operation {
	case TunnelCredentialSet:
		changes = append(changes, secretstore.Mutation{Name: tunnelAdminSecretName, Operation: secretstore.MutationSet, Value: mutations.AdminKey.Value})
	case TunnelCredentialClear:
		changes = append(changes, secretstore.Mutation{Name: tunnelAdminSecretName, Operation: secretstore.MutationClear})
	}
	var adminEnabled *bool
	if !tunnel.AdminEnabled(cfg) || (previous.Admin != nil && previous.Admin.Enabled != nil) {
		adminEnabled = boolRef(tunnel.AdminEnabled(cfg))
	}
	admin := &tunnelAdminSecret{
		KeyConfigured:  adminConfigured,
		Enabled:        adminEnabled,
		OrganizationID: cfg.Admin.OrganizationID,
		WorkspaceID:    cfg.Admin.WorkspaceID,
		TenantID:       cfg.Admin.TenantID,
		Verified:       cfg.Admin.Verified || cfg.Admin.ReadAccess || cfg.Admin.ManageAccess,
		ReadAccess:     cfg.Admin.ReadAccess,
		ManageAccess:   cfg.Admin.ManageAccess,
	}
	if mutations.AdminKey.Operation == TunnelCredentialSet || mutations.AdminKey.Operation == TunnelCredentialClear {
		admin.Verified = false
		admin.ReadAccess = false
		admin.ManageAccess = false
		if mutations.AdminKey.Operation == TunnelCredentialClear {
			admin.OrganizationID = ""
			admin.WorkspaceID = ""
			admin.TenantID = ""
		}
	}
	if (mutations.AdminKey.Operation == "" || mutations.AdminKey.Operation == TunnelCredentialKeep) && previous.Admin != nil && previous.Admin.KeyConfigured && cfg.Admin.Key != currentAdminKey {
		admin = previous.Admin
	}
	scopeChanged := previous.Admin != nil && (admin.OrganizationID != previous.Admin.OrganizationID ||
		admin.WorkspaceID != previous.Admin.WorkspaceID || admin.TenantID != previous.Admin.TenantID)
	if verified && (previous.Admin == nil || !previous.Admin.KeyConfigured || cfg.Admin.Key != currentAdminKey ||
		scopeChanged || !tunnelAdminProofScopeValid(admin)) {
		return errors.New("tunnel admin verification result does not match the stored credential and scope")
	}
	if !tunnelAdminProofScopeValid(admin) || scopeChanged {
		admin.Verified = false
		admin.ReadAccess = false
		admin.ManageAccess = false
	} else if !verified {
		if previous.Admin == nil || !previous.Admin.Verified {
			admin.Verified = false
		}
		if previous.Admin == nil || !previous.Admin.ReadAccess {
			admin.ReadAccess = false
		}
		if previous.Admin == nil || !previous.Admin.ManageAccess {
			admin.ManageAccess = false
		}
	}
	if !admin.KeyConfigured && admin.Enabled == nil && admin.OrganizationID == "" && admin.WorkspaceID == "" && admin.TenantID == "" && !admin.Verified && !admin.ReadAccess && !admin.ManageAccess {
		admin = nil
	}
	stored := tunnelSecret{
		Version:              tunnelSecretVersion,
		RuntimeKeyConfigured: runtimeConfigured,
		Admin:                admin,
	}
	exists := true
	if _, _, err := readConfigFile(path); err != nil {
		if !os.IsNotExist(err) {
			return err
		}
		exists = false
	}
	if exists || stored.RuntimeKeyConfigured || stored.Admin != nil || mutations.RuntimeKey.Operation == TunnelCredentialClear || mutations.AdminKey.Operation == TunnelCredentialClear {
		data, err := mergeTunnelSecretData(path, stored, cfg)
		if err != nil {
			return err
		}
		if err := writeConfigFile(path, data, 0600); err != nil {
			return err
		}
	}
	return store.ApplyMutations(changes)
}

func mergeTunnelSecretData(path string, stored tunnelSecret, runtime tunnel.Config) ([]byte, error) {
	stored.Version = tunnelSecretVersion
	overlayData, err := configformat.Marshal(configformat.JSON, stored)
	if err != nil {
		return nil, err
	}
	overlay, err := configformat.DecodeGeneric(configformat.JSON, overlayData)
	if err != nil {
		return nil, err
	}
	overlayRoot, ok := overlay.(map[string]any)
	if !ok {
		return nil, errors.New("tunnel configuration must encode as an object")
	}
	overlayRoot["runtime_key_configured"] = stored.RuntimeKeyConfigured
	overlayRoot["version"] = int64(tunnelSecretVersion)
	if stored.Admin != nil {
		admin := map[string]any{
			"key_configured":  stored.Admin.KeyConfigured,
			"organization_id": stored.Admin.OrganizationID,
			"workspace_id":    stored.Admin.WorkspaceID,
			"tenant_id":       stored.Admin.TenantID,
			"verified":        stored.Admin.Verified,
			"read_access":     stored.Admin.ReadAccess,
			"manage_access":   stored.Admin.ManageAccess,
		}
		if stored.Admin.Enabled != nil {
			admin["enabled"] = *stored.Admin.Enabled
		}
		overlayRoot["admin"] = admin
	}

	var base any = map[string]any{}
	existingData, _, readErr := readConfigFile(path)
	if readErr == nil {
		base, err = configformat.DecodeGeneric(configformat.JSON, existingData)
		if err != nil {
			return nil, fmt.Errorf("decode existing tunnel configuration for merge: %w", err)
		}
	} else if !os.IsNotExist(readErr) {
		return nil, readErr
	}
	merged, ok := configformat.MergeGeneric(base, overlayRoot).(map[string]any)
	if !ok {
		return nil, errors.New("tunnel configuration must be an object")
	}
	if existing, ok := base.(map[string]any); ok {
		if _, exists := existing["api_key"]; exists {
			if stored.RuntimeKeyConfigured {
				merged["api_key"] = secretFileMarker
			} else {
				merged["api_key"] = ""
			}
		}
	}
	if stored.Admin == nil {
		delete(merged, "admin")
	}
	return configformat.EncodeGeneric(configformat.JSON, merged)
}

func boolRef(value bool) *bool { return &value }
