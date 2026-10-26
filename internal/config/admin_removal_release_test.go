package config

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"

	"go.mewis.me/codemcp/internal/configformat"
)

// These shapes were supported by v0.3.3. Admin HTTP may be retired, but
// upgrading old files must not lose the independent MCP and tunnel settings.
func TestReleasedV033AdminConfigPreservesSurvivingSettings(t *testing.T) {
	const canonical = `{
		"http": {
			"exposure": {"mode":"none","interfaces":[]},
			"mcp": {"enabled":true,"port":41221,"auth":{"enabled":true,"legacy_bearer":true,"token_hash":"mcp-released-hash"}},
			"admin": {"enabled":true,"port":41222,"auth":{"enabled":true,"token_hash":"admin-released-hash"}}
		},
		"tunnel": {"enabled":false}
	}`
	const legacy = `{
		"server": {"enabled":true,"port":41221,"expose":{"mode":"none","interfaces":[]}},
		"admin": {"enabled":true,"port":41222},
		"auth": {"mcp_enabled":true,"mcp_legacy_bearer":true,"mcp_token_hash":"mcp-released-hash","admin_enabled":true,"admin_token_hash":"admin-released-hash"},
		"tunnel": {"enabled":false}
	}`
	const tunnelState = `{"version":1,"admin":{"workspace_id":"workspace-released"}}`
	for _, test := range []struct {
		name string
		data string
	}{
		{name: "canonical HTTP", data: canonical},
		{name: "legacy HTTP roots", data: legacy},
	} {
		t.Run(test.name, func(t *testing.T) {
			root := t.TempDir()
			t.Setenv(configformat.EnvConfigDir, root)
			if err := os.WriteFile(filepath.Join(root, "config.json"), []byte(test.data), 0600); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(filepath.Join(root, "tunnel.json"), []byte(tunnelState), 0600); err != nil {
				t.Fatal(err)
			}
			check := func(stage string) Config {
				t.Helper()
				cfg, err := LoadAt(root)
				if err != nil {
					t.Fatalf("%s: load released config: %v", stage, err)
				}
				if !cfg.HTTP.MCP.Enabled || cfg.HTTP.MCP.Port != 41221 ||
					!cfg.HTTP.MCP.Auth.Enabled || !cfg.HTTP.MCP.Auth.LegacyBearer ||
					cfg.HTTP.MCP.Auth.TokenHash != "mcp-released-hash" {
					t.Fatalf("%s: MCP auth/transport changed during upgrade: %#v", stage, cfg.HTTP.MCP)
				}
				if cfg.Tunnel.Admin.WorkspaceID != "workspace-released" {
					t.Fatalf("%s: unrelated tunnel admin scope lost: %q", stage, cfg.Tunnel.Admin.WorkspaceID)
				}
				serialized, err := os.ReadFile(filepath.Join(root, "config.json"))
				if err != nil {
					t.Fatal(err)
				}
				var tree map[string]any
				if err := json.Unmarshal(serialized, &tree); err != nil {
					t.Fatal(err)
				}
				for _, retired := range []string{"admin", "auth", "server"} {
					if _, exists := tree[retired]; exists {
						t.Fatalf("%s: retired legacy root %q still persisted", stage, retired)
					}
				}
				transports, ok := tree["transports"].(map[string]any)
				if !ok {
					t.Fatalf("%s: missing canonical transports scope", stage)
				}
				httpTree, ok := transports["http"].(map[string]any)
				if !ok {
					t.Fatalf("%s: missing canonical HTTP scope", stage)
				}
				if _, exists := httpTree["admin"]; exists {
					t.Fatalf("%s: retired Admin HTTP scope still persisted", stage)
				}
				if _, exists := httpTree["mcp"]; !exists {
					t.Fatalf("%s: canonical MCP HTTP scope removed", stage)
				}
				return cfg
			}
			cfg := check("before save")
			if err := SaveAt(root, cfg); err != nil {
				t.Fatalf("save old config: %v", err)
			}
			check("after save")
		})
	}
}

func TestRetiredAdminHTTPIsNotAnActiveSettingOrFreshConfigField(t *testing.T) {
	cfg := Default()
	serialized, err := json.Marshal(cfg)
	if err != nil {
		t.Fatal(err)
	}
	var decoded struct {
		HTTP map[string]any `json:"http"`
	}
	if err := json.Unmarshal(serialized, &decoded); err != nil {
		t.Fatal(err)
	}
	if _, ok := decoded.HTTP["admin"]; ok {
		t.Fatal("fresh configuration still exposes retired HTTP Admin")
	}
	for _, key := range []string{
		"http.admin", "http.admin.enabled", "http.admin.port",
		"http.admin.auth.enabled", "http.admin.auth.token",
		"http.admin.auth.token_hash", "http.admin.auth.token_configured",
	} {
		if _, exists := FieldByKey(key); exists {
			t.Errorf("retired field %q is in the canonical inventory", key)
		}
		if _, exists := SettingByKey(key); exists {
			t.Errorf("retired setting %q is in the operator inventory", key)
		}
		if err := SetValue(&cfg, key, "false"); err == nil {
			t.Errorf("retired setting %q still accepts mutations", key)
		}
	}
	if _, ok := FieldByKey("tunnel.admin.key"); !ok {
		t.Fatal("retiring HTTP Admin removed unrelated tunnel administration")
	}
	if _, ok := SettingByKey("http.mcp.auth.token"); !ok {
		t.Fatal("retiring HTTP Admin removed managed MCP credentials")
	}
}
