package tools_test

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"testing"
	"time"

	"go.mewis.me/codemcp/internal/application"
	plandoc "go.mewis.me/codemcp/internal/plan"
	"go.mewis.me/codemcp/internal/tools"
)

func interruptionDeadline() string {
	return time.Now().Add(10 * time.Minute).UTC().Format(time.RFC3339)
}

func TestCooperativeInterruptionCheckpointsAndResumesUnfinishedTask(t *testing.T) {
	runtime, workspaceID, root := newPlanAuthoringRuntime(t)
	if err := os.WriteFile(filepath.Join(root, ".gitignore"), []byte(".cm/\n"), 0600); err != nil {
		t.Fatal(err)
	}
	commitPreemptionFixture(t, root, "Clean source baseline")
	tree := v2ToolTree()
	tree.Phases[0].Tasks = append(tree.Phases[0].Tasks, plandoc.TreeTask{ID: "1A.2", Title: "Verify remaining integration", Status: plandoc.TaskPending})
	created, err := runtime.Call(context.Background(), tools.CreatePlanToolName, v2ToolArgs(t, workspaceID, "create", "resumable-owner", "", tree))
	if err != nil || created.IsError {
		t.Fatalf("create owner: %v %#v", err, created)
	}
	original := created.StructuredContent.(application.PlanAuthoringResult)
	owner := planCompletionContext("cooperative-owner", "cooperative")
	bindCheckpointSession(t, runtime, owner, workspaceID, "resumable-owner")
	urgentTree := v2ToolTree()
	urgentTree.Scheduling.Priority = plandoc.PriorityP0
	urgent, err := runtime.Call(context.Background(), tools.CreatePlanToolName, v2ToolArgs(t, workspaceID, "create", "urgent-incident", "", urgentTree))
	if err != nil || urgent.IsError {
		t.Fatalf("create urgent: %v %#v", err, urgent)
	}
	urgentID := urgent.StructuredContent.(application.PlanAuthoringResult).ContentID
	operator := tools.WithMCPSessionID(context.Background(), "verified-operator-session")
	requestArgs := map[string]any{"workspace_id": workspaceID, "rationale": "Operator approved emergency incident handoff", "deadline": interruptionDeadline()}
	unauthorized, err := runtime.Call(operator, tools.RequestPlanInterruptToolName, requestArgs)
	assertToolErrorContains(t, unauthorized, err, "authorization")
	runtime.PlanInterruptAuthorization = func(ctx context.Context, ws, wt, name string) (string, error) {
		if name != "resumable-owner" || ws != workspaceID || wt != plandoc.MainWorktreeID {
			return "", errors.New("scope mismatch")
		}
		return "owner:verified", nil
	}
	request, err := runtime.Call(operator, tools.RequestPlanInterruptToolName, requestArgs)
	if err != nil || request.IsError {
		t.Fatalf("trusted host request: %v %#v", err, request)
	}
	receipt := request.StructuredContent.(tools.PlanInterruptReceipt)
	if receipt.State != "requested" || receipt.UrgentPlan != "urgent-incident" || receipt.ID == "" {
		t.Fatalf("bad bounded request: %#v", receipt)
	}
	status, err := runtime.Call(owner, tools.InspectPlanInterruptToolName, map[string]any{"workspace_id": workspaceID})
	if err != nil || status.IsError || status.StructuredContent == nil {
		t.Fatalf("owner cannot inspect request: %v %#v", err, status)
	}
	foreign := tools.WithMCPSessionID(context.Background(), "intruder")
	spoofed, err := runtime.Call(foreign, tools.AcknowledgePlanInterruptToolName, map[string]any{"workspace_id": workspaceID, "request_id": receipt.ID})
	assertToolErrorContains(t, spoofed, err, "bound V2")
	ackArgs := map[string]any{"workspace_id": workspaceID, "request_id": receipt.ID}
	noProbe, err := runtime.Call(owner, tools.AcknowledgePlanInterruptToolName, ackArgs)
	assertToolErrorContains(t, noProbe, err, "probe")
	runtime.PlanInterruptSafetyProbe = func(context.Context, string, string) (bool, error) { return false, nil }
	busy, err := runtime.Call(owner, tools.AcknowledgePlanInterruptToolName, ackArgs)
	assertToolErrorContains(t, busy, err, "non-idempotent")
	runtime.PlanInterruptSafetyProbe = func(context.Context, string, string) (bool, error) { return true, nil }
	noCheckpoint, err := runtime.Call(owner, tools.AcknowledgePlanInterruptToolName, ackArgs)
	assertToolErrorContains(t, noCheckpoint, err, "at least one")
	progress, err := runtime.Call(owner, tools.UpdatePlanTasksToolName, taskCheckpointArgs(workspaceID, "resumable-owner", "1A", original.ContentID, "1A.1", "completed"))
	if err != nil || progress.IsError {
		t.Fatalf("persist task evidence: %v %#v", err, progress)
	}
	checkpoint := progress.StructuredContent.(application.PlanTaskCheckpointResult)
	if checkpoint.CompletedPhaseCount != 0 || checkpoint.NextTaskID != "1A.2" {
		t.Fatalf("checkpoint advanced whole phase: %#v", checkpoint)
	}
	ack, err := runtime.Call(owner, tools.AcknowledgePlanInterruptToolName, ackArgs)
	if err != nil || ack.IsError {
		t.Fatalf("safe checkpoint acknowledgment: %v %#v", err, ack)
	}
	accepted := ack.StructuredContent.(tools.PlanInterruptReceipt)
	if accepted.State != "acknowledged" || accepted.NextTaskID != "1A.2" || accepted.ExpectedContentID != checkpoint.ContentID {
		t.Fatalf("incorrect sealed state: %#v", accepted)
	}
	replay, err := runtime.Call(owner, tools.AcknowledgePlanInterruptToolName, ackArgs)
	assertToolErrorContains(t, replay, err, "already acknowledged")
	write, err := runtime.Call(owner, tools.UpdatePlanTasksToolName, taskCheckpointArgs(workspaceID, "resumable-owner", "1A", checkpoint.ContentID, "1A.2", "completed"))
	assertToolErrorContains(t, write, err, "sealed")
	tooSoon, err := runtime.Call(foreign, "project_context", map[string]any{"workspace_id": workspaceID, "plan_name": "urgent-incident", "plan_execution": true, "include_git": false, "include_skills": false, "include_memory": false})
	assertToolErrorContains(t, tooSoon, err, "admission")
	cannotCancel, cancelErr := runtime.Call(operator, tools.CancelPlanInterruptToolName, map[string]any{"workspace_id": workspaceID, "request_id": receipt.ID, "rationale": "Operator attempted unsafe cancellation of sealed handoff"})
	assertToolErrorContains(t, cannotCancel, cancelErr, "cannot be silently cancelled")
	completed, err := runtime.Call(owner, tools.AgentCompleteToolName, map[string]any{"workspace_id": workspaceID, "status": "completed", "title": "Reject fabricated completed phase"})
	assertToolErrorContains(t, completed, err, "acknowledged interruption")
	userChange := filepath.Join(root, "unsaved-user-changes.txt")
	if err := os.WriteFile(userChange, []byte("retain every byte"), 0600); err != nil {
		t.Fatal(err)
	}
	dirtyTerminal, dirtyErr := runtime.Call(owner, tools.AgentCompleteToolName, map[string]any{"workspace_id": workspaceID, "status": "partial", "title": "Attempted unsafe release after source drift"})
	assertToolErrorContains(t, dirtyTerminal, dirtyErr, "source changed")
	if data, err := os.ReadFile(userChange); err != nil || string(data) != "retain every byte" {
		t.Fatalf("dirty user source was overwritten: %v", err)
	}
	if err := os.Remove(userChange); err != nil {
		t.Fatal(err)
	}
	partial, err := runtime.Call(owner, tools.AgentCompleteToolName, map[string]any{"workspace_id": workspaceID, "status": "partial", "title": "Cooperative checkpoint safely acknowledged"})
	if err != nil || partial.IsError {
		t.Fatalf("partial terminal release: %v %#v", err, partial)
	}
	if binds := runtime.PlanExecutions.WorktreeBindings(workspaceID, plandoc.MainWorktreeID); len(binds) != 0 {
		t.Fatalf("lease retained after accepted partial: %#v", binds)
	}
	_, audit := runtime.InstructionChanges.Subscribe(64)
	operations := map[string]int{}
	for _, event := range audit.Events {
		if event.Operation == "plan_interrupt_requested" || event.Operation == "plan_interrupt_acknowledged" || event.Operation == "plan_interrupt_released" {
			operations[event.Operation]++
			if event.WorkspaceID != workspaceID || event.WorktreeID != plandoc.MainWorktreeID || event.Name != "resumable-owner" {
				t.Fatalf("interrupt event escaped canonical scope: %#v", event)
			}
		}
	}
	for _, operation := range []string{"plan_interrupt_requested", "plan_interrupt_acknowledged", "plan_interrupt_released"} {
		if operations[operation] != 1 {
			t.Fatalf("%s emitted %d times", operation, operations[operation])
		}
	}
	urgentOwner := planCompletionContext("urgent-incident-owner", "urgent-incident")
	bindCheckpointSession(t, runtime, urgentOwner, workspaceID, "urgent-incident")
	released, err := runtime.Call(urgentOwner, tools.AgentCompleteToolName, map[string]any{"workspace_id": workspaceID, "status": "partial", "title": "Urgent processing yielded"})
	if err != nil || released.IsError {
		t.Fatalf("urgent release: %v %#v", err, released)
	}
	hold, err := runtime.Call(context.Background(), tools.SetPlanSchedulingToolName, map[string]any{
		"workspace_id": workspaceID, "name": "urgent-incident", "expected_content_id": urgentID,
		"patch": map[string]any{"availability": "on_hold", "hold_reason": "Emergency processing review pending"},
	})
	if err != nil || hold.IsError {
		t.Fatalf("urgent hold: %v %#v", err, hold)
	}
	handoffDirectory := filepath.Join(root, ".cm", "plan-interruption-handoffs")
	handoffFiles, readErr := os.ReadDir(handoffDirectory)
	if readErr != nil || len(handoffFiles) != 1 {
		t.Fatalf("durable handoff receipt missing: %v %#v", readErr, handoffFiles)
	}
	handoffFile := filepath.Join(handoffDirectory, handoffFiles[0].Name())
	originalReceipt, readErr := os.ReadFile(handoffFile)
	if readErr != nil {
		t.Fatal(readErr)
	}
	updateGitSourceHead(t, root)
	restarted := tools.NewRuntime()
	registered, registrationErr := restarted.Workspaces.Register(root)
	if registrationErr != nil {
		t.Fatal(registrationErr)
	}
	restarted.SetPlanAuthoringProvider(application.NewAgentPlanAuthoringProvider(restarted.Workspaces, restarted.InstructionChanges))
	resumer := tools.WithMCPSessionID(context.Background(), "different-resuming-owner")
	if err := os.WriteFile(handoffFile, []byte("corrupted"), 0600); err != nil {
		t.Fatal(err)
	}
	corrupt, corruptErr := restarted.Call(resumer, "project_context", map[string]any{
		"workspace_id": registered.ID, "plan_name": "resumable-owner", "plan_execution": true,
		"include_git": false, "include_skills": false, "include_memory": false,
	})
	assertToolErrorContains(t, corrupt, corruptErr, "malformed")
	if err := os.WriteFile(handoffFile, originalReceipt, 0600); err != nil {
		t.Fatal(err)
	}
	resumed, err := restarted.Call(resumer, "project_context", map[string]any{"workspace_id": registered.ID, "plan_name": "resumable-owner", "plan_execution": true, "include_git": false, "include_skills": false, "include_memory": false})
	if err != nil || resumed.IsError {
		t.Fatalf("resume interrupted canonical plan: %v %#v", err, resumed)
	}
	summary := resumed.StructuredContent.(tools.ProjectContextResult).Summary
	if summary.PlanExecution == nil || summary.PlanExecution.CompletedPhases != 0 || summary.PlanExecution.Phase.ID != "1A" ||
		summary.PlanResume == nil || summary.PlanResume.ContentID != checkpoint.ContentID || !summary.PlanResume.SourceHeadChanged {
		t.Fatalf("interrupted task was incorrectly completed or reset: %#v", summary)
	}
	read, err := restarted.Call(resumer, "project_context", map[string]any{"workspace_id": registered.ID, "plan_name": "resumable-owner", "include_git": false, "include_skills": false, "include_memory": false})
	if err != nil || read.IsError {
		t.Fatal(err)
	}
	view := read.StructuredContent.(tools.ProjectContextResult).Summary.Plans.Selected
	if view == nil || view.ContentID != checkpoint.ContentID || view.CompletedPhaseCount != 0 || view.NextAction == nil || view.NextAction.TaskID != "1A.2" {
		t.Fatalf("canonical checkpoint discarded: %#v", view)
	}
	if _, statErr := os.Stat(handoffFile); !os.IsNotExist(statErr) {
		t.Fatalf("consumed durable handoff was not cleared: %v", statErr)
	}
}

