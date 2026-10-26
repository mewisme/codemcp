package config

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"go.mewis.me/codemcp/internal/secretstore"
	"go.mewis.me/codemcp/internal/tunnel"
)

func TestTunnelCredentialImplicitEmptyKeepsStoredValues(t *testing.T) {
	root := t.TempDir()
	cfg := Default()
	cfg.Tunnel.APIKey = "runtime-protected"
	cfg.Tunnel.Admin.Key = "admin-protected"
	cfg.Tunnel.Admin.OrganizationID = "org-protected"
	if err := SaveAt(root, cfg); err != nil {
		t.Fatal(err)
	}
	cfg.Tunnel.APIKey = ""
	cfg.Tunnel.Admin.Key = ""
	cfg.Tunnel.Admin.OrganizationID = ""
	if err := SaveAt(root, cfg); err != nil {
		t.Fatal(err)
	}
	store := secretstore.New(root)
	for _, item := range []struct{ name, want string }{
		{tunnelRuntimeSecretName, "runtime-protected"},
		{tunnelAdminSecretName, "admin-protected"},
	} {
		got, err := store.Get(item.name)
		if err != nil || got != item.want {
			t.Fatalf("stored credential %q: value=%q err=%v", item.name, got, err)
		}
	}
	metadata, err := loadTunnelSecretAt(filepath.Join(root, "tunnel.json"))
	if err != nil {
		t.Fatal(err)
	}
	if !metadata.RuntimeKeyConfigured || metadata.Admin == nil || !metadata.Admin.KeyConfigured || metadata.Admin.OrganizationID != "org-protected" {
		t.Fatalf("implicit empty value unexpectedly cleared tunnel metadata: %#v", metadata)
	}
}

func TestTunnelCredentialExplicitClearRemovesStoredValues(t *testing.T) {
	root := t.TempDir()
	cfg := Default()
	cfg.Tunnel.APIKey = "runtime-protected"
	cfg.Tunnel.Admin.Key = "admin-protected"
	if err := SaveAt(root, cfg); err != nil {
		t.Fatal(err)
	}
	cfg.Tunnel.APIKey = ""
	cfg.Tunnel.Admin.Key = ""
	configPath := filepath.Join(root, "config.json")
	secretPath := filepath.Join(root, "tunnel.json")
	if err := saveAtWithSecretSaver(configPath, secretPath, cfg, func(path string, input tunnel.Config) error {
		return saveTunnelSecretAtWithMutations(path, input, TunnelCredentialMutations{
			RuntimeKey: TunnelCredentialMutation{Operation: TunnelCredentialClear},
			AdminKey:   TunnelCredentialMutation{Operation: TunnelCredentialClear},
		})
	}); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{tunnelRuntimeSecretName, tunnelAdminSecretName} {
		if _, err := secretstore.New(root).Get(name); !errors.Is(err, secretstore.ErrNotFound) {
			t.Fatalf("explicit clear of %q: %v", name, err)
		}
	}
}

func TestTunnelGenericSaveCannotRotateStoredCredentials(t *testing.T) {
	root := t.TempDir()
	initial := Default()
	initial.Tunnel.APIKey = "original-runtime"
	initial.Tunnel.Admin.Key = "original-admin"
	if err := SaveAt(root, initial); err != nil {
		t.Fatal(err)
	}
	rotated := initial
	rotated.Tunnel.APIKey = "rotated-runtime"
	rotated.Tunnel.Admin.Key = "rotated-admin"
	if err := SaveAtWithTunnelCredentialMutations(root, rotated, TunnelCredentialMutations{
		RuntimeKey: TunnelCredentialMutation{Operation: TunnelCredentialSet, Value: rotated.Tunnel.APIKey},
		AdminKey:   TunnelCredentialMutation{Operation: TunnelCredentialSet, Value: rotated.Tunnel.Admin.Key},
	}); err != nil {
		t.Fatal(err)
	}
	if err := SaveAt(root, initial); err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct{ name, want string }{
		{tunnelRuntimeSecretName, "rotated-runtime"},
		{tunnelAdminSecretName, "rotated-admin"},
	} {
		got, err := secretstore.New(root).Get(tc.name)
		if err != nil || got != tc.want {
			t.Fatalf("stale save changed %s to %q, err=%v", tc.name, got, err)
		}
	}
}

