package tools

import (
	"context"
	"reflect"
	"slices"
	"strings"
	"testing"

	"go.mewis.me/codemcp/internal/commandcatalog"
)

func TestCLICommandSemanticSearchCoversEveryPublicTopLevelDomain(t *testing.T) {
	r := testCLIResolver(t)
	manifest, err := commandcatalog.Embedded()
	if err != nil {
		t.Fatal(err)
	}
	var domains int
	for _, c := range manifest.Commands {
		if c.ParentPath != commandcatalog.RootPath {
			continue
		}
		domains++
		result := callCLIResolver(t, r, map[string]any{"mode": "search", "intent": "cm " + c.Path, "limit": 5})
		if result.Status != "ok" || len(result.Matches) == 0 || result.Matches[0].Command.Path != c.Path ||
			result.Matches[0].Confidence != "exact" {
			t.Fatalf("domain %q not searchable by canonical path: %+v", c.Path, result)
		}
	}
	if domains != 39 {
		t.Fatalf("public top level domains=%d expected 39", domains)
	}
}

func TestCLICommandSemanticSearchEnglishAndVietnameseIsEvidenceBacked(t *testing.T) {
	r := testCLIResolver(t)
	for _, tc := range []struct {
		intent   string
		wantPath string
	}{
		{"upstream server add", "upstream server add"},
		{"liệt kê workspace", "workspace list"},
		{"danh sách workspace", "workspace list"},
		{"thêm upstream server", "upstream server add"},
		{"mô hình llm", "llm models"},
		{"tạo tunnel", "tunnel create"},
	} {
		t.Run(tc.intent, func(t *testing.T) {
			response := callCLIResolver(t, r, map[string]any{"mode": "search", "intent": tc.intent, "limit": 25})
			if response.Status != "ok" || len(response.Matches) == 0 {
				t.Fatalf("unresolved query %q: %+v", tc.intent, response)
			}
			found := slices.ContainsFunc(response.Matches, func(m cliSemanticMatch) bool { return m.Command.Path == tc.wantPath })
			if !found {
				t.Fatalf("query %q omitted expected public command %q; top matches=%v", tc.intent, tc.wantPath, response.Matches[:min(len(response.Matches), 5)])
			}
			for _, m := range response.Matches {
				if len(m.Evidence) == 0 || m.Score <= 0 || m.Command.Path == "" {
					t.Fatalf("unproven match: %+v", m)
				}
			}
		})
	}
	// Foreign CLI syntax is untrusted intent. Keyword matches never claim
	// to have parsed or translated this external command.
	response := callCLIResolver(t, r, map[string]any{"mode": "search", "intent": "claude mcp add --transport http sample https://example.com/mcp", "limit": 5})
	if response.Status == "ok" {
		for _, m := range response.Matches {
			if m.Confidence == "exact" {
				t.Fatalf("foreign CLI received a false exact-equivalence assertion: %+v", m)
			}
		}
	}
}

