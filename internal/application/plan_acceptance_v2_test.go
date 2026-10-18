package application

import (
	"errors"
	"os"
	"strings"
	"testing"

	plandoc "go.mewis.me/codemcp/internal/plan"
)

func TestV2AcceptanceGatesPreventPrematurePhaseAndPlanArchive(t *testing.T) {
	service, _, workspace := newPlanAuthoringHarness(t)
	tree := v2AuthoringFixture()
	tree.Phases[0].Acceptance = []plandoc.TreeAcceptance{
		{ID: "A1", Title: "Owner authorization verified", Status: plandoc.TaskPending},
	}
	details := v2AuthoringDetails
	request := PlanAuthoringRequest{
		WorkspaceID: workspace.ID, Name: "contract-validation", Mode: PlanCreate,
		SchemaVersion: plandoc.V2SchemaVersion, PlanTree: &tree, Details: details,
	}
	result, err := service.Write(t.Context(), request)
	if err != nil {
		t.Fatal(err)
	}
	if result.NextAction == nil || result.NextAction.Kind != plandoc.V2ActionTask || result.NextAction.TaskID != "1A.1" {
		t.Fatalf("initial next action = %#v", result.NextAction)
	}
	request.Mode = PlanUpdate
	request.ExpectedContentID = result.ContentID
	for index := range tree.Phases[0].Tasks {
		tree.Phases[0].Tasks[index].Status = plandoc.TaskCompleted
	}
	result, err = service.Write(t.Context(), request)
	if err != nil {
		t.Fatalf("all tasks in a phase should not bypass the phase gate: %v", err)
	}
	if result.CompletedPhaseCount != 0 || result.Archived || result.NextPhase == nil || result.NextPhase.ID != "1A" ||
		result.NextAction == nil || result.NextAction.Kind != plandoc.V2ActionPhaseAcceptance ||
		result.NextAction.PhaseID != "1A" || result.NextAction.AcceptanceID != "A1" {
		t.Fatalf("pending phase acceptance incorrectly closed phase: %#v", result)
	}
	tree.Phases[0].Acceptance[0].Status = plandoc.TaskBlocked
	tree.Phases[0].Acceptance[0].BlockedReason = "operator sign-off required"
	request.ExpectedContentID = result.ContentID
	blocked, err := service.Write(t.Context(), request)
	if err != nil || blocked.CompletedPhaseCount != 0 || blocked.Status == plandoc.StatusCompleted {
		t.Fatalf("blocked gate changed phase completion: %#v, %v", blocked, err)
	}
	tree.Phases[0].Acceptance[0].Status = plandoc.TaskCompleted
	tree.Phases[0].Acceptance[0].BlockedReason = ""
	request.ExpectedContentID = blocked.ContentID
	result, err = service.Write(t.Context(), request)
	if err != nil || result.CompletedPhaseCount != 1 || result.NextPhase == nil || result.NextPhase.ID != "21" ||
		result.NextAction == nil || result.NextAction.Kind != plandoc.V2ActionTask {
		t.Fatalf("validated phase gate did not close phase: %#v, %v", result, err)
	}
	for index := range tree.Phases[1].Tasks {
		tree.Phases[1].Tasks[index].Status = plandoc.TaskCompleted
	}
	request.ExpectedContentID = result.ContentID
	result, err = service.Write(t.Context(), request)
	if err != nil {
		t.Fatal(err)
	}
	if result.CompletedPhaseCount != result.PhaseCount || result.Status != plandoc.StatusInProgress ||
		result.Archived || result.NextPhase != nil || result.NextAction == nil ||
		result.NextAction.Kind != plandoc.V2ActionTerminalAcceptance || result.NextAction.AcceptanceID != "A1" {
		t.Fatalf("100%% phases created false terminal state: %#v", result)
	}
	if _, err := os.Stat(result.Path); err != nil {
		t.Fatalf("plan incorrectly moved to done before terminal gate: %v", err)
	}
	tree.Acceptance[0].Status = plandoc.TaskBlocked
	tree.Acceptance[0].BlockedReason = "review incomplete"
	request.ExpectedContentID = result.ContentID
	blocked, err = service.Write(t.Context(), request)
	if err != nil || blocked.Archived || blocked.Status != plandoc.StatusInProgress ||
		blocked.NextAction == nil || blocked.NextAction.Kind != plandoc.V2ActionTerminalAcceptance {
		t.Fatalf("blocked terminal gate falsely archived: %#v, %v", blocked, err)
	}
	tree.Acceptance[0].Status = plandoc.TaskCompleted
	tree.Acceptance[0].BlockedReason = ""
	request.ExpectedContentID = blocked.ContentID
	result, err = service.Write(t.Context(), request)
	if err != nil || !result.Archived || result.Status != plandoc.StatusCompleted ||
		result.NextAction != nil || !strings.Contains(result.Path, "done") {
		t.Fatalf("terminal acceptance not archived atomically: %#v, %v", result, err)
	}
	if _, err := os.Stat(result.Path); err != nil {
		t.Fatalf("completed canonical archive unavailable: %v", err)
	}
	if _, err := service.Write(t.Context(), request); !errors.Is(err, ErrPlanStale) && !errors.Is(err, ErrPlanConflict) {
		t.Fatalf("archived plan was reopened: %v", err)
	}
}

func TestV2AcceptanceGatesRejectCrossPhaseAndPrematureCompletion(t *testing.T) {
	service, _, workspace := newPlanAuthoringHarness(t)
	tree := v2AuthoringFixture()
	tree.Phases[0].Acceptance = []plandoc.TreeAcceptance{{ID: "A1", Title: "Validate owner", Status: plandoc.TaskPending}}
	request := PlanAuthoringRequest{
		WorkspaceID: workspace.ID, Name: "strict-validation", Mode: PlanCreate,
		SchemaVersion: plandoc.V2SchemaVersion, PlanTree: &tree, Details: v2AuthoringDetails,
	}
	created, err := service.Write(t.Context(), request)
	if err != nil {
		t.Fatal(err)
	}
	request.Mode = PlanUpdate
	request.ExpectedContentID = created.ContentID
	tree.Phases[0].Acceptance[0].Status = plandoc.TaskCompleted
	if _, err := service.Write(t.Context(), request); !errors.Is(err, ErrPlanInvalid) {
		t.Fatalf("premature acceptance accepted: %v", err)
	}
	tree.Phases[0].Acceptance[0].Status = plandoc.TaskPending
	tree.Phases[0].Tasks[0].Status = plandoc.TaskCompleted
	tree.Phases[0].Tasks[1].Status = plandoc.TaskCompleted
	tree.Phases[1].Tasks[0].Status = plandoc.TaskCompleted
	if _, err := service.Write(t.Context(), request); !errors.Is(err, ErrPlanInvalid) {
		t.Fatalf("later phase completed ahead of earlier acceptance: %v", err)
	}
	tree.Phases[1].Tasks[0].Status = plandoc.TaskPending
	if _, err := service.Write(t.Context(), request); err != nil {
		t.Fatalf("legitimate pending phase gate rejected: %v", err)
	}
}
