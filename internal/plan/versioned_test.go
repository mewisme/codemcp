package plan

import (
	"bytes"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func testVersionedPlanData(t *testing.T, name, worktree string, completed bool) []byte {
	t.Helper()
	tree := fixturePlanTree()
	tree.Name = name
	tree.Worktree = worktree
	if completed {
		for index := range tree.Phases {
			for taskIndex := range tree.Phases[index].Tasks {
				tree.Phases[index].Tasks[taskIndex].Status = TaskCompleted
			}
		}
		tree.Acceptance[0].Status = TaskCompleted
	}
	details := "## Authentication contract\n\nThe owner authenticates requests.\n\n## Recovery contract\n\nThe retry is fenced.\n"
	document, err := NewV2CanonicalDocument(tree, details)
	if err != nil {
		t.Fatal(err)
	}
	return document.Render()
}

func TestVersionedReaderPreservesV1CanonicalIdentity(t *testing.T) {
	legacyData := testWorkspacePlanDocument(t, false)
	legacy, err := Parse(legacyData)
	if err != nil {
		t.Fatal(err)
	}
	parsed, err := ParseVersioned(legacyData)
	if err != nil {
		t.Fatal(err)
	}
	if parsed.SchemaVersion() != 1 || parsed.Title() != legacy.Title() || parsed.ContentID() != legacy.ContentID() ||
		parsed.Status() != legacy.Status() || parsed.PhaseCount() != legacy.PhaseCount() ||
		parsed.CompletedPhaseCount() != legacy.CompletedPhaseCount() || !bytes.Equal(parsed.Render(), legacy.Render()) {
		t.Fatalf("V1 metadata or bytes changed through versioned reader: %#v", parsed)
	}
	normalized, err := parsed.WithArtifactMetadata("oauth-redesign", MainWorktreeID)
	if err != nil {
		t.Fatal(err)
	}
	expected, err := legacy.WithArtifactMetadata("oauth-redesign", MainWorktreeID)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(normalized.Render(), expected.Render()) || normalized.ContentID() != expected.ContentID() {
		t.Fatal("V1 metadata canonicalization changed through versioned adapter")
	}
	if next, ok := normalized.NextPhase(); !ok || next.ID != "1A" {
		t.Fatalf("V1 next phase = %#v, %t", next, ok)
	}
}

func TestVersionedReaderUsesV2TreeRatherThanMarkdown(t *testing.T) {
	payload := testVersionedPlanData(t, "transport-integrity", MainWorktreeID, false)
	read, err := ParseVersioned(payload)
	if err != nil {
		t.Fatal(err)
	}
	if read.SchemaVersion() != V2SchemaVersion || read.Status() != StatusInProgress ||
		read.CompletedPhaseCount() != 1 || read.PhaseCount() != 2 ||
		read.Title() != "Transport integrity" {
		t.Fatalf("incorrect versioned V2 projection: %#v", read)
	}
	if next, ok := read.NextPhase(); !ok || next.ID != "21" || next.Title != "Recovery contract" {
		t.Fatalf("V2 next phase = %#v, %t", next, ok)
	}
	if !bytes.Equal(read.Render(), payload) {
		t.Fatal("reading canonical V2 modified its bytes")
	}
	if _, err := read.WithArtifactMetadata("wrong-name", MainWorktreeID); err == nil {
		t.Fatal("V2 filename mismatch passed")
	}
	if _, err := read.WithArtifactMetadata("transport-integrity", "wt_0123456789abcdef0123456789abcdef"); err == nil {
		t.Fatal("V2 worktree mismatch passed")
	}
	if bound, err := read.WithArtifactMetadata("transport-integrity", MainWorktreeID); err != nil || bound.ContentID() != read.ContentID() {
		t.Fatalf("V2 trusted identity changed: %v", err)
	}
	metadata, ok := read.Metadata()
	if !ok || metadata.Name != "transport-integrity" || metadata.Worktree != MainWorktreeID ||
		metadata.PhaseCount != 2 || metadata.CompletedPhaseCount != 1 {
		t.Fatalf("V2 summary metadata = %#v, %v", metadata, ok)
	}
	complete, err := ParseVersioned(testVersionedPlanData(t, "transport-integrity", MainWorktreeID, true))
	if err != nil || complete.Status() != StatusCompleted {
		t.Fatalf("terminal V2 status = %q, %v", complete.Status(), err)
	}
	if _, ok := complete.NextPhase(); ok {
		t.Fatal("terminal V2 should not have next phase")
	}
	if err := complete.AssertVersion(1); err == nil {
		t.Fatal("V2 is not writable through V1 authoring")
	}
}

func TestVersionedReaderFailsClosedForUnsupportedSchema(t *testing.T) {
	inputs := []string{
		strings.Replace(v2YAMLFixture(), "schema_version: 2", "schema_version: 9", 1),
		strings.Replace(v2YAMLFixture(), "schema_version: 2", "schema_version: 1", 1),
		strings.Replace(v2YAMLFixture(), "schema_version: 2", "schema_version: true", 1),
		strings.Replace(v2YAMLFixture(), "schema_version: 2", "schema_version: \"2\"", 1),
		strings.Replace(v2YAMLFixture(), "schema_version: 2", "schema_version: 2\nschema_version: 2", 1),
	}
	for _, input := range inputs {
		if _, err := ParseVersioned([]byte(input)); err == nil {
			t.Fatal("malformed/unsupported schema was silently interpreted as V1 or V2")
		}
	}
}

func TestVersionedWorkspaceStateSupportsMixedActiveAndDone(t *testing.T) {
	root := filepath.Join(t.TempDir(), "plans")
	if err := os.MkdirAll(filepath.Join(root, DoneNamespace()), 0o700); err != nil {
		t.Fatal(err)
	}
	files := map[string][]byte{
		"legacy-active.md": testWorkspacePlanDocument(t, false),
		"tree-active.md":   testVersionedPlanData(t, "tree-active", MainWorktreeID, false),
		filepath.Join(DoneNamespace(), "legacy-completed.md"): testWorkspacePlanDocument(t, true),
		filepath.Join(DoneNamespace(), "tree-completed.md"):   testVersionedPlanData(t, "tree-completed", MainWorktreeID, true),
	}
	for name, payload := range files {
		if err := os.WriteFile(filepath.Join(root, name), payload, 0o600); err != nil {
			t.Fatal(err)
		}
	}
	if err := ValidateWorkspaceState(root); err != nil {
		t.Fatalf("mixed plan version validation: %v", err)
	}
	for name, expected := range files {
		actual, err := os.ReadFile(filepath.Join(root, name))
		if err != nil || !bytes.Equal(actual, expected) {
			t.Fatalf("validator changed source %q: %v", name, err)
		}
	}
	if equal, err := EquivalentDocuments(files["tree-active.md"], files["tree-active.md"]); err != nil || !equal {
		t.Fatalf("same V2 revision not equivalent: %t %v", equal, err)
	}
	if equal, err := EquivalentDocuments(files["tree-active.md"], files["legacy-active.md"]); err != nil || equal {
		t.Fatalf("V2 and V1 unexpectedly equivalent: %t %v", equal, err)
	}
}

func TestVersionedReconcileArchivesCompletedTreeAndPreservesActivePlans(t *testing.T) {
	root := filepath.Join(t.TempDir(), "plans")
	if err := os.MkdirAll(root, 0o700); err != nil {
		t.Fatal(err)
	}
	legacy := testWorkspacePlanDocument(t, false)
	v2Active := testVersionedPlanData(t, "tree-active", MainWorktreeID, false)
	v2Done := testVersionedPlanData(t, "tree-completed", MainWorktreeID, true)
	for name, payload := range map[string][]byte{
		"legacy-active.md":  legacy,
		"tree-active.md":    v2Active,
		"tree-completed.md": v2Done,
	} {
		if err := os.WriteFile(filepath.Join(root, name), payload, 0o600); err != nil {
			t.Fatal(err)
		}
	}
	if err := ReconcileWorkspacePlans(root); err != nil {
		t.Fatal(err)
	}
	activeV2, err := os.ReadFile(filepath.Join(root, "tree-active.md"))
	if err != nil || !bytes.Equal(activeV2, v2Active) {
		t.Fatalf("V2 active content unexpectedly rewritten: %v", err)
	}
	if _, err := os.Stat(filepath.Join(root, "tree-completed.md")); !os.IsNotExist(err) {
		t.Fatalf("completed tree remained active: %v", err)
	}
	completed, err := os.ReadFile(filepath.Join(root, DoneNamespace(), "tree-completed.md"))
	if err != nil || !bytes.Equal(completed, v2Done) {
		t.Fatalf("V2 done content mismatch: %v", err)
	}
	if err := ValidateWorkspaceState(root); err != nil {
		t.Fatalf("reconciled mixed state invalid: %v", err)
	}
	if err := ReconcileWorkspacePlans(root); err != nil {
		t.Fatalf("idempotent reconciliation: %v", err)
	}
	completedAgain, err := os.ReadFile(filepath.Join(root, DoneNamespace(), "tree-completed.md"))
	if err != nil || !bytes.Equal(completedAgain, v2Done) {
		t.Fatalf("second reconciliation rewrote completed plan: %v", err)
	}
}

func TestVersionedReconcileRefusesCrossWorktreeTreeIdentity(t *testing.T) {
	root := filepath.Join(t.TempDir(), "plans")
	if err := os.MkdirAll(root, 0o700); err != nil {
		t.Fatal(err)
	}
	outOfScope := testVersionedPlanData(t, "tree-active", "wt_0123456789abcdef0123456789abcdef", false)
	path := filepath.Join(root, "tree-active.md")
	if err := os.WriteFile(path, outOfScope, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := ReconcileWorkspacePlans(root); err != nil {
		t.Fatal(err)
	}
	unchanged, err := os.ReadFile(path)
	if err != nil || !bytes.Equal(unchanged, outOfScope) {
		t.Fatalf("mis-scoped document rewritten instead of rejected: %v", err)
	}
}
