package config

import (
	"errors"
	"fmt"
	"strings"
	"testing"

	"go.mewis.me/codemcp/internal/diagnostic"
)

func TestValidateCloudflareRemediationDiagnostics(t *testing.T) {
	const privateToken = "private-token-do-not-disclose"
	const managedCommand = "cm transport cloudflare managed token env CF_TUNNEL_TOKEN"
	tests := []struct {
		name      string
		configure func(*Config)
		title     string
		detail    string
		command   string
	}{
		{
			name: "authentication disabled",
			configure: func(cfg *Config) {
				cfg.Integrations.Cloudflare.Quick.Enabled = true
				cfg.Integrations.Cloudflare.Auth.Enabled = false
			},
			title:   "Cloudflare MCP authentication is disabled",
			detail:  "independent of local HTTP MCP authentication",
			command: "cm transport cloudflare auth enable",
		},
		{
			name: "dedicated bearer missing",
			configure: func(cfg *Config) {
				cfg.Integrations.Cloudflare.Quick.Enabled = true
				cfg.HTTP.MCP.Auth.TokenHash = privateToken
			},
			title:   "Cloudflare bearer credential is missing",
			detail:  "local HTTP MCP token cannot authorize",
			command: "cm transport cloudflare auth rotate",
		},
		{
			name: "managed environment missing",
			configure: func(cfg *Config) {
				cfg.Integrations.Cloudflare.Managed.Enabled = true
				cfg.Integrations.Cloudflare.Managed.TokenEnv = ""
				cfg.Integrations.Cloudflare.Auth.TokenHash = "cloudflare-hash"
			},
			title:   "Cloudflare managed token environment variable is missing",
			detail:  "do not put the token itself in config",
			command: managedCommand,
		},
		{
			name: "managed environment invalid",
			configure: func(cfg *Config) {
				cfg.Integrations.Cloudflare.Managed.TokenEnv = "CF_TUNNEL_TOKEN=" + privateToken
			},
			title:   "Invalid Cloudflare managed token environment variable",
			detail:  "valid shell environment variable name",
			command: managedCommand,
		},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			cfg := Default()
			tt.configure(&cfg)
			err := ValidateCloudflare(cfg)
			var diag *diagnostic.Error
			if !errors.As(err, &diag) {
				t.Fatalf("expected typed Cloudflare diagnostic, got %T: %v", err, err)
			}
			if diag.Title != tt.title || diag.Summary == "" || !strings.Contains(strings.Join(diag.Details, " "), tt.detail) {
				t.Fatalf("incomplete diagnostic: %#v", diag)
			}
			if len(diag.Actions) != 1 || diag.Actions[0].Title == "" || diag.Actions[0].Command != tt.command {
				t.Fatalf("invalid remediation action: %#v", diag.Actions)
			}
			rendered := fmt.Sprintf("%+v | %+v | %s", diag, diag.Actions, err.Error())
			if strings.Contains(rendered, privateToken) {
				t.Fatalf("diagnostic exposed a credential: %s", rendered)
			}
			if strings.Contains(tt.command, " disable") || strings.Contains(tt.command, privateToken) {
				t.Fatalf("unsafe remediation command: %q", tt.command)
			}
		})
	}
}

func TestValidateCloudflareDoesNotInheritHTTPAuthentication(t *testing.T) {
	cfg := Default()
	cfg.HTTP.MCP.Auth.Enabled = false
	cfg.Integrations.Cloudflare.Quick.Enabled = true
	cfg.Integrations.Cloudflare.Auth.TokenHash = "dedicated-cloudflare-hash"
	if err := ValidateCloudflare(cfg); err != nil {
		t.Fatalf("independent Cloudflare bearer was rejected: %v", err)
	}
	cfg.Integrations.Cloudflare.Auth.TokenHash = ""
	cfg.HTTP.MCP.Auth.TokenHash = "independent-http-hash"
	var diag *diagnostic.Error
	if err := ValidateCloudflare(cfg); !errors.As(err, &diag) || len(diag.Actions) != 1 || diag.Actions[0].Command != "cm transport cloudflare auth rotate" {
		t.Fatalf("HTTP token incorrectly satisfied Cloudflare ingress: %v", err)
	}
}