func TestTunnelCredentialGenericSaveAfterClearRejectsStaleValues(t *testing.T) {
	root := t.TempDir()
	stale := Default()
	stale.Tunnel.APIKey = "runtime-old"
	stale.Tunnel.Admin.Key = "admin-old"
	if err := SaveAt(root, stale); err != nil {
		t.Fatal(err)
	}
	cleared := stale
	cleared.Tunnel.APIKey = ""
	cleared.Tunnel.Admin.Key = ""
	if err := SaveAtWithTunnelCredentialMutations(root, cleared, TunnelCredentialMutations{
		RuntimeKey: TunnelCredentialMutation{Operation: TunnelCredentialClear},
		AdminKey:   TunnelCredentialMutation{Operation: TunnelCredentialClear},
	}); err != nil {
		t.Fatal(err)
	}
	configPath := filepath.Join(root, "config.json")
	before, err := os.ReadFile(configPath)
	if err != nil {
		t.Fatal(err)
	}
	if err := SaveAt(root, stale); err == nil || !strings.Contains(err.Error(), "explicit Set") {
		t.Fatalf("stale generic save should fail closed, got %v", err)
	}
	after, err := os.ReadFile(configPath)
	if err != nil || string(before) != string(after) {
		t.Fatalf("stale save changed main config: %v", err)
	}
	loaded, err := LoadAt(root)
	if err != nil || loaded.Tunnel.APIKey != "" || loaded.Tunnel.Admin.Key != "" {
		t.Fatalf("credential resurrected after explicit clear: %v", err)
	}
	for _, name := range []string{tunnelRuntimeSecretName, tunnelAdminSecretName} {
		if _, err := secretstore.New(root).Get(name); !errors.Is(err, secretstore.ErrNotFound) {
			t.Fatalf("credential %q was restored: %v", name, err)
		}
	}
}

