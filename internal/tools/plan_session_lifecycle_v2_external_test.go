package tools_test

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"testing"

	"go.mewis.me/codemcp/internal/application"
	plandoc "go.mewis.me/codemcp/internal/plan"
	"go.mewis.me/codemcp/internal/tools"
	workspacestate "go.mewis.me/codemcp/internal/workspace/state"
)

func TestV2CompletedAgentRequiresVerifiedCanonicalPhaseAndCurrentRevision(t *testing.T) {
	runtime, workspaceID, root := newPlanAuthoringRuntime(t)
	tree := v2ToolTree()
	createdResult, err := runtime.Call(context.Background(), tools.CreatePlanToolName,
		v2ToolArgs(t, workspaceID, "create", "authenticated-work", "", tree))
	if err != nil || createdResult.IsError {
		t.Fatalf("create canonical plan: %v %#v", err, createdResult)
	}
	created := createdResult.StructuredContent.(application.PlanAuthoringResult)
	ctx := planCompletionContext("verified-v2-session", "verified-v2")
	bindCheckpointSession(t, runtime, ctx, workspaceID, "authenticated-work")
	premature, err := runtime.Call(ctx, tools.AgentCompleteToolName, map[string]any{
		"workspace_id": workspaceID, "status": "completed", "title": "Cannot complete yet",
	})
	assertToolErrorContains(t, premature, err, "not persisted as completed")
	tree.Phases[0].Tasks[0].Status = plandoc.TaskCompleted
	closedResult, err := runtime.Call(ctx, tools.CreatePlanToolName,
		v2ToolArgs(t, workspaceID, "update", "authenticated-work", created.ContentID, tree))
	if err != nil || closedResult.IsError {
		t.Fatalf("persist V2 phase closure: %v %#v", err, closedResult)
	}
	closed := closedResult.StructuredContent.(application.PlanAuthoringResult)
	path := filepath.Join(workspacestate.New(root).PlansRoot(), "authenticated-work.md")
	persisted, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, append(append([]byte(nil), persisted...), []byte("\nAn unexpected change to the transport contract.\n")...), 0o600); err != nil {
		t.Fatal(err)
	}
	tampered, err := runtime.Call(ctx, tools.AgentCompleteToolName, map[string]any{
		"workspace_id": workspaceID, "status": "completed", "title": "Stale closure not accepted",
	})
	assertToolErrorContains(t, tampered, err, "verification")
	if err := os.WriteFile(path, persisted, 0o600); err != nil {
		t.Fatal(err)
	}
	success, err := runtime.Call(ctx, tools.AgentCompleteToolName, map[string]any{
		"workspace_id": workspaceID, "status": "completed", "title": "Verified persisted task phase",
	})
	if err != nil || success.IsError {
		t.Fatalf("V2 durable phase should allow completed: %v %#v", err, success)
	}
	if _, ok := runtime.PlanExecutions.LookupWorktree("verified-v2-session", workspaceID, plandoc.MainWorktreeID); ok {
		t.Fatal("completed phase binding was not released")
	}
	if closed.CompletedPhaseCount != 1 {
		t.Fatalf("unexpected closure: %#v", closed)
	}
}

