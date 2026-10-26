package cli

import (
	"bytes"
	"strings"
	"testing"

	"github.com/spf13/cobra"

	"go.mewis.me/codemcp/internal/application"
	"go.mewis.me/codemcp/internal/auth"
	"go.mewis.me/codemcp/internal/cli/presentation"
	"go.mewis.me/codemcp/internal/config"
	"go.mewis.me/codemcp/internal/configformat"
)

func TestAuthCommandUsesNestedHierarchy(t *testing.T) {
	cmd := authCommand()
	for _, path := range [][]string{{"mcp", "create"}, {"mcp", "enable"}, {"mcp", "disable"}, {"mcp", "status"}, {"cloudflare", "create"}, {"cloudflare", "enable"}, {"cloudflare", "disable"}, {"cloudflare", "status"}} {
		resolved, _, err := cmd.Find(path)
		if err != nil || resolved.Name() != path[len(path)-1] {
			t.Fatalf("auth path %v resolved to %v: %v", path, resolved, err)
		}
	}
	for _, child := range cmd.Commands() {
		if child.Name() == "admin" {
			t.Fatal("retired Admin auth subcommand remains registered")
		}
	}
	if resolved, _, err := cmd.Find([]string{"mcp-create"}); err == nil && resolved.Name() == "mcp-create" {
		t.Fatal("legacy dashed auth command still exists")
	}
}

func TestAuthCreateRecoverFlagRepairsMissingCredentialWithoutDisablingCloudflare(t *testing.T) {
	root := t.TempDir()
	t.Setenv(configformat.EnvConfigDir, root)
	defer configformat.SetRootPath("")
	if err := configformat.SetRootPath(""); err != nil {
		t.Fatal(err)
	}
	cfg := config.Default()
	cfg.HTTP.MCP.Auth.TokenHash = auth.HashToken("lost-credential")
	cfg.Integrations.Cloudflare.Quick.Enabled = true
	cfg.Integrations.Cloudflare.Auth.TokenHash = auth.HashToken("independent-cf-token")
	if err := config.SaveAt(root, cfg); err != nil {
		t.Fatal(err)
	}
	invoke := func(args ...string) (string, error) {
		t.Helper()
		var output bytes.Buffer
		cmd := newRootCommand()
		cmd.SetOut(&output)
		cmd.SetErr(&output)
		cmd.SetArgs(append([]string{"--config-dir", root, "auth", "mcp", "create"}, args...))
		err := cmd.Execute()
		return output.String(), err
	}
	if _, err := invoke(); err == nil || !strings.Contains(err.Error(), "--recover") {
		t.Fatalf("ordinary rotation did not require explicit recovery: %v", err)
	}
	output, err := invoke("--recover")
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(output, "Token rotated") {
		t.Fatal("successful recovery omitted token rotation confirmation")
	}
	stored, err := auth.LoadToken(root, "mcp")
	if err != nil || stored == "" || strings.Contains(output, "lost-credential") || strings.Count(output, stored) != 1 {
		t.Fatal("recovery did not emit the new token exactly once")
	}
	loaded, err := config.LoadAt(root)
	if err != nil || !loaded.Integrations.Cloudflare.Quick.Enabled || !auth.VerifyToken(stored, loaded.HTTP.MCP.Auth.TokenHash) {
		t.Fatal("CLI recovery did not preserve authenticated Cloudflare ingress")
	}
}

func TestAuthTokenRotationPresentation(t *testing.T) {
	const token = "mcp_new-credential-test-value"
	for _, tc := range []struct {
		name    string
		pending bool
		unicode bool
	}{
		{name: "applied plain"},
		{name: "persisted plain", pending: true},
		{name: "applied unicode", unicode: true},
		{name: "persisted unicode", pending: true, unicode: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Setenv(configformat.EnvConfigDir, t.TempDir())
			var output bytes.Buffer
			caps := presentation.Capabilities{Width: 100, Unicode: tc.unicode, Interactive: true}
			cmd := authCreateCommand("mcp")
			cmd.SetOut(presentation.WrapWriter(&output, caps))
			cmd.SetErr(presentation.WrapWriter(&output, caps))
			setCommandPresentationTitle(cmd, "Authentication")
			renderAuthTokenRotation(cmd, "mcp", application.SettingResult{Value: token, RuntimeSyncPending: tc.pending})
			closeCommandProgress(cmd, nil)

			text := output.String()
			if strings.Count(text, token) != 1 {
				t.Fatalf("one-time token should appear exactly once: %q", text)
			}
			glyphs := presentation.Glyphs(caps)
			if tc.pending {
				for _, expected := range []string{
					glyphs.Warning + "  Token rotation persisted; runtime reload pending",
					"runtime sync pending; reload/restart CodeMCP",
					"previous token",
					"may still be accepted by the running runtime",
				} {
					if !strings.Contains(text, expected) {
						t.Fatalf("pending rotation missing %q: %q", expected, text)
					}
				}
				if strings.Contains(text, glyphs.Success+"  Token rotated") {
					t.Fatalf("pending rotation falsely reported runtime success: %q", text)
				}
			} else {
				if !strings.Contains(text, glyphs.Success+"  Token rotated") {
					t.Fatalf("normal rotation success changed: %q", text)
				}
				for _, forbidden := range []string{"runtime sync pending", "previous token", "runtime reload pending"} {
					if strings.Contains(text, forbidden) {
						t.Fatalf("normal rotation included pending-only warning %q: %q", forbidden, text)
					}
				}
			}
		})
	}
}

