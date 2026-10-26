package cli

import (
	"bytes"
	"errors"
	"strings"
	"testing"

	"go.mewis.me/codemcp/internal/cli/presentation"
	"go.mewis.me/codemcp/internal/configformat"
	"go.mewis.me/codemcp/internal/diagnostic"
	"go.mewis.me/codemcp/internal/secretstore"
	"go.mewis.me/codemcp/internal/skills"
	"go.mewis.me/codemcp/internal/telegram"
)

func assertActionableCLIError(t *testing.T, err error, title string, commands ...string) *diagnostic.Error {
	t.Helper()
	var result *diagnostic.Error
	if !errors.As(err, &result) {
		t.Fatalf("expected typed diagnostic, got %T: %v", err, err)
	}
	if result.Title != title || result.Summary == "" || len(result.Details) == 0 || len(result.Actions) != len(commands) {
		t.Fatalf("incomplete diagnostic: %+v", result)
	}
	for i, command := range commands {
		if result.Actions[i].Title == "" || result.Actions[i].Command != command || !strings.HasPrefix(result.Actions[i].Command, "cm ") {
			t.Fatalf("action %d = %+v, want %q", i, result.Actions[i], command)
		}
	}
	if strings.Contains(result.Error(), "; run ") || strings.Contains(result.Error(), "; configure ") || strings.Contains(result.Error(), "; rerun ") {
		t.Fatalf("diagnostic still uses inline semicolon remediation: %q", result.Error())
	}
	return result
}

func TestActionableServerInitializationError(t *testing.T) {
	root := t.TempDir()
	t.Setenv(configformat.EnvConfigDir, root)
	previous := configformat.RootPath()
	if err := configformat.SetRootPath(root); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = configformat.SetRootPath(previous) })
	command := newRootCommand()
	command.SetOut(&bytes.Buffer{})
	command.SetErr(&bytes.Buffer{})
	command.SetArgs([]string{"serve"})
	assertActionableCLIError(t, command.ExecuteContext(t.Context()), "CodeMCP is not initialized", "cm init")
}

func TestActionableCloudflareIngressReloadError(t *testing.T) {
	result := assertActionableCLIError(t, cloudflareIngressRestartError(), "Cloudflare ingress restart required", "cm serve")
	if !strings.Contains(strings.Join(result.Details, " "), "Stop the current foreground server") {
		t.Fatalf("missing restart prerequisite: %+v", result)
	}
}

func TestActionableSkillRiskConfirmationRetainsSentinelAndWarning(t *testing.T) {
	assessment := skills.SecurityAssessment{
		Source: "github.com/OWNER/REPO?token=SECRET_ACTIONABLE_TEST",
		Skills: []skills.SkillSecurityAssessment{{Name: "risk-demo", Gen: &skills.PartnerAudit{Risk: skills.SecurityRiskCritical}}},
	}
	for _, item := range []struct{ action, command string }{
		{action: "installation", command: "cm skills add OWNER/REPO --yes"},
		{action: "update", command: "cm skills update SKILL_NAME --yes"},
	} {
		t.Run(item.action, func(t *testing.T) {
			root := newRootCommand()
			root.SetOut(&bytes.Buffer{})
			root.SetErr(&bytes.Buffer{})
			name := "add"
			if item.action == "update" {
				name = "update"
			}
			cmd, _, err := root.Find([]string{"skills", name})
			if err != nil {
				t.Fatal(err)
			}
			resultErr := skillRiskReviewer(cmd, false, item.action)(assessment)
			if !errors.Is(resultErr, errSkillRiskConfirmationRequired) {
				t.Fatalf("sentinel no longer preserved: %v", resultErr)
			}
			result := assertActionableCLIError(t, resultErr, "Skill security risk confirmation required", item.command)
			if !strings.Contains(strings.ToLower(result.Actions[0].Title), "risk") || !strings.Contains(result.Error(), "bypasses") {
				t.Fatalf("missing explicit risk warning: %+v", result)
			}
			if strings.Contains(result.Error(), "SECRET_ACTIONABLE_TEST") || strings.Contains(result.Error(), assessment.Source) {
				t.Fatalf("secret source leaked in risk diagnostic: %q", result.Error())
			}
		})
	}
}

func TestActionableTelegramTokenMissingUsesProtectedInput(t *testing.T) {
	root := isolateUniversalConfigCLI(t)
	t.Setenv(configformat.EnvConfigDir, root)
	restore := secretstore.UseMemoryForTesting()
	defer restore()
	command := newRootCommand()
	command.SetOut(&bytes.Buffer{})
	command.SetErr(&bytes.Buffer{})
	command.SetArgs([]string{"telegram", "setup"})
	result := assertActionableCLIError(t, command.ExecuteContext(t.Context()), "Telegram bot token missing", "cm telegram token set", "cm telegram setup")
	if !strings.Contains(result.Error(), "protected input") || strings.Contains(result.Error(), "<bot-token>") {
		t.Fatalf("token setup must use protected input: %+v", result)
	}
}

func TestActionableExpiredTelegramPairing(t *testing.T) {
	session := presentation.NewProgressSession(&bytes.Buffer{}, presentation.ModeHuman, presentation.Capabilities{Width: 80})
	done, err := finishTelegramPairingProgress(session, telegram.PairingStatusExpired)
	if !done {
		t.Fatal("expired pairing was not terminal")
	}
	assertActionableCLIError(t, err, "Telegram pairing expired", "cm telegram setup")
}

func TestActionableDisabledUpstreamOAuth(t *testing.T) {
	root := isolateUniversalConfigCLI(t)
	t.Setenv(configformat.EnvConfigDir, root)
	command := newRootCommand()
	command.SetOut(&bytes.Buffer{})
	command.SetErr(&bytes.Buffer{})
	command.SetArgs([]string{"upstream", "server", "add", "docs", "--transport", "http", "--url", "https://mcp.example.com", "--auth", "none"})
	if err := command.ExecuteContext(t.Context()); err != nil {
		t.Fatalf("cannot prepare Upstream: %v", err)
	}
	command = newRootCommand()
	command.SetOut(&bytes.Buffer{})
	command.SetErr(&bytes.Buffer{})
	command.SetArgs([]string{"upstream", "server", "auth", "login", "docs"})
	assertActionableCLIError(t, command.ExecuteContext(t.Context()), "Upstream OAuth is disabled",
		"cm upstream server configure 'docs' --auth oauth", "cm upstream server auth login 'docs'")
}
