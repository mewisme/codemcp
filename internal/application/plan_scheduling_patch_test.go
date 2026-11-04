package application

import (
	"bytes"
	"errors"
	"os"
	"strings"
	"testing"

	"go.mewis.me/codemcp/internal/instructioncontext"

	plandoc "go.mewis.me/codemcp/internal/plan"
)

func ptrPriority(p plandoc.PlanPriority) *plandoc.PlanPriority             { return &p }
func ptrAvailability(p plandoc.PlanAvailability) *plandoc.PlanAvailability { return &p }
func ptrString(p string) *string                                           { return &p }
func ptrDependencies(p []string) *[]string                                 { return &p }

func TestPlanSchedulingPatchPreservesCanonicalProgressAndCAS(t *testing.T) {
	service, _, workspace := newPlanAuthoringHarness(t)
	tree := v2AuthoringFixture()
	created, err := service.Write(t.Context(), PlanAuthoringRequest{WorkspaceID: workspace.ID, Mode: PlanCreate, Name: "ordered-plan", SchemaVersion: 2, PlanTree: &tree, Details: v2AuthoringDetails})
	if err != nil {
		t.Fatal(err)
	}
	before, err := os.ReadFile(created.Path)
	if err != nil {
		t.Fatal(err)
	}
	patch := PlanSchedulingRequest{WorkspaceID: workspace.ID, Name: "ordered-plan", ExpectedContentID: created.ContentID, DryRun: true,
		Patch: PlanSchedulingPatch{Priority: ptrPriority(plandoc.PriorityP0), PriorityReason: ptrString("Explicit review"),
			Availability: ptrAvailability(plandoc.AvailabilityOnHold), HoldReason: ptrString("Await review"), Preemption: func() *plandoc.PlanPreemption { p := plandoc.PreemptionManualOnly; return &p }()}}
	dry, err := service.PatchScheduling(t.Context(), patch)
	if err != nil || dry.Scheduling == nil || dry.Scheduling.Priority != plandoc.PriorityP0 || !dry.DryRun || !dry.QueueSafe {
		t.Fatalf("dry scheduling patch invalid: %#v %v", dry, err)
	}
	unchanged, err := os.ReadFile(created.Path)
	if err != nil || !bytes.Equal(before, unchanged) {
		t.Fatalf("dry run modified plan: %v", err)
	}
	patch.DryRun = false
	result, err := service.PatchScheduling(t.Context(), patch)
	if err != nil || result.ContentID != dry.ContentID || result.ContentID == created.ContentID ||
		result.CompletedPhaseCount != created.CompletedPhaseCount || result.Status != created.Status {
		t.Fatalf("scheduling changed progress or CAS: %#v %v", result, err)
	}
	after, err := os.ReadFile(created.Path)
	if err != nil {
		t.Fatal(err)
	}
	parsed, err := plandoc.ParseV2Frontmatter(after, "ordered-plan", plandoc.MainWorktreeID)
	if err != nil || !strings.Contains(parsed.Details, "Only the validated owner may change state.") || len(parsed.Tree.Phases) != len(tree.Phases) ||
		parsed.Tree.Scheduling.Priority != plandoc.PriorityP0 {
		t.Fatalf("scheduling patch lost canonical task state/details: %#v %v", parsed.Tree.Scheduling, err)
	}
	if _, err := service.PatchScheduling(t.Context(), patch); !errors.Is(err, ErrPlanStale) {
		t.Fatalf("stale scheduling write accepted: %v", err)
	}
	patch.ExpectedContentID = result.ContentID
	patch.Patch = PlanSchedulingPatch{Availability: ptrAvailability(plandoc.AvailabilityEnabled), HoldReason: ptrString("")}
	result, err = service.PatchScheduling(t.Context(), patch)
	if err != nil || result.Updated.Availability != plandoc.AvailabilityEnabled || result.Updated.HoldReason != "" {
		t.Fatalf("cannot release authored hold: %#v %v", result, err)
	}
}

