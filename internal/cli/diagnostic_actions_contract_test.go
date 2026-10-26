package cli

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"go.mewis.me/codemcp/internal/config"
	"go.mewis.me/codemcp/internal/configformat"
	"go.mewis.me/codemcp/internal/diagnostic"
)

func TestDiagnosticRemediationCommandsAreRegistered(t *testing.T) {
	configDir, err := os.MkdirTemp(filepath.Join("..", "..", ".cm", "tmp"), "diagnostic-actions-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { os.RemoveAll(configDir) })
	t.Setenv(configformat.EnvConfigDir, configDir)
	const secret = "private-credential-must-not-appear"
	httpCases := []struct {
		name   string
		change func(*config.Config)
	}{
		{"loopback acknowledgement", func(c *config.Config) { c.HTTP.MCP.Auth.Enabled = false }},
		{"unauthenticated network", func(c *config.Config) {
			c.HTTP.MCP.Auth.Enabled = false
			c.HTTP.Security.AllowUnauthenticatedLoopback = true
			c.HTTP.Exposure.Mode = config.ExposureAll
		}},
		{"insecure network", func(c *config.Config) { c.HTTP.Exposure.Mode = config.ExposureAll }},
		{"network credential", func(c *config.Config) {
			c.HTTP.Exposure.Mode = config.ExposureAll
			c.HTTP.Security.AllowInsecure = true
			c.HTTP.MCP.Auth.TokenHash = ""
		}},
		{"local credential", func(c *config.Config) { c.HTTP.MCP.Auth.TokenHash = "" }},
	}
	for _, tc := range httpCases {
		t.Run("http/"+tc.name, func(t *testing.T) {
			cfg := config.Default()
			cfg.HTTP.MCP.Enabled = true
			cfg.HTTP.MCP.Auth.Enabled = true
			cfg.HTTP.MCP.Auth.TokenHash = secret
			tc.change(&cfg)
			assertDiagnosticActionsResolve(t, config.Validate(cfg), secret)
		})
	}
	cloudflareCases := []struct {
		name   string
		change func(*config.Config)
	}{
		{"disabled auth", func(c *config.Config) {
			c.Integrations.Cloudflare.Quick.Enabled = true
			c.Integrations.Cloudflare.Auth.Enabled = false
		}},
		{"missing bearer", func(c *config.Config) {
			c.Integrations.Cloudflare.Quick.Enabled = true
			c.Integrations.Cloudflare.Auth.TokenHash = ""
		}},
		{"missing env", func(c *config.Config) {
			c.Integrations.Cloudflare.Managed.Enabled = true
			c.Integrations.Cloudflare.Managed.TokenEnv = ""
			c.Integrations.Cloudflare.Auth.TokenHash = secret
		}},
		{"invalid env", func(c *config.Config) {
			c.Integrations.Cloudflare.Managed.TokenEnv = "BAD=" + secret
		}},
	}
	for _, tc := range cloudflareCases {
		t.Run("cloudflare/"+tc.name, func(t *testing.T) {
			cfg := config.Default()
			tc.change(&cfg)
			assertDiagnosticActionsResolve(t, config.ValidateCloudflare(cfg), secret)
		})
	}
}

func assertDiagnosticActionsResolve(t *testing.T, err error, secret string) {
	t.Helper()
	var diag *diagnostic.Error
	if !errors.As(err, &diag) || len(diag.Actions) == 0 {
		t.Fatalf("expected structured diagnostic actions, got %v", err)
	}
	root := newRootCommand()
	for _, action := range diag.Actions {
		command := action.Command
		if strings.Contains(command, secret) || strings.ContainsAny(command, "\n\r\t;|&$`'\"\\<>") {
			t.Fatalf("unsafe remediation command %q", command)
		}
		tokens := strings.Fields(command)
		if len(tokens) < 3 || tokens[0] != "cm" {
			t.Fatalf("not a cm command: %q", command)
		}
		for _, token := range tokens[1:] {
			if strings.Contains(strings.ToLower(token), "secret") || strings.Contains(strings.ToLower(token), "password") || strings.Contains(strings.ToLower(token), "bearer") || strings.Contains(strings.ToLower(token), "private-") {
				t.Fatalf("credential-looking argument in %q", command)
			}
		}
		resolved, args, findErr := root.Find(tokens[1:])
		if findErr != nil || resolved == nil {
			t.Fatalf("command %q is not registered: %v", command, findErr)
		}
		if resolved.Run == nil && resolved.RunE == nil {
			t.Fatalf("command %q resolves to non-runnable path %q", command, resolved.CommandPath())
		}
		if tokens[1] == "transport" {
			transport, _, err := root.Find(tokens[1:2])
			if err != nil || transport == nil || transport.Name() != "transport" {
				t.Fatalf("transport namespace is not registered for %q: %v", command, err)
			}
		}
		if err := resolved.ParseFlags(args); err != nil {
			t.Fatalf("invalid flags for %q: %v", command, err)
		}
		if err := resolved.ValidateArgs(resolved.Flags().Args()); err != nil {
			t.Fatalf("invalid arguments for %q: %v", command, err)
		}
	}
}
