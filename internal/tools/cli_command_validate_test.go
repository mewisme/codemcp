package tools

import (
	"strings"
	"testing"
)

func TestCLIValidationPositiveAndInvalidCases(t *testing.T) {
	r := testCLIResolver(t)
	cases := []struct {
		name    string
		command string
		status  string
	}{
		{"http upstream", "cm upstream server add --transport=http --url=https://example.com/mcp service", "requires_runtime_validation"},
		{"nested alias", "cm ups server add --transport http --url 'https://example.com/mcp?x=1&y=2' service", "requires_runtime_validation"},
		{"inherited flag before command", "cm --verbose upstream server add --transport http --url https://example.com/mcp service", "requires_runtime_validation"},
		{"missing transport", "cm upstream server add service", "invalid"},
		{"unknown flag", "cm upstream server add --no-such-option=yes service", "invalid"},
		{"invalid enum", "cm upstream server add --transport=sse service", "invalid"},
		{"bad bool", "cm logs --all=maybe", "invalid"},
		{"mutually exclusive", "cm logs --all --session=abc", "invalid"},
		{"repeated args", "cm upstream server add --transport=stdio --command=node --arg one --arg two service", "requires_runtime_validation"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			out := callCLIResolver(t, r, map[string]any{"mode": "validate", "raw_command": tc.command})
			if out.Validation == nil || out.Validation.Status != tc.status {
				t.Fatalf("unexpected validation for %q: %+v", tc.command, out)
			}
			if out.Validation.Command == "" || (tc.status != "invalid" && len(out.Validation.CanonicalArgv) == 0) {
				t.Fatalf("missing canonical command: %+v", out)
			}
		})
	}
}

func TestCLIValidationRejectsShellSyntax(t *testing.T) {
	r := testCLIResolver(t)
	for _, raw := range []string{
		"cm logs; echo unsafe", "cm logs | cat", "cm logs > target",
		"cm logs && echo unsafe", "cm logs $(echo unsafe)", "cm logs `uname`",
		"cm logs $HOME", "cm logs *.txt", "cm logs {one,two}",
		"cm logs 'unterminated", "cm logs \"unterminated", "cm logs \\x",
		"cm logs\necho unsafe",
	} {
		out := callCLIResolver(t, r, map[string]any{"mode": "validate", "raw_command": raw})
		if out.Error == nil || out.Error.Code != "unsupported_syntax" || out.Validation == nil || out.Validation.Status != "unsupported" {
			t.Fatalf("unsafe syntax accepted: %q => %+v", raw, out)
		}
	}
}

func TestCLIValidationRejectsCrossModeInputAndBadArgv(t *testing.T) {
	r := testCLIResolver(t)
	for _, args := range []map[string]any{
		{"mode": "search", "intent": "workspace", "raw_command": "cm logs"},
		{"mode": "inspect", "command": "logs", "argv": []any{"cm", "logs"}},
		{"mode": "validate", "argv": []any{"cm", "logs", true}},
		{"mode": "validate", "argv": []any{"cm", "logs", "bad\x00token"}},
		{"mode": "validate", "raw_command": "cm logs", "argv": []any{"cm", "logs"}},
	} {
		out := callCLIResolver(t, r, args)
		if out.Error == nil || out.Error.Code != "invalid_argument" {
			t.Fatalf("malformed input accepted: %+v", out)
		}
	}
}

func TestCLIValidationPreservesArgvBoundaries(t *testing.T) {
	r := testCLIResolver(t)
	tokens := []any{"cm", "upstream", "server", "add", "--transport", "http", "--url", "https://example.com/mcp?x=1&y=2", "--arg", "hello world", "my server"}
	out := callCLIResolver(t, r, map[string]any{"mode": "validate", "argv": tokens})
	if out.Validation == nil || out.Validation.Status != "requires_runtime_validation" {
		t.Fatalf("structured argv not accepted: %+v", out)
	}
	if !strings.Contains(out.Validation.Display, `'--arg=hello world'`) || !strings.Contains(out.Validation.Display, `'my server'`) {
		t.Fatalf("canonical display did not quote preserved tokens: %q", out.Validation.Display)
	}
	if out.Validation.CanonicalArgv[len(out.Validation.CanonicalArgv)-1] != "my server" {
		t.Fatalf("positional token changed: %+v", out.Validation)
	}
}

func TestCLIValidationDisplayDoesNotExpandStructuredArgv(t *testing.T) {
	r := testCLIResolver(t)
	out := callCLIResolver(t, r, map[string]any{"mode": "validate", "argv": []any{"cm", "logs", "--session", "$(touch /tmp/unsafe)'$HOME"}})
	if out.Validation == nil || !strings.Contains(out.Validation.Display, `'"`) || strings.Contains(out.Validation.Display, `"$(touch`) {
		t.Fatalf("shell expansion not quoted safely: %+v", out.Validation)
	}
}

func TestCLIValidationFailsClosedOnNonCMCommands(t *testing.T) {
	r := testCLIResolver(t)
	for _, command := range []string{"claude mcp add x", "git status", "cm _service", "cm unknown"} {
		out := callCLIResolver(t, r, map[string]any{"mode": "validate", "raw_command": command})
		if out.Error == nil || out.Validation == nil || out.Validation.Status != "unsupported" {
			t.Fatalf("unsupported command accepted: %q => %+v", command, out)
		}
	}
}

func FuzzCLILexCommand(f *testing.F) {
	for _, seed := range []string{"cm logs", "cm logs --all", "cm logs; id", "cm logs $(id)", "cm upstream server add --url='https://example.com?x=1&y=2' x", "cm logs \"unterminated", "cm logs 😄"} {
		f.Add(seed)
	}
	f.Fuzz(func(t *testing.T, input string) {
		if len(input) > 4096 {
			t.Skip()
		}
		tokens, err := cliLexCommand(input)
		if err != nil {
			return
		}
		if len(tokens) > 128 {
			t.Fatalf("lexed too many tokens")
		}
		for _, tok := range tokens {
			if strings.ContainsRune(tok, 0) {
				t.Fatalf("NUL leaked")
			}
		}
	})
}
