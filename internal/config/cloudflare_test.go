package config

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"go.mewis.me/codemcp/internal/auth"
	"go.mewis.me/codemcp/internal/configformat"
	"go.mewis.me/codemcp/internal/secretstore"
)

func TestCloudflareIngressDefaultsDoNotExposePublicMCP(t *testing.T) {
	cfg := Default()
	if cfg.HTTP.MCP.Enabled || cfg.Integrations.Cloudflare.Quick.Enabled || cfg.Integrations.Cloudflare.Managed.Enabled {
		t.Fatalf("default MCP ingress unexpectedly public: HTTP=%t Quick=%t Managed=%t", cfg.HTTP.MCP.Enabled, cfg.Integrations.Cloudflare.Quick.Enabled, cfg.Integrations.Cloudflare.Managed.Enabled)
	}
	if err := Validate(cfg); err != nil {
		t.Fatal(err)
	}
}

func TestCloudflareQuickAuthentication(t *testing.T) {
	cfg := Default()
	cfg.Integrations.Cloudflare.Quick.Enabled = true
	if err := Validate(cfg); err == nil || !strings.Contains(err.Error(), "bearer credential") {
		t.Fatalf("unauthenticated Quick ingress accepted: %v", err)
	}
	cfg.HTTP.MCP.Auth.TokenHash = "configured-hash"
	if err := Validate(cfg); err == nil {
		t.Fatal("loopback token incorrectly authorized public Cloudflare ingress")
	}
	cfg.Integrations.Cloudflare.Auth.TokenHash = "cloudflare-hash"
	if err := Validate(cfg); err != nil {
		t.Fatal(err)
	}
}

func TestCloudflareIngressRemainsAuthenticatedWithUnauthenticatedLoopback(t *testing.T) {
	cfg := Default()
	cfg.HTTP.MCP.Enabled = true
	cfg.HTTP.MCP.Auth.Enabled = false
	cfg.HTTP.Security.AllowUnauthenticatedLoopback = true
	cfg.Integrations.Cloudflare.Quick.Enabled = true
	cfg.Integrations.Cloudflare.Auth.TokenHash = auth.HashToken("dedicated-cloudflare")
	if err := Validate(cfg); err != nil {
		t.Fatalf("independent loopback configuration incorrectly disabled public Cloudflare: %v", err)
	}
	cfg.Integrations.Cloudflare.Auth.Enabled = false
	if err := Validate(cfg); err == nil {
		t.Fatal("disabled Cloudflare authentication was accepted with public ingress enabled")
	}
}

func TestCloudflareManagedInMemoryAndEnvironmentReference(t *testing.T) {
	cfg := Default()
	cfg.Integrations.Cloudflare.Auth.TokenHash = "configured-hash"
	cfg.Integrations.Cloudflare.Managed.Enabled = true
	if err := Validate(cfg); err != nil {
		t.Fatalf("managed ingress requires no separate loopback listener: %v", err)
	}
	cfg.Integrations.Cloudflare.Managed.TokenEnv = "this-is-not-an-env-name=secret"
	if err := Validate(cfg); err == nil || !strings.Contains(err.Error(), "token_env") {
		t.Fatalf("managed raw token value was accepted in config: %v", err)
	}
	cfg.Integrations.Cloudflare.Managed.TokenEnv = "CM_SECRET_CLOUDFLARE_TOKEN"
	cfg.Integrations.Cloudflare.Quick.Enabled = true
	if err := Validate(cfg); err != nil {
		t.Fatalf("Quick and managed ingress cannot coexist: %v", err)
	}
	data, err := json.Marshal(cfg)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(data), "this-is-not-an-env-name") {
		t.Fatal("invalid token-bearing metadata persisted")
	}
}

