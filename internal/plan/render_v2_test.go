package plan

import (
	"bytes"
	"strings"
	"testing"
)

func TestV2CanonicalRoundTripAndNoOpRevision(t *testing.T) {
	parsed, err := ParseV2Frontmatter([]byte(v2YAMLFixture()), "transport-integrity", MainWorktreeID)
	if err != nil {
		t.Fatal(err)
	}
	first, err := NewV2CanonicalDocument(parsed.Tree, parsed.Details)
	if err != nil {
		t.Fatalf("canonicalize V2: %v", err)
	}
	second, err := ParseV2CanonicalDocument(first.Render(), "transport-integrity", MainWorktreeID)
	if err != nil {
		t.Fatalf("parse-render-parse: %v", err)
	}
	if !bytes.Equal(first.Render(), second.Render()) || first.ContentID() != second.ContentID() {
		t.Fatalf("canonical render or SHA revision changed on no-op")
	}
	if !strings.HasPrefix(first.ContentID(), "sha256:") || len(first.ContentID()) != len("sha256:")+64 {
		t.Fatalf("invalid canonical digest: %q", first.ContentID())
	}
	if first.Status() != StatusInProgress || first.Progress().CompletedPhases != 1 ||
		first.Progress().CompletedTasks != 1 {
		t.Fatalf("derived counters unexpectedly changed: %#v", first.Progress())
	}
	phase, task, ok := second.NextIncompleteTask()
	if !ok || phase != "21" || task != "21.1" {
		t.Fatalf("next incomplete: %q %q %v", phase, task, ok)
	}
	original := first.Render()
	copy := first.Render()
	copy[0] = 'X'
	if !bytes.Equal(first.Render(), original) {
		t.Fatal("public Render() altered internal canonical bytes")
	}
	if _, err := ParseV2CanonicalDocument(first.Render(), "wrong-name", MainWorktreeID); err == nil {
		t.Fatal("canonical parse accepted forged artifact identity")
	}
}

func TestV2CanonicalDeterminismAcrossSourceFormatting(t *testing.T) {
	source := v2YAMLFixture()
	first, err := ParseV2CanonicalDocument([]byte(source), "", "")
	if err != nil {
		t.Fatal(err)
	}
	rewritten := strings.Replace(source, "schema_version: 2\nname: transport-integrity",
		"name: transport-integrity\nschema_version: 2", 1)
	rewritten = strings.ReplaceAll(rewritten, "\n", "\r\n")
	rewritten = strings.Replace(rewritten, "\r\n# Transport integrity", "\r\n\r\n# Transport integrity", 1)
	second, err := ParseV2CanonicalDocument([]byte(rewritten), "", "")
	if err != nil {
		t.Fatal(err)
	}
	if first.ContentID() != second.ContentID() || !bytes.Equal(first.Render(), second.Render()) {
		t.Fatal("equivalent YAML order/newline source produced different canonical identity")
	}
}

func TestV2CanonicalQuotesAmbiguousYAMLText(t *testing.T) {
	tree := fixturePlanTree()
	tree.Title = "true"
	tree.Overview = "null"
	tree.Phases[0].Title = "yes"
	tree.Phases[0].Tasks[0].Title = "false"
	tree.Acceptance[0].Title = "a: b # value"
	details := "## Authentication contract\n\nA canonical runtime owns the access state.\n\n## Recovery contract\n\nRetry is fenced.\n"
	document, err := NewV2CanonicalDocument(tree, details)
	if err != nil {
		t.Fatalf("render ambiguous values: %v", err)
	}
	reparsed, err := ParseV2Frontmatter(document.Render(), tree.Name, tree.Worktree)
	if err != nil {
		t.Fatal(err)
	}
	if reparsed.Tree.Title != "true" || reparsed.Tree.Overview != "null" ||
		reparsed.Tree.Phases[0].Title != "yes" ||
		reparsed.Tree.Phases[0].Tasks[0].Title != "false" ||
		reparsed.Tree.Acceptance[0].Title != "a: b # value" {
		t.Fatalf("scalar values changed on render: %#v", reparsed.Tree)
	}
}

