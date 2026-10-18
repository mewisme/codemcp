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

func v2ToolTree() plandoc.PlanTree {
	return plandoc.PlanTree{
		Title: "Transport reliability", Overview: "Protect client owners and update safety.",
		Phases: []plandoc.TreePhase{
			{ID: "1A", Title: "Owner validation", Tasks: []plandoc.TreeTask{
				{ID: "1A.1", Title: "Check owner", Status: plandoc.TaskPending, DetailsRef: "owner-contract"},
			}},
			{ID: "21", Title: "Safe recovery", Tasks: []plandoc.TreeTask{
				{ID: "21.1", Title: "Reject stale writers", Status: plandoc.TaskPending},
			}},
		},
		Acceptance: []plandoc.TreeAcceptance{{ID: "A1", Title: "Final proof", Status: plandoc.TaskPending}},
	}
}

func v2ToolArgs(t *testing.T, workspaceID, mode, name, id string, tree plandoc.PlanTree) map[string]any {
	t.Helper()
	encoded, err := json.Marshal(tree)
	if err != nil {
		t.Fatal(err)
	}
	var value map[string]any
	if err := json.Unmarshal(encoded, &value); err != nil {
		t.Fatal(err)
	}
	ref := func(prefix, id string) string {
		return strings.ToLower(prefix + "-" + strings.NewReplacer(".", "-", "_", "-").Replace(id))
	}
	var content []string
	value["content_ref"] = "plan-content"
	delete(value, "title")
	delete(value, "overview")
	content = append(content, "## "+tree.Title+" {#plan-content}\n\n"+tree.Overview)
	for index, phase := range tree.Phases {
		phaseValue := value["phases"].([]any)[index].(map[string]any)
		phaseRef := ref("phase", phase.ID)
		phaseValue["content_ref"] = phaseRef
		delete(phaseValue, "title")
		content = append(content, "## "+phase.Title+" {#"+phaseRef+"}")
		for taskIndex, task := range phase.Tasks {
			taskValue := phaseValue["tasks"].([]any)[taskIndex].(map[string]any)
			taskRef := ref("work", task.ID)
			taskValue["content_ref"] = taskRef
			delete(taskValue, "title")
			delete(taskValue, "details_ref")
			content = append(content, "## "+task.Title+" {#"+taskRef+"}")
		}
		for gateIndex, gate := range phase.Acceptance {
			gateValue := phaseValue["acceptance"].([]any)[gateIndex].(map[string]any)
			gateRef := ref("gate-"+phase.ID, gate.ID)
			gateValue["content_ref"] = gateRef
			delete(gateValue, "title")
			content = append(content, "## "+gate.Title+" {#"+gateRef+"}")
		}
	}
	for index, gate := range tree.Acceptance {
		gateValue := value["acceptance"].([]any)[index].(map[string]any)
		gateRef := ref("terminal", gate.ID)
		gateValue["content_ref"] = gateRef
		delete(gateValue, "title")
		content = append(content, "## "+gate.Title+" {#"+gateRef+"}")
	}
	args := map[string]any{
		"workspace_id": workspaceID, "mode": mode, "name": name,
		"schema_version": float64(2), "plan_tree": value,
		"details": strings.Join(content, "\n\n") + "\n\n## Owner contract\n\nOnly the owner changes active state.",
	}
	if id != "" {
		args["expected_content_id"] = id
	}
	return args
}

func TestV2CreatePlanToolSchemaAndStructuralAuthoring(t *testing.T) {
	runtime, workspaceID, root := newPlanAuthoringRuntime(t)
	schema, ok := runtime.Registry.Schema(tools.CreatePlanToolName)
	if !ok {
		t.Fatal("canonical create_plan tool unavailable")
	}
	var fields map[string]any
	if err := json.Unmarshal(schema.InputSchema, &fields); err != nil {
		t.Fatal(err)
	}
	properties := fields["properties"].(map[string]any)
	for _, field := range []string{"schema_version", "plan_tree", "details", "plan_content", "implementation_order"} {
		if _, ok := properties[field]; !ok {
			t.Fatalf("missing schema field %q", field)
		}
	}
	if properties["plan_tree"].(map[string]any)["additionalProperties"] != false {
		t.Fatal("V2 tree must use closed request schema")
	}
	planTreeSchema := properties["plan_tree"].(map[string]any)
	treeProperties := planTreeSchema["properties"].(map[string]any)
	if _, exists := treeProperties["overview"]; exists {
		t.Fatal("V2 root overview belongs in content, not the schema")
	}
	rootRequired := planTreeSchema["required"].([]any)
	foundRootRef := false
	for _, field := range rootRequired {
		foundRootRef = foundRootRef || field == "content_ref"
	}
	if !foundRootRef {
		t.Fatal("V2 root content_ref must be required")
	}
	phaseSchema := treeProperties["phases"].(map[string]any)["items"].(map[string]any)
	if phaseSchema["additionalProperties"] != false {
		t.Fatal("V2 phases must reject unknown properties")
	}
	if _, exists := phaseSchema["properties"].(map[string]any)["overview"]; exists {
		t.Fatal("V2 phase overview must not appear in tool input schema")
	}
	tree := v2ToolTree()
	args := v2ToolArgs(t, workspaceID, "create", "versioned-plan", "", tree)
	args["dry_run"] = true
	dryResult, err := runtime.Call(context.Background(), tools.CreatePlanToolName, args)
	if err != nil || dryResult.IsError {
		t.Fatalf("dry-run V2 tool: %v %#v", err, dryResult)
	}
	dry := dryResult.StructuredContent.(application.PlanAuthoringResult)
	if !dry.DryRun || dry.Status != plandoc.StatusPending {
		t.Fatalf("incorrect V2 preview: %#v", dry)
	}
	delete(args, "dry_run")
	createdResult, err := runtime.Call(context.Background(), tools.CreatePlanToolName, args)
	if err != nil || createdResult.IsError {
		t.Fatalf("V2 tool create: %v %#v", err, createdResult)
	}
	created := createdResult.StructuredContent.(application.PlanAuthoringResult)
	if created.ContentID != dry.ContentID {
		t.Fatal("V2 tool dry-run digest differs from final artifact")
	}
	data, err := os.ReadFile(filepath.Join(workspacestate.New(root).PlansRoot(), "versioned-plan.md"))
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(data), "schema_version: 2") || strings.Contains(string(data), "# Implementation order") {
		t.Fatal("create_plan V2 emitted V1 structure")
	}
	tree.Phases[0].Tasks[0].Status = plandoc.TaskCompleted
	update := v2ToolArgs(t, workspaceID, "update", "versioned-plan", created.ContentID, tree)
	updatedResult, err := runtime.Call(context.Background(), tools.CreatePlanToolName, update)
	if err != nil || updatedResult.IsError {
		t.Fatalf("V2 tool structural update: %v %#v", err, updatedResult)
	}
	updated := updatedResult.StructuredContent.(application.PlanAuthoringResult)
	if updated.CompletedPhaseCount != 1 || updated.NextPhase == nil || updated.NextPhase.ID != "21" {
		t.Fatalf("V2 tool progress derived incorrectly: %#v", updated)
	}
	staleResult, err := runtime.Call(context.Background(), tools.CreatePlanToolName, update)
	assertToolErrorContains(t, staleResult, err, "stale")
}

