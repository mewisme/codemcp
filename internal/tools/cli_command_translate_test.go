package tools

import "testing"

func TestCLITranslateKnownAndUnknown(t *testing.T) {
	r := testCLIResolver(t)
	for _, tc := range []struct{ source, target string }{
		{"claude mcp add --transport http keyframery https://keyframery.com/mcp", "upstream server add"},
		{"claude mcp list", "upstream server list"},
		{"claude config get theme", "config get"},
	} {
		got := callCLIResolver(t, r, map[string]any{"mode": "translate", "raw_command": tc.source})
		if got.Translation == nil || got.Translation.TargetCommand != tc.target || got.Translation.TargetOperation == "" {
			t.Fatalf("%q: %+v", tc.source, got)
		}
		if got.Translation.Status == "exact" || got.Translation.Status == "unsupported" {
			t.Fatalf("unsupported certainty: %+v", got.Translation)
		}
	}
	for _, input := range []string{"git status", "claude mcp add x; echo unsafe", "claude mcp add x | cat"} {
		got := callCLIResolver(t, r, map[string]any{"mode": "translate", "raw_command": input})
		if got.Translation == nil || got.Translation.Status != "unsupported" || got.Error == nil || len(got.Translation.CanonicalArgv) != 0 {
			t.Fatalf("invalid source accepted %q: %+v", input, got)
		}
	}
}

func TestCLITranslateUnmappedFlagsFailClosed(t *testing.T) {
	r := testCLIResolver(t)
	got := callCLIResolver(t, r, map[string]any{"mode": "translate", "raw_command": "claude mcp add --scope project --transport http demo https://example.org/mcp"})
	if got.Translation == nil || got.Translation.Status != "partial" || len(got.Translation.UnsupportedFlags) == 0 || len(got.Translation.CanonicalArgv) != 0 {
		t.Fatalf("unmatched source options cannot yield runnable argv: %+v", got)
	}
}