func TestCloudflareSerializedOnlyUnderTransports(t *testing.T) {
	cfg := Default()
	data, err := json.Marshal(cfg)
	if err != nil {
		t.Fatal(err)
	}
	var decoded map[string]json.RawMessage
	if err := json.Unmarshal(data, &decoded); err != nil {
		t.Fatal(err)
	}
	if _, exists := decoded["cloudflare"]; exists {
		t.Fatal("legacy root cloudflare was persisted")
	}
	var nested map[string]json.RawMessage
	if err := json.Unmarshal(decoded["integrations"], &nested); err != nil {
		t.Fatal(err)
	}
	if len(nested["cloudflare"]) != 0 || len(nested["ponytail"]) == 0 {
		t.Fatalf("integration schema incomplete: %s", decoded["integrations"])
	}
	var transports map[string]json.RawMessage
	if err := json.Unmarshal(decoded["transports"], &transports); err != nil {
		t.Fatal(err)
	}
	if len(transports["http"]) == 0 || len(transports["openai"]) == 0 || len(transports["cloudflare"]) == 0 || !strings.Contains(string(transports["cloudflare"]), "CM_SECRET_CLOUDFLARE_TOKEN") {
		t.Fatalf("transport schema incomplete: %s", decoded["transports"])
	}
}

func TestCloudflareSettingsExposeOnlyIntegrationNamespace(t *testing.T) {
	for _, suffix := range []string{"quick.enabled", "managed.enabled", "managed.token_env"} {
		if _, ok := FieldByKey("cloudflare." + suffix); ok {
			t.Fatalf("legacy root setting is still writable: %s", suffix)
		}
		spec, ok := FieldByKey("integrations.cloudflare." + suffix)
		if !ok || spec.Section != FieldSectionIntegrations {
			t.Fatalf("integration setting missing from integration section: %#v, %t", spec, ok)
		}
	}
}

func TestCloudflareLegacyConfigMigrationPreservesSettings(t *testing.T) {
	root := t.TempDir()
	t.Setenv(configformat.EnvConfigDir, root)
	path := filepath.Join(root, "config.json")
	legacyToken := "retained-legacy-mcp-token"
	legacyHash := auth.HashToken(legacyToken)
	legacy := `{"cloudflare":{"quick":{"enabled":true},"managed":{"enabled":true,"token_env":"CF_LEGACY_MANAGED_TOKEN"}},"http":{"mcp":{"auth":{"token_hash":"` + legacyHash + `"}}},"integrations":{"ponytail":{"active":false}},"user_extension":{"keep":true}}`
	if err := os.WriteFile(path, []byte(legacy), 0600); err != nil {
		t.Fatal(err)
	}
	if err := configformat.MarkRoot(root); err != nil {
		t.Fatal(err)
	}
	if err := auth.StoreToken(root, "mcp", legacyToken); err != nil {
		t.Fatal(err)
	}
	loaded, err := LoadAt(root)
	if err != nil {
		t.Fatal(err)
	}
	if !loaded.Integrations.Cloudflare.Quick.Enabled || !loaded.Integrations.Cloudflare.Managed.Enabled || loaded.Integrations.Cloudflare.Managed.TokenEnv != "CM_SECRET_CF_LEGACY_MANAGED_TOKEN" || loaded.Integrations.Ponytail.Active || loaded.HTTP.MCP.Auth.TokenHash != legacyHash || loaded.Integrations.Cloudflare.Auth.TokenHash != legacyHash {
		t.Fatalf("legacy settings lost: Cloudflare=%#v Ponytail=%#v Auth=%#v", loaded.Integrations.Cloudflare, loaded.Integrations.Ponytail, loaded.HTTP.MCP.Auth)
	}
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	var saved map[string]json.RawMessage
	if err := json.Unmarshal(data, &saved); err != nil {
		t.Fatal(err)
	}
	if _, exists := saved["cloudflare"]; exists {
		t.Fatalf("legacy root persisted after migration: %s", data)
	}
	if !strings.Contains(string(saved["transports"]), "CF_LEGACY_MANAGED_TOKEN") || !strings.Contains(string(saved["user_extension"]), "keep") || !strings.Contains(string(saved["transports"]), legacyHash) {
		t.Fatalf("migrating cloudflare changed unrelated settings: %s", data)
	}
	if token, err := auth.LoadToken(root, "cloudflare"); err != nil || token != legacyToken {
		t.Fatalf("legacy Cloudflare MCP bearer was not cloned into an independent account: %v", err)
	}
	if _, err := LoadAt(root); err != nil {
		t.Fatalf("canonical reload failed: %v", err)
	}
}