func TestTunnelCredentialClearWithoutPriorKeyCreatesTombstone(t *testing.T) {
	root := t.TempDir()
	if err := SaveAtWithTunnelCredentialMutations(root, Default(), TunnelCredentialMutations{
		RuntimeKey: TunnelCredentialMutation{Operation: TunnelCredentialClear},
		AdminKey:   TunnelCredentialMutation{Operation: TunnelCredentialClear},
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(root, "tunnel.json")); err != nil {
		t.Fatalf("clear did not persist a tombstone: %v", err)
	}
	stale := Default()
	stale.Tunnel.APIKey = "stale-runtime"
	if err := SaveAt(root, stale); err == nil {
		t.Fatal("generic save restored a runtime credential after explicit clear")
	}
}

func TestTunnelCredentialMutationIntentValidationFailsClosed(t *testing.T) {
	tests := []struct {
		name     string
		mutation TunnelCredentialMutation
	}{
		{"keep-with-value", TunnelCredentialMutation{Operation: TunnelCredentialKeep, Value: "unexpected"}},
		{"empty-set", TunnelCredentialMutation{Operation: TunnelCredentialSet}},
		{"blank-set", TunnelCredentialMutation{Operation: TunnelCredentialSet, Value: " \t"}},
		{"marker-set", TunnelCredentialMutation{Operation: TunnelCredentialSet, Value: secretFileMarker}},
		{"clear-with-value", TunnelCredentialMutation{Operation: TunnelCredentialClear, Value: "unexpected"}},
		{"revoke-without-remote-action", TunnelCredentialMutation{Operation: TunnelCredentialRevoke}},
		{"unknown", TunnelCredentialMutation{Operation: "rotate", Value: "unexpected"}},
	}
	for _, item := range tests {
		for _, field := range []string{"runtime", "admin"} {
			t.Run(item.name+"/"+field, func(t *testing.T) {
				root := t.TempDir()
				initial := Default()
				initial.Tunnel.APIKey = "runtime-initial"
				initial.Tunnel.Admin.Key = "admin-initial"
				if err := SaveAt(root, initial); err != nil {
					t.Fatal(err)
				}
				mutations := TunnelCredentialMutations{}
				if field == "runtime" {
					mutations.RuntimeKey = item.mutation
				} else {
					mutations.AdminKey = item.mutation
				}
				if err := SaveAtWithTunnelCredentialMutations(root, initial, mutations); err == nil {
					t.Fatal("invalid credential operation was accepted")
				}
				for _, cred := range []struct{ name, want string }{
					{tunnelRuntimeSecretName, "runtime-initial"},
					{tunnelAdminSecretName, "admin-initial"},
				} {
					value, err := secretstore.New(root).Get(cred.name)
					if err != nil || value != cred.want {
						t.Fatalf("invalid intent modified %s: %v", cred.name, err)
					}
				}
			})
		}
	}
}

func TestTunnelCredentialMutationRejectsConfigIntentMismatch(t *testing.T) {
	root := t.TempDir()
	cfg := Default()
	cfg.Tunnel.APIKey = "runtime-initial"
	cfg.Tunnel.Admin.Key = "admin-initial"
	if err := SaveAt(root, cfg); err != nil {
		t.Fatal(err)
	}
	for _, tc := range []TunnelCredentialMutations{
		{RuntimeKey: TunnelCredentialMutation{Operation: TunnelCredentialSet, Value: "different-runtime"}},
		{RuntimeKey: TunnelCredentialMutation{Operation: TunnelCredentialClear}},
		{AdminKey: TunnelCredentialMutation{Operation: TunnelCredentialSet, Value: "different-admin"}},
		{AdminKey: TunnelCredentialMutation{Operation: TunnelCredentialClear}},
	} {
		if err := SaveAtWithTunnelCredentialMutations(root, cfg, tc); err == nil {
			t.Fatalf("accepted mismatched intent: %#v", tc)
		}
	}
	for _, tc := range []struct{ name, want string }{
		{tunnelRuntimeSecretName, "runtime-initial"},
		{tunnelAdminSecretName, "admin-initial"},
	} {
		value, err := secretstore.New(root).Get(tc.name)
		if err != nil || value != tc.want {
			t.Fatalf("mismatched intent changed %s: %v", tc.name, err)
		}
	}
}

func TestTunnelCredentialSetRevokesStaleLocalAdminVerification(t *testing.T) {
	root := t.TempDir()
	cfg := Default()
	cfg.Tunnel.Admin.Key = "old-admin"
	cfg.Tunnel.Admin.OrganizationID = "org-old"
	cfg.Tunnel.Admin.Verified = true
	cfg.Tunnel.Admin.ReadAccess = true
	cfg.Tunnel.Admin.ManageAccess = true
	if err := SaveAt(root, cfg); err != nil {
		t.Fatal(err)
	}
	cfg.Tunnel.Admin.Key = "new-admin"
	if err := SaveAtWithTunnelCredentialMutations(root, cfg, TunnelCredentialMutations{
		AdminKey: TunnelCredentialMutation{Operation: TunnelCredentialSet, Value: "new-admin"},
	}); err != nil {
		t.Fatal(err)
	}
	loaded, err := LoadAt(root)
	if err != nil {
		t.Fatal(err)
	}
	if loaded.Tunnel.Admin.Key != "new-admin" || loaded.Tunnel.Admin.Verified || loaded.Tunnel.Admin.ReadAccess || loaded.Tunnel.Admin.ManageAccess {
		t.Fatalf("key replacement carried stale admin verification: %#v", loaded.Tunnel.Admin)
	}
	stale := cfg
	stale.Tunnel.Admin.Key = "old-admin"
	stale.Tunnel.Admin.Verified = true
	stale.Tunnel.Admin.ReadAccess = true
	stale.Tunnel.Admin.ManageAccess = true
	if err := SaveAt(root, stale); err != nil {
		t.Fatal(err)
	}
	loaded, err = LoadAt(root)
	if err != nil || loaded.Tunnel.Admin.Key != "new-admin" || loaded.Tunnel.Admin.Verified || loaded.Tunnel.Admin.ManageAccess {
		t.Fatalf("stale save restored privileged admin status: %#v err=%v", loaded.Tunnel.Admin, err)
	}
}

func TestTunnelCredentialKeepRejectsMissingStoredKey(t *testing.T) {
	root := t.TempDir()
	cfg := Default()
	cfg.Tunnel.APIKey = "runtime"
	cfg.Tunnel.Admin.Key = "admin"
	if err := SaveAt(root, cfg); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{tunnelRuntimeSecretName, tunnelAdminSecretName} {
		if err := secretstore.New(root).Apply([]secretstore.Change{{Name: name, Value: ""}}); err != nil {
			t.Fatal(err)
		}
		if err := SaveAt(root, cfg); err == nil || !strings.Contains(err.Error(), "missing") {
			t.Fatalf("missing credential %q was ignored: %v", name, err)
		}
		if err := secretstore.New(root).Set(name, "repaired"); err != nil {
			t.Fatal(err)
		}
	}
}

func TestTunnelAdminScopeChangeInvalidatesVerification(t *testing.T) {
	tests := []struct {
		name   string
		before tunnel.AdminScope
		after  tunnel.AdminScope
	}{
		{"organization", tunnel.AdminScope{OrganizationID: "org-old"}, tunnel.AdminScope{OrganizationID: "org-new"}},
		{"workspace", tunnel.AdminScope{WorkspaceID: "ws-old"}, tunnel.AdminScope{WorkspaceID: "ws-new"}},
		{"tenant", tunnel.AdminScope{TenantID: "tenant-old"}, tunnel.AdminScope{TenantID: "tenant-new"}},
		{"switch-scope-kind", tunnel.AdminScope{OrganizationID: "org-old"}, tunnel.AdminScope{WorkspaceID: "ws-new"}},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			root := t.TempDir()
			cfg := Default()
			cfg.Tunnel.Admin.Key = "admin-secret"
			tunnel.ApplyAdminScope(&cfg.Tunnel, tc.before)
			if err := SaveAt(root, cfg); err != nil {
				t.Fatal(err)
			}
			tunnel.MarkAdminVerified(&cfg.Tunnel, tunnel.AdminAccess{Read: true, Manage: true})
			if err := saveAtWithTunnelAdminVerification(filepath.Join(root, "config.json"), filepath.Join(root, "tunnel.json"), cfg); err != nil {
				t.Fatal(err)
			}
			verified, err := LoadAt(root)
			if err != nil || !verified.Tunnel.Admin.Verified || !verified.Tunnel.Admin.ReadAccess || !verified.Tunnel.Admin.ManageAccess {
				t.Fatalf("unchanged scope failed to persist verification: %#v err=%v", verified.Tunnel.Admin, err)
			}

			tunnel.ApplyAdminScope(&cfg.Tunnel, tc.after)
			if err := SaveAt(root, cfg); err != nil {
				t.Fatal(err)
			}
			stored, err := loadTunnelSecretAt(filepath.Join(root, "tunnel.json"))
			if err != nil {
				t.Fatal(err)
			}
			if stored.Admin == nil || !stored.Admin.KeyConfigured || stored.Admin.Verified || stored.Admin.ReadAccess || stored.Admin.ManageAccess {
				t.Fatalf("changed scope retained admin verification: %#v", stored.Admin)
			}
			loaded, err := LoadAt(root)
			if err != nil {
				t.Fatal(err)
			}
			if scope := tunnel.AdminScopeFromConfig(loaded.Tunnel); scope != tc.after {
				t.Fatalf("scope=%#v want=%#v", scope, tc.after)
			}
			if loaded.Tunnel.Admin.Key != "admin-secret" || loaded.Tunnel.Admin.Verified || loaded.Tunnel.Admin.ReadAccess || loaded.Tunnel.Admin.ManageAccess {
				t.Fatalf("scope mutation changed credential or retained proof: %#v", loaded.Tunnel.Admin)
			}
		})
	}
}