func TestV2SameSessionReadmissionRequiresSchedulerAndContinuousPolicy(t *testing.T) {
	for _, mode := range []plandoc.ExecutionMode{plandoc.ExecutionUntilTimeout, plandoc.ExecutionPhaseByPhase} {
		t.Run(string(mode), func(t *testing.T) {
			runtime, workspaceID, _ := newPlanAuthoringRuntime(t)
			tree := v2ToolTree()
			tree.Execution.Mode = mode
			createdResult, err := runtime.Call(context.Background(), tools.CreatePlanToolName,
				v2ToolArgs(t, workspaceID, "create", "continuous-work", "", tree))
			if err != nil || createdResult.IsError {
				t.Fatalf("create: %v %#v", err, createdResult)
			}
			created := createdResult.StructuredContent.(application.PlanAuthoringResult)
			ctx := tools.WithMCPSessionID(context.Background(), "continuous-owner")
			bindCheckpointSession(t, runtime, ctx, workspaceID, "continuous-work")
			tree.Phases[0].Tasks[0].Status = plandoc.TaskCompleted
			closedResult, err := runtime.Call(ctx, tools.CreatePlanToolName,
				v2ToolArgs(t, workspaceID, "update", "continuous-work", created.ContentID, tree))
			if err != nil || closedResult.IsError {
				t.Fatalf("phase closure: %v %#v", err, closedResult)
			}
			closed := closedResult.StructuredContent.(application.PlanAuthoringResult)
			rebindArgs := map[string]any{
				"workspace_id": workspaceID, "plan_name": "continuous-work", "plan_execution": true, "continue_next_phase": true,
				"include_git": false, "include_memory": false, "include_skills": false,
			}
			runtime.PlanReadmission = func(plandoc.ExecutionBinding, plandoc.ExecutionBinding) error {
				return errors.New("scheduler admission pending")
			}
			rejected, err := runtime.Call(ctx, "project_context", rebindArgs)
			if mode == plandoc.ExecutionPhaseByPhase {
				assertToolErrorContains(t, rejected, err, "until_timeout")
			} else {
				assertToolErrorContains(t, rejected, err, "admission")
			}
			admissionCalls := 0
			runtime.PlanReadmission = func(previous, next plandoc.ExecutionBinding) error {
				admissionCalls++
				if previous.BaselineContentID != closed.ContentID || !previous.Closed ||
					previous.SchemaVersion != plandoc.V2SchemaVersion || next.CompletedPhases != 1 ||
					previous.Phase.ID != "1A" || next.Phase.ID != "21" {
					t.Fatalf("invalid readmission projections: %#v %#v", previous, next)
				}
				return nil
			}
			nextResult, err := runtime.Call(ctx, "project_context", rebindArgs)
			if mode == plandoc.ExecutionPhaseByPhase {
				assertToolErrorContains(t, nextResult, err, "until_timeout")
				if admissionCalls != 0 {
					t.Fatal("scheduler invoked for default one-phase mode")
				}
				return
			}
			if err != nil || nextResult.IsError {
				t.Fatalf("explicit admitted V2 phase failed: %v %#v", err, nextResult)
			}
			if admissionCalls != 1 {
				t.Fatalf("admissions = %d", admissionCalls)
			}
			value := nextResult.StructuredContent.(tools.ProjectContextResult)
			if value.Summary.PlanExecution == nil || value.Summary.PlanExecution.Phase.ID != "21" {
				t.Fatalf("next bound phase = %#v", value.Summary.PlanExecution)
			}

			tree.Phases[1].Tasks[0].Status = plandoc.TaskCompleted
			finalResult, err := runtime.Call(ctx, tools.CreatePlanToolName,
				v2ToolArgs(t, workspaceID, "update", "continuous-work", closed.ContentID, tree))
			if err != nil || finalResult.IsError {
				t.Fatalf("next admitted phase could not close: %v %#v", err, finalResult)
			}
			finished := finalResult.StructuredContent.(application.PlanAuthoringResult)
			if finished.CompletedPhaseCount != 2 || finished.Status != plandoc.StatusInProgress ||
				finished.NextAction == nil || finished.NextAction.Kind != plandoc.V2ActionTerminalAcceptance {
				t.Fatalf("terminal gate incorrectly forged: %#v", finished)
			}
		})
	}
}

