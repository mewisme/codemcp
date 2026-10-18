package plan

import (
	"fmt"
	"strings"
	"testing"

	"gopkg.in/yaml.v3"
)

func v2YAMLFixture() string {
	return `---
schema_version: 2
name: transport-integrity
title: Transport integrity
overview: "Check authorized transport and recovery."
worktree: main
execution:
  mode: until_timeout
status: in_progress
progress:
  total_phases: 2
  completed_phases: 1
  total_tasks: 3
  completed_tasks: 1
  next_phase_id: "21"
  next_task_id: "21.1"
phases:
  - id: "1A"
    title: Authorization
    status: completed
    tasks:
      - id: "1A.1"
        title: Check owner authorization
        status: completed
        details_ref: authorization
  - id: "21"
    title: Recovery
    overview: "Guard stale execution."
    status: in_progress
    tasks:
      - id: "21.1"
        title: Reject stale owner
        status: in_progress
      - id: "21.3"
        title: Verify recovery
        status: pending
acceptance:
  - id: A1
    title: Signed-off transport safety
    status: pending
---

# Transport integrity

## Authorization
Authorization is bound to the Go owner.

## Recovery
Stale runs never mutate active operations.
`
}

func replaceV2Field(t *testing.T, value, old, replacement string) string {
	t.Helper()
	if !strings.Contains(value, old) {
		t.Fatalf("fixture missing %q", old)
	}
	return strings.Replace(value, old, replacement, 1)
}

func TestV2FrontmatterDecodesStrictTypedPlanAndDerivedProgress(t *testing.T) {
	result, err := ParseV2Frontmatter([]byte(v2YAMLFixture()), "transport-integrity", MainWorktreeID)
	if err != nil {
		t.Fatalf("ParseV2Frontmatter: %v", err)
	}
	if result.Tree.Execution.EffectiveMode() != ExecutionUntilTimeout {
		t.Fatalf("execution mode = %q", result.Tree.Execution.EffectiveMode())
	}
	if result.Progress != (V2Progress{
		TotalPhases: 2, CompletedPhases: 1,
		TotalTasks: 3, CompletedTasks: 1,
		NextPhaseID: "21", NextTaskID: "21.1",
	}) {
		t.Fatalf("derived progress = %#v", result.Progress)
	}
	if result.Status != StatusInProgress || result.Tree.Phases[0].DerivedV2Status() != V2PhaseCompleted {
		t.Fatalf("derived lifecycle differs: %q, %q", result.Status, result.Tree.Phases[0].DerivedV2Status())
	}
	if !strings.Contains(result.Details, "## Recovery") || strings.Contains(result.Details, "# Implementation order") {
		t.Fatalf("unexpected Markdown detail body: %q", result.Details)
	}
	version, err := DetectPlanSchemaVersion([]byte(v2YAMLFixture()))
	if err != nil || version != V2SchemaVersion {
		t.Fatalf("V2 schema = %d, %v", version, err)
	}
}

func TestV2FrontmatterAbsentExecutionDefaultsToOnePhasePerSession(t *testing.T) {
	value := replaceV2Field(t, v2YAMLFixture(), "execution:\n  mode: until_timeout\n", "")
	result, err := ParseV2Frontmatter([]byte(value), "", "")
	if err != nil {
		t.Fatalf("default execution: %v", err)
	}
	if result.Tree.Execution.EffectiveMode() != ExecutionPhaseByPhase {
		t.Fatalf("default execution mode = %q", result.Tree.Execution.EffectiveMode())
	}
}

