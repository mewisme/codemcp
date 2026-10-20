package config

import (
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