func TestV2ReadmissionRejectedWhenSchedulerDeclines(t *testing.T) {
	runtime, workspaceID, _ := newPlanAuthoringRuntime(t)
	tree := v2ToolTree()
	tree.Execution.Mode = plandoc.ExecutionUntilTimeout
	createdResult, err := runtime.Call(context.Background(), tools.CreatePlanToolName,
		v2ToolArgs(t, workspaceID, "create", "priority-handoff", "", tree))
	if err != nil || createdResult.IsError {
		t.Fatal(err)
	}
	created := createdResult.StructuredContent.(application.PlanAuthoringResult)
	ctx := tools.WithMCPSessionID(context.Background(), "preempted-owner")
	bindCheckpointSession(t, runtime, ctx, workspaceID, "priority-handoff")
	tree.Phases[0].Tasks[0].Status = plandoc.TaskCompleted
	closed, err := runtime.Call(ctx, tools.CreatePlanToolName,
		v2ToolArgs(t, workspaceID, "update", "priority-handoff", created.ContentID, tree))
	if err != nil || closed.IsError {
		t.Fatalf("close: %v %#v", err, closed)
	}
	runtime.PlanReadmission = func(plandoc.ExecutionBinding, plandoc.ExecutionBinding) error {
		return errors.New("scheduler selected another ready plan")
	}
	denied, err := runtime.Call(ctx, "project_context", map[string]any{
		"workspace_id": workspaceID, "plan_name": "priority-handoff", "plan_execution": true, "continue_next_phase": true,
		"include_git": false, "include_memory": false, "include_skills": false,
	})
	assertToolErrorContains(t, denied, err, "scheduler admission declined")
}

func TestV2TaskCheckpointClosureAllowsVerifiedAgentCompletion(t *testing.T) {
	runtime, workspaceID, _ := newPlanAuthoringRuntime(t)
	created := createCheckpointFixture(t, runtime, workspaceID, "checked-progress")
	ctx := planCompletionContext("checkpoint-terminal-session", "checkpoint-terminal")
	bindCheckpointSession(t, runtime, ctx, workspaceID, "checked-progress")
	first := taskCheckpointArgs(workspaceID, "checked-progress", "1A", created.ContentID, "1A.1", "completed")
	oneResult, err := runtime.Call(ctx, tools.UpdatePlanTasksToolName, first)
	if err != nil || oneResult.IsError {
		t.Fatalf("checkpoint first task: %v %#v", err, oneResult)
	}
	one := oneResult.StructuredContent.(application.PlanTaskCheckpointResult)
	premature, err := runtime.Call(ctx, tools.AgentCompleteToolName, map[string]any{
		"workspace_id": workspaceID, "status": "completed", "title": "Not completed yet",
	})
	assertToolErrorContains(t, premature, err, "not persisted as completed")
	final := taskCheckpointArgs(workspaceID, "checked-progress", "1A", one.ContentID, "1A.2", "completed")
	finalResult, err := runtime.Call(ctx, tools.UpdatePlanTasksToolName, final)
	if err != nil || finalResult.IsError {
		t.Fatalf("complete bound phase by checkpoint: %v %#v", err, finalResult)
	}
	closed := finalResult.StructuredContent.(application.PlanTaskCheckpointResult)
	if closed.CompletedPhaseCount != 1 || closed.NextPhaseID != "21" {
		t.Fatalf("checkpoint failed to close only bound phase: %#v", closed)
	}
	complete, err := runtime.Call(ctx, tools.AgentCompleteToolName, map[string]any{
		"workspace_id": workspaceID, "status": "completed", "title": "Verified checkpoint completion",
	})
	if err != nil || complete.IsError {
		t.Fatalf("agent completion denied after persisted checkpoint: %v %#v", err, complete)
	}
}

