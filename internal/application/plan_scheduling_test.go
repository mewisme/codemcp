package application

import (
	"bytes"
	"errors"
	"os"
	"path/filepath"
	"testing"

	plandoc "go.mewis.me/codemcp/internal/plan"
	workspacestate "go.mewis.me/codemcp/internal/workspace/state"
)

func TestAuthoredSchedulingChecksSameWorktreeDependenciesAndPreservesLegacy(t *testing.T) {
	service, _, workspace := newPlanAuthoringHarness(t)
	legacyContent, legacyOrder := planAuthoringFixture(false)
	legacyRequest := PlanAuthoringRequest{
		WorkspaceID: workspace.ID, Mode: PlanCreate, Name: "legacy-contract",
		PlanContent: legacyContent, ImplementationOrder: legacyOrder,
	}
	legacyResult, err := service.Write(t.Context(), legacyRequest)
	if err != nil {
		t.Fatal(err)
	}
	legacyBefore, err := os.ReadFile(legacyResult.Path)
	if err != nil {
		t.Fatal(err)
	}
	prerequisite := v2AuthoringFixture()
	prerequisiteResult, err := service.Write(t.Context(), PlanAuthoringRequest{
		WorkspaceID: workspace.ID, Mode: PlanCreate, Name: "verified-owner",
		SchemaVersion: 2, PlanTree: &prerequisite, Details: v2AuthoringDetails,
	})
	if err != nil || prerequisiteResult.Archived {
		t.Fatalf("valid same-worktree prerequisite: %#v %v", prerequisiteResult, err)
	}

	tree := v2AuthoringFixture()
	tree.Scheduling = plandoc.PlanScheduling{
		Priority: plandoc.PriorityP0, PriorityReason: "Explicit owner escalation",
		Availability: plandoc.AvailabilityOnHold, HoldReason: "External review",
		DependsOn:  []string{"legacy-contract", "verified-owner"},
		Preemption: plandoc.PreemptionManualOnly,
	}
	request := PlanAuthoringRequest{
		WorkspaceID: workspace.ID, Mode: PlanCreate, Name: "controlled-execution",
		SchemaVersion: 2, PlanTree: &tree, Details: v2AuthoringDetails,
	}
	request.DryRun = true
	preview, err := service.Write(t.Context(), request)
	if err != nil || preview.Scheduling == nil || preview.Scheduling.Priority != plandoc.PriorityP0 ||
		preview.CompletedPhaseCount != 0 || preview.NextAction == nil || preview.Status != plandoc.StatusPending {
		t.Fatalf("held scheduling improperly affected phase status: %#v %v", preview, err)
	}
	if _, err := os.Stat(preview.Path); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("dry run created file: %v", err)
	}
	request.DryRun = false
	created, err := service.Write(t.Context(), request)
	if err != nil || created.ContentID != preview.ContentID {
		t.Fatalf("authored schedule create: %#v %v", created, err)
	}
	docBytes, err := os.ReadFile(created.Path)
	if err != nil {
		t.Fatal(err)
	}
	parsed, err := plandoc.ParseV2Frontmatter(docBytes, "controlled-execution", plandoc.MainWorktreeID)
	if err != nil || !bytes.Equal([]byte(parsed.Tree.Scheduling.PriorityReason), []byte("Explicit owner escalation")) ||
		len(parsed.Tree.Scheduling.DependsOn) != 2 {
		t.Fatalf("authored dependencies not persisted: %#v %v", parsed.Tree.Scheduling, err)
	}
	legacyAfter, err := os.ReadFile(legacyResult.Path)
	if err != nil || !bytes.Equal(legacyAfter, legacyBefore) {
		t.Fatalf("legacy plan changed after V2 scheduling: %v", err)
	}
	tree.Scheduling.Priority = plandoc.PriorityP1
	request.Mode, request.ExpectedContentID = PlanUpdate, created.ContentID
	updated, err := service.Write(t.Context(), request)
	if err != nil || updated.ContentID == created.ContentID || updated.Scheduling.Priority != plandoc.PriorityP1 {
		t.Fatalf("re-prioritization failed: %#v %v", updated, err)
	}
	if _, err := service.Write(t.Context(), request); !errors.Is(err, ErrPlanStale) {
		t.Fatalf("stale schedule replay allowed: %v", err)
	}
}

