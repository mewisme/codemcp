package cli

import (
	"bytes"
	"errors"
	"fmt"
	"strings"
	"testing"

	"go.mewis.me/codemcp/internal/application"
	"go.mewis.me/codemcp/internal/configformat"
	"go.mewis.me/codemcp/internal/diagnostic"
	"go.mewis.me/codemcp/internal/upstream"
)

func TestUpstreamPrivateNetworkConfigureDiagnosticPreservesCause(t *testing.T) {
	for _, test := range []struct {
		name string
		url  string
	}{
		{name: "loopback", url: "http://127.0.0.1:3000/mcp"},
		{name: "private IP", url: "https://192.168.1.20/mcp"},
	} {
		t.Run(test.name, func(t *testing.T) {
			_, source := upstream.NormalizeServer(upstream.Server{ID: "docs.v2", Transport: "http", URL: test.url})
			if source == nil {
				t.Fatal("private network URL was accepted without explicit opt-in")
			}
			original := &application.OperationError{Code: application.ErrorInvalidArgument, Err: source}
			wrapped := fmt.Errorf("upstream configuration failed: %w", original)
			result := upstreamPrivateNetworkConfigureDiagnostic(wrapped, "docs.v2")
			var typed *diagnostic.Error
			if !errors.As(result, &typed) || typed == nil {
				t.Fatalf("expected structured diagnostic, got %T: %v", result, result)
			}
			if typed.Title != "Upstream private-network access blocked" || typed.Summary == "" || len(typed.Details) < 2 {
				t.Fatalf("missing private-network reason or SSRF warning: %+v", typed)
			}
			if !strings.Contains(typed.Error(), "SSRF") || !strings.Contains(typed.Error(), "Only enable") {
				t.Fatalf("missing explicit trust warning: %s", typed.Error())
			}
			if len(typed.Actions) != 1 || typed.Actions[0].Command != "cm upstream server configure docs.v2 --allow-private-network" || !strings.Contains(typed.Actions[0].Title, "If you trust") {
				t.Fatalf("unsafe or missing opt-in remediation: %+v", typed.Actions)
			}
			failure := classifyCommandFailure(upstreamServerConfigureCommand(), result)
			if !failure.Structured || len(failure.Actions) != 1 || failure.Actions[0].Command != typed.Actions[0].Command {
				t.Fatalf("CLI presentation lost structured remediation: %+v", failure)
			}
			var recovered *application.OperationError
			if !errors.As(result, &recovered) || recovered != original || !errors.Is(result, original) || !errors.Is(result, source) {
				t.Fatalf("lost original error chain: %v", result)
			}
		})
	}
}

func TestUpstreamPrivateNetworkConfigureDiagnosticFromOutboundPolicy(t *testing.T) {
	for _, message := range []string{
		"upstream URL uses non-public address 10.0.0.3",
		"upstream host example.internal resolves to non-public address 10.0.0.3",
	} {
		result := upstreamPrivateNetworkConfigureDiagnostic(errors.New(message), "srv_1")
		var typed *diagnostic.Error
		if !errors.As(result, &typed) || len(typed.Actions) != 1 || typed.Actions[0].Command != "cm upstream server configure srv_1 --allow-private-network" {
			t.Fatalf("missing private-network remediation for %q: %v", message, result)
		}
	}
}

func TestUpstreamPrivateNetworkConfigureDiagnosticRejectsUnsafeIdentifiers(t *testing.T) {
	cause := errors.New("upstream URL targets loopback; set allow_private_network to permit")
	for _, id := range []string{"", " --help", "--help", "docs; echo injected", "$(touch pwned)", "`touch pwned`", "docs\ncm serve", "docs'${HOME}", "docs with spaces", strings.Repeat("a", 129)} {
		t.Run(fmt.Sprintf("%q", id), func(t *testing.T) {
			result := upstreamPrivateNetworkConfigureDiagnostic(cause, id)
			var typed *diagnostic.Error
			if !errors.As(result, &typed) || !errors.Is(result, cause) {
				t.Fatalf("lost diagnostic or cause for invalid ID %q: %v", id, result)
			}
			if len(typed.Actions) != 0 || strings.Contains(typed.Error(), "cm upstream server configure") {
				t.Fatalf("generated unsafe command for ID %q: %+v", id, typed)
			}
		})
	}
}

