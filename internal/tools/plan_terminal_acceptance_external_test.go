package tools_test

import (
	"context"
	"testing"

	"go.mewis.me/codemcp/internal/application"
	plandoc "go.mewis.me/codemcp/internal/plan"
	"go.mewis.me/codemcp/internal/tools"
)

func TestFinalAcceptanceBindsOnlyAfterAllPhasesAndArchivesAfterGateCompletion(t *testing.T) {
	runtime, workspaceID, _ := newPlanAuthoringRuntime(t)
	tree := v2ToolTree()
	tree.Acceptance = append(tree.Acceptance, plandoc.TreeAcceptance{
		ID: "A2", Title: "Independent release approval", Status: plandoc.TaskPending,
	})
	const name = "terminal-gate-completion"
	createdResult, err := runtime.Call(context.Background(), tools.CreatePlanToolName,
		v2ToolArgs(t, workspaceID, "create", name, "", tree))
	if err != nil || createdResult.IsError {
		t.Fatalf("create plan: %v %#v", err, createdResult)
	}
	created := createdResult.StructuredContent.(application.PlanAuthoringResult)
	first := planCompletionContext("terminal-first-phase", "terminal-first")
	bindCheckpointSession(t, runtime, first, workspaceID, name)
	tree.Phases[0].Tasks[0].Status = plandoc.TaskCompleted
	result, err := runtime.Call(first, tools.CreatePlanToolName,
		v2ToolArgs(t, workspaceID, "update", name, created.ContentID, tree))
	if err != nil || result.IsError {
		t.Fatalf("complete first phase: %v %#v", err, result)
	}
	firstClosed := result.StructuredContent.(application.PlanAuthoringResult)
	completed, err := runtime.Call(first, tools.AgentCompleteToolName,
		map[string]any{"workspace_id": workspaceID, "status": "completed", "title": "First phase closed"})
	if err != nil || completed.IsError {
		t.Fatalf("release first phase: %v %#v", err, completed)
	}

	second := planCompletionContext("terminal-second-phase", "terminal-second")
	bindCheckpointSession(t, runtime, second, workspaceID, name)
	tree.Phases[1].Tasks[0].Status = plandoc.TaskCompleted
	result, err = runtime.Call(second, tools.CreatePlanToolName,
		v2ToolArgs(t, workspaceID, "update", name, firstClosed.ContentID, tree))
	if err != nil || result.IsError {
		t.Fatalf("complete final phase: %v %#v", err, result)
	}
	secondClosed := result.StructuredContent.(application.PlanAuthoringResult)
	if secondClosed.NextPhase != nil || secondClosed.NextAction == nil ||
		secondClosed.NextAction.Kind != plandoc.V2ActionTerminalAcceptance ||
		secondClosed.CompletedPhaseCount != secondClosed.PhaseCount ||
		secondClosed.Status != plandoc.StatusInProgress {
		t.Fatalf("final acceptance was not preserved: %#v", secondClosed)
	}
	completed, err = runtime.Call(second, tools.AgentCompleteToolName,
		map[string]any{"workspace_id": workspaceID, "status": "completed", "title": "Final phase closed"})
	if err != nil || completed.IsError {
		t.Fatalf("release final phase: %v %#v", err, completed)
	}

	third := planCompletionContext("terminal-final-gates", "terminal-gates")
	bound, err := runtime.Call(third, "project_context", map[string]any{
		"workspace_id": workspaceID, "plan_name": name, "plan_execution": true,
		"include_git": false, "include_memory": false, "include_skills": false,
	})
	if err != nil || bound.IsError {
		t.Fatalf("final gate cannot bind: %v %#v", err, bound)
	}
	binding := bound.StructuredContent.(tools.ProjectContextResult).Summary.PlanExecution
	if binding == nil || !binding.TerminalAcceptance ||
		binding.CompletedPhases != len(tree.Phases) ||
		binding.Phase.ID != plandoc.TerminalAcceptanceBindingID {
		t.Fatalf("final acceptance binding incorrect: %#v", binding)
	}
	premature, err := runtime.Call(third, tools.AgentCompleteToolName,
		map[string]any{"workspace_id": workspaceID, "status": "completed", "title": "Premature final acceptance"})
	assertToolErrorContains(t, premature, err, "not persisted as completed")
	checkpointDenied, err := runtime.Call(third, tools.UpdatePlanTasksToolName,
		taskCheckpointArgs(workspaceID, name, tree.Phases[1].ID, secondClosed.ContentID, tree.Phases[1].Tasks[0].ID, "completed"))
	assertToolErrorContains(t, checkpointDenied, err, "final acceptance")

	regressed := tree
	regressed.Phases = append([]plandoc.TreePhase(nil), tree.Phases...)
	regressed.Phases[1].Tasks = append([]plandoc.TreeTask(nil), tree.Phases[1].Tasks...)
	regressed.Phases[1].Tasks[0].Status = plandoc.TaskPending
	denied, err := runtime.Call(third, tools.CreatePlanToolName,
		v2ToolArgs(t, workspaceID, "update", name, secondClosed.ContentID, regressed))
	if err == nil && !denied.IsError {
		t.Fatal("final acceptance binding permitted regression of completed work")
	}

	tree.Acceptance[0].Status = plandoc.TaskCompleted
	result, err = runtime.Call(third, tools.CreatePlanToolName,
		v2ToolArgs(t, workspaceID, "update", name, secondClosed.ContentID, tree))
	if err != nil || result.IsError {
		t.Fatalf("partial final acceptance checkpoint: %v %#v", err, result)
	}
	partial := result.StructuredContent.(application.PlanAuthoringResult)
	if partial.Archived || partial.Status != plandoc.StatusInProgress ||
		partial.NextAction == nil || partial.NextAction.AcceptanceID != "A2" {
		t.Fatalf("partial final gate incorrectly archived the plan: %#v", partial)
	}
	premature, err = runtime.Call(third, tools.AgentCompleteToolName,
		map[string]any{"workspace_id": workspaceID, "status": "completed", "title": "Partially approved final acceptance"})
	assertToolErrorContains(t, premature, err, "not persisted as completed")

	tree.Acceptance[1].Status = plandoc.TaskCompleted
	result, err = runtime.Call(third, tools.CreatePlanToolName,
		v2ToolArgs(t, workspaceID, "update", name, partial.ContentID, tree))
	if err != nil || result.IsError {
		t.Fatalf("complete final acceptance: %v %#v", err, result)
	}
	archived := result.StructuredContent.(application.PlanAuthoringResult)
	if !archived.Archived || archived.Status != plandoc.StatusCompleted {
		t.Fatalf("final acceptance did not archive completed plan: %#v", archived)
	}
	completed, err = runtime.Call(third, tools.AgentCompleteToolName,
		map[string]any{"workspace_id": workspaceID, "status": "completed", "title": "Final acceptance verified"})
	if err != nil || completed.IsError {
		t.Fatalf("verified final acceptance could not complete: %v %#v", err, completed)
	}
}