func TestTunnelAdminVerificationCannotBePersistedWithoutConfiguredKeyAndScope(t *testing.T) {
	for _, tc := range []struct {
		name  string
		key   string
		scope tunnel.AdminScope
	}{
		{"missing-key", "", tunnel.AdminScope{WorkspaceID: "ws-one"}},
		{"missing-scope", "admin-secret", tunnel.AdminScope{}},
		{"ambiguous-scope", "admin-secret", tunnel.AdminScope{WorkspaceID: "ws-one", OrganizationID: "org-one"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			root := t.TempDir()
			cfg := Default()
			cfg.Tunnel.Admin.Key = tc.key
			tunnel.ApplyAdminScope(&cfg.Tunnel, tc.scope)
			cfg.Tunnel.Admin.Verified = true
			cfg.Tunnel.Admin.ReadAccess = true
			cfg.Tunnel.Admin.ManageAccess = true
			if err := SaveAt(root, cfg); err != nil {
				t.Fatal(err)
			}
			stored, err := loadTunnelSecretAt(filepath.Join(root, "tunnel.json"))
			if err != nil {
				t.Fatal(err)
			}
			if stored.Admin == nil || stored.Admin.Verified || stored.Admin.ReadAccess || stored.Admin.ManageAccess {
				t.Fatalf("proof accepted without configured key and valid scope: %#v", stored.Admin)
			}
			loaded, err := LoadAt(root)
			if err != nil {
				t.Fatal(err)
			}
			if loaded.Tunnel.Admin.Verified || loaded.Tunnel.Admin.ReadAccess || loaded.Tunnel.Admin.ManageAccess {
				t.Fatalf("unverified admin loaded with access: %#v", loaded.Tunnel.Admin)
			}
		})
	}
}