func TestV2FrontmatterRejectsMalformedNestedAndUnsafeYAML(t *testing.T) {
	cases := []struct {
		name string
		edit func(string) string
	}{
		{"future version", func(s string) string { return replaceV2Field(t, s, "schema_version: 2", "schema_version: 3") }},
		{"quoted version", func(s string) string { return replaceV2Field(t, s, "schema_version: 2", "schema_version: \"2\"") }},
		{"unknown top field", func(s string) string {
			return replaceV2Field(t, s, "name: transport-integrity", "unexpected: true\nname: transport-integrity")
		}},
		{"unknown nested field", func(s string) string {
			return replaceV2Field(t, s, "  mode: until_timeout", "  mode: until_timeout\n  debug: true")
		}},
		{"unknown task field", func(s string) string {
			return replaceV2Field(t, s, "        status: completed", "        status: completed\n        priority: urgent")
		}},
		{"duplicate field", func(s string) string {
			return replaceV2Field(t, s, "name: transport-integrity", "name: transport-integrity\nname: different-plan")
		}},
		{"duplicate nested field", func(s string) string {
			return replaceV2Field(t, s, "  mode: until_timeout", "  mode: until_timeout\n  mode: phase_by_phase")
		}},
		{"mapping scalar mismatch", func(s string) string {
			return replaceV2Field(t, s, "execution:\n  mode: until_timeout", "execution: until_timeout")
		}},
		{"sequence scalar mismatch", func(s string) string { return replaceV2Field(t, s, "phases:\n  - id:", "phases: nope\n  - id:") }},
		{"int where string expected", func(s string) string { return replaceV2Field(t, s, "title: Transport integrity", "title: 123") }},
		{"boolean where string expected", func(s string) string { return replaceV2Field(t, s, "status: in_progress", "status: true") }},
		{"null string", func(s string) string { return replaceV2Field(t, s, "title: Transport integrity", "title: null") }},
		{"boolean progress count", func(s string) string { return replaceV2Field(t, s, "  total_tasks: 3", "  total_tasks: true") }},
		{"missing required field", func(s string) string { return replaceV2Field(t, s, "name: transport-integrity\n", "") }},
		{"missing nested required field", func(s string) string { return replaceV2Field(t, s, "  mode: until_timeout", "  unrelated: true") }},
		{"missing task status", func(s string) string {
			return replaceV2Field(t, s, "        status: in_progress", "        blocked_reason: none")
		}},
		{"invalid execution value", func(s string) string { return replaceV2Field(t, s, "mode: until_timeout", "mode: unlimited") }},
		{"explicit type tag", func(s string) string {
			return replaceV2Field(t, s, "name: transport-integrity", "name: !!str transport-integrity")
		}},
		{"custom unsafe tag", func(s string) string {
			return replaceV2Field(t, s, "name: transport-integrity", "name: !local transport-integrity")
		}},
		{"anchored scalar", func(s string) string {
			return replaceV2Field(t, s, "name: transport-integrity", "name: &title transport-integrity")
		}},
		{"alias scalar", func(s string) string { return replaceV2Field(t, s, "title: Transport integrity", "title: *unknown") }},
		{"YAML merge key", func(s string) string {
			return replaceV2Field(t, s, "  mode: until_timeout", "  <<: {mode: phase_by_phase}\n  mode: until_timeout")
		}},
		{"nested alias", func(s string) string { return replaceV2Field(t, s, "title: Recovery", "title: *title") }},
		{"non-string map key", func(s string) string {
			return replaceV2Field(t, s, "execution:\n  mode:", "execution:\n  8: phase_by_phase\n  mode:")
		}},
		{"multiple header documents", func(s string) string {
			return replaceV2Field(t, s, "name: transport-integrity", "name: transport-integrity\n---\nname: injected")
		}},
		{"broken syntax", func(s string) string {
			return replaceV2Field(t, s, "title: Transport integrity", "title: [no closing bracket")
		}},
		{"malformed progress projection", func(s string) string { return replaceV2Field(t, s, "  completed_tasks: 1", "  completed_tasks: 900") }},
		{"spoofed next task", func(s string) string {
			return replaceV2Field(t, s, "  next_task_id: \"21.1\"", "  next_task_id: \"21.3\"")
		}},
		{"spoofed plan status", func(s string) string {
			return replaceV2Field(t, s, "status: in_progress\nprogress:", "status: completed\nprogress:")
		}},
		{"spoofed phase status", func(s string) string { return replaceV2Field(t, s, "    status: completed", "    status: pending") }},
		{"invalid task ID", func(s string) string { return replaceV2Field(t, s, "id: \"21.1\"", "id: \"1A.1\"") }},
		{"invalid reference", func(s string) string {
			return replaceV2Field(t, s, "details_ref: authorization", "details_ref: 'Phase 21'")
		}},
		{"blocked task without reason", func(s string) string {
			return replaceV2Field(t, s, "status: in_progress\n      - id: \"21.3\"", "status: blocked\n      - id: \"21.3\"")
		}},
		{"invalid worktree traversal", func(s string) string { return replaceV2Field(t, s, "worktree: main", "worktree: ../escape") }},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			value := tc.edit(v2YAMLFixture())
			_, err := ParseV2Frontmatter([]byte(value), "", "")
			if err == nil {
				t.Fatal("invalid V2 document unexpectedly accepted")
			}
			if len(err.Error()) > 700 {
				t.Fatalf("error should remain bounded (%d bytes)", len(err.Error()))
			}
		})
	}
}

