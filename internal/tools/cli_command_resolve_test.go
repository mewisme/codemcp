package tools

import (
	"context"
	"encoding/json"
	"slices"
	"strings"
	"testing"

	"go.mewis.me/codemcp/internal/commandcatalog"
)

func testCLIResolver(t *testing.T) *Registry {
	t.Helper()
	registry := NewRegistry()
	if err := RegisterCLICommandResolver(registry); err != nil {
		t.Fatal(err)
	}
	return registry
}

func callCLIResolver(t *testing.T, registry *Registry, arguments map[string]any) cliResolveResponse {
	t.Helper()
	result, err := registry.Call(context.Background(), CLICommandResolveTool, arguments)
	if err != nil || result.IsError {
		t.Fatalf("tool result error=%v, result=%#v", err, result)
	}
	got, ok := result.StructuredContent.(cliResolveResponse)
	if !ok {
		t.Fatalf("unexpected structured content type: %T", result.StructuredContent)
	}
	encoded, err := json.Marshal(result)
	if err != nil || len(encoded) > cliResolveMaxResponseBytes*2+1000 {
		t.Fatalf("unbounded response size=%d error=%v", len(encoded), err)
	}
	return got
}

func TestCLICommandResolverSchemaReadOnlyAndSingleRegistration(t *testing.T) {
	r := testCLIResolver(t)
	s, ok := r.Schema(CLICommandResolveTool)
	if !ok || s.Annotations["readOnlyHint"] != true || s.Annotations["idempotentHint"] != true ||
		s.Annotations["destructiveHint"] != false || s.Annotations["openWorldHint"] != false {
		t.Fatalf("CLI resolver must be read-only: %+v", s)
	}
	if s.Capability == nil || s.Capability.Domain != CapabilityDomainCLI || s.Approval != nil {
		t.Fatalf("unexpected capability or approval: %+v", s)
	}
	if err := ValidateSchemaDocument(s.InputSchema, true); err != nil {
		t.Fatalf("invalid input schema: %v", err)
	}
	if err := ValidateSchemaDocument(s.OutputSchema, false); err != nil {
		t.Fatalf("invalid output schema: %v", err)
	}
	if !strings.Contains(string(s.InputSchema), "additionalProperties") {
		t.Fatalf("not a strict schema: %s", s.InputSchema)
	}
	if err := RegisterCLICommandResolver(r); err == nil {
		t.Fatal("duplicate CLI resolver was registered")
	}
	if len(r.ListSchemas()) != 1 {
		t.Fatalf("expected one registry entry, got %d", len(r.ListSchemas()))
	}
}

func TestCLICommandResolverIsRegisteredInDefaultRuntime(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	runtime := NewRuntime()
	if err := runtime.InitError(); err != nil {
		t.Fatal(err)
	}
	defer runtime.CompletionHooks.Stop()
	schema, ok := runtime.Registry.Schema(CLICommandResolveTool)
	if !ok || schema.Capability == nil || schema.Capability.Domain != CapabilityDomainCLI {
		t.Fatalf("default runtime failed to register CLI resolver: %#v", schema)
	}
}

func TestCLICommandResolverInspectsCanonicalAndNestedAliases(t *testing.T) {
	r := testCLIResolver(t)
	for _, tc := range []struct {
		path, want string
	}{
		{"cm upstream server add", "upstream server add"},
		{"ups server add", "upstream server add"},
		{"ups server set", "upstream server configure"},
		{"ws info", "workspace show"},
		{"<root>", commandcatalog.RootPath},
		{"cm", commandcatalog.RootPath},
	} {
		t.Run(tc.path, func(t *testing.T) {
			response := callCLIResolver(t, r, map[string]any{"mode": "inspect", "command": tc.path})
			if response.Status != "ok" || response.Matched == nil || response.Matched.Path != tc.want {
				t.Fatalf("inspect %q: %#v", tc.path, response)
			}
			if response.Source.Digest == "" || response.Source.Version != 1 || response.Source.Authority != "cobra" {
				t.Fatalf("missing provenance for %q: %+v", tc.path, response.Source)
			}
		})
	}
	response := callCLIResolver(t, r, map[string]any{"mode": "inspect", "command": "upstream server add"})
	if response.Matched.Operation == nil || response.Matched.Operation.CanonicalPath == "" ||
		response.Matched.Operation.Authorization == "" || len(response.Matched.Flags) < 5 {
		t.Fatalf("inspect omitted security/flags: %+v", response.Matched)
	}
	config := callCLIResolver(t, r, map[string]any{"mode": "inspect", "command": "agent config backend"})
	if len(config.Matched.ScopedSettings) == 0 || config.Matched.Operation == nil || !config.Matched.Operation.AcceptedPath {
		t.Fatalf("inspect omitted scoped configuration/accepted-path: %+v", config.Matched)
	}
	for _, key := range []string{"_service", "_desktop", "cm _service status"} {
		missing := callCLIResolver(t, r, map[string]any{"mode": "inspect", "command": key})
		if missing.Status != "error" || missing.Error == nil || missing.Error.Code != "command_not_found" {
			t.Fatalf("internal path %q leaked: %+v", key, missing)
		}
	}
}

