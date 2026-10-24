package tools_test

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"go.mewis.me/codemcp/internal/application"
	gitpkg "go.mewis.me/codemcp/internal/git"
	plandoc "go.mewis.me/codemcp/internal/plan"
	"go.mewis.me/codemcp/internal/tools"
)

func commitPreemptionFixture(t *testing.T, root, title string) {
	t.Helper()
	for _, args := range [][]string{
		{"init"},
		{"add", ".gitignore"},
		{"-c", "user.name=CodeMCP Test", "-c", "user.email=plan@example.test", "commit", "--allow-empty", "-m", title},
	} {
		result, err := gitpkg.Run(t.Context(), root, args...)
		if err != nil || result.ExitCode != 0 {
			t.Fatalf("Git fixture %v: %v %#v", args, err, result)
		}
	}
}

func updateGitSourceHead(t *testing.T, root string) {
	t.Helper()
	result, err := gitpkg.Run(t.Context(), root, "-c", "user.name=CodeMCP Test", "-c", "user.email=plan@example.test", "commit", "--allow-empty", "-m", "Verified emergency domain change")
	if err != nil || result.ExitCode != 0 {
		t.Fatalf("Git emergency commit %v %#v", err, result)
	}
}

func TestPriorityPreemptionHandoffRequiresCompletedPhaseAndRevalidatesResume(t *testing.T) {
	runtime, workspaceID, root := newPlanAuthoringRuntime(t)
	if err := os.WriteFile(filepath.Join(root, ".gitignore"), []byte(".cm/\n"), 0600); err != nil {
		t.Fatal(err)
	}
	commitPreemptionFixture(t, root, "Baseline for priority handoff")
	baseTree := v2ToolTree()
	baseTree.Execution.Mode = plandoc.ExecutionUntilTimeout
	createdResult, err := runtime.Call(context.Background(), tools.CreatePlanToolName, v2ToolArgs(t, workspaceID, "create", "regular-work", "", baseTree))
	if err != nil || createdResult.IsError {
		t.Fatalf("create regular: %v %#v", err, createdResult)
	}
	created := createdResult.StructuredContent.(application.PlanAuthoringResult)
	regular := planCompletionContext("regular-preemption-session", "regular-preemption")
	bindCheckpointSession(t, runtime, regular, workspaceID, "regular-work")
	urgentTree := v2ToolTree()
	urgentTree.Scheduling.Priority = plandoc.PriorityP0
	urgentResult, err := runtime.Call(context.Background(), tools.CreatePlanToolName, v2ToolArgs(t, workspaceID, "create", "urgent-fix", "", urgentTree))
	if err != nil || urgentResult.IsError {
		t.Fatalf("create urgent: %v %#v", err, urgentResult)
	}
	urgent := urgentResult.StructuredContent.(application.PlanAuthoringResult)
	inspect, err := runtime.Call(regular, "project_context", map[string]any{
		"workspace_id": workspaceID, "plan_name": "regular-work", "plan_execution": true, "include_git": false, "include_memory": false, "include_skills": false,
	})
	if err != nil || inspect.IsError {
		t.Fatalf("incumbent lost active phase: %v %#v", err, inspect)
	}
	visible := inspect.StructuredContent.(tools.ProjectContextResult).Summary
	if visible.PhasePreemption == nil || visible.PhasePreemption.UrgentPlan != "urgent-fix" ||
		visible.PhasePreemption.AwaitingAgentComplete || visible.PlanExecution == nil || visible.PlanExecution.Phase.ID != "1A" {
		t.Fatalf("active phase preempted without boundary: %#v", visible)
	}
	competing := tools.WithMCPSessionID(context.Background(), "urgent-competing-session")
	refused, err := runtime.Call(competing, "project_context", map[string]any{
		"workspace_id": workspaceID, "plan_name": "urgent-fix", "plan_execution": true, "include_git": false, "include_memory": false, "include_skills": false,
	})
	assertToolErrorContains(t, refused, err, "admission")
	unsafePartial, partialErr := runtime.Call(regular, tools.AgentCompleteToolName, map[string]any{"workspace_id": workspaceID, "status": "partial", "title": "Attempt to relinquish unfinished phase"})
	assertToolErrorContains(t, unsafePartial, partialErr, "mid-phase interruption")
	baseTree.Phases[0].Tasks[0].Status = plandoc.TaskCompleted
	baseTree.Phases[0].Tasks[0].Evidence = "Validated Go unit and integration tests; source review passed"
	closedResult, err := runtime.Call(regular, tools.CreatePlanToolName, v2ToolArgs(t, workspaceID, "update", "regular-work", created.ContentID, baseTree))
	if err != nil || closedResult.IsError {
		t.Fatalf("close verified base phase: %v %#v", err, closedResult)
	}
	closed := closedResult.StructuredContent.(application.PlanAuthoringResult)
	rebind, err := runtime.Call(regular, "project_context", map[string]any{
		"workspace_id": workspaceID, "plan_name": "regular-work", "plan_execution": true, "continue_next_phase": true, "include_git": false, "include_memory": false, "include_skills": false,
	})
	assertToolErrorContains(t, rebind, err, "priority handoff")
	bindings := runtime.PlanExecutions.WorktreeBindings(workspaceID, plandoc.MainWorktreeID)
	if len(bindings) != 1 || bindings[0].PlanName != "regular-work" || !bindings[0].Closed {
		t.Fatalf("denied readmission lost canonical closed owner: %#v", bindings)
	}
	unsafeClosedPartial, partialErr := runtime.Call(regular, tools.AgentCompleteToolName, map[string]any{"workspace_id": workspaceID, "status": "partial", "title": "Attempt to bypass verified handoff"})
	assertToolErrorContains(t, unsafeClosedPartial, partialErr, "cannot bypass safe handoff")
	finished, err := runtime.Call(regular, tools.AgentCompleteToolName, map[string]any{
		"workspace_id": workspaceID, "status": "completed", "title": "Verified canonical work ready for priority handoff",
	})
	if err != nil || finished.IsError {
		t.Fatalf("approved handoff refused: %v %#v", err, finished)
	}
	if _, ok := runtime.PlanExecutions.LookupWorktree("regular-preemption-session", workspaceID, plandoc.MainWorktreeID); ok {
		t.Fatal("agent_complete did not release prior owner")
	}
	inferior, err := runtime.Call(tools.WithMCPSessionID(context.Background(), "inferior-attempt"), "project_context", map[string]any{
		"workspace_id": workspaceID, "plan_name": "regular-work", "plan_execution": true, "include_git": false, "include_memory": false, "include_skills": false,
	})
	assertToolErrorContains(t, inferior, err, "urgent p0")
	urgentSession := planCompletionContext("urgent-fix-session", "urgent-fix")
	bindCheckpointSession(t, runtime, urgentSession, workspaceID, "urgent-fix")
	urgentTree.Phases[0].Tasks[0].Status = plandoc.TaskCompleted
	urgentTree.Phases[0].Tasks[0].Evidence = "Verified urgent regression suite"
	updated, err := runtime.Call(urgentSession, tools.CreatePlanToolName, v2ToolArgs(t, workspaceID, "update", "urgent-fix", urgent.ContentID, urgentTree))
	if err != nil || updated.IsError {
		t.Fatalf("urgent phase closure: %v %#v", err, updated)
	}
	terminal, err := runtime.Call(urgentSession, tools.AgentCompleteToolName, map[string]any{
		"workspace_id": workspaceID, "status": "completed", "title": "Verified urgent phase finished",
	})
	if err != nil || terminal.IsError {
		t.Fatalf("urgent completion: %v %#v", err, terminal)
	}
	current := updated.StructuredContent.(application.PlanAuthoringResult)
	schedule, err := runtime.Call(context.Background(), tools.SetPlanSchedulingToolName, map[string]any{
		"workspace_id": workspaceID, "name": "urgent-fix", "expected_content_id": current.ContentID,
		"patch": map[string]any{"availability": "on_hold", "hold_reason": "Emergency phase complete; further work postponed"},
	})
	if err != nil || schedule.IsError {
		t.Fatalf("on-hold after verified emergency: %v %#v", err, schedule)
	}
	updateGitSourceHead(t, root)
	resuming := tools.WithMCPSessionID(context.Background(), "resumed-normal-owner")
	resume, err := runtime.Call(resuming, "project_context", map[string]any{
		"workspace_id": workspaceID, "plan_name": "regular-work", "plan_execution": true, "include_git": false, "include_memory": false, "include_skills": false,
	})
	if err != nil || resume.IsError {
		t.Fatalf("canonical task resume rejected: %v %#v", err, resume)
	}
	summary := resume.StructuredContent.(tools.ProjectContextResult).Summary
	if summary.PlanResume == nil || !summary.PlanResume.SourceHeadChanged ||
		!summary.PlanResume.SourceReviewed || summary.PlanResume.ContentID != closed.ContentID ||
		summary.PlanExecution == nil || summary.PlanExecution.Phase.ID != "21" ||
		summary.PlanExecution.CompletedPhases != 1 {
		t.Fatalf("resumed progress or source drift review lost: %#v", summary)
	}
	check, err := runtime.Call(resuming, "project_context", map[string]any{
		"workspace_id": workspaceID, "plan_name": "regular-work", "include_git": false, "include_memory": false, "include_skills": false,
	})
	if err != nil || check.IsError {
		t.Fatalf("read-only view unavailable: %v %#v", err, check)
	}
	selected := check.StructuredContent.(tools.ProjectContextResult).Summary.Plans.Selected
	if selected == nil || selected.ContentID != closed.ContentID || selected.CompletedPhaseCount != 1 ||
		selected.Scheduling.Priority != plandoc.PriorityP2 {
		t.Fatalf("priority or completed tasks changed during preemption: %#v", selected)
	}
}

