package cli

import (
	"bytes"
	"encoding/json"
	"strings"
	"testing"

	"go.mewis.me/codemcp/internal/auth"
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

func TestAuthenticatedCloudflareEndpointsUseStoredMCPToken(t *testing.T) {
	root := t.TempDir()
	const token = "cloudflare-token+with/slash"
	cfg := config.Default()
	cfg.Integrations.Cloudflare.Auth.Enabled = true
	cfg.Integrations.Cloudflare.Auth.TokenHash = auth.HashToken(token)
	if err := auth.StoreToken(root, "cloudflare", token); err != nil {
		t.Fatal(err)
	}
	quick, managed, err := authenticatedCloudflareEndpoints(root, cfg, "https://quick.trycloudflare.com/mcp", "https://managed.example.com/mcp")
	if err != nil {
		t.Fatal(err)
	}
	if quick != "https://quick.trycloudflare.com/mcp?token=cloudflare-token%2Bwith%2Fslash" || managed != "https://managed.example.com/mcp?token=cloudflare-token%2Bwith%2Fslash" {
		t.Fatal("tokenized Cloudflare URLs are missing or incorrectly encoded")
	}
	if got := cloudflareAuthenticatedURL("https://user:secret@bad.example/mcp?token=old", token); got != "" {
		t.Fatal("unsafe public URL was exported")
	}
	cfg.Integrations.Cloudflare.Auth.TokenHash = auth.HashToken("different-token")
	if _, _, err := authenticatedCloudflareEndpoints(root, cfg, "https://quick.example/mcp", ""); err == nil || !strings.Contains(err.Error(), "inconsistent") {
		t.Fatal("stale or mismatched stored token was exported")
	}
	cfg.Integrations.Cloudflare.Auth.Enabled = false
	if _, _, err := authenticatedCloudflareEndpoints(root, cfg, "https://quick.example/mcp", ""); err == nil {
		t.Fatal("disabled Cloudflare authentication unexpectedly exported token")
	}
	if quick, managed, err := authenticatedCloudflareEndpoints(root, cfg, "", ""); err != nil || quick != "" || managed != "" {
		t.Fatal("offline endpoint discovery should not read or reveal credentials")
	}
}

func TestAuthenticatedLoopbackEndpointUsesIndependentStoredToken(t *testing.T) {
	root := t.TempDir()
	const token = "mcp-token+with/slash"
	cfg := config.Default()
	cfg.HTTP.MCP.Auth.Enabled = true
	cfg.HTTP.MCP.Auth.TokenHash = auth.HashToken(token)
	if err := auth.StoreToken(root, "mcp", token); err != nil {
		t.Fatal(err)
	}
	if err := auth.StoreToken(root, "cloudflare", "cloudflare-only-token"); err != nil {
		t.Fatal(err)
	}
	const raw = "http://127.0.0.1:37421/mcp"
	got, err := authenticatedLoopbackEndpoint(root, cfg, raw)
	if err != nil || got != raw+"?token=mcp-token%2Bwith%2Fslash" {
		t.Fatalf("loopback endpoint=%q error=%v", got, err)
	}
	for _, unsafe := range []string{"https://example.com/mcp", "http://127.0.0.1:37421/admin", "http://user:pass@127.0.0.1:37421/mcp", "http://127.0.0.1:37421/mcp?token=old"} {
		if got, err := authenticatedLoopbackEndpoint(root, cfg, unsafe); err == nil || got != "" {
			t.Fatalf("unsafe URL accepted: %q", unsafe)
		}
	}
	cfg.HTTP.MCP.Auth.TokenHash = auth.HashToken("rotated-token")
	if got, err := authenticatedLoopbackEndpoint(root, cfg, raw); err == nil || got != "" {
		t.Fatal("stale loopback token was exported")
	}
	cfg.HTTP.MCP.Auth.Enabled = false
	if got, err := authenticatedLoopbackEndpoint(root, cfg, raw); err != nil || got != raw {
		t.Fatalf("disabled loopback auth unexpectedly exported token: %q (%v)", got, err)
	}
}

func TestNetworkEndpointsWithTokenIncludesLoopbackCredential(t *testing.T) {
	root := t.TempDir()
	cfg := config.Default()
	cfg.HTTP.MCP.Enabled = true
	cfg.HTTP.MCP.Auth.Enabled = true
	cfg.HTTP.MCP.Auth.TokenHash = auth.HashToken("mcp-secret")
	if err := config.SaveAt(root, cfg); err != nil {
		t.Fatal(err)
	}
	if err := auth.StoreToken(root, "mcp", "mcp-secret"); err != nil {
		t.Fatal(err)
	}
	for _, withToken := range []bool{false, true} {
		var output bytes.Buffer
		cmd := newRootCommand()
		cmd.SetOut(&output)
		cmd.SetErr(&output)
		args := []string{"--config-dir", root, "network", "endpoints", "--json"}
		if withToken {
			args = append(args, "--with-token")
		}
		cmd.SetArgs(args)
		if err := cmd.Execute(); err != nil {
			t.Fatal(err)
		}
		var result struct {
			LoopbackURL string `json:"loopback_url"`
		}
		if err := json.Unmarshal(output.Bytes(), &result); err != nil {
			t.Fatal(err)
		}
		containsToken := strings.Contains(result.LoopbackURL, "?token=mcp-secret")
		if containsToken != withToken {
			t.Fatalf("--with-token=%t, URL unexpectedly exposes or omits token", withToken)
		}
	}
}