func TestUpstreamPrivateNetworkConfigureDiagnosticLeavesUnrelatedErrorsUnchanged(t *testing.T) {
	for _, source := range []error{
		errors.New("upstream URL must use HTTPS unless the host is loopback"),
		errors.New("upstream transport must be stdio or http"),
		errors.New("a request failed because upstream URL targets loopback; set allow_private_network to permit"),
		errors.New("upstream URL uses disallowed address 10.0.0.1"),
	} {
		if result := upstreamPrivateNetworkConfigureDiagnostic(source, "docs"); result != source {
			t.Fatalf("unexpected remediation for unrelated error %q: %v", source, result)
		}
	}
	if result := upstreamPrivateNetworkConfigureDiagnostic(nil, "docs"); result != nil {
		t.Fatalf("nil error unexpectedly wrapped: %v", result)
	}
}

func TestUpstreamServerConfigurePrivateNetworkOptIn(t *testing.T) {
	previous := configformat.RootPath()
	root := t.TempDir()
	t.Setenv(configformat.EnvConfigDir, root)
	if err := configformat.SetRootPath(root); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = configformat.SetRootPath(previous) })
	manager := upstream.NewManager(upstream.NewStore(upstream.Path()))
	if err := manager.Load(); err != nil {
		t.Fatal(err)
	}
	if err := manager.Add(upstream.Server{ID: "docs.v2", Name: "Docs", Transport: "http", URL: "https://example.com/mcp", Enabled: true}); err != nil {
		t.Fatal(err)
	}
	if err := manager.Add(upstream.Server{ID: "docs;echo injected", Name: "Unsafe ID", Transport: "http", URL: "https://example.com/mcp", Enabled: true}); err != nil {
		t.Fatal(err)
	}
	configure := func(args ...string) error {
		cmd := upstreamServerConfigureCommand()
		cmd.SetOut(&bytes.Buffer{})
		cmd.SetErr(&bytes.Buffer{})
		cmd.SetArgs(args)
		return cmd.ExecuteContext(t.Context())
	}
	err := configure("docs.v2", "--url", "http://127.0.0.1:3000/mcp")
	var typed *diagnostic.Error
	if !errors.As(err, &typed) || len(typed.Actions) != 1 || typed.Actions[0].Command != "cm upstream server configure docs.v2 --allow-private-network" {
		t.Fatalf("configure did not provide opt-in guidance: %v", err)
	}
	loaded, loadErr := application.LoadUpstreamService(t.Context())
	if loadErr != nil {
		t.Fatal(loadErr)
	}
	stored, loadErr := loaded.Get(t.Context(), "docs.v2")
	if loadErr != nil || stored.Value.AllowPrivateNetwork || stored.Value.URL != "https://example.com/mcp" {
		t.Fatalf("rejected mutation changed upstream configuration: %+v: %v", stored.Value, loadErr)
	}
	err = configure("docs;echo injected", "--url", "http://127.0.0.1:3000/mcp")
	typed = nil
	if !errors.As(err, &typed) || len(typed.Actions) != 0 {
		t.Fatalf("shell-unsafe persisted server ID generated remediation: %v", err)
	}
	if err := configure("docs.v2", "--url", "http://127.0.0.1:3000/mcp", "--allow-private-network"); err != nil {
		t.Fatalf("explicit private-network opt-in failed: %v", err)
	}
	loaded, loadErr = application.LoadUpstreamService(t.Context())
	if loadErr != nil {
		t.Fatal(loadErr)
	}
	updated, loadErr := loaded.Get(t.Context(), "docs.v2")
	if loadErr != nil {
		t.Fatal(loadErr)
	}
	if !updated.Value.AllowPrivateNetwork || updated.Value.URL != "http://127.0.0.1:3000/mcp" {
		t.Fatalf("opt-in did not persist expected upstream configuration: %+v", updated.Value)
	}
}