func TestCooperativeInterruptionDirtySourceAndNonResponsiveOwnerFailClosed(t *testing.T) {
	runtime, workspaceID, root := newPlanAuthoringRuntime(t)
	if err := os.WriteFile(filepath.Join(root, ".gitignore"), []byte(".cm/\n"), 0600); err != nil {
		t.Fatal(err)
	}
	commitPreemptionFixture(t, root, "Clean baseline")
	tree := v2ToolTree()
	tree.Phases[0].Tasks = append(tree.Phases[0].Tasks, plandoc.TreeTask{ID: "1A.2", Title: "More task work", Status: plandoc.TaskPending})
	first, err := runtime.Call(context.Background(), tools.CreatePlanToolName, v2ToolArgs(t, workspaceID, "create", "dirty-incident-owner", "", tree))
	if err != nil || first.IsError {
		t.Fatal(err)
	}
	session := tools.WithMCPSessionID(context.Background(), "nonresponsive-owner")
	bindCheckpointSession(t, runtime, session, workspaceID, "dirty-incident-owner")
	urgent := v2ToolTree()
	urgent.Scheduling.Priority = plandoc.PriorityP0
	_, err = runtime.Call(context.Background(), tools.CreatePlanToolName, v2ToolArgs(t, workspaceID, "create", "urgent-safe", "", urgent))
	if err != nil {
		t.Fatal(err)
	}
	runtime.PlanInterruptAuthorization = func(context.Context, string, string, string) (string, error) { return "trusted", nil }
	runtime.PlanInterruptSafetyProbe = func(context.Context, string, string) (bool, error) { return true, nil }
	request, err := runtime.Call(tools.WithMCPSessionID(context.Background(), "operator"), tools.RequestPlanInterruptToolName, map[string]any{
		"workspace_id": workspaceID, "rationale": "Operator approved explicit cooperative recovery", "deadline": interruptionDeadline(),
	})
	if err != nil || request.IsError {
		t.Fatalf("operator request %v %#v", err, request)
	}
	id := request.StructuredContent.(tools.PlanInterruptReceipt).ID
	_, err = runtime.Call(session, tools.UpdatePlanTasksToolName, taskCheckpointArgs(workspaceID, "dirty-incident-owner", "1A", first.StructuredContent.(application.PlanAuthoringResult).ContentID, "1A.1", "completed"))
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(root, "user-source.txt")
	if err := os.WriteFile(path, []byte("must preserve"), 0600); err != nil {
		t.Fatal(err)
	}
	ack, err := runtime.Call(session, tools.AcknowledgePlanInterruptToolName, map[string]any{"workspace_id": workspaceID, "request_id": id})
	assertToolErrorContains(t, ack, err, "uncommitted or untracked")
	if data, err := os.ReadFile(path); err != nil || string(data) != "must preserve" {
		t.Fatalf("source clobbered: %v %q", err, data)
	}
	timeBound, err := runtime.Call(tools.WithMCPSessionID(context.Background(), "another"), "project_context", map[string]any{"workspace_id": workspaceID, "plan_name": "urgent-safe", "plan_execution": true, "include_git": false, "include_memory": false, "include_skills": false})
	assertToolErrorContains(t, timeBound, err, "admission")
	if runtime.PlanExecutions.InterruptIsSealed(workspaceID, plandoc.MainWorktreeID) {
		t.Fatal("failed ack sealed phase")
	}
	if err := os.Remove(path); err != nil {
		t.Fatal(err)
	}
	// No forced release when the owner doesn't acknowledge.
	if binds := runtime.PlanExecutions.WorktreeBindings(workspaceID, plandoc.MainWorktreeID); len(binds) != 1 || binds[0].Closed {
		t.Fatalf("non-responsive agent was assumed dead: %#v", binds)
	}
	if _, err := os.Stat(filepath.Join(root, ".cm")); err != nil {
		t.Fatal(err)
	}
	if status, err := runtime.Call(session, tools.InspectPlanInterruptToolName, map[string]any{"workspace_id": workspaceID}); err != nil || status.IsError {
		t.Fatalf("manual operator inspection lost: %v %#v", err, status)
	}
	cancelled, cancelErr := runtime.Call(tools.WithMCPSessionID(context.Background(), "operator"), tools.CancelPlanInterruptToolName, map[string]any{
		"workspace_id": workspaceID, "request_id": id, "rationale": "Owner has not acknowledged and host cancels pending request",
	})
	if cancelErr != nil || cancelled.IsError {
		t.Fatalf("operator could not cancel unacknowledged request: %v %#v", cancelErr, cancelled)
	}
	if cancelled.StructuredContent.(tools.PlanInterruptReceipt).State != "cancelled" {
		t.Fatal("cancel did not retain audited terminal state")
	}
	if binds := runtime.PlanExecutions.WorktreeBindings(workspaceID, plandoc.MainWorktreeID); len(binds) != 1 || binds[0].Closed {
		t.Fatalf("operator cancel incorrectly released owner lease: %#v", binds)
	}
	lateAck, lateErr := runtime.Call(session, tools.AcknowledgePlanInterruptToolName, map[string]any{"workspace_id": workspaceID, "request_id": id})
	assertToolErrorContains(t, lateAck, lateErr, "already acknowledged")
}
