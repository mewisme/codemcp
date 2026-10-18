package projectcontext

import (
	"bytes"
	"context"
	"os"
	"path/filepath"
	"testing"

	"go.mewis.me/codemcp/internal/memory"
	plandoc "go.mewis.me/codemcp/internal/plan"
	"go.mewis.me/codemcp/internal/workspace"
	workspacestate "go.mewis.me/codemcp/internal/workspace/state"
)

func writeVersionedContextFixture(t *testing.T, path, name string, completed bool) []byte {
	t.Helper()
	worktree := plandoc.MainWorktreeID
	status := plandoc.TaskPending
	if completed {
		status = plandoc.TaskCompleted
	}
	tree := plandoc.PlanTree{
		Name: name, Title: "Authenticated transport", Overview: "Protect state transitions.", Worktree: worktree,
		Phases: []plandoc.TreePhase{{
			ID: "1A", Title: "Authorization contract", Tasks: []plandoc.TreeTask{
				{ID: "1A.1", Title: "Verify ownership", Status: status, DetailsRef: "authorization"},
			},
		}},
		Acceptance: []plandoc.TreeAcceptance{{ID: "A1", Title: "Verified transition", Status: status}},
	}
	document, err := plandoc.NewV2CanonicalDocument(tree, "## Authorization\n\nAn owner must be authorized.\n")
	if err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, document.Render(), 0o600); err != nil {
		t.Fatal(err)
	}
	return document.Render()
}

func TestVersionedProjectContextSummarizesMixedActiveDoneAndArchive(t *testing.T) {
	root := t.TempDir()
	manager := workspace.NewManager(filepath.Join(t.TempDir(), "workspaces.json"))
	item, err := manager.Register(root)
	if err != nil {
		t.Fatal(err)
	}
	writeProjectContextPlan(t, root, "legacy-active", false, "Legacy content remains unchanged.")
	state := workspacestate.New(root)
	v2Path := filepath.Join(state.PlansRoot(), "tree-active.md")
	v2Bytes := writeVersionedContextFixture(t, v2Path, "tree-active", false)
	doneDir, err := plandoc.DoneDirectory(plandoc.MainWorktreeID)
	if err != nil {
		t.Fatal(err)
	}
	writeVersionedContextFixture(t, filepath.Join(state.Root(), doneDir, "tree-completed.md"), "tree-completed", true)
	archiveDir, err := plandoc.ArchiveDirectory(plandoc.MainWorktreeID)
	if err != nil {
		t.Fatal(err)
	}
	writeVersionedContextFixture(t, filepath.Join(state.Root(), archiveDir, "tree-abandoned.md"), "tree-abandoned", false)

	service := New(manager, nil)
	service.MemoryStore = memory.NewStore(t.TempDir())
	active, err := service.Build(context.Background(), item.ID, Options{PlanName: "tree-active"})
	if err != nil {
		t.Fatal(err)
	}
	summary := active.Summary.Plans.Selected
	if summary == nil || summary.Name != "tree-active" || summary.Status != plandoc.StatusPending ||
		summary.NextPhase == nil || summary.NextPhase.ID != "1A" || summary.Title != "Authenticated transport" ||
		summary.CompletedPhaseCount != 0 || summary.Metadata.Worktree != plandoc.MainWorktreeID {
		t.Fatalf("V2 active summary: %#v", summary)
	}
	if active.Summary.Plans.NonCompletedCount != 2 || len(active.Summary.Plans.Summaries) != 2 {
		t.Fatalf("mixed active plans disappeared: %#v", active.Summary.Plans)
	}
	for _, value := range active.Summary.Plans.Summaries {
		if value.Name == "legacy-active" && value.NextPhase != nil && value.NextPhase.ID != "1A" {
			t.Fatalf("V1 next phase mutated: %#v", value)
		}
	}
	after, err := os.ReadFile(v2Path)
	if err != nil || !bytes.Equal(after, v2Bytes) {
		t.Fatalf("project context rewrote V2 source: %v", err)
	}
	done, err := service.Build(context.Background(), item.ID, Options{PlanView: PlanViewDone, PlanName: "tree-completed"})
	if err != nil {
		t.Fatal(err)
	}
	if done.Summary.Plans.Selected == nil || done.Summary.Plans.Selected.Status != plandoc.StatusCompleted ||
		!done.Summary.Plans.Selected.Archived || done.Summary.Plans.Selected.CompletedPhaseCount != 1 {
		t.Fatalf("done summary: %#v", done.Summary.Plans.Selected)
	}
	archive, err := service.Build(context.Background(), item.ID, Options{PlanView: PlanViewArchive, PlanName: "tree-abandoned"})
	if err != nil {
		t.Fatal(err)
	}
	if archive.Summary.Plans.Selected == nil || !archive.Summary.Plans.Selected.Archived ||
		archive.Summary.Plans.Selected.Name != "tree-abandoned" {
		t.Fatalf("archive summary: %#v", archive.Summary.Plans.Selected)
	}
}

func TestVersionedProjectContextRejectsForgedWorktreeMetadata(t *testing.T) {
	root := t.TempDir()
	manager := workspace.NewManager(filepath.Join(t.TempDir(), "workspaces.json"))
	item, err := manager.Register(root)
	if err != nil {
		t.Fatal(err)
	}
	validPath := filepath.Join(workspacestate.New(root).PlansRoot(), "tree-correct.md")
	payload := writeVersionedContextFixture(t, validPath, "tree-correct", false)
	if err := os.WriteFile(filepath.Join(filepath.Dir(validPath), "tree-wrong.md"), payload, 0o600); err != nil {
		t.Fatal(err)
	}
	service := New(manager, nil)
	service.MemoryStore = memory.NewStore(t.TempDir())
	result, err := service.Build(context.Background(), item.ID, Options{})
	if err != nil {
		t.Fatal(err)
	}
	if result.Summary.Plans.DiagnosticCount != 1 || len(result.Summary.Plans.Summaries) != 1 ||
		result.Summary.Plans.Summaries[0].Name != "tree-correct" {
		t.Fatalf("forged V2 scope not rejected: %#v", result.Summary.Plans)
	}
}