func TestPlanSchedulingPatchRejectsCycleIncompleteAndConcurrentCheckpoint(t *testing.T) {
	service, _, workspace := newPlanAuthoringHarness(t)
	var ids = map[string]string{}
	for _, name := range []string{"first-plan", "second-plan"} {
		tree := v2AuthoringFixture()
		created, err := service.Write(t.Context(), PlanAuthoringRequest{WorkspaceID: workspace.ID, Mode: PlanCreate, Name: name, SchemaVersion: 2, PlanTree: &tree, Details: v2AuthoringDetails})
		if err != nil {
			t.Fatal(err)
		}
		ids[name] = created.ContentID
	}
	_, err := service.PatchScheduling(t.Context(), PlanSchedulingRequest{WorkspaceID: workspace.ID, Name: "first-plan", ExpectedContentID: ids["first-plan"], Patch: PlanSchedulingPatch{DependsOn: ptrDependencies([]string{"second-plan"})}})
	if err != nil {
		t.Fatalf("acyclic dependency patch failed: %v", err)
	}
	_, err = service.PatchScheduling(t.Context(), PlanSchedulingRequest{WorkspaceID: workspace.ID, Name: "second-plan", ExpectedContentID: ids["second-plan"], Patch: PlanSchedulingPatch{DependsOn: ptrDependencies([]string{"first-plan"})}})
	if !errors.Is(err, ErrPlanConflict) {
		t.Fatalf("cycle accepted: %v", err)
	}
	_, err = service.PatchScheduling(t.Context(), PlanSchedulingRequest{WorkspaceID: workspace.ID, Name: "second-plan", ExpectedContentID: ids["second-plan"], Patch: PlanSchedulingPatch{DependsOn: ptrDependencies([]string{"missing-prerequisite"})}})
	if err == nil {
		t.Fatal("unknown prerequisite accepted")
	}
	_, err = service.PatchScheduling(t.Context(), PlanSchedulingRequest{WorkspaceID: workspace.ID, Name: "second-plan", ExpectedContentID: ids["second-plan"], Patch: PlanSchedulingPatch{Priority: ptrPriority(plandoc.PlanPriority("urgent"))}})
	if err == nil {
		t.Fatal("invalid priority was accepted")
	}
	_, err = service.PatchScheduling(t.Context(), PlanSchedulingRequest{WorkspaceID: workspace.ID, Name: "second-plan", ExpectedContentID: ids["second-plan"], Patch: PlanSchedulingPatch{Availability: ptrAvailability(plandoc.AvailabilityOnHold)}})
	if err == nil {
		t.Fatal("hold without reason accepted")
	}
	_, err = service.PatchScheduling(t.Context(), PlanSchedulingRequest{WorkspaceID: workspace.ID, Name: "second-plan", ExpectedContentID: ids["second-plan"], Patch: PlanSchedulingPatch{}})
	if err == nil {
		t.Fatal("empty patch accepted")
	}

	tree := v2AuthoringFixture()
	tree.Phases[0].Tasks[0].Status = plandoc.TaskInProgress
	write, err := service.Write(t.Context(), PlanAuthoringRequest{WorkspaceID: workspace.ID, Mode: PlanUpdate, Name: "second-plan", SchemaVersion: 2, PlanTree: &tree, Details: v2AuthoringDetails, ExpectedContentID: ids["second-plan"]})
	if err != nil {
		t.Fatalf("concurrent task update: %v", err)
	}
	_, err = service.PatchScheduling(t.Context(), PlanSchedulingRequest{WorkspaceID: workspace.ID, Name: "second-plan", ExpectedContentID: ids["second-plan"], Patch: PlanSchedulingPatch{Priority: ptrPriority(plandoc.PriorityP1)}})
	if !errors.Is(err, ErrPlanStale) {
		t.Fatalf("scheduling overwrote checkpoint: %v", err)
	}
	_, err = service.PatchScheduling(t.Context(), PlanSchedulingRequest{WorkspaceID: workspace.ID, Name: "second-plan", ExpectedContentID: write.ContentID, Patch: PlanSchedulingPatch{DependsOn: ptrDependencies([]string{"first-plan"})}})
	if err == nil || !strings.Contains(err.Error(), "prerequisites") {
		t.Fatalf("started dependency history modified: %v", err)
	}
}

func TestPlanSchedulingPatchRejectsLegacyAndActiveLease(t *testing.T) {
	service, _, workspace := newPlanAuthoringHarness(t)
	legacy, order := planAuthoringFixture(false)
	v1, err := service.Write(t.Context(), PlanAuthoringRequest{WorkspaceID: workspace.ID, Name: "legacy-plan", Mode: PlanCreate, PlanContent: legacy, ImplementationOrder: order})
	if err != nil {
		t.Fatal(err)
	}
	_, err = service.PatchScheduling(t.Context(), PlanSchedulingRequest{WorkspaceID: workspace.ID, Name: "legacy-plan", ExpectedContentID: v1.ContentID, Patch: PlanSchedulingPatch{Priority: ptrPriority(plandoc.PriorityP0)}})
	if err != nil {
		t.Fatalf("canonical scheduling patch rejected: %v", err)
	}
	tree := v2AuthoringFixture()
	created, err := service.Write(t.Context(), PlanAuthoringRequest{WorkspaceID: workspace.ID, Mode: PlanCreate, Name: "leased-plan", SchemaVersion: 2, PlanTree: &tree, Details: v2AuthoringDetails})
	if err != nil {
		t.Fatal(err)
	}
	service.SchedulingLeaseActive = func(workspaceID, worktreeID, name string) bool { return name == "leased-plan" }
	_, err = service.PatchScheduling(t.Context(), PlanSchedulingRequest{WorkspaceID: workspace.ID, Name: "leased-plan", ExpectedContentID: created.ContentID, Patch: PlanSchedulingPatch{Priority: ptrPriority(plandoc.PriorityP0)}})
	if !errors.Is(err, ErrPlanConflict) {
		t.Fatalf("active binding scheduling write bypassed: %v", err)
	}
}