func TestV2InterruptedCompletionPreservesTaskCheckpointForNextSession(t *testing.T) {
	for _, outcome := range []string{"partial", "blocked", "cancelled"} {
		t.Run(outcome, func(t *testing.T) {
			runtime, workspaceID, _ := newPlanAuthoringRuntime(t)
			created := createCheckpointFixture(t, runtime, workspaceID, "interrupted-work")
			ctx := planCompletionContext("interrupt-owner-"+outcome, "interrupt-"+outcome)
			bindCheckpointSession(t, runtime, ctx, workspaceID, "interrupted-work")
			first := taskCheckpointArgs(workspaceID, "interrupted-work", "1A", created.ContentID, "1A.1", "completed")
			savedResult, err := runtime.Call(ctx, tools.UpdatePlanTasksToolName, first)
			if err != nil || savedResult.IsError {
				t.Fatalf("checkpoint before interruption: %v %#v", err, savedResult)
			}
			saved := savedResult.StructuredContent.(application.PlanTaskCheckpointResult)
			completion, err := runtime.Call(ctx, tools.AgentCompleteToolName, map[string]any{
				"workspace_id": workspaceID, "status": outcome, "title": "Interrupted verified work",
			})
			if err != nil || completion.IsError {
				t.Fatalf("interrupt lifecycle state: %v %#v", err, completion)
			}
			newSession := tools.WithMCPSessionID(context.Background(), "resuming-"+outcome)
			result, err := runtime.Call(newSession, "project_context", map[string]any{
				"workspace_id": workspaceID, "plan_name": "interrupted-work",
				"plan_execution": true, "include_git": false, "include_memory": false, "include_skills": false,
			})
			if err != nil || result.IsError {
				t.Fatalf("rebind after interrupted status: %v %#v", err, result)
			}
			selected := result.StructuredContent.(tools.ProjectContextResult)
			if selected.Summary.PlanExecution == nil ||
				selected.Summary.PlanExecution.BaselineContentID != saved.ContentID ||
				selected.Summary.Plans.Selected.NextAction == nil ||
				selected.Summary.Plans.Selected.NextAction.TaskID != "1A.2" {
				t.Fatalf("resumed wrong canonical task: %#v", selected.Summary)
			}
		})
	}
}

func TestV2TerminalArchivedPhaseCanFinishAgentLifecycle(t *testing.T) {
	runtime, workspaceID, _ := newPlanAuthoringRuntime(t)
	tree := v2ToolTree()
	tree.Phases = tree.Phases[:1]
	createdResult, err := runtime.Call(context.Background(), tools.CreatePlanToolName,
		v2ToolArgs(t, workspaceID, "create", "accepted-terminal", "", tree))
	if err != nil || createdResult.IsError {
		t.Fatalf("create terminal fixture: %v %#v", err, createdResult)
	}
	created := createdResult.StructuredContent.(application.PlanAuthoringResult)
	ctx := planCompletionContext("terminal-archived-session", "terminal-archived")
	bindCheckpointSession(t, runtime, ctx, workspaceID, "accepted-terminal")
	tree.Phases[0].Tasks[0].Status = plandoc.TaskCompleted
	tree.Acceptance[0].Status = plandoc.TaskCompleted
	archiveResult, err := runtime.Call(ctx, tools.CreatePlanToolName,
		v2ToolArgs(t, workspaceID, "update", "accepted-terminal", created.ContentID, tree))
	if err != nil || archiveResult.IsError {
		t.Fatalf("archive accepted terminal plan: %v %#v", err, archiveResult)
	}
	archived := archiveResult.StructuredContent.(application.PlanAuthoringResult)
	if !archived.Archived || archived.Status != plandoc.StatusCompleted {
		t.Fatalf("terminal requirements not archived: %#v", archived)
	}
	complete, err := runtime.Call(ctx, tools.AgentCompleteToolName, map[string]any{
		"workspace_id": workspaceID, "status": "completed", "title": "Verified terminal archive",
	})
	if err != nil || complete.IsError {
		t.Fatalf("completed agent must verify done archive: %v %#v", err, complete)
	}
}

