package application

import (
	"bytes"
	"errors"
	"os"
	"sync"
	"testing"

	plandoc "go.mewis.me/codemcp/internal/plan"
)

func TestPlanTaskCheckpointPersistsPartialWithoutChangingMarkdown(t *testing.T) {
	service, _, workspace := newPlanAuthoringHarness(t)
	tree := v2AuthoringFixture()
	created, err := service.Write(t.Context(), PlanAuthoringRequest{WorkspaceID: workspace.ID, Mode: PlanCreate, Name: "checkpoint-safety", SchemaVersion: 2, PlanTree: &tree, Details: v2AuthoringDetails})
	if err != nil {
		t.Fatal(err)
	}
	before, err := os.ReadFile(created.Path)
	if err != nil {
		t.Fatal(err)
	}
	base, err := plandoc.ParseV2Frontmatter(before, "checkpoint-safety", plandoc.MainWorktreeID)
	if err != nil {
		t.Fatal(err)
	}
	request := PlanTaskCheckpointRequest{
		WorkspaceID: workspace.ID, Name: "checkpoint-safety", PhaseID: "1A", ExpectedContentID: created.ContentID,
		Tasks: []PlanTaskChange{{TaskID: "1A.1", Status: plandoc.TaskInProgress, Evidence: "workspace regression compiled"}},
	}
	request.DryRun = true
	preview, err := service.CheckpointTasks(t.Context(), request)
	if err != nil || !preview.Changed || !preview.DryRun || preview.CompletedPhaseCount != 0 || preview.NextTaskID != "1A.1" {
		t.Fatalf("checkpoint preview = %#v, %v", preview, err)
	}
	after, err := os.ReadFile(created.Path)
	if err != nil || !bytes.Equal(before, after) {
		t.Fatalf("dry-run mutated canonical plan: %v", err)
	}
	request.DryRun = false
	updated, err := service.CheckpointTasks(t.Context(), request)
	if err != nil || updated.ContentID != preview.ContentID || updated.Archived {
		t.Fatalf("persist checkpoint = %#v, %v", updated, err)
	}
	persisted, err := os.ReadFile(created.Path)
	if err != nil {
		t.Fatal(err)
	}
	parsed, err := plandoc.ParseV2Frontmatter(persisted, "checkpoint-safety", plandoc.MainWorktreeID)
	if err != nil {
		t.Fatal(err)
	}
	if parsed.Details != base.Details || parsed.Tree.Phases[0].Tasks[0].Evidence != "workspace regression compiled" ||
		parsed.Tree.Phases[0].Tasks[0].Status != plandoc.TaskInProgress || parsed.Progress.CompletedPhases != 0 {
		t.Fatalf("checkpoint body or task changed incorrectly: %#v", parsed)
	}
	request.ExpectedContentID = updated.ContentID
	noop, err := service.CheckpointTasks(t.Context(), request)
	if err != nil || noop.Changed || noop.ContentID != updated.ContentID {
		t.Fatalf("idempotent no-op changed revision: %#v %v", noop, err)
	}
	request.ExpectedContentID = created.ContentID
	if _, err := service.CheckpointTasks(t.Context(), request); !errors.Is(err, ErrPlanStale) {
		t.Fatalf("stale replay accepted: %v", err)
	}
}