func TestSubcommandNamesDoNotUseDashes(t *testing.T) {
	allowed := map[string]bool{
		"cm integration chatgpt-web": true,
	}
	var visit func(*cobra.Command)
	visit = func(command *cobra.Command) {
		for _, child := range command.Commands() {
			if strings.Contains(child.Name(), "-") && !allowed[child.CommandPath()] {
				t.Errorf("dashed subcommand: %s", child.CommandPath())
			}
			visit(child)
		}
	}
	visit(newRootCommand())
}

func TestUsefulCommandAliasesResolve(t *testing.T) {
	root := newRootCommand()
	for _, test := range []struct {
		path []string
		want string
	}{
		{[]string{"cfg"}, "config"},
		{[]string{"cfg", "ls"}, "list"},
		{[]string{"ws"}, "workspace"},
		{[]string{"ws", "ls"}, "list"},
		{[]string{"ws", "access", "ls"}, "list"},
		{[]string{"upstream", "server", "ls"}, "list"},
		{[]string{"upstream", "server", "st"}, "status"},
		{[]string{"auth", "st"}, "status"},
		{[]string{"tunnel", "st"}, "status"},
		{[]string{"st"}, "status"},
	} {
		resolved, _, err := root.Find(test.path)
		if err != nil || resolved.Name() != test.want {
			t.Fatalf("alias path %v resolved to %v: %v", test.path, resolved, err)
		}
	}
}

func TestAuthStatusUsesStructuredPresenterWithoutHashes(t *testing.T) {
	defer configformat.SetRootPath("")
	root := t.TempDir()
	if err := configformat.SetRootPath(root); err != nil {
		t.Fatal(err)
	}
	cfg := config.Default()
	cfg.HTTP.MCP.Auth.Enabled = true
	cfg.HTTP.MCP.Auth.TokenHash = "mcp-sensitive-hash"
	if err := config.Save(cfg); err != nil {
		t.Fatal(err)
	}

	var output bytes.Buffer
	cmd := newRootCommand()
	cmd.SetOut(&output)
	cmd.SetErr(&output)
	cmd.SetArgs([]string{"--config-dir", root, "auth", "status"})
	if err := cmd.Execute(); err != nil {
		t.Fatal(err)
	}
	text := output.String()
	for _, expected := range []string{"Authentication", "MCP", "enabled", "configured", "legacy bearer"} {
		if !strings.Contains(text, expected) {
			t.Fatalf("auth status missing %q: %q", expected, text)
		}
	}
	if strings.Contains(text, "Admin") {
		t.Fatalf("retired Admin auth shown: %s", text)
	}
	for _, forbidden := range []string{"mcp-sensitive-hash", "admin-sensitive-hash", "enabled=true", "configured=true"} {
		if strings.Contains(text, forbidden) {
			t.Fatalf("auth status exposed legacy/detail value %q: %q", forbidden, text)
		}
	}
}

func TestAuthStatusRichPaletteKeepsSectionTextNeutral(t *testing.T) {
	defer configformat.SetRootPath("")
	root := t.TempDir()
	if err := configformat.SetRootPath(root); err != nil {
		t.Fatal(err)
	}
	cfg := config.Default()
	if err := config.Save(cfg); err != nil {
		t.Fatal(err)
	}

	var output bytes.Buffer
	caps := presentation.Capabilities{Width: 100, Unicode: true, Color: true, Interactive: true}
	cmd := authStatusCommand()
	cmd.SetOut(presentation.WrapWriter(&output, caps))
	cmd.SetErr(presentation.WrapWriter(&output, caps))
	setCommandPresentationTitle(cmd, "Authentication")
	prepareCommandPresentation(cmd)
	if err := cmd.Execute(); err != nil {
		t.Fatal(err)
	}
	closeCommandProgress(cmd, nil)
	theme := presentation.NewTheme(caps)
	text := output.String()
	for _, expected := range []string{
		theme.Render(presentation.RoleRail, "┌"),
		theme.Render(presentation.RoleRail, "│") + "  " + theme.Render(presentation.RoleStructure, "▸") + " " + theme.Render(presentation.RoleHeading, "MCP"),
		theme.Render(presentation.RoleLabel, "enabled"),
	} {
		if !strings.Contains(text, expected) {
			t.Fatalf("auth palette missing %q: %q", expected, text)
		}
	}
	for _, forbidden := range []string{
		theme.Render(presentation.RoleActive, "Authentication"),
		theme.Render(presentation.RoleActive, "MCP"),
		theme.Render(presentation.RoleStructure, "MCP"),
	} {
		if strings.Contains(text, forbidden) {
			t.Fatalf("auth palette over-colored settled text %q: %q", forbidden, text)
		}
	}
}