func TestPriorityHandoffRefusesDirtyGitAndMissingEvidence(t *testing.T) {
	runtime, workspaceID, root := newPlanAuthoringRuntime(t)
	if err := os.WriteFile(filepath.Join(root, ".gitignore"), []byte(".cm/\n"), 0600); err != nil {
		t.Fatal(err)
	}
	commitPreemptionFixture(t, root, "Baseline clean")
	tree := v2ToolTree()
	created, err := runtime.Call(context.Background(), tools.CreatePlanToolName, v2ToolArgs(t, workspaceID, "create", "evidence-owner", "", tree))
	if err != nil || created.IsError {
		t.Fatal(err)
	}
	session := planCompletionContext("evidence-owner-session", "evidence-owner")
	bindCheckpointSession(t, runtime, session, workspaceID, "evidence-owner")
	urgent := v2ToolTree()
	urgent.Scheduling.Priority = plandoc.PriorityP0
	if got, err := runtime.Call(context.Background(), tools.CreatePlanToolName, v2ToolArgs(t, workspaceID, "create", "urgent-evidence", "", urgent)); err != nil || got.IsError {
		t.Fatalf("create urgent %v %#v", err, got)
	}
	tree.Phases[0].Tasks[0].Status = plandoc.TaskCompleted
	closed, err := runtime.Call(session, tools.CreatePlanToolName, v2ToolArgs(t, workspaceID, "update", "evidence-owner", created.StructuredContent.(application.PlanAuthoringResult).ContentID, tree))
	if err != nil || closed.IsError {
		t.Fatalf("close phase %v %#v", err, closed)
	}
	rejected, err := runtime.Call(session, tools.AgentCompleteToolName, map[string]any{"workspace_id": workspaceID, "status": "completed", "title": "Unsafe boundary"})
	assertToolErrorContains(t, rejected, err, "evidence")
	current := closed.StructuredContent.(application.PlanAuthoringResult)
	tree.Phases[0].Tasks[0].Evidence = "Unit tests and reviewed integration passed"
	// A bound closed phase cannot be retroactively modified just to fabricate evidence.
	late, err := runtime.Call(session, tools.CreatePlanToolName, v2ToolArgs(t, workspaceID, "update", "evidence-owner", current.ContentID, tree))
	if err == nil && !late.IsError {
		t.Fatalf("closed phase evidence was modified post-acceptance: %#v", late)
	}
	if err := os.WriteFile(filepath.Join(root, "user-change.txt"), []byte("preserve my work"), 0600); err != nil {
		t.Fatal(err)
	}
	if decision, err := runtime.Call(session, tools.PreviewPlanQueueToolName, map[string]any{"workspace_id": workspaceID}); err != nil || decision.IsError {
		t.Fatalf("dirty Git must not affect read-only queue: %v %#v", err, decision)
	}
	if _, err := os.Stat(filepath.Join(root, "user-change.txt")); err != nil {
		t.Fatal("dirty source deleted")
	}
	if val := strings.TrimSpace(tree.Phases[0].Tasks[0].Evidence); val == "" {
		t.Fatal("invalid evidence fixture")
	}
}

