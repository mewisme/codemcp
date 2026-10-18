package tools_test

import (
	"context"
	"testing"

	"go.mewis.me/codemcp/internal/application"
	plandoc "go.mewis.me/codemcp/internal/plan"
	"go.mewis.me/codemcp/internal/tools"
)

func TestV2PhaseAcceptanceKeepsExecutionBindingUntilGateIsValidated(t *testing.T) {
	runtime, workspaceID, _ := newPlanAuthoringRuntime(t)
	tree := v2ToolTree()
	tree.Phases[0].Acceptance = []plandoc.TreeAcceptance{
		{ID: "A1", Title: "Owner proof accepted", Status: plandoc.TaskPending},
	}
	args := v2ToolArgs(t, workspaceID, "create", "validated-transport", "", tree)
	createdResult, err := runtime.Call(context.Background(), tools.CreatePlanToolName, args)
	if err != nil || createdResult.IsError {
		t.Fatalf("create V2 plan: %v %#v", err, createdResult)
	}
	created := createdResult.StructuredContent.(application.PlanAuthoringResult)
	ctx := planCompletionContext("phase-gate-owner-session", "phase-gate")
	bindCheckpointSession(t, runtime, ctx, workspaceID, "validated-transport")

	tree.Phases[0].Tasks[0].Status = plandoc.TaskCompleted
	args = v2ToolArgs(t, workspaceID, "update", "validated-transport", created.ContentID, tree)
	pendingGateResult, err := runtime.Call(ctx, tools.CreatePlanToolName, args)
	if err != nil || pendingGateResult.IsError {
		t.Fatalf("completing tasks before gate: %v %#v", err, pendingGateResult)
	}
	pendingGate := pendingGateResult.StructuredContent.(application.PlanAuthoringResult)
	if pendingGate.CompletedPhaseCount != 0 || pendingGate.NextPhase == nil || pendingGate.NextPhase.ID != "1A" ||
		pendingGate.NextAction == nil || pendingGate.NextAction.Kind != plandoc.V2ActionPhaseAcceptance ||
		pendingGate.NextAction.AcceptanceID != "A1" {
		t.Fatalf("pending phase gate allowed premature completion: %#v", pendingGate)
	}
	premature, err := runtime.Call(ctx, tools.AgentCompleteToolName, map[string]any{
		"workspace_id": workspaceID, "status": "completed", "title": "Task validation performed",
	})
	assertToolErrorContains(t, premature, err, "not persisted as completed")
	previewArgs := v2ToolArgs(t, workspaceID, "update", "validated-transport", pendingGate.ContentID, tree)
	previewArgs["dry_run"] = true
	preview, err := runtime.Call(ctx, tools.CreatePlanToolName, previewArgs)
	if err != nil || preview.IsError {
		t.Fatalf("phase gate pending should keep execution binding open: %v %#v", err, preview)
	}

	inspection, err := runtime.Call(ctx, "project_context", map[string]any{
		"workspace_id": workspaceID, "plan_name": "validated-transport",
		"include_git": false, "include_memory": false, "include_skills": false,
	})
	if err != nil || inspection.IsError {
		t.Fatalf("project context with phase gate: %v %#v", err, inspection)
	}
	next := inspection.StructuredContent.(tools.ProjectContextResult).Summary.Plans.Selected
	if next == nil || next.NextAction == nil || next.NextAction.Kind != plandoc.V2ActionPhaseAcceptance ||
		next.NextAction.PhaseID != "1A" || next.NextAction.AcceptanceID != "A1" {
		t.Fatalf("phase gate not exposed in plan summary: %#v", next)
	}

	tree.Phases[0].Acceptance[0].Status = plandoc.TaskCompleted
	args = v2ToolArgs(t, workspaceID, "update", "validated-transport", pendingGate.ContentID, tree)
	closedResult, err := runtime.Call(ctx, tools.CreatePlanToolName, args)
	if err != nil || closedResult.IsError {
		t.Fatalf("bound gate completion: %v %#v", err, closedResult)
	}
	closed := closedResult.StructuredContent.(application.PlanAuthoringResult)
	if closed.CompletedPhaseCount != 1 || closed.NextAction == nil || closed.NextAction.PhaseID != "21" {
		t.Fatalf("gate-completed phase not advanced: %#v", closed)
	}
	repeated, err := runtime.Call(ctx, tools.CreatePlanToolName, v2ToolArgs(t, workspaceID, "update", "validated-transport", closed.ContentID, tree))
	assertToolErrorContains(t, repeated, err, "already closed")

	completed, completionErr := runtime.Call(ctx, tools.AgentCompleteToolName, map[string]any{
		"workspace_id": workspaceID, "status": "completed", "title": "Persisted phase acceptance verified",
	})
	if completionErr != nil || completed.IsError {
		t.Fatalf("terminal handoff required before new session: %v %#v", completionErr, completed)
	}
	terminalSession := tools.WithMCPSessionID(context.Background(), "phase-gate-next-session")
	bindCheckpointSession(t, runtime, terminalSession, workspaceID, "validated-transport")
	tree.Phases[1].Tasks[0].Status = plandoc.TaskCompleted
	finalPhaseResult, err := runtime.Call(terminalSession, tools.CreatePlanToolName,
		v2ToolArgs(t, workspaceID, "update", "validated-transport", closed.ContentID, tree))
	if err != nil || finalPhaseResult.IsError {
		t.Fatalf("advance next phase: %v %#v", err, finalPhaseResult)
	}
	finalPhase := finalPhaseResult.StructuredContent.(application.PlanAuthoringResult)
	if finalPhase.CompletedPhaseCount != finalPhase.PhaseCount || finalPhase.Status != plandoc.StatusInProgress ||
		finalPhase.Archived || finalPhase.NextAction == nil ||
		finalPhase.NextAction.Kind != plandoc.V2ActionTerminalAcceptance {
		t.Fatalf("terminal acceptance bypassed: %#v", finalPhase)
	}
	inspection, err = runtime.Call(context.Background(), "project_context", map[string]any{
		"workspace_id": workspaceID, "plan_name": "validated-transport", "include_git": false,
		"include_memory": false, "include_skills": false,
	})
	if err != nil || inspection.IsError {
		t.Fatalf("100%% phase plan not queryable as active: %v %#v", err, inspection)
	}
	selected := inspection.StructuredContent.(tools.ProjectContextResult).Summary.Plans.Selected
	if selected == nil || selected.NextPhase != nil || selected.NextAction == nil ||
		selected.NextAction.Kind != plandoc.V2ActionTerminalAcceptance || selected.Archived {
		t.Fatalf("terminal acceptance not exposed as next action: %#v", selected)
	}
}