func TestCLICommandResolverListsAllVisiblePathsWithBoundedCursor(t *testing.T) {
	r := testCLIResolver(t)
	seen := make(map[string]bool)
	cursor := ""
	total := 0
	for page := 0; page < 30; page++ {
		args := map[string]any{"mode": "list", "limit": 17}
		if cursor != "" {
			args["cursor"] = cursor
		}
		response := callCLIResolver(t, r, args)
		if response.Status != "ok" || len(response.Commands) == 0 || len(response.Commands) > 17 {
			t.Fatalf("page %d is invalid: %+v", page, response)
		}
		if total != 0 && total != response.Total {
			t.Fatalf("catalog count changed across pages %d vs %d", total, response.Total)
		}
		total = response.Total
		for _, item := range response.Commands {
			if seen[item.Path] || strings.HasPrefix(item.Path, "_service") || strings.HasPrefix(item.Path, "_desktop") {
				t.Fatalf("duplicate/hidden command %s", item.Path)
			}
			seen[item.Path] = true
		}
		cursor = response.NextCursor
		if cursor == "" {
			break
		}
	}
	if total < 427 || len(seen) != total {
		t.Fatalf("pagination did not cover entire public CLI: total=%d unique=%d", total, len(seen))
	}
	for _, path := range []string{"<root>", "upstream server add", "agent spawn", "config set", "workspace show", "tunnel create", "find"} {
		if !seen[path] {
			t.Fatalf("catalog omitted %q", path)
		}
	}
	response := callCLIResolver(t, r, map[string]any{"mode": "list", "namespace": "ups server", "category": "operation", "limit": 25})
	if response.Status != "ok" || response.Total == 0 {
		t.Fatalf("nested namespace filter failed: %+v", response)
	}
	for _, item := range response.Commands {
		if !strings.HasPrefix(item.Path, "upstream server ") || item.Classification != commandcatalog.Operation {
			t.Fatalf("namespace/category leak: %+v", item)
		}
	}
	response = callCLIResolver(t, r, map[string]any{"mode": "list", "category": "presentation"})
	if response.Total != 4 || len(response.Commands) != 4 {
		t.Fatalf("presentation count mismatch: %+v", response)
	}
	for _, path := range []string{"tui", "find"} {
		if !slices.ContainsFunc(response.Commands, func(x cliResolveSummary) bool { return x.Path == path }) {
			t.Fatalf("presentation lacks %q: %+v", path, response)
		}
	}
}