func TestCLICommandSemanticSearchStableRankPaginationAndFilters(t *testing.T) {
	r := testCLIResolver(t)
	query := "config"
	first := callCLIResolver(t, r, map[string]any{"mode": "search", "intent": query, "limit": 5})
	if first.Status != "ok" || first.Total < 10 || first.NextCursor == "" {
		t.Fatalf("not enough matches for paginated common term: %+v", first)
	}
	seen := map[string]bool{}
	cursor := ""
	var paths []string
	for page := 0; page < 100; page++ {
		args := map[string]any{"mode": "search", "intent": query, "limit": 5}
		if cursor != "" {
			args["cursor"] = cursor
		}
		response := callCLIResolver(t, r, args)
		if response.Status != "ok" || response.Total != first.Total {
			t.Fatalf("changed page count: %+v", response)
		}
		for _, match := range response.Matches {
			if seen[match.Command.Path] {
				t.Fatalf("duplicate result after cursor: %+v", match)
			}
			seen[match.Command.Path] = true
			paths = append(paths, match.Command.Path)
		}
		cursor = response.NextCursor
		if cursor == "" {
			break
		}
	}
	if len(paths) != first.Total {
		t.Fatalf("pages returned %d/%d paths", len(paths), first.Total)
	}
	second := callCLIResolver(t, r, map[string]any{"mode": "search", "intent": query, "limit": 5})
	if !reflect.DeepEqual(first, second) {
		t.Fatal("identical search changed deterministic ranking")
	}
	for _, args := range []map[string]any{
		{"mode": "search", "intent": "other", "cursor": first.NextCursor},
		{"mode": "search", "intent": query, "category": "operation", "cursor": first.NextCursor},
	} {
		invalid := callCLIResolver(t, r, args)
		if invalid.Error == nil || invalid.Error.Code != "invalid_cursor" {
			t.Fatalf("cross-search cursor reuse accepted: %+v", invalid)
		}
	}
	filtered := callCLIResolver(t, r, map[string]any{"mode": "search", "intent": "add", "namespace": "upstream server", "category": "operation"})
	if filtered.Status != "ok" || len(filtered.Matches) == 0 {
		t.Fatalf("filtered search failed: %+v", filtered)
	}
	for _, m := range filtered.Matches {
		if !strings.HasPrefix(m.Command.Path, "upstream server ") || m.Command.Classification != commandcatalog.Operation {
			t.Fatalf("filter escaped scope: %+v", m)
		}
	}
}