func TestV2CreatePlanToolRejectsBoundCrossPhaseMutation(t *testing.T) {
	runtime, workspaceID, _ := newPlanAuthoringRuntime(t)
	tree := v2ToolTree()
	create := v2ToolArgs(t, workspaceID, "create", "bounded-plan", "", tree)
	createdResult, err := runtime.Call(context.Background(), tools.CreatePlanToolName, create)
	if err != nil || createdResult.IsError {
		t.Fatalf("V2 create: %v %#v", err, createdResult)
	}
	created := createdResult.StructuredContent.(application.PlanAuthoringResult)
	ctx := tools.WithMCPSessionID(context.Background(), "v2-authenticated-session")
	bound, err := runtime.Call(ctx, "project_context", map[string]any{
		"workspace_id": workspaceID, "plan_name": "bounded-plan",
		"plan_execution": true, "include_git": false,
		"include_memory": false, "include_skills": false,
	})
	if err != nil || bound.IsError {
		t.Fatalf("bound V2 execution failed: %v %#v", err, bound)
	}
	tree.Phases[0].Tasks[0].Status = plandoc.TaskCompleted
	tree.Phases[1].Tasks[0].Status = plandoc.TaskCompleted
	multi := v2ToolArgs(t, workspaceID, "update", "bounded-plan", created.ContentID, tree)
	rejected, err := runtime.Call(ctx, tools.CreatePlanToolName, multi)
	assertToolErrorContains(t, rejected, err, "only bound phase")
	tree.Phases[1].Tasks[0].Status = plandoc.TaskPending
	single := v2ToolArgs(t, workspaceID, "update", "bounded-plan", created.ContentID, tree)
	approved, err := runtime.Call(ctx, tools.CreatePlanToolName, single)
	if err != nil || approved.IsError {
		t.Fatalf("bound V2 first completion rejected: %v %#v", err, approved)
	}
	complete := approved.StructuredContent.(application.PlanAuthoringResult)
	if complete.CompletedPhaseCount != 1 {
		t.Fatalf("bound phase progress incorrect: %#v", complete)
	}
	afterClose, err := runtime.Call(ctx, tools.CreatePlanToolName, v2ToolArgs(t, workspaceID, "update", "bounded-plan", complete.ContentID, tree))
	assertToolErrorContains(t, afterClose, err, "already closed")
}

func TestV2CreatePlanToolRejectsCrossVersionAndUnknownFields(t *testing.T) {
	runtime, workspaceID, _ := newPlanAuthoringRuntime(t)
	tree := v2ToolTree()
	args := v2ToolArgs(t, workspaceID, "create", "strict-tree", "", tree)
	args["plan_tree"].(map[string]any)["phases"].([]any)[0].(map[string]any)["overview"] = "Forbidden phase overview"
	bad, err := runtime.Call(context.Background(), tools.CreatePlanToolName, args)
	if err != nil {
		t.Fatal(err)
	}
	if !bad.IsError {
		t.Fatal("tool accepted phase overview")
	}
	delete(args["plan_tree"].(map[string]any)["phases"].([]any)[0].(map[string]any), "overview")
	args["plan_tree"].(map[string]any)["unexpected"] = true
	bad, err = runtime.Call(context.Background(), tools.CreatePlanToolName, args)
	assertToolErrorContains(t, bad, err, "invalid plan_tree")
	delete(args["plan_tree"].(map[string]any), "unexpected")
	args["implementation_order"] = "## Ordered phases\n\n- [ ] A task"
	bad, err = runtime.Call(context.Background(), tools.CreatePlanToolName, args)
	assertToolErrorContains(t, bad, err, "without legacy")
}
