package readless

import (
	"bytes"
	"encoding/json"
	"fmt"
	"strings"
	"testing"
	"unicode/utf8"
)

func isolatedConfig(t *testing.T) {
	t.Helper()
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
}

func checkReduced(t *testing.T, input []byte, result Result, limit int) {
	t.Helper()
	if result.Text == "" || result.Notice == "" || !strings.Contains(result.Text, result.Notice) {
		t.Fatalf("missing visible omission notice: %#v", result)
	}
	if result.Complete || !result.Reduced || result.OriginalBytes != len(input) ||
		result.OutputBytes != len(result.Text) || result.OutputBytes >= len(input) || result.OutputBytes > limit {
		t.Fatalf("invalid reduction metadata: %#v input=%d", result, len(input))
	}
	if !utf8.ValidString(result.Text) {
		t.Fatal("reduction must be valid UTF-8")
	}
	if !strings.Contains(result.Text, "INCOMPLETE") || !strings.Contains(result.Notice, "original source") {
		t.Fatal("loss must be explicit and recovery must refer to original source")
	}
}

func TestSummarizeShortInputIsIdentical(t *testing.T) {
	isolatedConfig(t)
	for _, format := range []string{"log", "test", "json", "CSV", "yml", "auto", "unsupported", ""} {
		input := []byte("FAIL is a quoted example, token=dummy-secret\n")
		result, err := Summarize(input, format, 1024)
		if err != nil {
			t.Fatalf("%s: %v", format, err)
		}
		if !result.Complete || result.Reduced || result.Notice != "" ||
			result.Text != string(input) || result.OriginalBytes != len(input) ||
			result.OutputBytes != len(input) {
			t.Fatalf("%s: %#v", format, result)
		}
	}
}

func TestSummarizeRejectsInvalidBoundsAndBinary(t *testing.T) {
	isolatedConfig(t)
	cases := []struct {
		name  string
		input []byte
		max   int
	}{
		{"too-small-budget", []byte("ok"), 1023},
		{"too-large-budget", []byte("ok"), 65537},
		{"invalid-utf8", []byte{0xff, 0xfe}, 1024},
		{"nul", []byte{'a', 0, 'b'}, 1024},
		{"oversized-input", bytes.Repeat([]byte("a"), (1<<20)+1), 1024},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if _, err := Summarize(tc.input, "log", tc.max); err == nil {
				t.Fatal("expected explicit refusal")
			}
		})
	}
	input := bytes.Repeat([]byte("quiet entry\n"), 60000)
	if len(input) >= 1<<20 {
		t.Fatalf("fixture exceeds input limit: %d", len(input))
	}
	if _, err := Summarize(input, "log", 65536); err != nil {
		t.Fatalf("large valid text should be reducible: %v", err)
	}
}

func TestSummarizeLogPreservesSignalsAndIsDeterministic(t *testing.T) {
	isolatedConfig(t)
	var log strings.Builder
	for i := 0; i < 600; i++ {
		switch i {
		case 120:
			log.WriteString("WARNING: ref=canary-1 cache is NOT ready\n")
		case 310:
			log.WriteString("--- FAIL: TestBuild/retry-934 (0.002s)\n")
		case 480:
			log.WriteString("error: cannot open path=/srv/runs/6f77/exact-id\n")
		case 510:
			log.WriteString("job ref=not-opaque-510 doesn't satisfy asserted condition\n")
		default:
			fmt.Fprintf(&log, "INFO request=%04d succeeded payload=sample-data-for-local-check\n", i)
		}
	}
	input := []byte(log.String())
	result, err := Summarize(input, "logs", 1024)
	if err != nil {
		t.Fatal(err)
	}
	checkReduced(t, input, result, 1024)
	if result.Format != "log" {
		t.Fatalf("format=%q", result.Format)
	}
	for _, expected := range []string{
		"WARNING: ref=canary-1 cache is NOT ready",
		"--- FAIL: TestBuild/retry-934 (0.002s)",
		"error: cannot open path=/srv/runs/6f77/exact-id",
		"job ref=not-opaque-510 doesn't satisfy asserted condition",
		"[ReadLess: omitted",
	} {
		if !strings.Contains(result.Text, expected) {
			t.Fatalf("lost critical content %q", expected)
		}
	}
	again, err := Summarize(input, "logs", 1024)
	if err != nil || result != again {
		t.Fatalf("nondeterministic result: %#v %v", again, err)
	}
}

func TestSummarizeFailsClosedWhenImportantLineCannotFit(t *testing.T) {
	isolatedConfig(t)
	input := []byte("ERROR id=critical-exact " + strings.Repeat("x", 1800) + "\n" +
		strings.Repeat("status ok\n", 200))
	if _, err := Summarize(input, "test", 1024); err == nil ||
		!strings.Contains(err.Error(), "important content") {
		t.Fatalf("required critical content should never be silently truncated: %v", err)
	}
}