func TestCloudflareMigrationRefusesConflictsAndUnknownTokenFields(t *testing.T) {
	tests := []struct{ name, data, want string }{
		{"both paths", `{"cloudflare":{"quick":{"enabled":true}},"integrations":{"cloudflare":{"quick":{"enabled":false}}}}`, "both legacy cloudflare"},
		{"unsupported old token", `{"cloudflare":{"managed":{"token":"raw-token"}}}`, "unsupported key"},
		{"unsupported new token", `{"integrations":{"cloudflare":{"managed":{"token":"raw-token"}}}}`, "unsupported key"},
		{"invalid old token env", `{"cloudflare":{"managed":{"token_env":"raw-token=secret"}}}`, "token_env"},
		{"legacy root malformed", `{"cloudflare":true}`, "must be an object"},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			root := t.TempDir()
			t.Setenv(configformat.EnvConfigDir, root)
			path := filepath.Join(root, "config.json")
			if err := os.WriteFile(path, []byte(test.data), 0600); err != nil {
				t.Fatal(err)
			}
			if _, err := LoadAt(root); err == nil || !strings.Contains(err.Error(), test.want) {
				t.Fatalf("expected %s, got %v", test.want, err)
			}
			unchanged, err := os.ReadFile(path)
			if err != nil || string(unchanged) != test.data {
				t.Fatalf("rejected migration changed config: %s %v", unchanged, err)
			}
		})
	}
}

func TestCloudflareLegacySaveCannotOverwriteUnmigratedValues(t *testing.T) {
	root := t.TempDir()
	t.Setenv(configformat.EnvConfigDir, root)
	path := filepath.Join(root, "config.json")
	data := []byte(`{"cloudflare":{"quick":{"enabled":true}}}`)
	if err := os.WriteFile(path, data, 0600); err != nil {
		t.Fatal(err)
	}
	if err := SaveAt(root, Default()); err == nil || !strings.Contains(err.Error(), "load and migrate") {
		t.Fatalf("unmigrated quick setting overwritten: %v", err)
	}
	unchanged, err := os.ReadFile(path)
	if err != nil || string(unchanged) != string(data) {
		t.Fatalf("save mutated old config: %s %v", unchanged, err)
	}
}

func TestCloudflareLegacyBearerMigrationFailsClosedWithoutOriginalCredential(t *testing.T) {
	for _, fixture := range []string{"missing", "mismatched"} {
		t.Run(fixture, func(t *testing.T) {
			root := t.TempDir()
			t.Setenv(configformat.EnvConfigDir, root)
			original := "legacy-static-mcp-token"
			legacy := `{"integrations":{"cloudflare":{"quick":{"enabled":true}}},"http":{"mcp":{"auth":{"token_hash":"` + auth.HashToken(original) + `"}}}}`
			path := filepath.Join(root, "config.json")
			if err := os.WriteFile(path, []byte(legacy), 0600); err != nil {
				t.Fatal(err)
			}
			if err := configformat.MarkRoot(root); err != nil {
				t.Fatal(err)
			}
			if fixture == "mismatched" {
				if err := auth.StoreToken(root, "mcp", "wrong"); err != nil {
					t.Fatal(err)
				}
			}
			if _, err := LoadAt(root); err == nil || !strings.Contains(err.Error(), "explicit Cloudflare credential recovery") {
				t.Fatalf("invalid legacy bearer did not fail closed: %v", err)
			}
			if got, err := os.ReadFile(path); err != nil || string(got) != legacy {
				t.Fatalf("failed legacy migration modified original config: %s %v", got, err)
			}
			if _, err := auth.LoadToken(root, "cloudflare"); !errors.Is(err, secretstore.ErrNotFound) {
				t.Fatalf("invalid legacy credential was silently promoted: %v", err)
			}
		})
	}
}