func TestPriorityQueueRefreshOnUrgentCreateHoldAndUnhold(t *testing.T) {
	runtime, workspaceID, _ := newPlanAuthoringRuntime(t)
	initial := v2ToolTree()
	regular, err := runtime.Call(context.Background(), tools.CreatePlanToolName, v2ToolArgs(t, workspaceID, "create", "queue-incumbent", "", initial))
	if err != nil || regular.IsError {
		t.Fatal(err)
	}
	owner := tools.WithMCPSessionID(context.Background(), "event-incumbent")
	bindCheckpointSession(t, runtime, owner, workspaceID, "queue-incumbent")
	_, snapshot := runtime.InstructionChanges.Subscribe(64)
	_ = snapshot
	urgent := v2ToolTree()
	urgent.Scheduling.Priority = plandoc.PriorityP0
	created, err := runtime.Call(context.Background(), tools.CreatePlanToolName, v2ToolArgs(t, workspaceID, "create", "event-urgent", "", urgent))
	if err != nil || created.IsError {
		t.Fatalf("urgent create failed: %v %#v", err, created)
	}
	id := created.StructuredContent.(application.PlanAuthoringResult).ContentID
	_, events := runtime.InstructionChanges.Subscribe(64)
	ready := 0
	for _, value := range events.Events {
		if value.Operation == "priority_preemption_ready" && value.Name == "queue-incumbent" {
			ready++
		}
	}
	if ready != 1 {
		t.Fatalf("expected one actionable urgent event, got %d: %#v", ready, events.Events)
	}
	held, err := runtime.Call(context.Background(), tools.SetPlanSchedulingToolName, map[string]any{
		"workspace_id": workspaceID, "name": "event-urgent", "expected_content_id": id,
		"patch": map[string]any{"availability": "on_hold", "hold_reason": "Await reviewed fix"},
	})
	if err != nil || held.IsError {
		t.Fatalf("hold p0 plan failed: %v %#v", err, held)
	}
	_, events = runtime.InstructionChanges.Subscribe(64)
	resolved := 0
	for _, value := range events.Events {
		if value.Operation == "priority_preemption_resolved" {
			resolved++
		}
	}
	if resolved != 1 {
		t.Fatalf("priority hold did not resolve preemption: %#v", events.Events)
	}
	heldID := held.StructuredContent.(application.PlanSchedulingResult).ContentID
	enabled, err := runtime.Call(context.Background(), tools.SetPlanSchedulingToolName, map[string]any{
		"workspace_id": workspaceID, "name": "event-urgent", "expected_content_id": heldID,
		"patch": map[string]any{"availability": "enabled", "hold_reason": ""},
	})
	if err != nil || enabled.IsError {
		t.Fatalf("unhold p0 plan failed: %v %#v", err, enabled)
	}
	_, events = runtime.InstructionChanges.Subscribe(64)
	ready = 0
	for _, value := range events.Events {
		if value.Operation == "priority_preemption_ready" && value.Name == "queue-incumbent" {
			ready++
		}
	}
	if ready != 2 {
		t.Fatalf("priority did not recompute after unhold: %#v", events.Events)
	}
	if bindings := runtime.PlanExecutions.WorktreeBindings(workspaceID, plandoc.MainWorktreeID); len(bindings) != 1 || bindings[0].PlanName != "queue-incumbent" || bindings[0].Closed {
		t.Fatalf("p0 refresh stole active phase: %#v", bindings)
	}
	_ = regular
}

