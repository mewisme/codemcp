package config

import (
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