func TestCLICommandSemanticSearchNoMatchAndAmbiguity(t *testing.T) {
	r := testCLIResolver(t)
	for _, input := range []string{"foobarquuxzzyzx", "what is the weather tonight"} {
		got := callCLIResolver(t, r, map[string]any{"mode": "search", "intent": input})
		if got.Status != "error" || got.Error == nil || got.Error.Code != "no_match" || len(got.Matches) != 0 {
			t.Fatalf("invented command for unrelated intent %q: %+v", input, got)
		}
	}
	manifest, err := commandcatalog.Embedded()
	if err != nil {
		t.Fatal(err)
	}
	for i := range manifest.Commands {
		if manifest.Commands[i].Path == "workspace list" || manifest.Commands[i].Path == "workspace show" {
			manifest.Commands[i].Short += " syntheticcollisionterm"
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
	result, err := resolver.handle(context.Background(), map[string]any{"mode": "explain", "intent": "syntheticcollisionterm"})
	if err != nil {
		t.Fatal(err)
	}
	response, ok := result.StructuredContent.(cliResolveResponse)
	if !ok || response.Error == nil || response.Error.Code != "ambiguous_intent" ||
		!slices.Equal(response.Alternatives, []string{"workspace list", "workspace show"}) || response.Matched != nil {
		t.Fatalf("uncertain intent incorrectly asserted equivalent paths: %+v", response)
	}
}

func TestCLICommandSemanticSearchAmbiguousAliasNeverSelectsOnePath(t *testing.T) {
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
	r, err := newCLICommandResolver(manifest)
	if err != nil {
		t.Fatal(err)
	}
	for _, mode := range []string{"search", "explain"} {
		result, err := r.handle(context.Background(), map[string]any{"mode": mode, "intent": "ws info"})
		if err != nil {
			t.Fatal(err)
		}
		response, ok := result.StructuredContent.(cliResolveResponse)
		if !ok || response.Error == nil || response.Error.Code != "ambiguous_intent" ||
			!slices.Equal(response.Alternatives, []string{"workspace list", "workspace show"}) ||
			len(response.Matches) != 0 || response.Matched != nil {
			t.Fatalf("%s selected one path from ambiguous alias: %+v", mode, response)
		}
	}
}

func TestCLICommandExplainCopiesVerifiedRequirementsAndEffects(t *testing.T) {
	r := testCLIResolver(t)
	for _, path := range []string{"ups server add", "llm provider add", "workspace show", "tunnel create", "config set"} {
		got := callCLIResolver(t, r, map[string]any{"mode": "explain", "command": path})
		if got.Status != "ok" || got.Matched == nil || got.Explanation == nil {
			t.Fatalf("no explanation for %q: %+v", path, got)
		}
		ex := got.Explanation
		if ex.Selection != "exact_command" || ex.Confidence != "exact" || len(ex.Limitations) == 0 ||
			ex.AlternativesEquivalent || ex.Operation == nil || ex.Operation.ID != got.Matched.Operation.ID {
			t.Fatalf("explanation claimed unsupported equivalence or effects for %q: %+v", path, ex)
		}
		if !reflect.DeepEqual(ex.Options, got.Matched.Flags) || !reflect.DeepEqual(ex.Arguments, got.Matched.Arguments) ||
			!reflect.DeepEqual(ex.ScopedSettings, got.Matched.ScopedSettings) ||
			!reflect.DeepEqual(ex.Constraints, got.Matched.Constraints) {
			t.Fatalf("explanation diverged from command source %q: %+v", path, ex)
		}
	}
	intent := callCLIResolver(t, r, map[string]any{"mode": "explain", "intent": "add upstream server"})
	if intent.Status != "ok" || intent.Explanation == nil || intent.Explanation.Selection != "lexical_candidate" ||
		!slices.ContainsFunc(intent.Explanation.Limitations, func(s string) bool { return strings.Contains(s, "not a proven") }) {
		t.Fatalf("lexical explanation failed to preserve uncertainty: %+v", intent)
	}
	unknown := callCLIResolver(t, r, map[string]any{"mode": "explain", "intent": "foobarrrrrndk"})
	if unknown.Error == nil || unknown.Error.Code != "no_match" {
		t.Fatalf("fabricated explanation: %+v", unknown)
	}
}

func TestCLICommandSearchCannotAlterSecurityMetadataOrExecute(t *testing.T) {
	r := testCLIResolver(t)
	for _, intent := range []string{"delete workspace", "remove all workspaces", "upstream server add", "cm agent cancel"} {
		got := callCLIResolver(t, r, map[string]any{"mode": "search", "intent": intent, "limit": 10})
		if got.Status != "ok" {
			continue
		}
		for _, m := range got.Matches {
			underlying := callCLIResolver(t, r, map[string]any{"mode": "inspect", "command": m.Command.Path})
			if underlying.Status != "ok" || underlying.Matched == nil {
				t.Fatalf("fabricated match: %+v", m)
			}
			if underlying.Matched.Operation != nil && string(underlying.Matched.Operation.ID) != m.Command.OperationID {
				t.Fatalf("search rewrote operation authority: %+v, %+v", m, underlying.Matched.Operation)
			}
		}
	}
}

func TestCLICommandSemanticPayloadLimitClearsLargeMatchesAndExplanation(t *testing.T) {
	manifest, err := commandcatalog.Embedded()
	if err != nil {
		t.Fatal(err)
	}
	for i := range manifest.Commands {
		if manifest.Commands[i].Path == "doctor" {
			manifest.Commands[i].Short = strings.Repeat("extended", cliResolveMaxResponseBytes/6)
		}
	}
	manifest, err = commandcatalog.Seal(manifest.Source, manifest.Commands)
	if err != nil {
		t.Fatal(err)
	}
	r, err := newCLICommandResolver(manifest)
	if err != nil {
		t.Fatal(err)
	}
	for _, args := range []map[string]any{
		{"mode": "explain", "command": "doctor"},
		{"mode": "search", "intent": "doctor", "limit": 1},
	} {
		result, err := r.handle(context.Background(), args)
		if err != nil {
			t.Fatal(err)
		}
		response, ok := result.StructuredContent.(cliResolveResponse)
		if !ok || response.Error == nil || response.Error.Code != "response_too_large" ||
			response.Matched != nil || response.Explanation != nil || len(response.Matches) != 0 {
			t.Fatalf("oversized semantic payload leaked: %+v", response)
		}
	}
}