func TestSummarizeCSVPreservesCompleteQuotedRecords(t *testing.T) {
	isolatedConfig(t)
	var input strings.Builder
	input.WriteString("id,status,\"quoted,header\"\r\n")
	for i := 0; i < 380; i++ {
		switch i {
		case 267:
			input.WriteString("\"build-267\",FAILED,\"quoted, value\nsecond line: cannot continue\"\r\n")
		default:
			fmt.Fprintf(&input, "row-%03d,ok,\"quoted, safe\"\r\n", i)
		}
	}
	result, err := Summarize([]byte(input.String()), "text/csv", 2048)
	if err != nil {
		t.Fatal(err)
	}
	checkReduced(t, []byte(input.String()), result, 2048)
	for _, expected := range []string{
		"id,status,\"quoted,header\"\r\n",
		"\"build-267\",FAILED,\"quoted, value\nsecond line: cannot continue\"\r\n",
		"CSV record excerpt",
		"records omitted",
	} {
		if !strings.Contains(result.Text, expected) {
			t.Fatalf("missing complete CSV record %q", expected)
		}
	}
}

func TestSummarizeJSONCompactPreservesFailedObjectIdentifiers(t *testing.T) {
	isolatedConfig(t)
	type entry struct {
		ID      string `json:"id"`
		Status  string `json:"status"`
		Message string `json:"message"`
	}
	rows := make([]entry, 240)
	for i := range rows {
		rows[i] = entry{ID: fmt.Sprintf("run-%03d", i), Status: "ok", Message: strings.Repeat("quiet", 4)}
	}
	rows[214] = entry{ID: "run-214-special&A", Status: "failed", Message: "cannot process quoted \"identifier\""}
	input, err := json.Marshal(map[string]any{"runs": rows})
	if err != nil {
		t.Fatal(err)
	}
	result, err := Summarize(input, "json", 2048)
	if err != nil {
		t.Fatal(err)
	}
	checkReduced(t, input, result, 2048)
	for _, expected := range []string{"run-214-special&A", "failed", "cannot process", "quoted", "JSON scalar-field outline"} {
		if !strings.Contains(result.Text, expected) {
			t.Fatalf("lost JSON signal or context %q", expected)
		}
	}
	if strings.HasPrefix(strings.TrimSpace(result.Text), "{") {
		t.Fatal("lossy JSON outline must not masquerade as valid JSON")
	}
}

func TestSummarizeJSONDuplicateKeysRefused(t *testing.T) {
	isolatedConfig(t)
	input := []byte("{\"status\":\"failed\", \"status\":\"ok\", \"items\":\"" + strings.Repeat("z", 2100) + "\"}")
	if _, err := Summarize(input, "json", 1024); err == nil || !strings.Contains(err.Error(), "duplicate JSON key") {
		t.Fatalf("ambiguous key must fail closed, got %v", err)
	}
}

func TestSummarizeUnknownAndMalformedFormatsUseExplicitPreview(t *testing.T) {
	isolatedConfig(t)
	input := []byte(strings.Repeat("漢字", 1200))
	for _, format := range []string{"unknown", "json", "csv"} {
		result, err := Summarize(input, format, 1024)
		if err != nil {
			t.Fatalf("%s: %v", format, err)
		}
		checkReduced(t, input, result, 1024)
		if !strings.Contains(result.Text, "bounded head/tail preview") ||
			!strings.Contains(result.Text, "may contain errors or identifiers") {
			t.Fatalf("%s lacked qualified preview: %s", format, result.Text[:180])
		}
	}
}

func TestSummarizeYAMLDoesNotClaimValidationOrRedaction(t *testing.T) {
	isolatedConfig(t)
	var input strings.Builder
	input.WriteString("credentials: dummy-secret-please-do-not-use\n")
	for i := 0; i < 230; i++ {
		if i == 190 {
			input.WriteString("  warning: \"job-190 is not healthy\"\n")
		} else {
			fmt.Fprintf(&input, "  item_%03d: \"expected success\"\n", i)
		}
	}
	result, err := Summarize([]byte(input.String()), "yml", 1024)
	if err != nil {
		t.Fatal(err)
	}
	checkReduced(t, []byte(input.String()), result, 1024)
	for _, expected := range []string{
		"unparsed YAML preview",
		"credentials: dummy-secret-please-do-not-use",
		"warning: \"job-190 is not healthy\"",
		"NOT redacted",
	} {
		if !strings.Contains(result.Text, expected) {
			t.Fatalf("unexpectedly removed or claimed sanitization of %q", expected)
		}
	}
}
