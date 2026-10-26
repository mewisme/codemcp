package cli

import (
	"bytes"
	"encoding/json"
	"strings"
	"testing"

	"go.mewis.me/codemcp/internal/config"
)

func TestNetworkEndpointsSeparatesLoopbackAndCloudflareWhenStopped(t *testing.T) {
	root := t.TempDir()
	cfg := config.Default()
	cfg.HTTP.MCP.Enabled = true
	cfg.HTTP.MCP.Auth.TokenHash = "test-hash"
	if err := config.SaveAt(root, cfg); err != nil {
		t.Fatal(err)
	}
	var output bytes.Buffer
	cmd := newRootCommand()
	cmd.SetOut(&output)
	cmd.SetErr(&output)
	cmd.SetArgs([]string{"--config-dir", root, "network", "endpoints", "--json"})
	if err := cmd.Execute(); err != nil {
		t.Fatal(err)
	}
	var value struct {
		LoopbackEnabled bool   `json:"loopback_enabled"`
		LoopbackURL     string `json:"loopback_url"`
		QuickEnabled    bool   `json:"cloudflare_quick_enabled"`
		QuickURL        string `json:"cloudflare_quick_url"`
	}
	if err := json.Unmarshal(output.Bytes(), &value); err != nil {
		t.Fatal(err)
	}
	if !value.LoopbackEnabled || !strings.Contains(value.LoopbackURL, "/mcp") || value.QuickEnabled || value.QuickURL != "" {
		t.Fatalf("unexpected endpoint discovery when stopped: %+v", value)
	}
}