func TestTunnelAdminLoadIgnoresOrphanedVerificationProof(t *testing.T) {
	root := t.TempDir()
	path := filepath.Join(root, "tunnel.json")
	if err := os.WriteFile(path, []byte(`{"version":1,"admin":{"organization_id":"org-one","verified":true,"read_access":true,"manage_access":true}}`), 0600); err != nil {
		t.Fatal(err)
	}
	stored, err := loadTunnelSecretAt(path)
	if err != nil {
		t.Fatal(err)
	}
	if stored.Admin == nil || stored.Admin.Verified || stored.Admin.ReadAccess || stored.Admin.ManageAccess {
		t.Fatalf("orphaned proof exposed by metadata loader: %#v", stored.Admin)
	}
	var cfg tunnel.Config
	if _, err := loadTunnelSecretsWithPolicy(path, &cfg, "", "", false, false, tunnelSecretLoadPolicy{}); err != nil {
		t.Fatal(err)
	}
	if cfg.Admin.Verified || cfg.Admin.ReadAccess || cfg.Admin.ManageAccess {
		t.Fatalf("orphaned verification proof loaded without credential: %#v", cfg.Admin)
	}
}

func TestTunnelGenericSaveCannotForgeAdminVerification(t *testing.T) {
	root := t.TempDir()
	cfg := Default()
	cfg.Tunnel.Admin.Key = "original-admin-key"
	tunnel.ApplyAdminScope(&cfg.Tunnel, tunnel.AdminScope{OrganizationID: "org-example"})
	if err := SaveAt(root, cfg); err != nil {
		t.Fatal(err)
	}
	tunnel.MarkAdminVerified(&cfg.Tunnel, tunnel.AdminAccess{Read: true, Manage: true})
	if err := SaveAt(root, cfg); err != nil {
		t.Fatal(err)
	}
	current, err := LoadAt(root)
	if err != nil {
		t.Fatal(err)
	}
	if current.Tunnel.Admin.Verified || current.Tunnel.Admin.ReadAccess || current.Tunnel.Admin.ManageAccess {
		t.Fatal("generic SaveAt elevated admin verification without a remote result")
	}

	configPath := filepath.Join(root, "config.json")
	tunnelPath := filepath.Join(root, "tunnel.json")
	if err := saveAtWithTunnelAdminVerification(configPath, tunnelPath, cfg); err != nil {
		t.Fatal(err)
	}
	current, err = LoadAt(root)
	if err != nil {
		t.Fatal(err)
	}
	if !current.Tunnel.Admin.Verified || !current.Tunnel.Admin.ReadAccess || !current.Tunnel.Admin.ManageAccess {
		t.Fatal("explicit remote verification did not persist")
	}

	rotated := cfg
	rotated.Tunnel.Admin.Key = "rotated-admin-key"
	if err := SaveAtWithTunnelCredentialMutations(root, rotated, TunnelCredentialMutations{
		AdminKey: TunnelCredentialMutation{Operation: TunnelCredentialSet, Value: rotated.Tunnel.Admin.Key},
	}); err != nil {
		t.Fatal(err)
	}
	if err := saveAtWithTunnelAdminVerification(configPath, tunnelPath, cfg); err == nil {
		t.Fatal("stale admin key verified after rotation")
	}
	current, err = LoadAt(root)
	if err != nil {
		t.Fatal(err)
	}
	if current.Tunnel.Admin.Key != rotated.Tunnel.Admin.Key || current.Tunnel.Admin.Verified || current.Tunnel.Admin.ReadAccess || current.Tunnel.Admin.ManageAccess {
		t.Fatal("failed stale verification changed current credential or proof")
	}
}

