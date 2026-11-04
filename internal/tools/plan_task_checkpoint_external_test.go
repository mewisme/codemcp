package tools_test

import (
	"context"
	"sync"
	"testing"

	"go.mewis.me/codemcp/internal/application"
	plandoc "go.mewis.me/codemcp/internal/plan"
	"go.mewis.me/codemcp/internal/tools"
)

func createCheckpointFixture(t *testing.T, runtime *canonicalToolTestRuntime, workspaceID, name string) application.PlanAuthoringResult {
	t.Helper()
	tree := v2ToolTree()
	tree.Phases[0].Tasks = append(tree.Phases[0].Tasks, plandoc.TreeTask{ID: "1A.2", Title: "Verify owner session", Status: plandoc.TaskPending})
	created, err := runtime.Call(context.Background(), tools.CreatePlanToolName, v2ToolArgs(t, workspaceID, "create", name, "", tree))
	if err != nil || created.IsError {
		t.Fatalf("V2 checkpoint fixture: %v %#v", err, created)
	}
	return created.StructuredContent.(application.PlanAuthoringResult)
}

func bindCheckpointSession(t *testing.T, runtime *canonicalToolTestRuntime, ctx context.Context, workspaceID, name string) {
	t.Helper()
	result, err := runtime.Call(ctx, "project_context", map[string]any{"workspace_id": workspaceID, "plan_name": name, "plan_execution": true, "include_git": false, "include_memory": false, "include_skills": false})
	if err != nil || result.IsError {
		t.Fatalf("trusted V2 binding: %v %#v", err, result)
	}
}

func taskCheckpointArgs(workspaceID, name, phaseID, revision, taskID string, status string) map[string]any {
	return map[string]any{"workspace_id": workspaceID, "name": name, "phase_id": phaseID, "expected_content_id": revision,
		"tasks": []any{map[string]any{"task_id": taskID, "status": status, "evidence": "validation trace"}}}
}

func TestTaskCheckpointToolRequiresBindingAndResumesAfterPartialCompletion(t *testing.T) {
	runtime, workspaceID, _ := newPlanAuthoringRuntime(t)
	created := createCheckpointFixture(t, runtime, workspaceID, "task-recovery")
	first := taskCheckpointArgs(workspaceID, "task-recovery", "1A", created.ContentID, "1A.1", "completed")
	unbound, err := runtime.Call(context.Background(), tools.UpdatePlanTasksToolName, first)
	assertToolErrorContains(t, unbound, err, "binding")

	ctx := planCompletionContext("checkpoint-first-session", "checkpoint")
	bindCheckpointSession(t, runtime, ctx, workspaceID, "task-recovery")
	first["dry_run"] = true
	preview, err := runtime.Call(ctx, tools.UpdatePlanTasksToolName, first)
	if err != nil || preview.IsError {
		t.Fatalf("checkpoint dry-run: %v %#v", err, preview)
	}
	first["dry_run"] = false
	progress, err := runtime.Call(ctx, tools.UpdatePlanTasksToolName, first)
	if err != nil || progress.IsError {
		t.Fatalf("partial checkpoint: %v %#v", err, progress)
	}
	current := progress.StructuredContent.(application.PlanTaskCheckpointResult)
	if current.CompletedPhaseCount != 0 || current.NextPhaseID != "1A" || current.NextTaskID != "1A.2" || !current.Changed {
		t.Fatalf("incorrect saved next task: %#v", current)
	}
	stale, err := runtime.Call(ctx, tools.UpdatePlanTasksToolName, first)
	assertToolErrorContains(t, stale, err, "baseline")
	future := taskCheckpointArgs(workspaceID, "task-recovery", "21", current.ContentID, "21.1", "completed")
	outside, err := runtime.Call(ctx, tools.UpdatePlanTasksToolName, future)
	assertToolErrorContains(t, outside, err, "bound plan and phase")

	partial, err := runtime.Call(ctx, tools.AgentCompleteToolName, map[string]any{"workspace_id": workspaceID, "status": "partial", "title": "Continue task validation"})
	if err != nil || partial.IsError {
		t.Fatalf("partial agent completion: %v %#v", err, partial)
	}

	resumeCtx := tools.WithMCPSessionID(context.Background(), "checkpoint-recovery-session")
	bindCheckpointSession(t, runtime, resumeCtx, workspaceID, "task-recovery")
	finish := taskCheckpointArgs(workspaceID, "task-recovery", "1A", current.ContentID, "1A.2", "completed")
	done, err := runtime.Call(resumeCtx, tools.UpdatePlanTasksToolName, finish)
	if err != nil || done.IsError {
		t.Fatalf("resumed checkpoint: %v %#v", err, done)
	}
	next := done.StructuredContent.(application.PlanTaskCheckpointResult)
	if next.CompletedPhaseCount != 1 || next.NextPhaseID != "21" || next.NextTaskID != "21.1" {
		t.Fatalf("incorrect derived resumed phase progress: %#v", next)
	}
	replay, err := runtime.Call(resumeCtx, tools.UpdatePlanTasksToolName, finish)
	assertToolErrorContains(t, replay, err, "binding")
}

func TestTaskCheckpointToolConcurrentSessionsOnlyOneCommit(t *testing.T) {
	runtime, workspaceID, _ := newPlanAuthoringRuntime(t)
	created := createCheckpointFixture(t, runtime, workspaceID, "concurrent-task")
	ctxs := []context.Context{
		tools.WithMCPSessionID(context.Background(), "checkpoint-writer-one"),
		tools.WithMCPSessionID(context.Background(), "checkpoint-writer-two"),
	}
	bindCheckpointSession(t, runtime, ctxs[0], workspaceID, "concurrent-task")
	second, admissionErr := runtime.Call(ctxs[1], "project_context", map[string]any{
		"workspace_id": workspaceID, "plan_name": "concurrent-task", "plan_execution": true,
		"include_git": false, "include_memory": false, "include_skills": false,
	})
	assertToolErrorContains(t, second, admissionErr, "admission")
	var wg sync.WaitGroup
	errs := make([]error, 2)
	good := make([]bool, 2)
	for i := 0; i < 2; i++ {
		wg.Add(1)
		go func(index int) {
			defer wg.Done()
			args := taskCheckpointArgs(workspaceID, "concurrent-task", "1A", created.ContentID, "1A.1", "in_progress")
			if index == 1 {
				args["tasks"] = []any{map[string]any{"task_id": "1A.1", "status": "blocked", "blocked_reason": "waiting on review"}}
			}
			result, err := runtime.Call(ctxs[index], tools.UpdatePlanTasksToolName, args)
			errs[index] = err
			good[index] = err == nil && !result.IsError
		}(i)
	}
	wg.Wait()
	if good[0] == good[1] {
		t.Fatalf("expected exactly one winner, results=%v, errors=%v", good, errs)
	}
}

func TestTaskCheckpointToolRegistryUsesClosedSchema(t *testing.T) {
	runtime, _, _ := newPlanAuthoringRuntime(t)
	schema, ok := runtime.Registry.Schema(tools.UpdatePlanTasksToolName)
	if !ok || schema.Capability == nil || schema.Capability.Domain != tools.CapabilityDomainPlans {
		t.Fatalf("checkpoint tool registration missing: %#v", schema)
	}
}