func TestV2AgentCompletionUsesCurrentBoundPhaseNotNextCanonicalAction(t *testing.T) {
	for _, tc := range []struct {
		name    string
		refresh bool
		readmit bool
	}{
		{name: "closed_phase_before_readmission"},
		{name: "execution_refresh_keeps_closed_phase", refresh: true},
		{name: "pending_phase_after_readmission", readmit: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			runtime, workspaceID, _ := newPlanAuthoringRuntime(t)
			tree := v2ToolTree()
			tree.Execution.Mode = plandoc.ExecutionUntilTimeout
			tree.Phases[0].ID = "2A"
			tree.Phases[0].Title = "Verified handoff"
			tree.Phases[0].Tasks[0].ID = "2A.1"
			tree.Phases[0].Acceptance = []plandoc.TreeAcceptance{{ID: "A2", Title: "Handoff accepted", Status: plandoc.TaskPending}}
			tree.Phases[1].ID = "3B"
			tree.Phases[1].Title = "Pending continuation"
			tree.Phases[1].Tasks[0].ID = "3B.1"
			createdResult, err := runtime.Call(context.Background(), tools.CreatePlanToolName,
				v2ToolArgs(t, workspaceID, "create", "bound-phase-continuation", "", tree))
			if err != nil || createdResult.IsError {
				t.Fatalf("create: %v %#v", err, createdResult)
			}
			created := createdResult.StructuredContent.(application.PlanAuthoringResult)
			ctx := planCompletionContext("phase-boundary-"+tc.name, "phase-boundary-"+tc.name)
			bindCheckpointSession(t, runtime, ctx, workspaceID, "bound-phase-continuation")
			tree.Phases[0].Tasks[0].Status = plandoc.TaskCompleted
			tree.Phases[0].Acceptance[0].Status = plandoc.TaskCompleted
			closedResult, err := runtime.Call(ctx, tools.CreatePlanToolName,
				v2ToolArgs(t, workspaceID, "update", "bound-phase-continuation", created.ContentID, tree))
			if err != nil || closedResult.IsError {
				t.Fatalf("persist phase closure: %v %#v", err, closedResult)
			}
			closed := closedResult.StructuredContent.(application.PlanAuthoringResult)
			if closed.CompletedPhaseCount != 1 || closed.NextAction == nil || closed.NextAction.PhaseID != "3B" {
				t.Fatalf("expected pending next phase after gate closure: %#v", closed)
			}
			previous, ok := runtime.PlanExecutions.LookupWorktree(tools.RuntimeStateKey(ctx), workspaceID, plandoc.MainWorktreeID)
			if !ok || !previous.Closed || previous.Phase.ID != "2A" || previous.BaselineContentID != closed.ContentID {
				t.Fatalf("previous binding should remain durably closed: %#v %v", previous, ok)
			}
			contextArgs := map[string]any{
				"workspace_id": workspaceID, "plan_name": "bound-phase-continuation",
				"include_git": false, "include_memory": false, "include_skills": false,
			}
			admissions := 0
			if tc.refresh {
				runtime.PlanReadmission = func(plandoc.ExecutionBinding, plandoc.ExecutionBinding) error {
					admissions++
					return errors.New("context refresh must not reach scheduler")
				}
			}
			if tc.readmit {
				runtime.PlanReadmission = func(previous, next plandoc.ExecutionBinding) error {
					admissions++
					if !previous.Closed || previous.Phase.ID != "2A" || next.Phase.ID != "3B" {
						t.Fatalf("unexpected scheduler readmission: %#v %#v", previous, next)
					}
					return nil
				}
				contextArgs["continue_next_phase"] = true
			}
			contextArgs["plan_execution"] = tc.refresh || tc.readmit
			contextResult, err := runtime.Call(ctx, "project_context", contextArgs)
			if err != nil || contextResult.IsError {
				t.Fatalf("load phase context: %v %#v", err, contextResult)
			}
			current, ok := runtime.PlanExecutions.LookupWorktree(tools.RuntimeStateKey(ctx), workspaceID, plandoc.MainWorktreeID)
			if !ok {
				t.Fatal("phase binding disappeared")
			}
			if tc.readmit {
				if admissions != 1 {
					t.Fatalf("scheduler readmission calls = %d", admissions)
				}
				if current.Closed || current.Phase.ID != "3B" {
					t.Fatalf("scheduler must bind the pending next phase: %#v", current)
				}
			} else {
				if current != previous || admissions != 0 {
					t.Fatalf("context refresh changed closed binding or invoked scheduler: %#v, admissions=%d", current, admissions)
				}
				if tc.refresh {
					summary := contextResult.StructuredContent.(tools.ProjectContextResult).Summary
					if summary.PlanExecution == nil || *summary.PlanExecution != previous || summary.PhaseClosureReceipt != "" {
						t.Fatalf("execution refresh must return closed phase without receipt: %#v", summary)
					}
				}
			}
			completed, err := runtime.Call(ctx, tools.AgentCompleteToolName, map[string]any{
				"workspace_id": workspaceID, "status": "completed", "title": "Verified bound work",
			})
			if !tc.readmit {
				if err != nil || completed.IsError {
					t.Fatalf("closed bound phase should complete despite pending next action: %v %#v", err, completed)
				}
				return
			}
			assertToolErrorContains(t, completed, err, "phase 3B")
			if stillBound, ok := runtime.PlanExecutions.LookupWorktree(tools.RuntimeStateKey(ctx), workspaceID, plandoc.MainWorktreeID); !ok || stillBound != current {
				t.Fatalf("denied terminal status released or altered active phase: %#v %v", stillBound, ok)
			}
			tree.Phases[1].Tasks[0].Status = plandoc.TaskCompleted
			finishedResult, err := runtime.Call(ctx, tools.CreatePlanToolName,
				v2ToolArgs(t, workspaceID, "update", "bound-phase-continuation", closed.ContentID, tree))
			if err != nil || finishedResult.IsError {
				t.Fatalf("close newly bound phase: %v %#v", err, finishedResult)
			}
			completed, err = runtime.Call(ctx, tools.AgentCompleteToolName, map[string]any{
				"workspace_id": workspaceID, "status": "completed", "title": "Verified current phase",
			})
			if err != nil || completed.IsError {
				t.Fatalf("current bound phase persisted but completion denied: %v %#v", err, completed)
			}
		})
	}
}

