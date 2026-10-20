package application

import (
	"strings"
	"testing"

	"go.mewis.me/codemcp/internal/config"
	"go.mewis.me/codemcp/internal/secretstore"
)

func TestTunnelCredentialMutationRequiresExplicitClear(t *testing.T) {
	isolateSettingServiceConfig(t)
	service := NewSettingService()
	for _, key := range []string{"tunnel.api_key", "tunnel.admin.key"} {
		t.Run(key, func(t *testing.T) {
			if _, err := service.Set(t.Context(), key, "initial-credential"); err != nil {
				t.Fatal(err)
			}
			for _, value := range []string{"", " ", "\t\n"} {
				change := []SettingChange{{Key: key, Value: value}}
				if err := service.ValidateApply(t.Context(), change); err == nil || !strings.Contains(err.Error(), "unset it explicitly") {
					t.Fatalf("validate blank: %v", err)
				}
				if _, err := service.Apply(t.Context(), change); err == nil {
					t.Fatal("blank credential accepted")
				}
				loaded, err := config.Load()
				if err != nil {
					t.Fatal(err)
				}
				existing := loaded.Tunnel.APIKey
				if key == "tunnel.admin.key" {
					existing = loaded.Tunnel.Admin.Key
				}
				if existing != "initial-credential" {
					t.Fatalf("blank mutation removed existing credential for %s", key)
				}
			}
			if err := service.ValidateApply(t.Context(), []SettingChange{{Key: key, Unset: true}}); err != nil {
				t.Fatal(err)
			}
			if _, err := service.Unset(t.Context(), key); err != nil {
				t.Fatal(err)
			}
			loaded, err := config.Load()
			if err != nil {
				t.Fatal(err)
			}
			existing := loaded.Tunnel.APIKey
			if key == "tunnel.admin.key" {
				existing = loaded.Tunnel.Admin.Key
			}
			if existing != "" {
				t.Fatalf("explicit unset retained credential for %s", key)
			}
		})
	}
}

func TestUnrelatedSettingMutationRetainsTunnelCredentials(t *testing.T) {
	isolateSettingServiceConfig(t)
	service := NewSettingService()
	for _, change := range []SettingChange{
		{Key: "tunnel.api_key", Value: "runtime-credential"},
		{Key: "tunnel.admin.key", Value: "admin-credential"},
		{Key: "agent.max_parallel", Value: "6"},
	} {
		if _, err := service.Apply(t.Context(), []SettingChange{change}); err != nil {
			t.Fatalf("apply %s: %v", change.Key, err)
		}
	}
	cfg, err := config.Load()
	if err != nil {
		t.Fatal(err)
	}
	if cfg.Tunnel.APIKey != "runtime-credential" || cfg.Tunnel.Admin.Key != "admin-credential" || cfg.Agent.MaxParallel != 6 {
		t.Fatalf("unrelated setting overwrote tunnel credentials: %#v", cfg.Tunnel)
	}
}

func TestTunnelCredentialUnsetPersistsWhenKeyFileIsMissing(t *testing.T) {
	isolateSettingServiceConfig(t)
	service := NewSettingService()
	for _, key := range []string{"tunnel.api_key", "tunnel.admin.key"} {
		if _, err := service.Set(t.Context(), key, "temporary-credential"); err != nil {
			t.Fatal(err)
		}
		account := "runtime-key"
		if key == "tunnel.admin.key" {
			account = "admin-key"
		}
		name := secretstore.AccountName(secretstore.DomainTunnel, account)
		if err := secretstore.New(config.RootPath()).Apply([]secretstore.Change{{Name: name, Value: ""}}); err != nil {
			t.Fatal(err)
		}
		if _, err := service.Unset(t.Context(), key); err != nil {
			t.Fatalf("cannot explicitly clear an orphaned credential marker %s: %v", key, err)
		}
		if _, err := config.Load(); err != nil {
			t.Fatalf("credential state remains corrupt after clear %s: %v", key, err)
		}
	}
}
