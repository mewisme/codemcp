package application

import (
	"bytes"
	"errors"
	"os"
	"reflect"
	"testing"

	plandoc "go.mewis.me/codemcp/internal/plan"
)

func TestPlanExecutionModeUpdatePreservesProgressAndEvidence(t *testing.T) {
	service, _, workspace := newPlanAuthoringHarness(t)
	tree := v2AuthoringFixture()
	tree.Phases[0].Tasks[0].Status = plandoc.TaskCompleted
	tree.Phases[0].Tasks[0].Evidence = "Verified protected fixture test"
	tree.Phases[0].Tasks[1].Status = plandoc.TaskCompleted
	tree.Phases[0].Tasks[1].Evidence = "Verified migration fixture test"
	tree.Scheduling.Priority = plandoc.PriorityP0
	created, err := service.Write(t.Context(), PlanAuthoringRequest{
		WorkspaceID: workspace.ID, Mode: PlanCreate, Name: "mode-test",
		SchemaVersion: 2, PlanTree: &tree, Details: v2AuthoringDetails,
	})
	if err != nil {
		t.Fatal(err)
	}
	if created.CompletedPhaseCount != 1 {
		t.Fatalf("fixture did not establish a completed phase: %d", created.CompletedPhaseCount)
	}
	before, err := os.ReadFile(created.Path)
	if err != nil {
		t.Fatal(err)
	}
	baseline, err := plandoc.ParseV2Frontmatter(before, "mode-test", plandoc.MainWorktreeID)
	if err != nil {
		t.Fatal(err)
	}
	req := PlanExecutionModeRequest{
		WorkspaceID: workspace.ID, Name: "mode-test", ExpectedContentID: created.ContentID,
		Mode: plandoc.ExecutionUntilTimeout, DryRun: true,
	}
	preview, err := service.SetExecutionMode(t.Context(), req)
	if err != nil || preview.Previous != plandoc.ExecutionPhaseByPhase ||
		preview.Updated != plandoc.ExecutionUntilTimeout || !preview.DryRun {
		t.Fatalf("invalid preview: %#v, %v", preview, err)
	}
	check, err := os.ReadFile(created.Path)
	if err != nil || !bytes.Equal(check, before) {
		t.Fatalf("preview modified source: %v", err)
	}
	req.DryRun = false
	written, err := service.SetExecutionMode(t.Context(), req)
	if err != nil || written.ContentID != preview.ContentID || written.ContentID == created.ContentID {
		t.Fatalf("canonical mode update: %#v, %v", written, err)
	}
	after, err := os.ReadFile(written.Path)
	if err != nil {
		t.Fatal(err)
	}
	doc, err := plandoc.ParseV2Frontmatter(after, "mode-test", plandoc.MainWorktreeID)
	if err != nil {
		t.Fatal(err)
	}
	if doc.Tree.Execution.EffectiveMode() != plandoc.ExecutionUntilTimeout ||
		!reflect.DeepEqual(doc.Tree.Phases, baseline.Tree.Phases) ||
		!reflect.DeepEqual(doc.Tree.Acceptance, baseline.Tree.Acceptance) ||
		!reflect.DeepEqual(doc.Tree.Scheduling, baseline.Tree.Scheduling) ||
		written.CompletedPhaseCount != created.CompletedPhaseCount {
		t.Fatalf("mode update modified plan state: %#v", doc.Tree)
	}
	if _, err := service.SetExecutionMode(t.Context(), req); !errors.Is(err, ErrPlanStale) {
		t.Fatalf("stale mode update accepted: %v", err)
	}
	req.ExpectedContentID = written.ContentID
	req.Mode = plandoc.ExecutionPhaseByPhase
	if _, err := service.SetExecutionMode(t.Context(), req); err != nil {
		t.Fatalf("mode cannot be restored: %v", err)
	}
}

func TestPlanExecutionModeUpdateRejectsInvalidAndActiveLease(t *testing.T) {
	service, _, workspace := newPlanAuthoringHarness(t)
	legacy, order := planAuthoringFixture(false)
	v1, err := service.Write(t.Context(), PlanAuthoringRequest{
		WorkspaceID: workspace.ID, Mode: PlanCreate, Name: "legacy-mode",
		PlanContent: legacy, ImplementationOrder: order,
	})
	if err != nil {
		t.Fatal(err)
	}
	_, err = service.SetExecutionMode(t.Context(), PlanExecutionModeRequest{
		WorkspaceID: workspace.ID, Name: "legacy-mode", ExpectedContentID: v1.ContentID,
		Mode: plandoc.ExecutionUntilTimeout,
	})
	if !errors.Is(err, ErrPlanInvalid) {
		t.Fatalf("V1 mode update accepted: %v", err)
	}
	tree := v2AuthoringFixture()
	created, err := service.Write(t.Context(), PlanAuthoringRequest{
		WorkspaceID: workspace.ID, Mode: PlanCreate, Name: "leased-mode",
		SchemaVersion: 2, PlanTree: &tree, Details: v2AuthoringDetails,
	})
	if err != nil {
		t.Fatal(err)
	}
	service.SchedulingLeaseActive = func(workspaceID, worktreeID, name string) bool {
		return name == "leased-mode"
	}
	req := PlanExecutionModeRequest{
		WorkspaceID: workspace.ID, Name: "leased-mode", ExpectedContentID: created.ContentID,
		Mode: plandoc.ExecutionUntilTimeout,
	}
	if _, err := service.SetExecutionMode(t.Context(), req); !errors.Is(err, ErrPlanConflict) {
		t.Fatalf("active lease mode change accepted: %v", err)
	}
	tree.Execution.Mode = plandoc.ExecutionUntilTimeout
	if _, err := service.Write(t.Context(), PlanAuthoringRequest{
		WorkspaceID: workspace.ID, Mode: PlanUpdate, Name: "leased-mode",
		SchemaVersion: 2, PlanTree: &tree, Details: v2AuthoringDetails,
		ExpectedContentID: created.ContentID,
	}); !errors.Is(err, ErrPlanConflict) {
		t.Fatalf("full-document mode update bypassed lease: %v", err)
	}
	req.Mode = "unsafe"
	if _, err := service.SetExecutionMode(t.Context(), req); !errors.Is(err, ErrPlanInvalid) {
		t.Fatalf("invalid mode accepted: %v", err)
	}
}
