package plan

import (
	"bytes"
	"strings"
	"testing"
)

func canonicalFixture() (PlanTree, string) {
	return PlanTree{
		Name: "canonical-plan", Title: "Canonical plan", Worktree: MainWorktreeID,
		Phases: []TreePhase{{
			ID: "1", Title: "Audit state",
			Tasks:      []TreeTask{{ID: "1.1", Title: "Check owner"}, {ID: "1.3", Title: "Verify renderer"}},
			Acceptance: []TreeAcceptance{{ID: "A1", Title: "Phase verified"}},
		}, {
			ID: "2", Title: "Implement",
			Tasks: []TreeTask{{ID: "2.1", Title: "Write code"}},
		}},
		Acceptance: []TreeAcceptance{{ID: "A1", Title: "Ship verified"}},
	}, strings.Join([]string{
		"# Canonical plan", "Overview text.",
		"## Phase 1: Audit state", "Inspect current source.",
		"### Task 1.1: Check owner", "Task specific details.",
		"#### Verification", "Check trusted identity.",
		"### Task 1.3: Verify renderer", "Ensure Markdown is structured.",
		"### Acceptance A1: Phase verified", "Gate phase safely.",
		"## Phase 2: Implement", "Implement the feature.",
		"### Task 2.1: Write code", "Run integration checks.",
		"## Final Acceptance", "### Acceptance A1: Ship verified", "Release gate.",
	}, "\n\n")
}

func TestCanonicalPlanRoundTripAndStableIDDetailSections(t *testing.T) {
	tree, details := canonicalFixture()
	doc, err := NewVersionedV2(tree, details)
	if err != nil {
		t.Fatal(err)
	}
	rendered := doc.Render()
	for _, required := range []string{
		"schema_version: 2", "title: Audit state", "title: Check owner",
		"## Phase 1: Audit state", "### Task 1.1: Check owner",
	} {
		if !bytes.Contains(rendered, []byte(required)) {
			t.Fatalf("canonical document missing %q", required)
		}
	}
	for _, forbidden := range []string{"content_ref:", "details_ref:", "progress:", "overview:"} {
		if bytes.Contains(rendered, []byte(forbidden)) {
			t.Fatalf("noncanonical metadata %q remains", forbidden)
		}
	}
	parsed, err := ParseVersioned(rendered)
	if err != nil {
		t.Fatal(err)
	}
	if doc.ContentID() != parsed.ContentID() || !bytes.Equal(rendered, parsed.Render()) {
		t.Fatal("canonical representation changed on roundtrip")
	}
	data, err := ParseV2Frontmatter(rendered, tree.Name, tree.Worktree)
	if err != nil {
		t.Fatal(err)
	}
	if data.Tree.Overview != "Overview text." {
		t.Fatalf("Markdown overview missing: %q", data.Tree.Overview)
	}
	for _, key := range []string{
		PlanDetailKey(), PhaseDetailKey("1"), TaskDetailKey("1.1"),
		PhaseAcceptanceDetailKey("1", "A1"), TerminalAcceptanceDetailKey("A1"),
	} {
		if _, ok := data.DetailByRef(key); !ok {
			t.Fatalf("ID-scoped details missing: %s", key)
		}
	}
	if data.Tree.Phases[0].Tasks[0].Status != TaskPending {
		t.Fatal("new task did not default to pending")
	}
}

func TestCanonicalMarkdownRejectsIdentityAndTitleDrift(t *testing.T) {
	tree, details := canonicalFixture()
	for _, mutation := range []struct{ name, from, to string }{
		{"task title", "Task 1.1: Check owner", "Task 1.1: Wrong owner"},
		{"phase title", "Phase 1: Audit state", "Phase 1: Wrong phase"},
		{"wrong phase", "Task 2.1: Write code", "Task 1.99: Write code"},
		{"duplicate acceptance", "### Acceptance A1: Phase verified", "### Acceptance A1: Phase verified\n\n### Acceptance A1: Phase verified"},
		{"missing task", "### Task 1.3: Verify renderer", "### Custom note: Verify renderer"},
	} {
		t.Run(mutation.name, func(t *testing.T) {
			changed := strings.Replace(details, mutation.from, mutation.to, 1)
			if _, err := NewVersionedV2(tree, changed); err == nil {
				t.Fatal("invalid Markdown identity accepted")
			}
		})
	}
}

func TestCanonicalMarkdownIgnoresFencedFakeHeadings(t *testing.T) {
	tree, details := canonicalFixture()
	details = strings.Replace(details, "Check trusted identity.", "Check trusted identity.\n\n```md\n### Task 1.99: Forged\n```", 1)
	if _, err := NewVersionedV2(tree, details); err != nil {
		t.Fatalf("fenced Markdown was interpreted as a task: %v", err)
	}
}

func TestCanonicalUpdateProtectsCompletedTaskDetailByID(t *testing.T) {
	tree, details := canonicalFixture()
	tree.Phases[0].Tasks[0].Status = TaskCompleted
	previous, err := NewVersionedV2(tree, details)
	if err != nil {
		t.Fatal(err)
	}
	next, err := NewVersionedV2(tree, strings.Replace(details, "Task specific details.", "Changed completed work.", 1))
	if err != nil {
		t.Fatal(err)
	}
	if err := ValidateVersionedUpdate(previous, next); err == nil {
		t.Fatal("completed task details were changed without rejection")
	}
}
