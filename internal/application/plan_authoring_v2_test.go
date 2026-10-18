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

func v2AuthoringFixture() plandoc.PlanTree {
	return plandoc.PlanTree{
		Title: "Authenticated state", Overview: "Guard access and recovery.",
		Phases: []plandoc.TreePhase{
			{ID: "1A", Title: "Authorize requests", Tasks: []plandoc.TreeTask{
				{ID: "1A.1", Title: "Check access", Status: plandoc.TaskPending, DetailsRef: "authorization"},
				{ID: "1A.2", Title: "Verify credentials", Status: plandoc.TaskPending},
			}},
			{ID: "21", Title: "Recover transport", Tasks: []plandoc.TreeTask{
				{ID: "21.1", Title: "Reject stale response", Status: plandoc.TaskPending},
			}},
		},
		Acceptance: []plandoc.TreeAcceptance{{ID: "A1", Title: "Terminal verification", Status: plandoc.TaskPending}},
	}
}

const v2AuthoringDetails = "## Authorization\n\nOnly the validated owner may change state."

func TestV2PlanAuthoringCreateUpdateCASAndArchive(t *testing.T) {
	service, _, workspace := newPlanAuthoringHarness(t)
	tree := v2AuthoringFixture()
	request := PlanAuthoringRequest{
		WorkspaceID: workspace.ID, Mode: PlanCreate, Name: "authorization-lifecycle",
		SchemaVersion: plandoc.V2SchemaVersion, PlanTree: &tree, Details: v2AuthoringDetails,
	}
	request.DryRun = true
	dry, err := service.Write(t.Context(), request)
	if err != nil || !dry.DryRun || dry.Archived || dry.NextPhase == nil || dry.NextPhase.ID != "1A" {
		t.Fatalf("V2 dry run: %#v %v", dry, err)
	}
	if _, err := os.Stat(dry.Path); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("dry run wrote document: %v", err)
	}
	request.DryRun = false
	created, err := service.Write(t.Context(), request)
	if err != nil || created.ContentID != dry.ContentID {
		t.Fatalf("V2 create: %#v %v", created, err)
	}
	read := func(path string) []byte {
		t.Helper()
		payload, err := os.ReadFile(path)
		if err != nil {
			t.Fatal(err)
		}
		return payload
	}
	payload := read(created.Path)
	if bytes.Contains(payload, []byte("# Implementation order")) || !bytes.Contains(payload, []byte("schema_version: 2")) {
		t.Fatalf("V2 unexpectedly uses legacy order: %q", payload)
	}
	versioned, err := plandoc.ParseVersioned(payload)
	if err != nil || versioned.SchemaVersion() != plandoc.V2SchemaVersion ||
		versioned.ContentID() != created.ContentID {
		t.Fatalf("created V2 document: %#v %v", versioned, err)
	}
	if _, err := service.Write(t.Context(), request); !errors.Is(err, ErrPlanConflict) {
		t.Fatalf("duplicate V2 create: %v", err)
	}

	change := func(status plandoc.TaskState) PlanAuthoringRequest {
		tree.Phases[0].Tasks[0].Status = status
		return PlanAuthoringRequest{
			WorkspaceID: workspace.ID, Mode: PlanUpdate, Name: request.Name,
			SchemaVersion: plandoc.V2SchemaVersion, PlanTree: &tree, Details: v2AuthoringDetails,
			ExpectedContentID: created.ContentID,
		}
	}
	update := change(plandoc.TaskCompleted)
	update.DryRun = true
	preview, err := service.Write(t.Context(), update)
	if err != nil || !preview.DryRun || preview.CompletedPhaseCount != 0 {
		t.Fatalf("V2 update dry run: %#v %v", preview, err)
	}
	if !bytes.Equal(read(created.Path), payload) {
		t.Fatal("update dry run mutated bytes")
	}
	update.ExpectedContentID = "sha256:" + string(bytes.Repeat([]byte("0"), 64))
	if _, err := service.Write(t.Context(), update); !errors.Is(err, ErrPlanStale) {
		t.Fatalf("V2 stale update: %v", err)
	}
	update.ExpectedContentID = created.ContentID
	update.DryRun = false
	updated, err := service.Write(t.Context(), update)
	if err != nil || updated.ContentID != preview.ContentID {
		t.Fatalf("V2 CAS update: %#v %v", updated, err)
	}
	if _, err := service.Write(t.Context(), update); !errors.Is(err, ErrPlanStale) {
		t.Fatalf("V2 replayed stale update: %v", err)
	}
	tree.Phases[0].Tasks[0].Title = "Retitled completed work"
	update.ExpectedContentID = updated.ContentID
	if _, err := service.Write(t.Context(), update); !errors.Is(err, ErrPlanInvalid) {
		t.Fatalf("completed history edit accepted: %v", err)
	}
	tree.Phases[0].Tasks[0].Title = "Check access"
	update.Details = "## Authorization\n\nAltered technical meaning after completion."
	if _, err := service.Write(t.Context(), update); !errors.Is(err, ErrPlanInvalid) {
		t.Fatalf("completed detail rewrite accepted: %v", err)
	}
	update.Details = v2AuthoringDetails
	tree.Phases[0].Tasks[1].Status = plandoc.TaskCompleted
	closedFirst, err := service.Write(t.Context(), update)
	if err != nil || closedFirst.CompletedPhaseCount != 1 || closedFirst.NextPhase == nil || closedFirst.NextPhase.ID != "21" {
		t.Fatalf("V2 closed first phase: %#v %v", closedFirst, err)
	}
	tree.Phases[1].Tasks[0].Status = plandoc.TaskCompleted
	update.ExpectedContentID = closedFirst.ContentID
	allTasks, err := service.Write(t.Context(), update)
	if err != nil || allTasks.Status != plandoc.StatusInProgress || allTasks.Archived ||
		allTasks.CompletedPhaseCount != 2 || allTasks.NextPhase != nil {
		t.Fatalf("all tasks but gate incomplete: %#v %v", allTasks, err)
	}
	tree.Acceptance[0].Status = plandoc.TaskCompleted
	update.ExpectedContentID = allTasks.ContentID
	terminal, err := service.Write(t.Context(), update)
	if err != nil || !terminal.Archived || terminal.Status != plandoc.StatusCompleted ||
		terminal.CompletedPhaseCount != 2 {
		t.Fatalf("V2 terminal archive: %#v %v", terminal, err)
	}
	if _, err := os.Stat(created.Path); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("active V2 file remained after archive: %v", err)
	}
	if _, err := os.Stat(terminal.Path); err != nil {
		t.Fatalf("completed V2 archive is missing: %v", err)
	}
	if _, err := service.Write(t.Context(), update); !errors.Is(err, ErrPlanConflict) &&
		!errors.Is(err, ErrPlanStale) {
		t.Fatalf("archived V2 unexpectedly reopened: %v", err)
	}
}