func TestTunnelVerificationScopeChangeRejectsStaleResultBeforeConfigWrite(t *testing.T) {
	root := t.TempDir()
	cfg := Default()
	cfg.Tunnel.Admin.Key = "admin-secret"
	tunnel.ApplyAdminScope(&cfg.Tunnel, tunnel.AdminScope{OrganizationID: "org-current"})
	if err := SaveAt(root, cfg); err != nil {
		t.Fatal(err)
	}
	configPath := filepath.Join(root, "config.json")
	secretPath := filepath.Join(root, "tunnel.json")
	for _, nextScope := range []tunnel.AdminScope{
		{OrganizationID: "org-new"},
		{WorkspaceID: "ws-new"},
		{TenantID: "tenant-new"},
		{},
	} {
		stale := cfg
		tunnel.ApplyAdminScope(&stale.Tunnel, nextScope)
		tunnel.MarkAdminVerified(&stale.Tunnel, tunnel.AdminAccess{Read: true, Manage: true})
		before, err := os.ReadFile(configPath)
		if err != nil {
			t.Fatal(err)
		}
		if err := saveAtWithTunnelAdminVerification(configPath, secretPath, stale); err == nil {
			t.Fatalf("verification accepted different scope %#v", nextScope)
		}
		after, err := os.ReadFile(configPath)
		if err != nil || string(before) != string(after) {
			t.Fatalf("failed verification rewrote main configuration: %v", err)
		}
		loaded, err := LoadAt(root)
		if err != nil || loaded.Tunnel.Admin.OrganizationID != "org-current" || loaded.Tunnel.Admin.Verified {
			t.Fatalf("failed verification changed stored scope or proof: %#v err=%v", loaded.Tunnel.Admin, err)
		}
	}
}

func TestTunnelVerificationRequiresCurrentKeyAndExplicitResult(t *testing.T) {
	root := t.TempDir()
	cfg := Default()
	cfg.Tunnel.Admin.Key = "admin-current"
	cfg.Tunnel.Admin.WorkspaceID = "ws-current"
	if err := SaveAt(root, cfg); err != nil {
		t.Fatal(err)
	}
	configPath := filepath.Join(root, "config.json")
	secretPath := filepath.Join(root, "tunnel.json")
	for _, tc := range []struct {
		key      string
		verified bool
	}{
		{key: "admin-stale", verified: true},
		{key: "", verified: true},
		{key: "admin-current"},
	} {
		attempt := cfg
		attempt.Tunnel.Admin.Key = tc.key
		if tc.verified {
			tunnel.MarkAdminVerified(&attempt.Tunnel, tunnel.AdminAccess{Read: true, Manage: true})
		}
		if err := saveAtWithTunnelAdminVerification(configPath, secretPath, attempt); err == nil {
			t.Fatal("verification without current credential and explicit result succeeded")
		}
	}
	loaded, err := LoadAt(root)
	if err != nil || loaded.Tunnel.Admin.Key != "admin-current" || loaded.Tunnel.Admin.Verified || loaded.Tunnel.Admin.ReadAccess || loaded.Tunnel.Admin.ManageAccess {
		t.Fatalf("invalid verification changed stored admin state: %#v err=%v", loaded.Tunnel.Admin, err)
	}
}

