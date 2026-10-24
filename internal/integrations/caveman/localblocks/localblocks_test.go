package localblocks

import (
	"errors"
	"strings"
	"testing"
	"unicode/utf8"
)

func TestSuggestOnlyReadOnlySimpleCommands(t *testing.T) {
	cases := map[string]string{
		"pwd":           "workspace_status",
		"ls":            "list_directory",
		"ls internal":   "list_directory",
		"cat go.mod":    "read_text_file",
		"grep TODO .":   "grep",
		"rg Foo":        "grep",
		"find internal": "directory_tree",
		"git status":    "git_status",
		"git diff":      "git_diff",
		"git log":       "git_log",
	}
	for command, name := range cases {
		t.Run(command, func(t *testing.T) {
			got := Suggest(command)
			if len(got) != 1 || got[0].Name != name || got[0].Reason == "" || got[0].Equivalent == "" {
				t.Fatalf("Suggest(%q) = %#v", command, got)
			}
			if repeat := Suggest(command); len(repeat) != 1 || repeat[0] != got[0] {
				t.Fatalf("non-deterministic suggestion: %#v", repeat)
			}
		})
	}
	for _, command := range []string{
		"", "go test ./...", "npm test", "git commit", "git status --short",
		"ls && rm -rf /", "cat $(whoami)", "rg foo | sh", "ls\nrm -rf /",
		"cat 'file name'", "ls;echo hi", "grep --help", "git diff HEAD",
		strings.Repeat("x", 100000), "ls " + strings.Repeat("x", 100000),
	} {
		if got := Suggest(command); len(got) != 0 {
			t.Errorf("unexpected suggestion for %q: %#v", command[:min(len(command), 80)], got)
		}
	}
}

func TestFirstErrorPreservesOriginalDiagnostics(t *testing.T) {
	cases := []struct {
		name string
		raw  string
		want string
	}{
		{"linux go test", "=== RUN   TestOne\n--- FAIL: TestOne (0.00s)\n    one_test.go:18: wanted 2; got 1\nFAIL\n", "--- FAIL: TestOne (0.00s)\n    one_test.go:18: wanted 2; got 1\n"},
		{"windows go test", "=== RUN   TestOne\r\n--- FAIL: TestOne (0.00s)\r\n    one_test.go:18: wanted 2; got 1\r\nFAIL\r\n", "--- FAIL: TestOne (0.00s)\r\n    one_test.go:18: wanted 2; got 1\r\n"},
		{"compiler without error keyword", "# example\r\n./main.go:17:4: undefined: value\r\nFAIL\r\n", "./main.go:17:4: undefined: value\r\n"},
		{"node error", "running\nError: bad import\n    at module.js:2:3\n", "Error: bad import\n"},
		{"no error", "=== RUN   TestOk\n--- PASS: TestOk (0.00s)\nPASS\n", ""},
		{"zero failed", "=== 3 passed, 0 failed in 0.01s ===\n", ""},
		{"pytest failed", "3 passed\nFAILED tests/test_a.py::test_a - AssertionError: unexpected\n", "FAILED tests/test_a.py::test_a - AssertionError: unexpected\n"},
		{"no synthetic detail", "starting\nFAIL\n", "FAIL\n"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got, err := FirstError([]byte(tc.raw), len(tc.raw)+100)
			if err != nil || got != tc.want {
				t.Fatalf("FirstError = %q, %v; want %q", got, err, tc.want)
			}
		})
	}
}

func TestSummarizeRetainsExactFailureTextAndMarksOmission(t *testing.T) {
	for _, newline := range []string{"\n", "\r\n"} {
		t.Run(strings.ReplaceAll(newline, "\r", "CR"), func(t *testing.T) {
			raw := strings.Repeat("=== RUN TestPass"+newline, 300) +
				"--- FAIL: TestBroken (0.01s)" + newline +
				"    bad_test.go:44: got 1; want 2" + newline +
				strings.Repeat("=== RUN TestExtra"+newline, 300) +
				"FAIL" + newline
			got, err := SummarizeTestOutput([]byte(raw), 180)
			if err != nil {
				t.Fatal(err)
			}
			for _, want := range []string{"--- FAIL: TestBroken (0.01s)" + newline, "    bad_test.go:44: got 1; want 2" + newline, MissingContextMarker} {
				if !strings.Contains(got, want) {
					t.Errorf("summary omitted %q: %q", want, got)
				}
			}
			if len(got) > 180 || strings.Contains(got, "=== RUN") {
				t.Errorf("incorrect bounded summary: %q", got)
			}
		})
	}
}

func TestBoundedOutputAndMissingContext(t *testing.T) {
	raw := []byte("--- FAIL: TestHuge\n    file.go:4: " + strings.Repeat("界", 5000) + "\n")
	for _, budget := range []int{len(MissingContextMarker), len(MissingContextMarker) + 1, 41, 80, 256} {
		for _, fn := range []struct {
			name string
			run  func([]byte, int) (string, error)
		}{{"summary", SummarizeTestOutput}, {"first error", FirstError}} {
			t.Run(fn.name+"/"+string(rune('A'+budget%26)), func(t *testing.T) {
				got, err := fn.run(raw, budget)
				if err != nil || len(got) > budget || !utf8.ValidString(got) || !strings.HasSuffix(got, MissingContextMarker) {
					t.Fatalf("budget=%d len=%d valid=%t value=%q err=%v", budget, len(got), utf8.ValidString(got), got, err)
				}
			})
		}
	}
	for _, fn := range []func([]byte, int) (string, error){SummarizeTestOutput, FirstError} {
		if _, err := fn(raw, 0); !errors.Is(err, ErrInvalidBudget) {
			t.Errorf("expected invalid budget, got %v", err)
		}
		if _, err := fn(raw, len(MissingContextMarker)-1); !errors.Is(err, ErrBudgetTooSmall) {
			t.Errorf("expected insufficient budget, got %v", err)
		}
	}
}

func TestNoDiagnosticNeverInvented(t *testing.T) {
	raw := []byte(strings.Repeat("passed status OK\r\n", 20000))
	got, err := FirstError(raw, 100)
	if err != nil || got != "" {
		t.Fatalf("unexpected error: %q, %v", got, err)
	}
	got, err = SummarizeTestOutput(raw, 90)
	if err != nil || len(got) > 90 || !strings.HasPrefix(got, "passed status OK\r\n") || !strings.HasSuffix(got, MissingContextMarker) {
		t.Fatalf("bad bounded fallback: %q, %v", got, err)
	}
	for _, fn := range []func([]byte, int) (string, error){SummarizeTestOutput, FirstError} {
		value, err := fn([]byte("PASS\r\n"), 6)
		if err != nil || (value != "PASS\r\n" && value != "") {
			t.Fatalf("bad exact small input: %q, %v", value, err)
		}
	}
}

func TestPathologicalSingleLine(t *testing.T) {
	raw := []byte("Error: " + strings.Repeat("é", 500000))
	for _, fn := range []func([]byte, int) (string, error){SummarizeTestOutput, FirstError} {
		got, err := fn(raw, 100)
		if err != nil || len(got) > 100 || !utf8.ValidString(got) || !strings.HasPrefix(got, "Error: ") || !strings.HasSuffix(got, MissingContextMarker) {
			t.Fatalf("unexpected long-line handling: %q, %v", got, err)
		}
	}
}
