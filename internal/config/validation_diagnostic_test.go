package config

import (
	"errors"
	"reflect"
	"strings"
	"testing"

	"go.mewis.me/codemcp/internal/diagnostic"
)

func TestValidateHTTPSecurityStructuredDiagnostics(t *testing.T) {
	const tokenHash = "private-token-hash-value"
	cases := []struct {
		name        string
		mutate      func(*Config)
		title       string
		summary     string
		commands    []string
		detailCount int
		warning     bool
	}{
		{
			name:    "unauthenticated loopback acknowledgement required",
			mutate:  func(cfg *Config) { cfg.HTTP.MCP.Auth.Enabled = false },
			title:   "HTTP authentication acknowledgement required",
			summary: "transports.http.security.allow_unauthenticated_loopback=true",
			commands: []string{
				"cm transport http exposure mode none",
				"cm config set transports.http.security.allow_unauthenticated_loopback true",
				"cm transport http auth disable",
			},
			detailCount: 2,
			warning:     true,
		},
		{
			name: "unauthenticated network blocked",
			mutate: func(cfg *Config) {
				cfg.HTTP.MCP.Auth.Enabled = false
				cfg.HTTP.Security.AllowUnauthenticatedLoopback = true
				cfg.HTTP.Exposure.Mode = ExposureAll
			},
			title:       "Unauthenticated network exposure is prohibited",
			summary:     "transports.http.exposure.mode=none (loopback only)",
			commands:    []string{"cm transport http exposure mode none"},
			detailCount: 1,
		},
		{
			name:    "nonloopback insecure policy required",
			mutate:  func(cfg *Config) { cfg.HTTP.Exposure.Mode = ExposureAll },
			title:   "Non-loopback HTTP requires explicit insecure transport acknowledgement",
			summary: "transports.http.security.allow_insecure=true",
			commands: []string{
				"cm transport http exposure mode none",
				"cm config set transports.http.security.allow_insecure true",
			},
			detailCount: 2,
			warning:     true,
		},
		{
			name: "nonloopback credential missing",
			mutate: func(cfg *Config) {
				cfg.HTTP.Exposure.Mode = ExposureAll
				cfg.HTTP.Security.AllowInsecure = true
				cfg.HTTP.MCP.Auth.TokenHash = ""
			},
			title:   "Network HTTP authentication credential required",
			summary: "transports.http.mcp.auth.token_configured=true",
			commands: []string{
				"cm transport http auth rotate",
				"cm transport http auth enable",
			},
			detailCount: 1,
		},
		{
			name:        "loopback credential missing",
			mutate:      func(cfg *Config) { cfg.HTTP.MCP.Auth.TokenHash = "" },
			title:       "HTTP MCP authentication credential required",
			summary:     "transports.http.mcp.auth.token_configured=false",
			commands:    []string{"cm transport http auth create"},
			detailCount: 1,
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			cfg := Default()
			cfg.HTTP.MCP.Enabled = true
			cfg.HTTP.MCP.Auth.Enabled = true
			cfg.HTTP.MCP.Auth.TokenHash = tokenHash
			cfg.Tunnel.Enabled = false
			tc.mutate(&cfg)
			err := Validate(cfg)
			var diag *diagnostic.Error
			if !errors.As(err, &diag) {
				t.Fatalf("Validate error must be diagnostic.Error: %T %v", err, err)
			}
			if diag.Title != tc.title || !strings.Contains(diag.Summary, tc.summary) || len(diag.Details) != tc.detailCount {
				t.Fatalf("unexpected diagnostic fields: %#v", diag)
			}
			var commands []string
			for _, action := range diag.Actions {
				if action.Title == "" || action.Command == "" || strings.ContainsAny(action.Command, "\n\r\t;`$|&<>") {
					t.Fatalf("untrusted or incomplete diagnostic action: %#v", action)
				}
				commands = append(commands, action.Command)
			}
			if !reflect.DeepEqual(commands, tc.commands) {
				t.Fatalf("commands = %#v, want %#v", commands, tc.commands)
			}
			if got := err.Error(); !strings.Contains(got, "\nDetails:\n") || !strings.Contains(got, "\nActions:\n") || strings.Contains(got, tokenHash) {
				t.Fatalf("multiline diagnostic missing sections or leaked token: %q", got)
			}
			if tc.warning && !strings.Contains(strings.Join(diag.Details, "\n"), "WARNING:") {
				t.Fatalf("safety warning missing from structured details: %#v", diag.Details)
			}
			if strings.Contains(diag.Summary, "cm auth mcp create") {
				t.Fatalf("legacy selector should not be presented as primary command: %s", diag.Summary)
			}
		})
	}
}