func TestV2CanonicalExecutionDefaultAndChangedProgress(t *testing.T) {
	tree := fixturePlanTree()
	if tree.Execution.Mode != "" {
		t.Fatal("fixture should use default mode")
	}
	details := "## Authentication contract\n\nOwner-scoped operations.\n\n## Recovery contract\n\nReject stale targets."
	first, err := NewV2CanonicalDocument(tree, details)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Contains(first.Render(), []byte("mode: phase_by_phase")) {
		t.Fatal("default execution mode missing from canonical YAML")
	}
	tree.Phases[1].Tasks[0].Status = TaskCompleted
	second, err := NewV2CanonicalDocument(tree, details)
	if err != nil {
		t.Fatal(err)
	}
	if first.ContentID() == second.ContentID() {
		t.Fatal("content revision must change when persisted task completion changes")
	}
	if second.Progress().CompletedTasks != first.Progress().CompletedTasks+1 {
		t.Fatal("completed task count was not derived")
	}
	tree.Phases[1].Tasks[1].Status = TaskCompleted
	third, err := NewV2CanonicalDocument(tree, details)
	if err != nil {
		t.Fatal(err)
	}
	if third.Status() != StatusInProgress || third.Progress().CompletedPhases != 2 {
		t.Fatalf("all tasks complete but acceptance outstanding: %q, %#v", third.Status(), third.Progress())
	}
	if _, _, ok := third.NextIncompleteTask(); ok {
		t.Fatal("no incomplete task remains when phases complete")
	}
	tree.Acceptance[0].Status = TaskCompleted
	terminal, err := NewV2CanonicalDocument(tree, details)
	if err != nil {
		t.Fatal(err)
	}
	if terminal.Status() != StatusCompleted || terminal.Progress().CompletedPhases != 2 {
		t.Fatalf("terminal acceptance did not complete plan: %q, %#v", terminal.Status(), terminal.Progress())
	}
	tree.Acceptance[0].Status = TaskPending
	if err := ValidatePlanTreeUpdate(treeFromTerminal(t), tree); !IsErrorCode(err, ErrorStateRegression) {
		t.Fatalf("terminal acceptance unexpectedly reopened: %v", err)
	}
}

func treeFromTerminal(t *testing.T) PlanTree {
	t.Helper()
	tree := fixturePlanTree()
	for i := range tree.Phases[1].Tasks {
		tree.Phases[1].Tasks[i].Status = TaskCompleted
	}
	tree.Acceptance[0].Status = TaskCompleted
	if err := tree.Validate(); err != nil {
		t.Fatal(err)
	}
	return tree
}

func TestV2CanonicalRejectsInvalidSourceAndOversizedResult(t *testing.T) {
	tree := fixturePlanTree()
	details := "## Authentication contract\n\nOwner-scoped operations.\n\n## Recovery contract\n\nReject stale targets."
	if _, err := NewV2CanonicalDocument(tree, ""); err == nil {
		t.Fatal("empty details unexpectedly accepted")
	}
	if _, err := NewV2CanonicalDocument(tree, strings.Repeat("x", MaxPlanContentBytes+1)); !IsErrorCode(err, ErrorTooLarge) {
		t.Fatalf("oversize details error = %v", err)
	}
	if _, err := NewV2CanonicalDocument(tree, "## Unrelated\n\nNo matching reference."); err == nil {
		t.Fatal("dangling detail refs unexpectedly accepted")
	}
	tree.Execution.Mode = ExecutionMode("never_stop")
	if _, err := NewV2CanonicalDocument(tree, details); err == nil {
		t.Fatal("invalid execution mode unexpectedly accepted")
	}
}

func TestV2CanonicalLegacyFormatStillUsesV1Parser(t *testing.T) {
	content, order := lifecycleFixture(false, false, false)
	legacy, err := ParseParts(content, order)
	if err != nil {
		t.Fatal(err)
	}
	rendered := legacy.Render()
	if _, err := ParseV2CanonicalDocument(rendered, "", ""); err == nil {
		t.Fatal("V1 format must not parse as V2")
	}
	parsed, err := Parse(rendered)
	if err != nil || parsed.ContentID() != legacy.ContentID() {
		t.Fatalf("V1 compatibility changed: %v", err)
	}
}
