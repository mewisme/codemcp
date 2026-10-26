package application

import (
	"errors"
	"fmt"
	"strings"
	"testing"

	"go.mewis.me/codemcp/internal/auth"
	"go.mewis.me/codemcp/internal/config"
	"go.mewis.me/codemcp/internal/diagnostic"
	"go.mewis.me/codemcp/internal/secretstore"
	managed "go.mewis.me/codemcp/internal/service"
)

func TestManagedRuntimeInitializationDiagnosticRetainsSentinel(t *testing.T) {
	isolatedAuthRoot(t)
	_, err := prepareManagedSpec(managed.Spec{})
	if !errors.Is(err, ErrNotInitialized) {
		t.Fatalf("missing original initialization sentinel: %v", err)
	}
	var diag *diagnostic.Error
	if !errors.As(err, &diag) {
		t.Fatalf("expected typed remediation: %v", err)
	}
	if len(diag.Actions) != 1 || diag.Actions[0].Command != "cm init" || diag.Cause != ErrNotInitialized {
		t.Fatalf("invalid initialization remediation: %#v", diag)
	}
	if !strings.Contains(diag.Cause.Error(), "cm is not initialized; run cm init first") {
		t.Fatalf("legacy sentinel changed: %v", diag.Cause)
	}
	if !errors.Is(fmt.Errorf("managed runtime: %w", err), ErrNotInitialized) {
		t.Fatal("wrapping discarded initialization sentinel")
	}
}

func TestAuthCredentialRecoveryDiagnosticPreservesCausesAndRequiresExplicitAction(t *testing.T) {
	for _, kind := range []string{"mcp", "cloudflare"} {
		for _, fixture := range []string{"missing", "mismatched", "orphaned"} {
			t.Run(kind+"/"+fixture, func(t *testing.T) {
				root := isolatedAuthRoot(t)
				cfg := config.Default()
				if fixture != "orphaned" {
					setAuthToken(&cfg, kind, auth.HashToken("original-private-credential"))
				} else if kind == "cloudflare" {
					cfg.Integrations.Cloudflare.Auth.Enabled = false
				}
				if err := config.Save(cfg); err != nil {
					t.Fatal(err)
				}
				if fixture != "missing" {
					if err := auth.StoreToken(root, kind, "different-private-credential"); err != nil {
						t.Fatal(err)
					}
				}
				_, _, err := RotateAuthToken(t.Context(), kind)
				var diag *diagnostic.Error
				if !errors.As(err, &diag) || diag.Cause == nil {
					t.Fatalf("expected typed diagnostic and original error chain: %v", err)
				}
				command := "cm transport http auth rotate --recover"
				if kind == "cloudflare" {
					command = "cm transport cloudflare auth rotate --recover"
				}
				if len(diag.Actions) != 1 || diag.Actions[0].Command != command || !strings.Contains(strings.ToLower(strings.Join(diag.Details, " ")), "replaces") {
					t.Fatalf("unsafe recovery remediation: %#v", diag)
				}
				if strings.Contains(err.Error(), "original-private-credential") || strings.Contains(err.Error(), "different-private-credential") {
					t.Fatalf("credential leaked in diagnostic: %v", err)
				}
				if fixture == "missing" && !errors.Is(fmt.Errorf("auth: %w", err), secretstore.ErrNotFound) {
					t.Fatalf("original missing-credential cause not preserved: %v", err)
				}
				if fixture == "orphaned" && !strings.Contains(diag.Cause.Error(), "orphaned") {
					t.Fatalf("orphaned-credential legacy cause lost: %v", diag.Cause)
				}
			})
		}
	}
}

func TestWriteOnlySettingDiagnosticUsesOnlyReadableConfiguredState(t *testing.T) {
	isolateSettingServiceConfig(t)
	service := NewSettingService()
	for _, test := range []struct {
		key, configured string
	}{
		{"transports.http.mcp.auth.token", "transports.http.mcp.auth.token_configured"},
		{"transports.cloudflare.auth.token", "transports.cloudflare.auth.token_configured"},
		{"telegram.token", "telegram.token_configured"},
		{"llm.api_key", "llm.api_key_configured"},
	} {
		t.Run(test.key, func(t *testing.T) {
			_, err := service.Read(t.Context(), test.key)
			var diag *diagnostic.Error
			if !errors.As(err, &diag) || diag.Cause == nil {
				t.Fatalf("expected write-only diagnostic: %v", err)
			}
			if !strings.Contains(diag.Cause.Error(), "write-only; use its presentation-safe") {
				t.Fatalf("legacy error cause lost: %v", diag.Cause)
			}
			if len(diag.Actions) != 1 || diag.Actions[0].Command != "cm config get "+test.configured {
				t.Fatalf("invalid configured-state action: %#v", diag)
			}
			state, ok := config.SettingByKey(test.configured)
			if !ok || !state.Readable || state.Secret || state.Sensitive || state.InternalOnly || state.Selector != nil {
				t.Fatalf("configured state is not safe to query: %#v", state)
			}
			if !strings.Contains(fmt.Errorf("wrapped: %w", err).Error(), "write-only") {
				t.Fatal("error message lost across wrapping")
			}
		})
	}
	_, err := service.Read(t.Context(), "llm.providers[provider-1].api_key")
	if err == nil || !strings.Contains(err.Error(), "write-only") {
		t.Fatalf("dynamic secret did not retain write-only guard: %v", err)
	}
	var diag *diagnostic.Error
	if errors.As(err, &diag) {
		t.Fatalf("dynamic selector should not produce an unchecked command: %#v", diag)
	}
}
