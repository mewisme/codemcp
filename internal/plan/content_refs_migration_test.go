package plan

import (
	"bytes"
	"strings"
	"testing"
)

func TestPromoteV2ContentReferencesPreservesCompletedStateAndDomainText(t *testing.T) {
	previous, err := ParseVersioned([]byte(v2YAMLFixture()))
	if err != nil {
		t.Fatal(err)
	}
	tree, details, err := PromoteV2ContentReferences(previous)
	if err != nil {
		t.Fatal(err)
	}
	if tree.ContentRef == "" || tree.Phases[0].ContentRef == "" || tree.Phases[0].Tasks[0].ContentRef == "" ||
		tree.Acceptance[0].ContentRef == "" || len(details) <= len(v2YAMLFixture())/5 {
		t.Fatalf("content reference conversion incomplete: %#v", tree)
	}
	if !strings.Contains(details, "Check authorized transport") || !strings.Contains(details, "Reject stale owner") {
		t.Fatal("descriptive plan or task information was lost")
	}
	next, err := NewVersionedV2(tree, details)
	if err != nil {
		t.Fatal(err)
	}
	if err := ValidateVersionedUpdate(previous, next); err != nil {
		t.Fatalf("reference-only migration violated completed history: %v", err)
	}
	if previous.CompletedPhaseCount() != next.CompletedPhaseCount() ||
		previous.Status() != next.Status() ||
		previous.PhaseCount() != next.PhaseCount() {
		t.Fatal("progress changed")
	}
	secondTree, secondDetails, err := PromoteV2ContentReferences(next)
	if err != nil {
		t.Fatal(err)
	}
	twice, err := NewVersionedV2(secondTree, secondDetails)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(next.Render(), twice.Render()) {
		t.Fatal("migration is not idempotent")
	}
	payload := string(next.Render())
	if strings.Contains(payload, "\n    title:") || strings.Contains(payload, "\n    overview:") {
		t.Fatal("canonical V2 still stores human descriptions in YAML")
	}
}

func TestCompletedContentReferenceCannotBeRewritten(t *testing.T) {
	old, err := ParseVersioned([]byte(v2YAMLFixture()))
	if err != nil {
		t.Fatal(err)
	}
	tree, details, err := PromoteV2ContentReferences(old)
	if err != nil {
		t.Fatal(err)
	}
	current, err := NewVersionedV2(tree, details)
	if err != nil {
		t.Fatal(err)
	}
	if tree.Phases[0].Tasks[0].Status != TaskCompleted {
		t.Fatal("fixture has no completed task")
	}
	needle := "## Check owner authorization {#work-1a-1}"
	if !strings.Contains(details, needle) {
		t.Fatalf("missing referenced task heading")
	}
	altered := strings.Replace(details, needle, needle+"\n\nChanged authorized owner requirements.", 1)
	next, err := NewVersionedV2(tree, altered)
	if err != nil {
		t.Fatal(err)
	}
	if err := ValidateVersionedUpdate(current, next); !IsErrorCode(err, ErrorStateRegression) {
		t.Fatalf("completed referenced Markdown changed: %v", err)
	}
}
