package projectcontext

import (
	"strings"
	"testing"

	plandoc "go.mewis.me/codemcp/internal/plan"
)

func TestPhasePreemptionOnlyEligibleUrgentAtSafeBoundary(t *testing.T) {
	root := t.TempDir()
	queueFixture(t, root, plandoc.MainWorktreeID, "incumbent", PlanViewActive, plandoc.PriorityP2, plandoc.AvailabilityEnabled, nil)
	queueFixture(t, root, plandoc.MainWorktreeID, "urgent-held", PlanViewActive, plandoc.PriorityP0, plandoc.AvailabilityOnHold, nil)
	queueFixture(t, root, plandoc.MainWorktreeID, "urgent-blocked", PlanViewActive, plandoc.PriorityP0, plandoc.AvailabilityEnabled, []string{"unresolved-base"})
	queueFixture(t, root, plandoc.MainWorktreeID, "unresolved-base", PlanViewActive, plandoc.PriorityP1, plandoc.AvailabilityEnabled, nil)
	queueFixture(t, root, plandoc.MainWorktreeID, "urgent-ready", PlanViewActive, plandoc.PriorityP0, plandoc.AvailabilityEnabled, nil)
	preview, err := PreviewPlanQueue(root, plandoc.MainWorktreeID, "", []PlanQueueLease{{PlanName: "incumbent", PhaseID: "1A"}})
	if err != nil || !preview.ScanComplete {
		t.Fatalf("unsafe graph fixture %v %#v", err, preview)
	}
	if preview.Preemption == nil || preview.Preemption.UrgentPlan != "urgent-ready" || preview.Preemption.AwaitingAgentComplete {
		t.Fatalf("active phase was stolen or urgent readiness omitted: %#v", preview.Preemption)
	}
	preview, err = PreviewPlanQueue(root, plandoc.MainWorktreeID, "", []PlanQueueLease{{PlanName: "incumbent", PhaseID: "1A", Closed: true}})
	if err != nil || preview.Preemption == nil || !preview.Preemption.AwaitingAgentComplete {
		t.Fatalf("closed phase did not require terminal handoff: %#v %v", preview.Preemption, err)
	}
	unleased, err := PreviewPlanQueue(root, plandoc.MainWorktreeID, "", nil)
	if err != nil {
		t.Fatal(err)
	}
	if err := EnforceUrgentFirst(unleased, "incumbent"); err == nil || !strings.Contains(err.Error(), "urgent p0") {
		t.Fatalf("lower-priority plan bypassed eligible urgent %v", err)
	}
	if err := EnforceUrgentFirst(unleased, "urgent-ready"); err != nil {
		t.Fatal(err)
	}
	decision, err := AssessPhasePreemption(unleased, "incumbent", true)
	if err != nil || !decision.RequiredAtBoundary || decision.UrgentPlan != "urgent-ready" {
		t.Fatalf("missing safe boundary preemption: %#v %v", decision, err)
	}
}

func TestPhasePreemptionDeclinesIncompleteGraphsAndNoEligibleP0(t *testing.T) {
	root := t.TempDir()
	queueFixture(t, root, plandoc.MainWorktreeID, "incumbent", PlanViewActive, plandoc.PriorityP2, plandoc.AvailabilityEnabled, nil)
	queueFixture(t, root, plandoc.MainWorktreeID, "held", PlanViewActive, plandoc.PriorityP0, plandoc.AvailabilityOnHold, nil)
	preview, err := PreviewPlanQueue(root, plandoc.MainWorktreeID, "", nil)
	if err != nil {
		t.Fatal(err)
	}
	decision, err := AssessPhasePreemption(preview, "incumbent", true)
	if err != nil || decision.RequiredAtBoundary {
		t.Fatalf("ineligible p0 displaced incumbent: %#v %v", decision, err)
	}
	if err := EnforceUrgentFirst(preview, "incumbent"); err != nil {
		t.Fatal(err)
	}
	preview.ScanComplete = false
	if _, err := AssessPhasePreemption(preview, "incumbent", true); err == nil {
		t.Fatal("incomplete graph allowed priority handoff")
	}
	if err := EnforceUrgentFirst(preview, "incumbent"); err == nil {
		t.Fatal("incomplete graph permitted admission")
	}
}

func TestCompletedIncumbentStillHonorsEligibleUrgentAtTerminalBoundary(t *testing.T) {
	root := t.TempDir()
	queueFixture(t, root, plandoc.MainWorktreeID, "completed-incumbent", PlanViewDone, plandoc.PriorityP2, plandoc.AvailabilityEnabled, nil)
	queueFixture(t, root, plandoc.MainWorktreeID, "urgent-after-completion", PlanViewActive, plandoc.PriorityP0, plandoc.AvailabilityEnabled, []string{"completed-incumbent"})
	preview, err := PreviewPlanQueue(root, plandoc.MainWorktreeID, "completed-incumbent", []PlanQueueLease{{PlanName: "completed-incumbent", PhaseID: "1A", Closed: true}})
	if err != nil || !preview.ScanComplete {
		t.Fatalf("done summary invalid: %v %#v", err, preview)
	}
	if preview.Preemption == nil || !preview.Preemption.AwaitingAgentComplete || preview.Preemption.UrgentPlan != "urgent-after-completion" {
		t.Fatalf("terminal acceptance wrongly ignored eligible urgent dependency: %#v", preview.Preemption)
	}
}
