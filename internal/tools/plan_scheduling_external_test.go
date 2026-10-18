package tools_test

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"go.mewis.me/codemcp/internal/application"
	plandoc "go.mewis.me/codemcp/internal/plan"
	"go.mewis.me/codemcp/internal/tools"
	workspacestate "go.mewis.me/codemcp/internal/workspace/state"
)

func authoredSchedulingArgs(t *testing.T, workspaceID, name, mode, expected string, policy plandoc.PlanScheduling) map[string]any {
	t.Helper()
	tree := v2ToolTree()
	tree.Scheduling = policy
	return v2ToolArgs(t, workspaceID, mode, name, expected, tree)
}

func TestV2AuthoringSchedulingAndLegacyPriorityProjection(t *testing.T) {
	runtime, workspaceID, workspacePath := newPlanAuthoringRuntime(t)
	schema, ok := runtime.Registry.Schema(tools.CreatePlanToolName)
	if !ok {
		t.Fatal("create_plan not found")
	}
	var jsonSchema map[string]any
	if err := json.Unmarshal(schema.InputSchema, &jsonSchema); err != nil {
		t.Fatal(err)
	}
	fields := jsonSchema["properties"].(map[string]any)["plan_tree"].(map[string]any)["properties"].(map[string]any)
	schedule := fields["scheduling"].(map[string]any)
	if schedule["additionalProperties"] != false {
		t.Fatal("authored scheduling request not strictly typed")
	}
	policyFields := schedule["properties"].(map[string]any)
	for _, name := range []string{"priority", "priority_reason", "availability", "hold_reason", "depends_on", "preemption"} {
		if _, exists := policyFields[name]; !exists {
			t.Fatalf("missing scheduling field %q", name)
		}
	}
	body, order := agentPlanFixture(false)
	body += "\n\n## Operator priority notes\n\nUser explicitly described a p0 incident, but that is prose only.\n"
	legacyArgs := map[string]any{
		"workspace_id": workspaceID, "mode": "create", "name": "legacy-personal-priority",
		"plan_content": body, "implementation_order": order,
	}
	legacyResult, err := runtime.Call(context.Background(), tools.CreatePlanToolName, legacyArgs)
	if err != nil || legacyResult.IsError {
		t.Fatalf("create user authored V1: %v %#v", err, legacyResult)
	}
	legacy := legacyResult.StructuredContent.(application.PlanAuthoringResult)
	legacyBefore, err := os.ReadFile(filepath.Join(workspacestate.New(workspacePath).PlansRoot(), "legacy-personal-priority.md"))
	if err != nil {
		t.Fatal(err)
	}
	sourcePolicy := plandoc.PlanScheduling{
		Priority: plandoc.PriorityP0, PriorityReason: "Owner approved incident priority",
		Availability: plandoc.AvailabilityOnHold, HoldReason: "Awaiting operator",
		DependsOn: []string{"legacy-personal-priority"}, Preemption: plandoc.PreemptionManualOnly,
	}
	args := authoredSchedulingArgs(t, workspaceID, "held-transport", "create", "", sourcePolicy)
	createdResult, err := runtime.Call(context.Background(), tools.CreatePlanToolName, args)
	if err != nil || createdResult.IsError {
		t.Fatalf("create V2 schedule: %v %#v", err, createdResult)
	}
	created := createdResult.StructuredContent.(application.PlanAuthoringResult)
	if created.Scheduling == nil || created.Scheduling.Priority != plandoc.PriorityP0 ||
		created.Status != plandoc.StatusPending || created.NextAction == nil || created.CompletedPhaseCount != 0 {
		t.Fatalf("held/dependency metadata incorrectly changed progress: %#v", created)
	}
	legacyAfter, err := os.ReadFile(filepath.Join(workspacestate.New(workspacePath).PlansRoot(), "legacy-personal-priority.md"))
	if err != nil || string(legacyAfter) != string(legacyBefore) {
		t.Fatalf("V1 priority prose overwritten: %v", err)
	}
	if legacy.ContentID == "" {
		t.Fatal("empty legacy canonical digest")
	}
	for _, selected := range []struct {
		name     string
		priority plandoc.PlanPriority
		hold     plandoc.PlanAvailability
	}{
		{"legacy-personal-priority", plandoc.PriorityP2, plandoc.AvailabilityEnabled},
		{"held-transport", plandoc.PriorityP0, plandoc.AvailabilityOnHold},
	} {
		result, err := runtime.Call(context.Background(), "project_context", map[string]any{"workspace_id": workspaceID, "plan_name": selected.name, "include_git": false, "include_memory": false, "include_skills": false})
		if err != nil || result.IsError {
			t.Fatalf("context %s: %v %#v", selected.name, err, result)
		}
		plan := result.StructuredContent.(tools.ProjectContextResult).Summary.Plans.Selected
		if plan == nil || plan.Scheduling.Priority != selected.priority || plan.Scheduling.Availability != selected.hold {
			t.Fatalf("priority changed for %s: %#v", selected.name, plan)
		}
	}
}