func TestTunnelAdminGenericSaveCannotUpgradeVerifiedAccess(t *testing.T) {
	root := t.TempDir()
	cfg := Default()
	cfg.Tunnel.Admin.Key = "admin-current"
	cfg.Tunnel.Admin.WorkspaceID = "ws-current"
	if err := SaveAt(root, cfg); err != nil {
		t.Fatal(err)
	}
	tunnel.MarkAdminVerified(&cfg.Tunnel, tunnel.AdminAccess{Read: true, Manage: false})
	if err := saveAtWithTunnelAdminVerification(filepath.Join(root, "config.json"), filepath.Join(root, "tunnel.json"), cfg); err != nil {
		t.Fatal(err)
	}
	cfg.Tunnel.Admin.ManageAccess = true
	if err := SaveAt(root, cfg); err != nil {
		t.Fatal(err)
	}
	loaded, err := LoadAt(root)
	if err != nil || !loaded.Tunnel.Admin.Verified || !loaded.Tunnel.Admin.ReadAccess || loaded.Tunnel.Admin.ManageAccess {
		t.Fatalf("generic save elevated read-only access: %#v err=%v", loaded.Tunnel.Admin, err)
	}
}

func TestTunnelAdminProofIsNotRetainedInMainConfig(t *testing.T) {
	root := t.TempDir()
	cfg := Default()
	cfg.Tunnel.Admin.Key = "admin-secret"
	cfg.Tunnel.Admin.OrganizationID = "org-one"
	if err := SaveAt(root, cfg); err != nil {
		t.Fatal(err)
	}
	configPath := filepath.Join(root, "config.json")
	secretPath := filepath.Join(root, "tunnel.json")
	currentData, err := os.ReadFile(configPath)
	if err != nil {
		t.Fatal(err)
	}
	var values map[string]any
	if err := json.Unmarshal(currentData, &values); err != nil {
		t.Fatal(err)
	}
	entry := values["transports"].(map[string]any)["openai"].(map[string]any)
	admin := entry["admin"].(map[string]any)
	admin["key"] = "admin-secret"
	admin["organization_id"] = "org-one"
	admin["verified"] = true
	admin["read_access"] = true
	admin["manage_access"] = true
	forgedData, err := json.Marshal(values)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(configPath, forgedData, 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(secretPath); err != nil {
		t.Fatal(err)
	}
	loaded, err := LoadAt(root)
	if err != nil || loaded.Tunnel.Admin.Verified || loaded.Tunnel.Admin.ReadAccess || loaded.Tunnel.Admin.ManageAccess {
		t.Fatalf("legacy config flags forged verification: %#v err=%v", loaded.Tunnel.Admin, err)
	}
	if err := SaveAt(root, loaded); err != nil {
		t.Fatal(err)
	}
	clean, err := os.ReadFile(configPath)
	if err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(clean, &values); err != nil {
		t.Fatal(err)
	}
	admin = values["transports"].(map[string]any)["openai"].(map[string]any)["admin"].(map[string]any)
	for _, field := range []string{"key", "organization_id", "workspace_id", "tenant_id", "verified", "read_access", "manage_access"} {
		if _, exists := admin[field]; exists {
			t.Fatalf("main config retained admin secret metadata field %q", field)
		}
	}
	if loaded.Tunnel.Admin.Key != "admin-secret" || loaded.Tunnel.Admin.OrganizationID != "org-one" {
		t.Fatal("legacy migration changed admin credential or scope")
	}
}