func TestPlanTaskCheckpointBlocksOutOfPhaseRegressionAndInvalidBatch(t *testing.T) {
	service, _, workspace := newPlanAuthoringHarness(t)
	tree := v2AuthoringFixture()
	created, err := service.Write(t.Context(), PlanAuthoringRequest{WorkspaceID: workspace.ID, Mode: PlanCreate, Name: "checkpoint-guards", SchemaVersion: 2, PlanTree: &tree, Details: v2AuthoringDetails})
	if err != nil {
		t.Fatal(err)
	}
	patch := PlanTaskCheckpointRequest{WorkspaceID: workspace.ID, Name: "checkpoint-guards", PhaseID: "1A", ExpectedContentID: created.ContentID, Tasks: []PlanTaskChange{{TaskID: "1A.1", Status: plandoc.TaskBlocked, BlockedReason: "missing authorization", Evidence: "blocked by authenticated owner"}}}
	if _, err := service.CheckpointTasks(t.Context(), patch); err != nil {
		t.Fatalf("block checkpoint: %v", err)
	}
	nextID, err := os.ReadFile(created.Path)
	if err != nil {
		t.Fatal(err)
	}
	current, err := plandoc.ParseVersioned(nextID)
	if err != nil {
		t.Fatal(err)
	}
	before := patch
	var cases = []struct {
		name string
		edit func(*PlanTaskCheckpointRequest)
	}{
		{"wrong phase", func(p *PlanTaskCheckpointRequest) {
			p.PhaseID = "21"
			p.Tasks = []PlanTaskChange{{TaskID: "21.1", Status: plandoc.TaskInProgress}}
		}},
		{"unknown task", func(p *PlanTaskCheckpointRequest) {
			p.Tasks = []PlanTaskChange{{TaskID: "1A.88", Status: plandoc.TaskPending}}
		}},
		{"duplicate tasks", func(p *PlanTaskCheckpointRequest) { p.Tasks = append(p.Tasks, p.Tasks[0]) }},
		{"blocked reason missing", func(p *PlanTaskCheckpointRequest) { p.Tasks[0].BlockedReason = "" }},
		{"illegal pending regression", func(p *PlanTaskCheckpointRequest) {
			p.Tasks[0].Status = plandoc.TaskPending
			p.Tasks[0].BlockedReason = ""
		}},
		{"invalid state", func(p *PlanTaskCheckpointRequest) { p.Tasks[0].Status = "other" }},
		{"oversize batch", func(p *PlanTaskCheckpointRequest) { p.Tasks = make([]PlanTaskChange, maxTaskCheckpointBatch+1) }},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			req := before
			req.Tasks = append([]PlanTaskChange(nil), before.Tasks...)
			req.ExpectedContentID = current.ContentID()
			c.edit(&req)
			if _, err := service.CheckpointTasks(t.Context(), req); err == nil {
				t.Fatal("illegal task checkpoint accepted")
			}
			data, err := os.ReadFile(created.Path)
			if err != nil || !bytes.Equal(data, nextID) {
				t.Fatalf("rejected patch changed document: %v", err)
			}
		})
	}
	patch.ExpectedContentID = current.ContentID()
	patch.Tasks[0].Status = plandoc.TaskInProgress
	patch.Tasks[0].BlockedReason = ""
	updated, err := service.CheckpointTasks(t.Context(), patch)
	if err != nil || updated.NextTaskID != "1A.1" {
		t.Fatalf("blocked task could not resume: %#v %v", updated, err)
	}
}

func TestPlanTaskCheckpointConcurrentCASAllowsOnlyOneWriter(t *testing.T) {
	service, _, workspace := newPlanAuthoringHarness(t)
	tree := v2AuthoringFixture()
	created, err := service.Write(t.Context(), PlanAuthoringRequest{WorkspaceID: workspace.ID, Mode: PlanCreate, Name: "concurrent-checkpoint", SchemaVersion: 2, PlanTree: &tree, Details: v2AuthoringDetails})
	if err != nil {
		t.Fatal(err)
	}
	requests := []PlanTaskCheckpointRequest{
		{WorkspaceID: workspace.ID, Name: "concurrent-checkpoint", PhaseID: "1A", ExpectedContentID: created.ContentID, Tasks: []PlanTaskChange{{TaskID: "1A.1", Status: plandoc.TaskInProgress, Evidence: "validation running"}}},
		{WorkspaceID: workspace.ID, Name: "concurrent-checkpoint", PhaseID: "1A", ExpectedContentID: created.ContentID, Tasks: []PlanTaskChange{{TaskID: "1A.1", Status: plandoc.TaskBlocked, BlockedReason: "review pending"}}},
	}
	results := make([]error, len(requests))
	var wg sync.WaitGroup
	for i := range requests {
		wg.Add(1)
		go func(index int) {
			defer wg.Done()
			_, results[index] = service.CheckpointTasks(t.Context(), requests[index])
		}(i)
	}
	wg.Wait()
	ok, stale := 0, 0
	for _, err := range results {
		switch {
		case err == nil:
			ok++
		case errors.Is(err, ErrPlanStale):
			stale++
		default:
			t.Fatalf("unexpected concurrent checkpoint error: %v", err)
		}
	}
	if ok != 1 || stale != 1 {
		t.Fatalf("CAS results = %v; success=%d stale=%d", results, ok, stale)
	}
}