func TestPriorityHandoffRejectsDirtyGitWithoutLosingUserChanges(t *testing.T) {
	runtime, workspaceID, root := newPlanAuthoringRuntime(t)
	if err := os.WriteFile(filepath.Join(root, ".gitignore"), []byte(".cm/\n"), 0600); err != nil {
		t.Fatal(err)
	}
	commitPreemptionFixture(t, root, "baseline safe")
	tree := v2ToolTree()
	first, err := runtime.Call(context.Background(), tools.CreatePlanToolName, v2ToolArgs(t, workspaceID, "create", "dirty-regular", "", tree))
	if err != nil || first.IsError {
		t.Fatal(err)
	}
	session := planCompletionContext("dirty-preemption-owner", "dirty-preemption-owner")
	bindCheckpointSession(t, runtime, session, workspaceID, "dirty-regular")
	urgent := v2ToolTree()
	urgent.Scheduling.Priority = plandoc.PriorityP0
	if got, err := runtime.Call(context.Background(), tools.CreatePlanToolName, v2ToolArgs(t, workspaceID, "create", "dirty-urgent", "", urgent)); err != nil || got.IsError {
		t.Fatal(err)
	}
	tree.Phases[0].Tasks[0].Status = plandoc.TaskCompleted
	tree.Phases[0].Tasks[0].Evidence = "Tests passed: source and integration scope verified"
	closed, err := runtime.Call(session, tools.CreatePlanToolName, v2ToolArgs(t, workspaceID, "update", "dirty-regular", first.StructuredContent.(application.PlanAuthoringResult).ContentID, tree))
	if err != nil || closed.IsError {
		t.Fatalf("close safe phase %v %#v", err, closed)
	}
	userPath := filepath.Join(root, "user-work-in-progress.txt")
	if err := os.WriteFile(userPath, []byte("preserve these untracked edits"), 0600); err != nil {
		t.Fatal(err)
	}
	refused, err := runtime.Call(session, tools.AgentCompleteToolName, map[string]any{"workspace_id": workspaceID, "status": "completed", "title": "Handoff attempted with dirty Git"})
	assertToolErrorContains(t, refused, err, "uncommitted or untracked")
	if data, err := os.ReadFile(userPath); err != nil || string(data) != "preserve these untracked edits" {
		t.Fatalf("user changes discarded: %q %v", data, err)
	}
	bindings := runtime.PlanExecutions.WorktreeBindings(workspaceID, plandoc.MainWorktreeID)
	if len(bindings) != 1 || !bindings[0].Closed {
		t.Fatalf("unsafe transfer released owner: %#v", bindings)
	}
	if err := os.Remove(userPath); err != nil {
		t.Fatal(err)
	}
	completed, err := runtime.Call(session, tools.AgentCompleteToolName, map[string]any{"workspace_id": workspaceID, "status": "completed", "title": "Handoff after explicit source reconciliation"})
	if err != nil || completed.IsError {
		t.Fatalf("reconciled handoff failed: %v %#v", err, completed)
	}
}