func TestAuthoredSchedulingRejectsUnknownAbandonedAndCrossWorktreeDependencies(t *testing.T) {
	service, _, workspace := newPlanAuthoringHarness(t)
	tree := v2AuthoringFixture()
	req := PlanAuthoringRequest{
		WorkspaceID: workspace.ID, Mode: PlanCreate, Name: "target-plan",
		SchemaVersion: 2, PlanTree: &tree, Details: v2AuthoringDetails,
		DryRun: true,
	}
	var cases = map[string]string{
		"unknown plan":    "missing-plan",
		"self dependency": "target-plan",
	}
	for name, dependency := range cases {
		t.Run(name, func(t *testing.T) {
			copyTree := tree
			copyTree.Scheduling.DependsOn = []string{dependency}
			req.PlanTree = &copyTree
			if _, err := service.Write(t.Context(), req); err == nil {
				t.Fatal("invalid dependency accepted")
			}
		})
	}
	archiveDir, err := plandoc.ArchiveDirectory(plandoc.MainWorktreeID)
	if err != nil {
		t.Fatal(err)
	}
	root := workspacestate.New(workspace.Path).Root()
	if err := os.MkdirAll(filepath.Join(root, archiveDir), 0o700); err != nil {
		t.Fatal(err)
	}
	abandoned := v2AuthoringFixture()
	abandoned.Name, abandoned.Worktree = "archived-plan", plandoc.MainWorktreeID
	abandonedDoc, err := plandoc.NewV2CanonicalDocument(abandoned, v2AuthoringDetails)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, archiveDir, "archived-plan.md"), abandonedDoc.Render(), 0o600); err != nil {
		t.Fatal(err)
	}
	tree.Scheduling.DependsOn = []string{"archived-plan"}
	req.PlanTree = &tree
	if _, err := service.Write(t.Context(), req); !errors.Is(err, ErrPlanConflict) {
		t.Fatalf("abandoned dependency accepted: %v", err)
	}

	worktree := "wt_0123456789abcdef0123456789abcdef"
	scope, err := plandoc.ScopeDirectory(worktree)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(root, scope), 0o700); err != nil {
		t.Fatal(err)
	}
	foreign := v2AuthoringFixture()
	foreign.Name, foreign.Worktree = "foreign-plan", worktree
	foreignDoc, err := plandoc.NewV2CanonicalDocument(foreign, v2AuthoringDetails)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, scope, "foreign-plan.md"), foreignDoc.Render(), 0o600); err != nil {
		t.Fatal(err)
	}
	tree.Scheduling.DependsOn = []string{"foreign-plan"}
	if _, err := service.Write(t.Context(), req); !errors.Is(err, ErrPlanInvalid) {
		t.Fatalf("cross-worktree dependency unexpectedly resolved: %v", err)
	}
	if _, err := os.Stat(filepath.Join(workspacestate.New(workspace.Path).PlansRoot(), "target-plan.md")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("invalid dependency was persisted: %v", err)
	}
}

func TestAuthoredSchedulingRejectsDependencyEditsOnceExecutionBegins(t *testing.T) {
	service, _, workspace := newPlanAuthoringHarness(t)
	tree := v2AuthoringFixture()
	created, err := service.Write(t.Context(), PlanAuthoringRequest{WorkspaceID: workspace.ID, Mode: PlanCreate, Name: "started-plan", SchemaVersion: 2, PlanTree: &tree, Details: v2AuthoringDetails})
	if err != nil {
		t.Fatal(err)
	}
	tree.Phases[0].Tasks[0].Status = plandoc.TaskInProgress
	started, err := service.Write(t.Context(), PlanAuthoringRequest{WorkspaceID: workspace.ID, Mode: PlanUpdate, Name: "started-plan", SchemaVersion: 2, PlanTree: &tree, Details: v2AuthoringDetails, ExpectedContentID: created.ContentID})
	if err != nil {
		t.Fatal(err)
	}
	tree.Scheduling.DependsOn = []string{"new-hard-dependency"}
	_, err = service.Write(t.Context(), PlanAuthoringRequest{WorkspaceID: workspace.ID, Mode: PlanUpdate, Name: "started-plan", SchemaVersion: 2, PlanTree: &tree, Details: v2AuthoringDetails, ExpectedContentID: started.ContentID})
	if !errors.Is(err, ErrPlanInvalid) {
		t.Fatalf("conflicting dependency edit accepted: %v", err)
	}
}

func TestTaskCheckpointDoesNotRewriteAuthoredSchedulingOrHold(t *testing.T) {
	service, _, workspace := newPlanAuthoringHarness(t)
	tree := v2AuthoringFixture()
	tree.Scheduling = plandoc.PlanScheduling{
		Priority: plandoc.PriorityP0, PriorityReason: "Explicit priority from owner",
		Availability: plandoc.AvailabilityOnHold, HoldReason: "Waiting for approval",
		Preemption: plandoc.PreemptionManualOnly,
	}
	created, err := service.Write(t.Context(), PlanAuthoringRequest{
		WorkspaceID: workspace.ID, Mode: PlanCreate, Name: "persisted-schedule",
		SchemaVersion: 2, PlanTree: &tree, Details: v2AuthoringDetails,
	})
	if err != nil {
		t.Fatal(err)
	}
	patch := PlanTaskCheckpointRequest{
		WorkspaceID: workspace.ID, Name: "persisted-schedule", PhaseID: "1A",
		ExpectedContentID: created.ContentID,
		Tasks:             []PlanTaskChange{{TaskID: "1A.1", Status: plandoc.TaskInProgress, Evidence: "Owner-supplied validation trace"}},
	}
	updated, err := service.CheckpointTasks(t.Context(), patch)
	if err != nil {
		t.Fatal(err)
	}
	data, err := os.ReadFile(created.Path)
	if err != nil {
		t.Fatal(err)
	}
	parsed, err := plandoc.ParseV2Frontmatter(data, "persisted-schedule", plandoc.MainWorktreeID)
	if err != nil || parsed.Tree.Scheduling.Fingerprint() != tree.Scheduling.Fingerprint() ||
		parsed.Tree.Phases[0].Tasks[0].Status != plandoc.TaskInProgress ||
		updated.Status != plandoc.StatusInProgress || updated.CompletedPhaseCount != 0 {
		t.Fatalf("checkpoint changed scheduling or derived progress: %#v %#v %v", parsed.Tree.Scheduling, updated, err)
	}
}