func TestV2SchedulingMutationRefusedDuringActiveLeaseAcrossSessions(t *testing.T) {
	runtime, workspaceID, _ := newPlanAuthoringRuntime(t)
	initial := plandoc.PlanScheduling{Priority: plandoc.PriorityP1, PriorityReason: "Reviewed priority"}
	create := authoredSchedulingArgs(t, workspaceID, "bound-policy", "create", "", initial)
	result, err := runtime.Call(context.Background(), tools.CreatePlanToolName, create)
	if err != nil || result.IsError {
		t.Fatalf("V2 scheduling fixture: %v %#v", err, result)
	}
	created := result.StructuredContent.(application.PlanAuthoringResult)
	owner := planCompletionContext("scheduling-owner-session", "scheduling-owner")
	bindCheckpointSession(t, runtime, owner, workspaceID, "bound-policy")
	next := initial
	next.Priority = plandoc.PriorityP0
	update := authoredSchedulingArgs(t, workspaceID, "bound-policy", "update", created.ContentID, next)
	cross, err := runtime.Call(context.Background(), tools.CreatePlanToolName, update)
	assertToolErrorContains(t, cross, err, "owned by another")
	inSession, err := runtime.Call(owner, tools.CreatePlanToolName, update)
	assertToolErrorContains(t, inSession, err, "scheduling policy")
	progress, err := runtime.Call(owner, "project_context", map[string]any{"workspace_id": workspaceID, "plan_name": "bound-policy", "include_git": false, "include_memory": false, "include_skills": false})
	if err != nil || progress.IsError {
		t.Fatalf("canonical schedule while bound: %v %#v", err, progress)
	}
	current := progress.StructuredContent.(tools.ProjectContextResult).Summary.Plans.Selected
	if current == nil || current.ContentID != created.ContentID || current.Scheduling.Priority != plandoc.PriorityP1 {
		t.Fatalf("blocked scheduling update unexpectedly persisted: %#v", current)
	}
	completed, err := runtime.Call(owner, tools.AgentCompleteToolName, map[string]any{
		"workspace_id": workspaceID, "status": "partial", "title": "Return phase for review",
	})
	if err != nil || completed.IsError {
		t.Fatalf("release scheduler binding: %v %#v", err, completed)
	}
	allowed, err := runtime.Call(context.Background(), tools.CreatePlanToolName, update)
	if err != nil || allowed.IsError {
		t.Fatalf("post-lease priority update denied: %v %#v", err, allowed)
	}
	changed := allowed.StructuredContent.(application.PlanAuthoringResult)
	if changed.Scheduling == nil || changed.Scheduling.Priority != plandoc.PriorityP0 || changed.CompletedPhaseCount != 0 {
		t.Fatalf("priority update unexpectedly rewrote progress: %#v", changed)
	}
}

func TestV2SchedulingRejectsImplicitDependencyFromNarrative(t *testing.T) {
	runtime, workspaceID, _ := newPlanAuthoringRuntime(t)
	policy := plandoc.PlanScheduling{}
	args := authoredSchedulingArgs(t, workspaceID, "domain-recovery", "create", "", policy)
	args["details"] = args["details"].(string) + "\n\n## Dependency narrative\n\nThis work mentions dependency unrelated-name, but no typed depends_on is authored."
	result, err := runtime.Call(context.Background(), tools.CreatePlanToolName, args)
	if err != nil || result.IsError {
		t.Fatalf("implicit prose dependency blocked valid plan: %v %#v", err, result)
	}
	created := result.StructuredContent.(application.PlanAuthoringResult)
	if created.Scheduling == nil || len(created.Scheduling.DependsOn) != 0 || created.Scheduling.Priority != plandoc.PriorityP2 {
		t.Fatalf("inferred scheduler fields from prose: %#v", created.Scheduling)
	}
	args = authoredSchedulingArgs(t, workspaceID, "unknown-hard-dependency", "create", "",
		plandoc.PlanScheduling{DependsOn: []string{"unresolved-plan"}})
	invalid, err := runtime.Call(context.Background(), tools.CreatePlanToolName, args)
	if err == nil && !invalid.IsError {
		t.Fatal("hard dependency name was silently accepted")
	}
	if err == nil && len(invalid.Content) > 0 && strings.Contains(invalid.Content[0].Text, "User approved") {
		t.Fatal("tool error leaked unrelated plan scheduling content")
	}
}
