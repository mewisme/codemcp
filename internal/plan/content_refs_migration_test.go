package plan

import (
	"bytes"
	"strings"
	"testing"
)

func TestAutomaticCanonicalConversionPreservesPhaseProgressAndProse(t *testing.T) {
	previous, err := ParseVersioned([]byte(v2YAMLFixture()))
	if err != nil {
		t.Fatal(err)
	}
	next, changed, err := UpgradeToCanonical(previous.Render(), "transport-integrity", MainWorktreeID)
	if err != nil || !changed {
		t.Fatalf("automatic conversion failed: changed=%t, err=%v", changed, err)
	}
	if err := ValidateVersionedUpdate(previous, next); err != nil {
		t.Fatalf("format-only conversion violated completed history: %v", err)
	}
	if previous.CompletedPhaseCount() != next.CompletedPhaseCount() ||
		previous.Status() != next.Status() || previous.PhaseCount() != next.PhaseCount() {
		t.Fatal("conversion changed progress")
	}
	repeat, changed, err := UpgradeToCanonical(next.Render(), "transport-integrity", MainWorktreeID)
	if err != nil || changed || !bytes.Equal(next.Render(), repeat.Render()) {
		t.Fatalf("upgrade not idempotent: changed=%t err=%v", changed, err)
	}
	for _, phrase := range []string{"Check authorized transport and recovery.", "Reject stale owner", "Stale runs never mutate active operations."} {
		if !strings.Contains(string(next.Render()), phrase) {
			t.Fatalf("historical description lost: %s", phrase)
		}
	}
}

func TestCompletedIDDetailsCannotBeChangedAfterConversion(t *testing.T) {
	source := []byte(v2YAMLFixture())
	current, _, err := UpgradeToCanonical(source, "transport-integrity", MainWorktreeID)
	if err != nil {
		t.Fatal(err)
	}
	tree, ok := current.V2Tree()
	if !ok || tree.Phases[0].Tasks[0].Status != TaskCompleted {
		t.Fatal("no completed task in fixture")
	}
	parsed, err := ParseV2Frontmatter(current.Render(), tree.Name, tree.Worktree)
	if err != nil {
		t.Fatal(err)
	}
	marker := "### Task 1A.1: Check owner authorization"
	if !strings.Contains(parsed.Details, marker) {
		t.Fatalf("converted task heading not found")
	}
	mutated := strings.Replace(parsed.Details, marker, marker+"\n\nChanged completed task requirements.", 1)
	next, err := NewVersionedV2(tree, mutated)
	if err != nil {
		t.Fatal(err)
	}
	if err := ValidateVersionedUpdate(current, next); !IsErrorCode(err, ErrorStateRegression) {
		t.Fatalf("completed task details changed: %v", err)
	}
}