func TestV2PlanAuthoringRejectsScopeAndMixedSchema(t *testing.T) {
	service, _, workspace := newPlanAuthoringHarness(t)
	tree := v2AuthoringFixture()
	body, order := planAuthoringFixture(false)
	good := PlanAuthoringRequest{WorkspaceID: workspace.ID, Name: "scope-plan", Mode: PlanCreate,
		SchemaVersion: 2, PlanTree: &tree, Details: v2AuthoringDetails}
	for _, changed := range []func(*PlanAuthoringRequest){
		func(req *PlanAuthoringRequest) { req.PlanTree.Name = "other-name" },
		func(req *PlanAuthoringRequest) { req.PlanTree.Worktree = "wt_0123456789abcdef0123456789abcdef" },
		func(req *PlanAuthoringRequest) { req.PlanContent = body },
		func(req *PlanAuthoringRequest) { req.ImplementationOrder = order },
		func(req *PlanAuthoringRequest) { req.SchemaVersion = 9 },
	} {
		copyTree := tree
		req := good
		req.PlanTree = &copyTree
		changed(&req)
		if _, err := service.Write(t.Context(), req); !errors.Is(err, ErrPlanInvalid) {
			t.Fatalf("invalid schema/scope accepted: %#v, %v", req, err)
		}
	}
	if _, err := os.Stat(filepath.Join(workspacestate.New(workspace.Path).PlansRoot(), "scope-plan.md")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("rejected plan created file: %v", err)
	}
	legacy := PlanAuthoringRequest{WorkspaceID: workspace.ID, Name: "legacy-compat", Mode: PlanCreate,
		PlanContent: body, ImplementationOrder: order}
	if _, err := service.Write(t.Context(), legacy); err != nil {
		t.Fatalf("legacy V1 authoring: %v", err)
	}
	legacy.Mode = PlanUpdate
	legacy.SchemaVersion = 2
	legacy.PlanTree = &tree
	legacy.Details = v2AuthoringDetails
	legacy.PlanContent = ""
	legacy.ImplementationOrder = ""
	legacy.ExpectedContentID = "sha256:" + string(bytes.Repeat([]byte("0"), 64))
	if _, err := service.Write(t.Context(), legacy); !errors.Is(err, ErrPlanConflict) &&
		!errors.Is(err, ErrPlanStale) {
		t.Fatalf("schema rewrite accepted: %v", err)
	}
}

func TestV2PlanAuthoringUpdateActivationFailurePreservesCASAndScope(t *testing.T) {
	service, _, workspace := newPlanAuthoringHarness(t)
	tree := v2AuthoringFixture()
	request := PlanAuthoringRequest{
		WorkspaceID: workspace.ID, Mode: PlanCreate, Name: "durable-transport",
		SchemaVersion: plandoc.V2SchemaVersion, PlanTree: &tree, Details: v2AuthoringDetails,
	}
	created, err := service.Write(t.Context(), request)
	if err != nil {
		t.Fatal(err)
	}
	original, err := os.ReadFile(created.Path)
	if err != nil {
		t.Fatal(err)
	}
	tree.Phases[0].Tasks[0].Status = plandoc.TaskCompleted
	request.Mode = PlanUpdate
	request.ExpectedContentID = created.ContentID
	service.activationHook = func(point string) error {
		if point == "after-backup" {
			return errors.New("forced activation failure")
		}
		return nil
	}
	if _, err := service.Write(t.Context(), request); err == nil {
		t.Fatal("failed activation reported success")
	}
	after, err := os.ReadFile(created.Path)
	if err != nil || !bytes.Equal(after, original) {
		t.Fatalf("failed activation corrupted V2 CAS source: %v", err)
	}
	service.activationHook = nil
	updated, err := service.Write(t.Context(), request)
	if err != nil || updated.ContentID == created.ContentID {
		t.Fatalf("resumed V2 update after restored backup: %#v %v", updated, err)
	}
	if err := plandoc.ValidateScopedWorkspaceState(workspacestate.New(workspace.Path).PlansRoot(), true); err != nil {
		t.Fatalf("V2 persistence left invalid workspace state: %v", err)
	}
}
