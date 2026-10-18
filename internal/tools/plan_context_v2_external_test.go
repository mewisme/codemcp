package tools_test

import (
	"context"
	"encoding/json"
	"strings"
	"testing"

	"go.mewis.me/codemcp/internal/application"
	plandoc "go.mewis.me/codemcp/internal/plan"
	"go.mewis.me/codemcp/internal/projectcontext"
	"go.mewis.me/codemcp/internal/tools"
)

func TestV2ProjectContextYAMLFirstTaskNavigationAndOnDemandDetails(t *testing.T) {
	runtime, workspaceID, _ := newPlanAuthoringRuntime(t)
	schema, ok := runtime.Registry.Schema("project_context")
	if !ok {
		t.Fatal("project_context not registered")
	}
	var root map[string]any
	if err := json.Unmarshal(schema.InputSchema, &root); err != nil {
		t.Fatal(err)
	}
	props, ok := root["properties"].(map[string]any)
	if !ok {
		t.Fatal("schema has no properties")
	}
	field, ok := props["plan_task_id"].(map[string]any)
	if !ok || field["type"] != "string" {
		t.Fatalf("missing explicit semantic task lookup: %#v", field)
	}

	tree := v2ToolTree()
	tree.Overview = "Transport ownership and safe recovery conditions."
	tree.Phases[0].Tasks[0].Status = plandoc.TaskBlocked
	tree.Phases[0].Tasks[0].BlockedReason = "Needs a scoped credential."
	details := "PRIVATE_DOMAIN_REFERENCE: authorization requires a valid owner token."
	args := v2ToolArgs(t, workspaceID, "create", "task-navigation", "", tree)
	args["details"] = strings.Replace(args["details"].(string),
		"## Check owner {#work-1a-1}",
		"## Check owner {#work-1a-1}\n\n"+details, 1)
	created, err := runtime.Call(context.Background(), tools.CreatePlanToolName, args)
	if err != nil || created.IsError {
		t.Fatalf("V2 create: %v %#v", err, created)
	}
	source := created.StructuredContent.(application.PlanAuthoringResult)
	query := map[string]any{
		"workspace_id": workspaceID, "plan_name": "task-navigation", "include_git": false,
		"include_memory": false, "include_skills": false,
	}
	result, err := runtime.Call(context.Background(), "project_context", query)
	if err != nil || result.IsError {
		t.Fatalf("V2 context: %v %#v", err, result)
	}
	summary := result.StructuredContent.(tools.ProjectContextResult).Summary.Plans
	if summary.Selected == nil || summary.Selected.ContentID != source.ContentID ||
		summary.Selected.Overview != tree.Overview || summary.Selected.TotalTasks != 2 ||
		summary.Selected.BlockedTasks != 1 || summary.SelectedTree == nil || summary.RequestedTask != nil {
		t.Fatalf("compact V2 project context: %#v", summary)
	}
	task := summary.SelectedTree.Phases[0].Tasks[0]
	if task.ID != "1A.1" || task.Status != plandoc.TaskBlocked ||
		task.BlockedReason != "Needs a scoped credential." || task.ContentRef != "work-1a-1" {
		t.Fatalf("task metadata unavailable without Markdown: %#v", task)
	}
	jsonResult, _ := json.Marshal(result.StructuredContent)
	if strings.Contains(string(jsonResult), "PRIVATE_DOMAIN_REFERENCE") {
		t.Fatal("unrequested domain Markdown escaped into context summary")
	}
	query["plan_task_id"] = "1A.1"
	detailResult, err := runtime.Call(context.Background(), "project_context", query)
	if err != nil || detailResult.IsError {
		t.Fatalf("requested task details: %v %#v", err, detailResult)
	}
	detail := detailResult.StructuredContent.(tools.ProjectContextResult).Summary.Plans.RequestedTask
	if detail == nil || !detail.Available || detail.Truncated || detail.Task.ID != "1A.1" ||
		!strings.Contains(detail.Content, "PRIVATE_DOMAIN_REFERENCE") || detail.ContentID != source.ContentID {
		t.Fatalf("task details not returned on demand: %#v", detail)
	}
	query["plan_task_id"] = "21.1"
	secondResult, err := runtime.Call(context.Background(), "project_context", query)
	if err != nil || secondResult.IsError {
		t.Fatalf("task with no details: %v %#v", err, secondResult)
	}
	second := secondResult.StructuredContent.(tools.ProjectContextResult).Summary.Plans.RequestedTask
	if second == nil || second.Task.ID != "21.1" || !second.Available ||
		strings.Contains(second.Content, "PRIVATE_DOMAIN_REFERENCE") {
		t.Fatalf("separate task detail leaked unrelated content: %#v", second)
	}
	query["plan_task_id"] = "1A.500"
	missing, err := runtime.Call(context.Background(), "project_context", query)
	if err != nil || missing.IsError {
		t.Fatalf("missing task should return typed diagnostics: %v %#v", err, missing)
	}
	selection := missing.StructuredContent.(tools.ProjectContextResult).Summary.Plans
	if selection.DiagnosticCount < 1 || selection.Selected != nil || selection.RequestedTask != nil {
		t.Fatalf("missing task silently inferred work: %#v", selection)
	}
	if len(summary.Summaries) > projectcontext.MaxPlanSummaryCount || summary.SummaryBytes > projectcontext.MaxPlanSummaryBytes {
		t.Fatal("MCP context exceeded plan list budget")
	}
}