func TestV2FrontmatterRejectsUntrustedIdentityAndSizes(t *testing.T) {
	value := []byte(v2YAMLFixture())
	if _, err := ParseV2Frontmatter(value, "different-name", MainWorktreeID); err == nil {
		t.Fatal("accepted mismatch with filename")
	}
	if _, err := ParseV2Frontmatter(value, "transport-integrity", "wt_0123456789abcdef0123456789abcdef"); err == nil {
		t.Fatal("accepted mismatch with trusted worktree")
	}
	if _, err := ParseV2Frontmatter([]byte(strings.Repeat("x", MaxDocumentBytes+1)), "", ""); !IsErrorCode(err, ErrorTooLarge) {
		t.Fatalf("oversized document = %v", err)
	}
	if _, err := ParseV2Frontmatter([]byte("---\nname: \xff\n---\n"), "", ""); !IsErrorCode(err, ErrorInvalidUTF8) {
		t.Fatalf("invalid UTF-8 = %v", err)
	}
	missingDelimiter := replaceV2Field(t, v2YAMLFixture(), "\n---\n\n# Transport", "\n# Transport")
	if _, err := ParseV2Frontmatter([]byte(missingDelimiter), "", ""); err == nil {
		t.Fatal("accepted unclosed YAML document")
	}
	hugeBody := []byte(v2YAMLFixture() + strings.Repeat("x", MaxPlanContentBytes))
	if _, err := ParseV2Frontmatter(hugeBody, "", ""); !IsErrorCode(err, ErrorTooLarge) {
		t.Fatalf("oversized detail body = %v", err)
	}
}

func TestV2FrontmatterVersionProbePreservesLegacyParser(t *testing.T) {
	content, ordered := lifecycleFixture(false, false, false)
	legacy, err := ParseParts(content, ordered)
	if err != nil {
		t.Fatalf("legacy fixture: %v", err)
	}
	payload := legacy.Render()
	version, err := DetectPlanSchemaVersion(payload)
	if err != nil || version != 1 {
		t.Fatalf("legacy schema version = %d, %v", version, err)
	}
	reparsed, err := Parse(payload)
	if err != nil {
		t.Fatalf("legacy Parse: %v", err)
	}
	if reparsed.ContentID() != legacy.ContentID() {
		t.Fatalf("legacy content identity changed: %q -> %q", legacy.ContentID(), reparsed.ContentID())
	}
	if _, err := ParseV2Frontmatter(payload, "", ""); err == nil {
		t.Fatal("V1 must not be misread as V2")
	}
}

func TestV2FrontmatterGeneratedDerivedProjectionCannotBeForged(t *testing.T) {
	value := strings.Replace(v2YAMLFixture(), "status: in_progress\nprogress:", "status: pending\nprogress:", 1)
	if _, err := ParseV2Frontmatter([]byte(value), "", ""); err == nil {
		t.Fatal("spoofed top-level status accepted")
	}
	base := v2YAMLFixture()
	allDone := strings.Replace(base, "status: in_progress\n      - id: \"21.3\"", "status: completed\n      - id: \"21.3\"", 1)
	allDone = strings.Replace(allDone, "status: pending\nacceptance:", "status: completed\nacceptance:", 1)
	_, err := ParseV2Frontmatter([]byte(allDone), "", "")
	if err == nil {
		t.Fatal("derived counters mismatched changed task state")
	}
}

