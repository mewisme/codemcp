package application

import (
	"bytes"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"testing"

	plandoc "go.mewis.me/codemcp/internal/plan"
	"go.mewis.me/codemcp/internal/projectcontext"
	workspacestate "go.mewis.me/codemcp/internal/workspace/state"
)

func TestV2PlanWriterRejectsProposedDependencyCycle(t *testing.T) {
	service, _, workspace := newPlanAuthoringHarness(t)
	ids := map[string]string{}
	for _, name := range []string{"first-plan", "second-plan", "third-plan"} {
		tree := v2AuthoringFixture()
		created, err := service.Write(t.Context(), PlanAuthoringRequest{
			WorkspaceID: workspace.ID, Mode: PlanCreate, Name: name,
			SchemaVersion: 2, PlanTree: &tree, Details: v2AuthoringDetails,
		})
		if err != nil {
			t.Fatal(err)
		}
		ids[name] = created.ContentID
	}
	for _, edge := range []struct{ name, dependency string }{{"first-plan", "second-plan"}, {"second-plan", "third-plan"}} {
		tree := v2AuthoringFixture()
		tree.Scheduling.DependsOn = []string{edge.dependency}
		updated, err := service.Write(t.Context(), PlanAuthoringRequest{
			WorkspaceID: workspace.ID, Mode: PlanUpdate, Name: edge.name,
			SchemaVersion: 2, PlanTree: &tree, Details: v2AuthoringDetails,
			ExpectedContentID: ids[edge.name],
		})
		if err != nil {
			t.Fatalf("valid dependency %q -> %q rejected: %v", edge.name, edge.dependency, err)
		}
		ids[edge.name] = updated.ContentID
	}

	tree := v2AuthoringFixture()
	tree.Scheduling.DependsOn = []string{"first-plan"}
	request := PlanAuthoringRequest{
		WorkspaceID: workspace.ID, Mode: PlanUpdate, Name: "third-plan",
		SchemaVersion: 2, PlanTree: &tree, Details: v2AuthoringDetails,
		ExpectedContentID: ids["third-plan"],
	}
	path := filepath.Join(workspacestate.New(workspace.Path).PlansRoot(), "third-plan.md")
	before, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	for _, dryRun := range []bool{true, false} {
		request.DryRun = dryRun
		if _, err := service.Write(t.Context(), request); !errors.Is(err, ErrPlanConflict) {
			t.Fatalf("cycle accepted (dry_run=%t): %v", dryRun, err)
		}
		if after, err := os.ReadFile(path); err != nil || !bytes.Equal(after, before) {
			t.Fatalf("rejected cycle modified canonical plan: %v", err)
		}
	}
}

func TestV2PlanWriterRejectsIncompleteScopedScan(t *testing.T) {
	service, _, workspace := newPlanAuthoringHarness(t)
	tree := v2AuthoringFixture()
	created, err := service.Write(t.Context(), PlanAuthoringRequest{
		WorkspaceID: workspace.ID, Mode: PlanCreate, Name: "existing-plan",
		SchemaVersion: 2, PlanTree: &tree, Details: v2AuthoringDetails,
	})
	if err != nil {
		t.Fatal(err)
	}
	before, err := os.ReadFile(created.Path)
	if err != nil {
		t.Fatal(err)
	}
	planDir := workspacestate.New(workspace.Path).PlansRoot()
	for i := 0; i <= projectcontext.MaxPlanQueueScanEntries; i++ {
		name := fmt.Sprintf("extra-%02d", i)
		extra := v2AuthoringFixture()
		extra.Name, extra.Worktree = name, plandoc.MainWorktreeID
		document, err := plandoc.NewV2CanonicalDocument(extra, v2AuthoringDetails)
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(planDir, name+".md"), document.Render(), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	update := PlanAuthoringRequest{
		WorkspaceID: workspace.ID, Mode: PlanUpdate, Name: "existing-plan",
		SchemaVersion: 2, PlanTree: &tree, Details: v2AuthoringDetails,
		ExpectedContentID: created.ContentID,
	}
	create := PlanAuthoringRequest{
		WorkspaceID: workspace.ID, Mode: PlanCreate, Name: "another-plan",
		SchemaVersion: 2, PlanTree: &tree, Details: v2AuthoringDetails,
	}
	for _, dryRun := range []bool{true, false} {
		update.DryRun, create.DryRun = dryRun, dryRun
		for _, request := range []PlanAuthoringRequest{update, create} {
			if _, err := service.Write(t.Context(), request); !errors.Is(err, ErrPlanConflict) {
				t.Fatalf("incomplete scan accepted for %s (dry_run=%t): %v", request.Mode, dryRun, err)
			}
		}
	}
	if after, err := os.ReadFile(created.Path); err != nil || !bytes.Equal(after, before) {
		t.Fatalf("rejected update modified existing plan: %v", err)
	}
	if _, err := os.Stat(filepath.Join(planDir, "another-plan.md")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("rejected create persisted an artifact: %v", err)
	}
	for i := 0; i <= projectcontext.MaxPlanQueueScanEntries; i++ {
		if err := os.Remove(filepath.Join(planDir, fmt.Sprintf("extra-%02d.md", i))); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := service.Write(t.Context(), create); err != nil {
		t.Fatalf("complete graph rejected: %v", err)
	}
}

func TestV2PlanWriterRejectsCycleThroughCompletedDependency(t *testing.T) {
	service, _, workspace := newPlanAuthoringHarness(t)
	tree := v2AuthoringFixture()
	tree.Name, tree.Worktree = "completed-plan", plandoc.MainWorktreeID
	tree.Scheduling.DependsOn = []string{"future-plan"}
	for phaseIndex := range tree.Phases {
		for taskIndex := range tree.Phases[phaseIndex].Tasks {
			tree.Phases[phaseIndex].Tasks[taskIndex].Status = plandoc.TaskCompleted
		}
	}
	for acceptanceIndex := range tree.Acceptance {
		tree.Acceptance[acceptanceIndex].Status = plandoc.TaskCompleted
	}
	completed, err := plandoc.NewV2CanonicalDocument(tree, v2AuthoringDetails)
	if err != nil {
		t.Fatal(err)
	}
	doneDir, err := plandoc.DoneDirectory(plandoc.MainWorktreeID)
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(workspacestate.New(workspace.Path).Root(), doneDir)
	if err := os.MkdirAll(path, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(path, "completed-plan.md"), completed.Render(), 0o600); err != nil {
		t.Fatal(err)
	}
	future := v2AuthoringFixture()
	future.Scheduling.DependsOn = []string{"completed-plan"}
	for _, dryRun := range []bool{true, false} {
		_, err := service.Write(t.Context(), PlanAuthoringRequest{
			WorkspaceID: workspace.ID, Mode: PlanCreate, Name: "future-plan",
			SchemaVersion: 2, PlanTree: &future, Details: v2AuthoringDetails,
			DryRun: dryRun,
		})
		if !errors.Is(err, ErrPlanConflict) {
			t.Fatalf("cycle through completed dependency accepted (dry_run=%t): %v", dryRun, err)
		}
	}
}