func TestPlanSchedulingPatchEmitsBoundedChangeEventOnlyAfterCommit(t *testing.T) {
	service, _, workspace := newPlanAuthoringHarness(t)
	stream := instructioncontext.NewChangeStream()
	service.Changes = stream
	tree := v2AuthoringFixture()
	created, err := service.Write(t.Context(), PlanAuthoringRequest{WorkspaceID: workspace.ID, Mode: PlanCreate, Name: "observed-plan", SchemaVersion: 2, PlanTree: &tree, Details: v2AuthoringDetails})
	if err != nil {
		t.Fatal(err)
	}
	request := PlanSchedulingRequest{WorkspaceID: workspace.ID, Name: "observed-plan", ExpectedContentID: created.ContentID,
		Patch: PlanSchedulingPatch{Priority: ptrPriority(plandoc.PriorityP1), PriorityReason: ptrString("Operator approved scheduling priority")}}
	request.DryRun = true
	if _, err = service.PatchScheduling(t.Context(), request); err != nil {
		t.Fatal(err)
	}
	_, snapshot := stream.Subscribe(64)
	for _, event := range snapshot.Events {
		if event.Operation == "scheduling_update" {
			t.Fatal("dry-run emitted change event")
		}
	}
	request.DryRun = false
	saved, err := service.PatchScheduling(t.Context(), request)
	if err != nil {
		t.Fatal(err)
	}
	_, snapshot = stream.Subscribe(64)
	events := 0
	for _, event := range snapshot.Events {
		if event.Operation == "scheduling_update" {
			events++
			if event.Name != "observed-plan" || event.WorkspaceID != workspace.ID ||
				event.WorktreeID != plandoc.MainWorktreeID || event.PreviousContentID != created.ContentID ||
				event.NewContentID != saved.ContentID || event.Rationale != "Operator approved scheduling priority" {
				t.Fatalf("scheduling audit is missing revision and scoped rationale: %#v", event)
			}
		}
	}
	if events != 1 {
		t.Fatalf("expected one scheduling audit, got %d", events)
	}
	if _, err := service.PatchScheduling(t.Context(), request); !errors.Is(err, ErrPlanStale) {
		t.Fatal("stale update replayed")
	}
	_, latest := stream.Subscribe(64)
	count := 0
	for _, event := range latest.Events {
		if event.Operation == "scheduling_update" {
			count++
		}
	}
	if count != 1 {
		t.Fatal("stale scheduling update emitted audit event")
	}
}

func TestPlanSchedulingIdenticalPatchDoesNotWriteOrPublish(t *testing.T) {
	service, _, workspace := newPlanAuthoringHarness(t)
	stream := instructioncontext.NewChangeStream()
	service.Changes = stream
	tree := v2AuthoringFixture()
	tree.Scheduling.Priority = plandoc.PriorityP1
	created, err := service.Write(t.Context(), PlanAuthoringRequest{
		WorkspaceID: workspace.ID, Mode: PlanCreate, Name: "no-op-plan",
		SchemaVersion: 2, PlanTree: &tree, Details: v2AuthoringDetails,
	})
	if err != nil {
		t.Fatal(err)
	}
	before, err := os.ReadFile(created.Path)
	if err != nil {
		t.Fatal(err)
	}
	result, err := service.PatchScheduling(t.Context(), PlanSchedulingRequest{
		WorkspaceID: workspace.ID, Name: "no-op-plan", ExpectedContentID: created.ContentID,
		Patch: PlanSchedulingPatch{Priority: ptrPriority(plandoc.PriorityP1)},
	})
	if err != nil || result.ContentID != created.ContentID {
		t.Fatalf("identical patch changed revision: %#v, %v", result, err)
	}
	after, err := os.ReadFile(created.Path)
	if err != nil || !bytes.Equal(before, after) {
		t.Fatalf("identical patch changed bytes: %v", err)
	}
	_, snapshot := stream.Subscribe(64)
	for _, event := range snapshot.Events {
		if event.Operation == "scheduling_update" {
			t.Fatal("identical scheduling patch published a change")
		}
	}
}