func ExampleParseV2Frontmatter() {
	document := v2YAMLFixture()
	value, err := ParseV2Frontmatter([]byte(document), "transport-integrity", MainWorktreeID)
	if err != nil {
		fmt.Println("invalid")
		return
	}
	fmt.Println(value.Tree.Execution.EffectiveMode(), value.Progress.NextTaskID)
	// Output: until_timeout 21.1
}

func TestV2FrontmatterYAMLNodeRoundTripPreservesSemanticTree(t *testing.T) {
	root, details, err := decodeV2YAMLDocument([]byte(v2YAMLFixture()))
	if err != nil {
		t.Fatalf("decode input: %v", err)
	}
	encoded, err := yaml.Marshal(root)
	if err != nil {
		t.Fatalf("encode node: %v", err)
	}
	reconstructed := "---\n" + string(encoded) + "---\n\n" + details
	got, err := ParseV2Frontmatter([]byte(reconstructed), "transport-integrity", MainWorktreeID)
	if err != nil {
		t.Fatalf("round-trip schema: %v", err)
	}
	if got.Progress.TotalTasks != 3 || got.Progress.NextTaskID != "21.1" ||
		got.Tree.Execution.EffectiveMode() != ExecutionUntilTimeout {
		t.Fatalf("round-trip changed semantics: %#v", got)
	}
}

func TestV2FrontmatterSupportsUTF8AndDerivedTerminalProjection(t *testing.T) {
	value := replaceV2Field(t, v2YAMLFixture(), "title: Transport integrity", "title: Kiểm chứng tích hợp dữ liệu")
	got, err := ParseV2Frontmatter([]byte(value), "transport-integrity", MainWorktreeID)
	if err != nil || got.Tree.Title != "Kiểm chứng tích hợp dữ liệu" {
		t.Fatalf("UTF-8 title: %q, %v", got.Tree.Title, err)
	}
	done := v2YAMLFixture()
	changes := [][2]string{
		{"status: in_progress\nprogress:", "status: completed\nprogress:"},
		{"  completed_phases: 1", "  completed_phases: 2"},
		{"  completed_tasks: 1", "  completed_tasks: 3"},
		{"  next_phase_id: \"21\"\n  next_task_id: \"21.1\"\n", ""},
		{"    status: in_progress\n    tasks:", "    status: completed\n    tasks:"},
		{"        status: in_progress", "        status: completed"},
		{"        status: pending\nacceptance:", "        status: completed\nacceptance:"},
		{"status: pending\n---", "status: completed\n---"},
	}
	for _, pair := range changes {
		done = replaceV2Field(t, done, pair[0], pair[1])
	}
	terminal, err := ParseV2Frontmatter([]byte(done), "", "")
	if err != nil {
		t.Fatalf("valid terminal plan: %v", err)
	}
	if terminal.Status != StatusCompleted || terminal.Progress.CompletedPhases != 2 ||
		terminal.Progress.NextTaskID != "" {
		t.Fatalf("invalid terminal projection: %#v", terminal)
	}
}

func TestV2FrontmatterRejectsNoncanonicalNumericProjectionsAndHugeKeys(t *testing.T) {
	for _, input := range []string{
		replaceV2Field(t, v2YAMLFixture(), "schema_version: 2", "schema_version: 0x2"),
		replaceV2Field(t, v2YAMLFixture(), "  completed_phases: 1", "  completed_phases: 01"),
		replaceV2Field(t, v2YAMLFixture(), "  completed_tasks: 1", "  completed_tasks: -1"),
	} {
		if _, err := ParseV2Frontmatter([]byte(input), "", ""); err == nil {
			t.Fatal("accepted noncanonical numeric field")
		}
	}
	oversizedKey := replaceV2Field(t, v2YAMLFixture(), "name: transport-integrity",
		strings.Repeat("x", 160000)+": value\nname: transport-integrity")
	_, err := ParseV2Frontmatter([]byte(oversizedKey), "", "")
	if err == nil {
		t.Fatal("accepted unknown unbounded YAML key")
	}
	if len(err.Error()) > 700 {
		t.Fatalf("unbounded error text: %d", len(err.Error()))
	}
}