func TestCLICommandResolverRejectsInvalidInputsAndCursorReuse(t *testing.T) {
	r := testCLIResolver(t)
	tests := []struct {
		name string
		args map[string]any
		code string
	}{
		{"missing mode", map[string]any{}, "invalid_mode"},
		{"not found", map[string]any{"mode": "inspect", "command": "unknown_command"}, "command_not_found"},
		{"missing path", map[string]any{"mode": "inspect"}, "missing_command"},
		{"unknown mode", map[string]any{"mode": "execute", "command": "up"}, "invalid_mode"},
		{"raw shell rejected", map[string]any{"mode": "inspect", "command": "cm up; echo unsafe"}, "command_not_found"},
		{"no shell execution", map[string]any{"mode": "list", "command": "cm up"}, "invalid_argument"},
		{"malformed cursor", map[string]any{"mode": "list", "cursor": "!!!"}, "invalid_cursor"},
		{"excessive limit", map[string]any{"mode": "list", "limit": 10000}, "invalid_argument"},
		{"fractional limit", map[string]any{"mode": "list", "limit": 2.5}, "invalid_argument"},
		{"negative limit", map[string]any{"mode": "list", "limit": -1}, "invalid_argument"},
		{"untrusted extra field", map[string]any{"mode": "list", "run": true}, "invalid_argument"},
		{"very long namespace", map[string]any{"mode": "list", "namespace": strings.Repeat("n", 257)}, "invalid_argument"},
		{"intent+command", map[string]any{"mode": "inspect", "intent": "list", "command": "up"}, "invalid_argument"},
		{"wrong category", map[string]any{"mode": "list", "category": "other"}, "invalid_argument"},
		{"namespace on inspect", map[string]any{"mode": "inspect", "command": "logs", "namespace": "agent"}, "invalid_argument"},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			got := callCLIResolver(t, r, tc.args)
			if got.Status != "error" || got.Error == nil || got.Error.Code != tc.code {
				t.Fatalf("expected %s: %#v", tc.code, got)
			}
		})
	}
	first := callCLIResolver(t, r, map[string]any{"mode": "list", "limit": 2})
	if first.NextCursor == "" {
		t.Fatal("missing cursor")
	}
	for _, tc := range []map[string]any{
		{"mode": "list", "cursor": first.NextCursor, "namespace": "agent"},
		{"mode": "list", "cursor": first.NextCursor, "category": "operation"},
	} {
		wrong := callCLIResolver(t, r, tc)
		if wrong.Error == nil || wrong.Error.Code != "invalid_cursor" {
			t.Fatalf("reused cursor accepted: %+v", wrong)
		}
	}
}

func TestCLICommandResolverReservedModesDoNotInventBehavior(t *testing.T) {
	r := testCLIResolver(t)
	for _, mode := range []string{} {
		response := callCLIResolver(t, r, map[string]any{"mode": mode, "intent": "claude mcp add --transport http example https://example.com/mcp"})
		if response.Status != "not_implemented" || response.Error == nil || response.Error.Code != "not_implemented" ||
			response.Matched != nil || len(response.Commands) != 0 {
			t.Fatalf("%s pretended to implement future semantic behavior: %#v", mode, response)
		}
	}
}

func TestCLICommandResolverAliasAmbiguityIsExplicit(t *testing.T) {
	manifest, err := commandcatalog.Embedded()
	if err != nil {
		t.Fatal(err)
	}
	for i := range manifest.Commands {
		if manifest.Commands[i].Path == "workspace list" {
			manifest.Commands[i].Aliases = append(manifest.Commands[i].Aliases, "info")
		}
	}
	manifest, err = commandcatalog.Seal(manifest.Source, manifest.Commands)
	if err != nil {
		t.Fatal(err)
	}
	resolver, err := newCLICommandResolver(manifest)
	if err != nil {
		t.Fatal(err)
	}
	result, err := resolver.handle(context.Background(), map[string]any{"mode": "inspect", "command": "ws info"})
	if err != nil {
		t.Fatal(err)
	}
	output, ok := result.StructuredContent.(cliResolveResponse)
	if !ok || output.Error == nil || output.Error.Code != "ambiguous_command" ||
		!slices.Equal(output.Alternatives, []string{"workspace list", "workspace show"}) {
		t.Fatalf("ambiguous aliases were silently resolved: %+v", output)
	}
}

func TestCLICommandResolverBoundsOversizedInspection(t *testing.T) {
	manifest, err := commandcatalog.Embedded()
	if err != nil {
		t.Fatal(err)
	}
	for i := range manifest.Commands {
		if manifest.Commands[i].Path == "doctor" {
			manifest.Commands[i].Long = strings.Repeat("x", cliResolveMaxResponseBytes+100)
		}
	}
	manifest, err = commandcatalog.Seal(manifest.Source, manifest.Commands)
	if err != nil {
		t.Fatal(err)
	}
	resolver, err := newCLICommandResolver(manifest)
	if err != nil {
		t.Fatal(err)
	}
	result, err := resolver.handle(context.Background(), map[string]any{"mode": "inspect", "command": "doctor"})
	if err != nil {
		t.Fatal(err)
	}
	output, ok := result.StructuredContent.(cliResolveResponse)
	if !ok || output.Error == nil || output.Error.Code != "response_too_large" || output.Matched != nil {
		t.Fatalf("oversized inspection was not bounded: %+v", output)
	}
}