func TestV2ContinuationRequiresExecutionAndClosedBinding(t *testing.T) {
	runtime, workspaceID, _ := newPlanAuthoringRuntime(t)
	tree := v2ToolTree()
	tree.Execution.Mode = plandoc.ExecutionUntilTimeout
	created, err := runtime.Call(context.Background(), tools.CreatePlanToolName,
		v2ToolArgs(t, workspaceID, "create", "explicit-continuation", "", tree))
	if err != nil || created.IsError {
		t.Fatalf("create: %v %#v", err, created)
	}
	ctx := tools.WithMCPSessionID(context.Background(), "explicit-continuation-session")
	args := map[string]any{
		"workspace_id": workspaceID, "plan_name": "explicit-continuation", "continue_next_phase": true,
		"include_git": false, "include_memory": false, "include_skills": false,
	}
	withoutExecution, err := runtime.Call(ctx, "project_context", args)
	assertToolErrorContains(t, withoutExecution, err, "requires plan_execution=true")
	args["plan_execution"] = true
	withoutBinding, err := runtime.Call(ctx, "project_context", args)
	assertToolErrorContains(t, withoutBinding, err, "requires an existing closed phase binding")
	bindCheckpointSession(t, runtime, ctx, workspaceID, "explicit-continuation")
	whileActive, err := runtime.Call(ctx, "project_context", args)
	assertToolErrorContains(t, whileActive, err, "requires an existing closed phase binding")
}
