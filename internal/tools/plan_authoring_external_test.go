package tools_test

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"

	"go.mewis.me/codemcp/internal/application"
	"go.mewis.me/codemcp/internal/configformat"
	gitpkg "go.mewis.me/codemcp/internal/git"
	plandoc "go.mewis.me/codemcp/internal/plan"
	"go.mewis.me/codemcp/internal/skills"
	"go.mewis.me/codemcp/internal/tools"
	workspacestate "go.mewis.me/codemcp/internal/workspace/state"
)

type rejectingPlanAuthoringProvider struct{}

func (rejectingPlanAuthoringProvider) AuthorPlan(context.Context, map[string]any) (any, error) {
	return nil, errors.New(strings.Repeat("p", 5000))
}

type canonicalToolTestRuntime struct {
	*tools.Runtime
}

func (runtime *canonicalToolTestRuntime) Call(ctx context.Context, name string, args map[string]any) (tools.Result, error) {
	if name == tools.CreatePlanToolName {
		body, bodyOK := args["plan_content"].(string)
		order, orderOK := args["implementation_order"].(string)
		if bodyOK && orderOK && body != "" && order != "" {
			if old, err := plandoc.ParseParts(body, order); err == nil {
				worktreeID := plandoc.WorktreeIDFromContext(ctx)
				if worktreeID == "" {
					worktreeID = plandoc.MainWorktreeID
				}
				planName, _ := args["name"].(string)
				if tree, details, _, err := plandoc.ConvertLegacyPlan(old, planName, worktreeID); err == nil {
					encoded, _ := json.Marshal(tree)
					var input map[string]any
					_ = json.Unmarshal(encoded, &input)
					delete(input, "overview")
					delete(input, "worktree")
					delete(input, "name")
					delete(input, "scheduling")
					updated := make(map[string]any, len(args))
					for key, value := range args {
						updated[key] = value
					}
					delete(updated, "plan_content")
					delete(updated, "implementation_order")
					updated["plan_tree"] = input
					updated["details"] = "# " + tree.Title + "\n\n" + tree.Overview + "\n\n" + details
					updated["schema_version"] = float64(plandoc.V2SchemaVersion)
					args = updated
				}
			}
		}
	}
	return runtime.Runtime.Call(ctx, name, args)
}

func newPlanAuthoringRuntime(t *testing.T) (*canonicalToolTestRuntime, string, string) {
	t.Helper()
	t.Setenv(configformat.EnvConfigDir, t.TempDir())
	runtime := tools.NewRuntime()
	root := t.TempDir()
	item, err := runtime.Workspaces.Register(root)
	if err != nil {
		t.Fatal(err)
	}
	runtime.SetPlanAuthoringProvider(application.NewAgentPlanAuthoringProvider(runtime.Workspaces, runtime.InstructionChanges))
	return &canonicalToolTestRuntime{Runtime: runtime}, item.ID, root
}

func canonicalBoundUpdateArgs(t *testing.T, path, workspaceID, name, expectedContentID string, completeFirst bool, note string) map[string]any {
	t.Helper()
	stored, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	data, err := plandoc.ParseV2Frontmatter(stored, name, plandoc.MainWorktreeID)
	if err != nil {
		t.Fatal(err)
	}
	tree := data.Tree
	if completeFirst {
		tree.Phases[0].Tasks[0].Status = plandoc.TaskCompleted
	}
	details := data.Details
	if note != "" && !strings.Contains(details, note) {
		task := tree.Phases[0].Tasks[0]
		marker := "### Task " + task.ID + ": " + task.Title
		if !strings.Contains(details, marker) {
			t.Fatalf("bound task details missing: %q", marker)
		}
		details = strings.Replace(details, marker, marker+"\n\n"+note, 1)
	}
	encoded, err := json.Marshal(tree)
	if err != nil {
		t.Fatal(err)
	}
	var fields map[string]any
	if err := json.Unmarshal(encoded, &fields); err != nil {
		t.Fatal(err)
	}
	delete(fields, "overview")
	delete(fields, "content_ref")
	return map[string]any{
		"workspace_id": workspaceID, "mode": "update", "name": name,
		"expected_content_id": expectedContentID, "plan_tree": fields,
		"details": details,
	}
}

func TestCreatePlanToolUsesCanonicalOwnerAndReservedGuidance(t *testing.T) {
	runtime, workspaceID, root := newPlanAuthoringRuntime(t)
	schema, ok := runtime.Registry.Schema(tools.CreatePlanToolName)
	if !ok {
		t.Fatal("create_plan schema is missing")
	}
	var input map[string]any
	if err := json.Unmarshal(schema.InputSchema, &input); err != nil {
		t.Fatal(err)
	}
	if input["additionalProperties"] != false {
		t.Fatalf("create_plan input is not strict: %#v", input)
	}
	properties, _ := input["properties"].(map[string]any)
	for _, required := range []string{"workspace_id", "mode", "name", "plan_tree", "details", "schema_version"} {
		if _, ok := properties[required]; !ok {
			t.Fatalf("create_plan missing input property %q", required)
		}
	}
	var output map[string]any
	if err := json.Unmarshal(schema.OutputSchema, &output); err != nil {
		t.Fatal(err)
	}
	outputProperties, _ := output["properties"].(map[string]any)
	if _, ok := outputProperties["worktree_id"]; !ok {
		t.Fatalf("create_plan output missing worktree_id: %#v", output)
	}
	if _, ok := outputProperties["archived"]; !ok {
		t.Fatalf("create_plan output missing archived: %#v", output)
	}

	planBody, orderBody := agentPlanFixture(false)
	result, err := runtime.Call(context.Background(), tools.CreatePlanToolName, map[string]any{
		"workspace_id": workspaceID, "mode": "create", "name": "agent-plan",
		"plan_content": planBody, "implementation_order": orderBody,
	})
	if err != nil || result.IsError {
		t.Fatalf("create_plan err=%v result=%#v", err, result)
	}
	created, ok := result.StructuredContent.(application.PlanAuthoringResult)
	if !ok {
		t.Fatalf("create_plan result type=%T", result.StructuredContent)
	}
	if created.Name != "agent-plan" || created.ContentID == "" || created.PhaseCount != 1 || created.DryRun || created.Archived {
		t.Fatalf("create_plan result=%#v", created)
	}
	createdData, err := os.ReadFile(filepath.Join(workspacestate.New(root).PlansRoot(), "agent-plan.md"))
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(createdData), "name: agent-plan") ||
		!strings.Contains(string(createdData), "schema_version: 2") ||
		!strings.Contains(string(createdData), "worktree: main") {
		t.Fatalf("created plan metadata missing: %s", createdData)
	}

	listResult, err := runtime.Call(context.Background(), "list_skills", map[string]any{"workspace_id": workspaceID})
	if err != nil || listResult.IsError {
		t.Fatalf("list_skills err=%v result=%#v", err, listResult)
	}
	var listed tools.SkillsListResult
	if err := json.Unmarshal([]byte(listResult.Content[0].Text), &listed); err != nil {
		t.Fatal(err)
	}
	count := 0
	for _, skill := range listed.Skills {
		if skill.Name == skills.BuiltinCreatePlanName {
			count++
			if !skills.IsBuiltin(skill) {
				t.Fatalf("create-plan guidance is not builtin: %#v", skill)
			}
		}
	}
	if count != 1 {
		t.Fatalf("create-plan guidance count=%d inventory=%#v", count, listed.Skills)
	}
	loadedResult, err := runtime.Call(context.Background(), "load_skill", map[string]any{
		"workspace_id": workspaceID, "name": skills.BuiltinCreatePlanName, "max_bytes": 500_000,
	})
	if err != nil || loadedResult.IsError {
		t.Fatalf("load create-plan guidance err=%v result=%#v", err, loadedResult)
	}
	var loaded skills.Loaded
	if err := json.Unmarshal([]byte(loadedResult.Content[0].Text), &loaded); err != nil {
		t.Fatal(err)
	}
	for _, marker := range []string{"create_plan", "Plan Mode", "expected_content_id", "plan_view=done", "plan_execution=true", "agent_complete(status=completed)", "phase_by_phase", "until_timeout", "schema_version: 2", "plan_tree", "## Final Acceptance", "Task", "content_ref"} {
		if !strings.Contains(loaded.Content, marker) {
			t.Fatalf("create-plan guidance missing %q: %q", marker, loaded.Content)
		}
	}

	seenCreatePlan := 0
	for _, registered := range runtime.List() {
		if registered.Name == tools.CreatePlanToolName {
			seenCreatePlan++
		}
		for _, forbidden := range []string{
			"plan_list", "get_plan", "plan_status", "delete_plan", "enter_plan",
			"exit_plan", "implement_plan", "complete_plan",
		} {
			if registered.Name == forbidden {
				t.Fatalf("unexpected plan tool %q", registered.Name)
			}
		}
	}
	if seenCreatePlan != 1 {
		t.Fatalf("create_plan registrations=%d", seenCreatePlan)
	}
}

func TestCreatePlanToolIsWorkspaceBoundAndFailsClosed(t *testing.T) {
	runtime, workspaceID, root := newPlanAuthoringRuntime(t)
	otherRoot := t.TempDir()
	other, err := runtime.Workspaces.Register(otherRoot)
	if err != nil {
		t.Fatal(err)
	}
	planBody, orderBody := agentPlanFixture(false)

	ctx := tools.WithBoundWorkspace(context.Background(), workspaceID)
	result, err := runtime.Call(ctx, tools.CreatePlanToolName, map[string]any{
		"mode": "create", "name": "bound-plan", "plan_content": planBody, "implementation_order": orderBody,
	})
	if err != nil || result.IsError {
		t.Fatalf("bound create_plan err=%v result=%#v", err, result)
	}
	if _, err := os.Stat(filepath.Join(workspacestate.New(root).PlansRoot(), "bound-plan.md")); err != nil {
		t.Fatal(err)
	}

	result, err = runtime.Call(ctx, tools.CreatePlanToolName, map[string]any{
		"workspace_id": other.ID, "mode": "create", "name": "cross-plan",
		"plan_content": planBody, "implementation_order": orderBody,
	})
	if err != nil {
		t.Fatal(err)
	}
	if !result.IsError {
		t.Fatalf("cross-workspace create_plan succeeded: %#v", result)
	}
	if _, err := os.Stat(filepath.Join(workspacestate.New(otherRoot).PlansRoot(), "cross-plan.md")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("cross-workspace plan state changed: %v", err)
	}

	failClosed := tools.NewRuntime()
	blockedRoot := t.TempDir()
	blocked, err := failClosed.Workspaces.Register(blockedRoot)
	if err != nil {
		t.Fatal(err)
	}
	result, err = failClosed.Call(context.Background(), tools.CreatePlanToolName, map[string]any{
		"workspace_id": blocked.ID, "mode": "create", "name": "missing-provider",
		"plan_content": planBody, "implementation_order": orderBody,
	})
	if err != nil {
		t.Fatal(err)
	}
	if !result.IsError || len(result.Content) == 0 || !strings.Contains(result.Content[0].Text, "authoring is unavailable") {
		t.Fatalf("missing plan provider did not fail closed: %#v", result)
	}
}

func TestCreatePlanToolMapsStaleErrorsAndRedactsBodies(t *testing.T) {
	runtime, workspaceID, _ := newPlanAuthoringRuntime(t)
	var observations []tools.CallObservation
	runtime.SetCallObserver(func(value tools.CallObservation) {
		observations = append(observations, value)
	})
	const planSecret = "PLAN_BODY_SECRET_24c1"
	const orderSecret = "PLAN_ORDER_SECRET_17af"
	planBody, orderBody := agentPlanFixture(false)
	planBody = strings.Replace(planBody, "Persist safely.", "Persist safely. "+planSecret, 1)
	orderBody = strings.Replace(orderBody, "Persistence comes first.", "Persistence comes first. "+orderSecret, 1)
	args := map[string]any{
		"workspace_id": workspaceID, "mode": "create", "name": "observed-plan",
		"plan_content": planBody, "implementation_order": orderBody,
	}
	envelope := map[string]any{"name": tools.CreatePlanToolName, "arguments": args}
	ctx := tools.WithCallDetails(context.Background(), "tools/call", envelope)
	ctx = tools.WithCallRequest(ctx, map[string]any{"method": "tools/call", "params": envelope})
	result, err := runtime.Call(ctx, tools.CreatePlanToolName, args)
	if err != nil || result.IsError {
		t.Fatalf("observed create_plan err=%v result=%#v", err, result)
	}
	created := result.StructuredContent.(application.PlanAuthoringResult)

	completedPlan, completedOrder := agentPlanFixture(true)
	stale, err := runtime.Call(context.Background(), tools.CreatePlanToolName, map[string]any{
		"workspace_id": workspaceID, "mode": "update", "name": "observed-plan",
		"plan_content": completedPlan, "implementation_order": completedOrder,
		"expected_content_id": "sha256:" + strings.Repeat("0", 64),
	})
	if err != nil {
		t.Fatal(err)
	}
	if !stale.IsError || len(stale.Content) == 0 || !strings.Contains(stale.Content[0].Text, "stale") {
		t.Fatalf("stale update result=%#v current=%s", stale, created.ContentID)
	}
	encoded, err := json.Marshal(observations)
	if err != nil {
		t.Fatal(err)
	}
	for _, secret := range []string{planSecret, orderSecret} {
		if strings.Contains(string(encoded), secret) {
			t.Fatalf("plan body leaked into observations: %s", encoded)
		}
	}

	runtime.SetPlanAuthoringProvider(rejectingPlanAuthoringProvider{})
	bounded, err := runtime.Call(context.Background(), tools.CreatePlanToolName, map[string]any{
		"workspace_id": workspaceID, "mode": "create", "name": "bounded-error",
		"plan_content": planBody, "implementation_order": orderBody,
	})
	if err != nil {
		t.Fatal(err)
	}
	if !bounded.IsError || len(bounded.Content) == 0 || len([]rune(bounded.Content[0].Text)) > 1100 {
		t.Fatalf("plan authoring error is not bounded: %#v", bounded)
	}
}

func TestProjectContextRefreshesPlanSummaryAfterCanonicalAuthoring(t *testing.T) {
	runtime, workspaceID, _ := newPlanAuthoringRuntime(t)
	schema, ok := runtime.Registry.Schema("project_context")
	if !ok {
		t.Fatal("project_context schema missing")
	}
	var input map[string]any
	if err := json.Unmarshal(schema.InputSchema, &input); err != nil {
		t.Fatal(err)
	}
	properties, _ := input["properties"].(map[string]any)
	if _, ok := properties["plan_name"]; !ok {
		t.Fatalf("project_context schema missing plan_name: %#v", input)
	}
	if _, ok := properties["plan_view"]; !ok {
		t.Fatalf("project_context schema missing plan_view: %#v", input)
	}

	planBody, orderBody := agentPlanFixture(false)
	createdResult, err := runtime.Call(context.Background(), tools.CreatePlanToolName, map[string]any{
		"workspace_id": workspaceID, "mode": "create", "name": "context-plan",
		"plan_content": planBody, "implementation_order": orderBody,
	})
	if err != nil || createdResult.IsError {
		t.Fatalf("create_plan err=%v result=%#v", err, createdResult)
	}
	created := createdResult.StructuredContent.(application.PlanAuthoringResult)

	firstResult, err := runtime.Call(context.Background(), "project_context", map[string]any{
		"workspace_id": workspaceID, "include_git": false, "include_memory": false, "include_skills": false,
	})
	if err != nil || firstResult.IsError {
		t.Fatalf("initial project_context err=%v result=%#v", err, firstResult)
	}
	first := firstResult.StructuredContent.(tools.ProjectContextResult)
	if first.Summary.Plans.Inferred == nil || first.Summary.Plans.Inferred.Name != "context-plan" ||
		first.Summary.Plans.Inferred.ContentID != created.ContentID || first.Summary.Plans.Inferred.Status != "pending" {
		t.Fatalf("initial plan summary=%#v", first.Summary.Plans)
	}

	completedPlan, completedOrder := agentPlanFixture(true)
	updatedResult, err := runtime.Call(context.Background(), tools.CreatePlanToolName, map[string]any{
		"workspace_id": workspaceID, "mode": "update", "name": "context-plan",
		"plan_content": completedPlan, "implementation_order": completedOrder,
		"expected_content_id": created.ContentID,
	})
	if err != nil || updatedResult.IsError {
		t.Fatalf("update create_plan err=%v result=%#v", err, updatedResult)
	}
	updated := updatedResult.StructuredContent.(application.PlanAuthoringResult)
	if updated.ContentID == created.ContentID || !updated.Archived {
		t.Fatal("plan update did not change content identity")
	}
	activeResult, err := runtime.Call(context.Background(), "project_context", map[string]any{
		"workspace_id": workspaceID,
		"include_git":  false, "include_memory": false, "include_skills": false,
	})
	if err != nil || activeResult.IsError {
		t.Fatalf("active project_context after completion err=%v result=%#v", err, activeResult)
	}
	if active := activeResult.StructuredContent.(tools.ProjectContextResult).Summary.Plans; len(active.Summaries) != 0 || active.Inferred != nil || active.View != "active" {
		t.Fatalf("completed plan remained in active view: %#v", active)
	}

	refreshedResult, err := runtime.Call(context.Background(), "project_context", map[string]any{
		"workspace_id": workspaceID, "plan_name": "context-plan", "plan_view": "done",
		"include_git": false, "include_memory": false, "include_skills": false,
	})
	if err != nil || refreshedResult.IsError {
		t.Fatalf("refreshed project_context err=%v result=%#v", err, refreshedResult)
	}
	refreshed := refreshedResult.StructuredContent.(tools.ProjectContextResult)
	selected := refreshed.Summary.Plans.Selected
	if selected == nil || selected.Name != "context-plan" || selected.ContentID != updated.ContentID ||
		selected.Status != "completed" || selected.CompletedPhaseCount != 1 || selected.NextPhase != nil || !selected.Archived || refreshed.Summary.Plans.View != "done" {
		t.Fatalf("refreshed selected plan=%#v", selected)
	}
	if refreshed.Summary.Plans.Inferred != nil {
		t.Fatalf("completed plan was inferred for continuation: %#v", refreshed.Summary.Plans.Inferred)
	}
}

func TestProjectContextAndCreatePlanFollowPersistedShellWorktree(t *testing.T) {
	runtime, workspaceID, root := newPlanAuthoringRuntime(t)
	ctx := context.Background()
	mustPlanGit(t, ctx, root, "init")
	mustPlanGit(t, ctx, root, "config", "user.email", "test@example.com")
	mustPlanGit(t, ctx, root, "config", "user.name", "Test")
	if err := os.WriteFile(filepath.Join(root, "seed.txt"), []byte("seed\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	mustPlanGit(t, ctx, root, "add", "seed.txt")
	mustPlanGit(t, ctx, root, "commit", "-m", "seed")

	planBody, orderBody := agentPlanFixture(false)
	mainCreated, err := runtime.Call(ctx, tools.CreatePlanToolName, map[string]any{
		"workspace_id": workspaceID, "mode": "create", "name": "main-plan",
		"plan_content": planBody, "implementation_order": orderBody,
	})
	if err != nil || mainCreated.IsError {
		t.Fatalf("create main plan err=%v result=%#v", err, mainCreated)
	}

	linkedRoot := filepath.Join(root, ".cm", "worktree", "feature")
	if err := os.MkdirAll(filepath.Dir(linkedRoot), 0o700); err != nil {
		t.Fatal(err)
	}
	mustPlanGit(t, ctx, root, "worktree", "add", "-b", "feature", linkedRoot, "HEAD")
	resetResult, err := runtime.Call(ctx, "shell_reset", map[string]any{
		"workspace_id": workspaceID, "path": linkedRoot,
	})
	if err != nil || resetResult.IsError {
		t.Fatalf("shell_reset linked err=%v result=%#v", err, resetResult)
	}

	linkedEmptyResult, err := runtime.Call(ctx, "project_context", map[string]any{
		"workspace_id": workspaceID, "include_git": false, "include_memory": false, "include_skills": false,
	})
	if err != nil || linkedEmptyResult.IsError {
		t.Fatalf("linked project_context err=%v result=%#v", err, linkedEmptyResult)
	}
	linkedEmpty := linkedEmptyResult.StructuredContent.(tools.ProjectContextResult)
	if linkedEmpty.Summary.Plans.WorktreeID == "" || linkedEmpty.Summary.Plans.WorktreeID == "main" ||
		len(linkedEmpty.Summary.Plans.Summaries) != 0 {
		t.Fatalf("linked worktree leaked main plans: %#v", linkedEmpty.Summary.Plans)
	}

	linkedCreated, err := runtime.Call(ctx, tools.CreatePlanToolName, map[string]any{
		"workspace_id": workspaceID, "mode": "create", "name": "linked-plan",
		"plan_content": planBody, "implementation_order": orderBody,
	})
	if err != nil || linkedCreated.IsError {
		t.Fatalf("create linked plan err=%v result=%#v", err, linkedCreated)
	}
	linkedResult, err := runtime.Call(ctx, "project_context", map[string]any{
		"workspace_id": workspaceID, "include_git": false, "include_memory": false, "include_skills": false,
	})
	if err != nil || linkedResult.IsError {
		t.Fatalf("linked project_context after create err=%v result=%#v", err, linkedResult)
	}
	linked := linkedResult.StructuredContent.(tools.ProjectContextResult)
	if len(linked.Summary.Plans.Summaries) != 1 || linked.Summary.Plans.Summaries[0].Name != "linked-plan" {
		t.Fatalf("linked plans = %#v", linked.Summary.Plans)
	}

	resetResult, err = runtime.Call(ctx, "shell_reset", map[string]any{
		"workspace_id": workspaceID, "path": root,
	})
	if err != nil || resetResult.IsError {
		t.Fatalf("shell_reset main err=%v result=%#v", err, resetResult)
	}
	mainResult, err := runtime.Call(ctx, "project_context", map[string]any{
		"workspace_id": workspaceID, "include_git": false, "include_memory": false, "include_skills": false,
	})
	if err != nil || mainResult.IsError {
		t.Fatalf("main project_context err=%v result=%#v", err, mainResult)
	}
	main := mainResult.StructuredContent.(tools.ProjectContextResult)
	if main.Summary.Plans.WorktreeID != "main" || len(main.Summary.Plans.Summaries) != 1 ||
		main.Summary.Plans.Summaries[0].Name != "main-plan" {
		t.Fatalf("main plans = %#v", main.Summary.Plans)
	}
}

func TestProjectContextPlanExecutionBindsDeterministicNextPhase(t *testing.T) {
	runtime, workspaceID, root := newPlanAuthoringRuntime(t)
	schema, ok := runtime.Registry.Schema("project_context")
	if !ok {
		t.Fatal("project_context schema missing")
	}
	for _, marker := range []string{"plan_execution=true", "continue_next_phase=true", "preserves an existing closed binding", "current next phase", "trusted runtime identity", "workspace", "worktree", "trusted agent correlation"} {
		if !strings.Contains(schema.Description, marker) {
			t.Fatalf("project_context description missing %q: %q", marker, schema.Description)
		}
	}
	var input map[string]any
	if err := json.Unmarshal(schema.InputSchema, &input); err != nil {
		t.Fatal(err)
	}
	properties, _ := input["properties"].(map[string]any)
	if _, ok := properties["plan_execution"]; !ok {
		t.Fatalf("project_context schema missing plan_execution: %#v", input)
	}
	continuation, ok := properties["continue_next_phase"].(map[string]any)
	if !ok || continuation["type"] != "boolean" || continuation["default"] != false {
		t.Fatalf("project_context schema missing default-false continue_next_phase: %#v", input)
	}
	if _, ok := properties["plan_view"]; !ok {
		t.Fatalf("project_context schema missing plan_view: %#v", input)
	}
	for _, forbidden := range []string{"session_id", "agent_id", "phase_id", "content_id"} {
		if _, ok := properties[forbidden]; ok {
			t.Fatalf("project_context exposes caller-controlled execution identity %q", forbidden)
		}
	}

	planBody, orderBody := agentPlanFixture(false)
	createdResult, err := runtime.Call(context.Background(), tools.CreatePlanToolName, map[string]any{
		"workspace_id": workspaceID, "mode": "create", "name": "alpha-plan",
		"plan_content": planBody, "implementation_order": orderBody,
	})
	if err != nil || createdResult.IsError {
		t.Fatalf("create alpha plan err=%v result=%#v", err, createdResult)
	}
	created := createdResult.StructuredContent.(application.PlanAuthoringResult)
	before := workspaceStateFiles(t, root)

	ctx := tools.WithMCPSessionID(context.Background(), "execution-inferred")
	firstResult, err := runtime.Call(ctx, "project_context", map[string]any{
		"workspace_id": workspaceID, "plan_execution": true,
		"include_git": false, "include_memory": false, "include_skills": false,
	})
	if err != nil || firstResult.IsError {
		t.Fatalf("inferred execution context err=%v result=%#v", err, firstResult)
	}
	first := firstResult.StructuredContent.(tools.ProjectContextResult)
	binding := first.Summary.PlanExecution
	if binding == nil || binding.WorkspaceID != workspaceID || binding.PlanName != "alpha-plan" ||
		binding.BaselineContentID != created.ContentID || binding.Phase.ID != "1A" || binding.Phase.Title != "Persist state" || binding.Phase.Completed {
		t.Fatalf("execution binding=%#v created=%#v", binding, created)
	}

	repeatedResult, err := runtime.Call(ctx, "project_context", map[string]any{
		"workspace_id": workspaceID, "plan_execution": true,
		"include_git": false, "include_memory": false, "include_skills": false,
	})
	if err != nil || repeatedResult.IsError {
		t.Fatalf("repeated execution context err=%v result=%#v", err, repeatedResult)
	}
	repeated := repeatedResult.StructuredContent.(tools.ProjectContextResult)
	if repeated.Summary.PlanExecution == nil || *repeated.Summary.PlanExecution != *binding {
		t.Fatalf("repeated binding=%#v want=%#v", repeated.Summary.PlanExecution, binding)
	}
	expectedFiles := append(append([]string{}, before...), "plan-execution-leases/main.lease", "plan-execution-leases/main.owner.lock")
	slices.Sort(expectedFiles)
	if after := workspaceStateFiles(t, root); !slices.Equal(expectedFiles, after) {
		t.Fatalf("execution lease marker missing or unexpected worktree changes: before=%v after=%v", before, after)
	}
}

func TestProjectContextPlanExecutionFailsClosedForAmbiguityCompletionAndConflicts(t *testing.T) {
	runtime, workspaceID, _ := newPlanAuthoringRuntime(t)
	planBody, orderBody := agentPlanFixture(false)
	for _, name := range []string{"alpha-plan", "beta-plan"} {
		result, err := runtime.Call(context.Background(), tools.CreatePlanToolName, map[string]any{
			"workspace_id": workspaceID, "mode": "create", "name": name,
			"plan_content": planBody, "implementation_order": orderBody,
		})
		if err != nil || result.IsError {
			t.Fatalf("create %s err=%v result=%#v", name, err, result)
		}
	}

	missingIdentity, err := runtime.Call(context.Background(), "project_context", map[string]any{
		"workspace_id": workspaceID, "plan_name": "alpha-plan", "plan_execution": true,
		"include_git": false, "include_memory": false, "include_skills": false,
	})
	assertToolErrorContains(t, missingIdentity, err, "trusted runtime identity")

	doneCreated, err := runtime.Call(context.Background(), tools.CreatePlanToolName, map[string]any{
		"workspace_id": workspaceID, "mode": "create", "name": "done-plan",
		"plan_content": planBody, "implementation_order": orderBody,
	})
	if err != nil || doneCreated.IsError {
		t.Fatalf("create done plan err=%v result=%#v", err, doneCreated)
	}
	doneID := doneCreated.StructuredContent.(application.PlanAuthoringResult).ContentID
	completedPlan, completedOrder := agentPlanFixture(true)
	doneUpdated, err := runtime.Call(context.Background(), tools.CreatePlanToolName, map[string]any{
		"workspace_id": workspaceID, "mode": "update", "name": "done-plan",
		"plan_content": completedPlan, "implementation_order": completedOrder, "expected_content_id": doneID,
	})
	if err != nil || doneUpdated.IsError {
		t.Fatalf("complete done plan err=%v result=%#v", err, doneUpdated)
	}
	fallbackCtx := tools.WithCallSource(context.Background(), "tunnel")
	fallbackCtx = tools.WithApprovalCorrelation(fallbackCtx, "apc-plan-fallback", "apr-plan-fallback")
	fallback, err := runtime.Call(fallbackCtx, "project_context", map[string]any{
		"workspace_id": workspaceID, "plan_name": "alpha-plan", "plan_execution": true,
		"include_git": false, "include_memory": false, "include_skills": false,
	})
	if err != nil || fallback.IsError {
		t.Fatalf("trusted correlation fallback err=%v result=%#v", err, fallback)
	}
	if binding := fallback.StructuredContent.(tools.ProjectContextResult).Summary.PlanExecution; binding == nil || binding.PlanName != "alpha-plan" {
		t.Fatalf("trusted correlation fallback binding=%#v", binding)
	}

	ambiguousCtx := tools.WithMCPSessionID(context.Background(), "execution-ambiguous")
	ambiguous, err := runtime.Call(ambiguousCtx, "project_context", map[string]any{
		"workspace_id": workspaceID, "plan_execution": true,
		"include_git": false, "include_memory": false, "include_skills": false,
	})
	assertToolErrorContains(t, ambiguous, err, "exact plan_name")

	exactCtx := fallbackCtx
	exact, err := runtime.Call(exactCtx, "project_context", map[string]any{
		"workspace_id": workspaceID, "plan_name": "alpha-plan", "plan_execution": true,
		"include_git": false, "include_memory": false, "include_skills": false,
	})
	if err != nil || exact.IsError {
		t.Fatalf("exact execution context err=%v result=%#v", err, exact)
	}
	selected := exact.StructuredContent.(tools.ProjectContextResult).Summary.PlanExecution
	if selected == nil || selected.PlanName != "alpha-plan" {
		t.Fatalf("exact binding=%#v", selected)
	}
	conflict, err := runtime.Call(exactCtx, "project_context", map[string]any{
		"workspace_id": workspaceID, "plan_name": "beta-plan", "plan_execution": true,
		"include_git": false, "include_memory": false, "include_skills": false,
	})
	assertToolErrorContains(t, conflict, err, "already bound")

	doneCtx := tools.WithMCPSessionID(context.Background(), "execution-done")
	doneLookup, err := runtime.Call(doneCtx, "project_context", map[string]any{
		"workspace_id": workspaceID, "plan_name": "done-plan", "plan_view": "done",
		"include_git": false, "include_memory": false, "include_skills": false,
	})
	if err != nil || doneLookup.IsError {
		t.Fatalf("archived plan lookup err=%v result=%#v", err, doneLookup)
	}
	if selected := doneLookup.StructuredContent.(tools.ProjectContextResult).Summary.Plans.Selected; selected == nil || !selected.Archived || selected.Status != "completed" {
		t.Fatalf("archived plan lookup=%#v", selected)
	}
	done, err := runtime.Call(doneCtx, "project_context", map[string]any{
		"workspace_id": workspaceID, "plan_name": "done-plan", "plan_view": "done", "plan_execution": true,
		"include_git": false, "include_memory": false, "include_skills": false,
	})
	assertToolErrorContains(t, done, err, "plan_execution requires plan_view=active")
}

func TestCreatePlanExecutionProgressClosesOnlyAfterSuccessfulCanonicalWrite(t *testing.T) {
	runtime, workspaceID, _ := newPlanAuthoringRuntime(t)
	planBody, orderBody := agentTwoPhasePlanFixture(false, false, "")
	createdResult, err := runtime.Call(context.Background(), tools.CreatePlanToolName, map[string]any{
		"workspace_id": workspaceID, "mode": "create", "name": "progress-plan",
		"plan_content": planBody, "implementation_order": orderBody,
	})
	if err != nil || createdResult.IsError {
		t.Fatalf("create plan err=%v result=%#v", err, createdResult)
	}
	created := createdResult.StructuredContent.(application.PlanAuthoringResult)
	ctx := tools.WithMCPSessionID(context.Background(), "progress-session")
	boundResult, err := runtime.Call(ctx, "project_context", map[string]any{
		"workspace_id": workspaceID, "plan_name": "progress-plan", "plan_execution": true,
		"include_git": false, "include_memory": false, "include_skills": false,
	})
	if err != nil || boundResult.IsError {
		t.Fatalf("bind execution err=%v result=%#v", err, boundResult)
	}

	editedArgs := canonicalBoundUpdateArgs(t, created.Path, workspaceID, "progress-plan", created.ContentID, false, "Bound task clarification.")
	editedArgs["dry_run"] = true
	dryRun, err := runtime.Call(ctx, tools.CreatePlanToolName, editedArgs)
	if err != nil || dryRun.IsError {
		t.Fatalf("dry-run update err=%v result=%#v", err, dryRun)
	}
	staleArgs := canonicalBoundUpdateArgs(t, created.Path, workspaceID, "progress-plan", "sha256:"+strings.Repeat("0", 64), false, "Bound task clarification.")
	stale, err := runtime.Call(ctx, tools.CreatePlanToolName, staleArgs)
	assertToolErrorContains(t, stale, err, "baseline revision is stale")

	runtime.SetPlanAuthoringProvider(rejectingPlanAuthoringProvider{})
	providerArgs := canonicalBoundUpdateArgs(t, created.Path, workspaceID, "progress-plan", created.ContentID, false, "Bound task clarification.")
	providerFailure, err := runtime.Call(ctx, tools.CreatePlanToolName, providerArgs)
	if err != nil {
		t.Fatal(err)
	}
	if !providerFailure.IsError {
		t.Fatalf("provider failure unexpectedly succeeded: %#v", providerFailure)
	}
	runtime.SetPlanAuthoringProvider(application.NewAgentPlanAuthoringProvider(runtime.Workspaces, runtime.InstructionChanges))

	editArgs := canonicalBoundUpdateArgs(t, created.Path, workspaceID, "progress-plan", created.ContentID, false, "Bound task clarification.")
	editResult, err := runtime.Call(ctx, tools.CreatePlanToolName, editArgs)
	if err != nil || editResult.IsError {
		t.Fatalf("non-progress update err=%v result=%#v", err, editResult)
	}
	edited := editResult.StructuredContent.(application.PlanAuthoringResult)
	completedArgs := canonicalBoundUpdateArgs(t, created.Path, workspaceID, "progress-plan", edited.ContentID, true, "Bound task clarification.")
	completedResult, err := runtime.Call(ctx, tools.CreatePlanToolName, completedArgs)
	if err != nil || completedResult.IsError {
		t.Fatalf("phase completion update err=%v result=%#v", err, completedResult)
	}
	completed := completedResult.StructuredContent.(application.PlanAuthoringResult)
	if completed.CompletedPhaseCount != 1 || completed.NextPhase == nil || completed.NextPhase.ID != "1B" {
		t.Fatalf("completed result=%#v", completed)
	}
	afterCloseArgs := canonicalBoundUpdateArgs(t, created.Path, workspaceID, "progress-plan", completed.ContentID, true, "After close edit.")
	afterClose, err := runtime.Call(ctx, tools.CreatePlanToolName, afterCloseArgs)
	assertToolErrorContains(t, afterClose, err, "already closed")
}

func TestCreatePlanExecutionRejectsMultiplePhaseCompletion(t *testing.T) {
	runtime, workspaceID, _ := newPlanAuthoringRuntime(t)
	planBody, orderBody := agentTwoPhasePlanFixture(false, false, "")
	createdResult, err := runtime.Call(context.Background(), tools.CreatePlanToolName, map[string]any{
		"workspace_id": workspaceID, "mode": "create", "name": "single-phase-plan",
		"plan_content": planBody, "implementation_order": orderBody,
	})
	if err != nil || createdResult.IsError {
		t.Fatalf("create plan err=%v result=%#v", err, createdResult)
	}
	created := createdResult.StructuredContent.(application.PlanAuthoringResult)
	ctx := tools.WithMCPSessionID(context.Background(), "single-phase-session")
	boundResult, err := runtime.Call(ctx, "project_context", map[string]any{
		"workspace_id": workspaceID, "plan_name": "single-phase-plan", "plan_execution": true,
		"include_git": false, "include_memory": false, "include_skills": false,
	})
	if err != nil || boundResult.IsError {
		t.Fatalf("bind execution err=%v result=%#v", err, boundResult)
	}
	multiPlan, multiOrder := agentTwoPhasePlanFixture(true, true, "")
	result, err := runtime.Call(ctx, tools.CreatePlanToolName, map[string]any{
		"workspace_id": workspaceID, "mode": "update", "name": "single-phase-plan",
		"plan_content": multiPlan, "implementation_order": multiOrder,
		"expected_content_id": created.ContentID,
	})
	assertToolErrorContains(t, result, err, "only bound phase")
}

func TestPlanExecutionEndToEndRequiresPersistedProgressBeforeCompletion(t *testing.T) {
	runtime, workspaceID, _ := newPlanAuthoringRuntime(t)
	planBody, orderBody := agentTwoPhasePlanFixture(false, false, "")
	createdResult, err := runtime.Call(context.Background(), tools.CreatePlanToolName, map[string]any{
		"workspace_id": workspaceID, "mode": "create", "name": "e2e-plan",
		"plan_content": planBody, "implementation_order": orderBody,
	})
	if err != nil || createdResult.IsError {
		t.Fatalf("create plan err=%v result=%#v", err, createdResult)
	}
	created := createdResult.StructuredContent.(application.PlanAuthoringResult)
	ctx := planCompletionContext("e2e-session", "e2e")
	bound, err := runtime.Call(ctx, "project_context", map[string]any{
		"workspace_id": workspaceID, "plan_name": "e2e-plan", "plan_execution": true,
		"include_git": false, "include_memory": false, "include_skills": false,
	})
	if err != nil || bound.IsError {
		t.Fatalf("bind execution err=%v result=%#v", err, bound)
	}

	premature, err := runtime.Call(ctx, tools.AgentCompleteToolName, map[string]any{
		"workspace_id": workspaceID, "status": "completed", "title": "Phase finished",
	})
	assertToolErrorContains(t, premature, err, "not persisted as completed")

	completedPlan, completedOrder := agentTwoPhasePlanFixture(true, false, "")
	updatedResult, err := runtime.Call(ctx, tools.CreatePlanToolName, map[string]any{
		"workspace_id": workspaceID, "mode": "update", "name": "e2e-plan",
		"plan_content": completedPlan, "implementation_order": completedOrder,
		"expected_content_id": created.ContentID,
	})
	if err != nil || updatedResult.IsError {
		t.Fatalf("persist progress err=%v result=%#v", err, updatedResult)
	}
	updated := updatedResult.StructuredContent.(application.PlanAuthoringResult)
	if updated.CompletedPhaseCount != 1 || updated.NextPhase == nil || updated.NextPhase.ID != "1B" {
		t.Fatalf("unexpected progress result=%#v", updated)
	}

	completed, err := runtime.Call(ctx, tools.AgentCompleteToolName, map[string]any{
		"workspace_id": workspaceID, "status": "completed", "title": "Phase finished",
	})
	if err != nil || completed.IsError {
		t.Fatalf("agent_complete after progress err=%v result=%#v", err, completed)
	}
}

func TestPlanExecutionStaleRetryRefreshesSameBoundPhase(t *testing.T) {
	runtime, workspaceID, _ := newPlanAuthoringRuntime(t)
	planBody, orderBody := agentTwoPhasePlanFixture(false, false, "")
	createdResult, err := runtime.Call(context.Background(), tools.CreatePlanToolName, map[string]any{
		"workspace_id": workspaceID, "mode": "create", "name": "stale-retry-plan",
		"plan_content": planBody, "implementation_order": orderBody,
	})
	if err != nil || createdResult.IsError {
		t.Fatalf("create plan err=%v result=%#v", err, createdResult)
	}
	created := createdResult.StructuredContent.(application.PlanAuthoringResult)
	ctx := tools.WithMCPSessionID(context.Background(), "stale-retry-session")
	bound, err := runtime.Call(ctx, "project_context", map[string]any{
		"workspace_id": workspaceID, "plan_name": "stale-retry-plan", "plan_execution": true,
		"include_git": false, "include_memory": false, "include_skills": false,
	})
	if err != nil || bound.IsError {
		t.Fatalf("bind execution err=%v result=%#v", err, bound)
	}

	externalArgs := canonicalBoundUpdateArgs(t, created.Path, workspaceID, "stale-retry-plan", created.ContentID, false, "External owner detail update.")
	externalResult, err := runtime.Call(ctx, tools.CreatePlanToolName, externalArgs)
	if err != nil || externalResult.IsError {
		t.Fatalf("external canonical edit err=%v result=%#v", err, externalResult)
	}
	external := externalResult.StructuredContent.(application.PlanAuthoringResult)

	staleArgs := canonicalBoundUpdateArgs(t, created.Path, workspaceID, "stale-retry-plan", created.ContentID, true, "")
	stale, err := runtime.Call(ctx, tools.CreatePlanToolName, staleArgs)
	assertToolErrorContains(t, stale, err, "baseline")

	refreshedResult, err := runtime.Call(ctx, "project_context", map[string]any{
		"workspace_id": workspaceID, "plan_name": "stale-retry-plan", "plan_execution": true,
		"include_git": false, "include_memory": false, "include_skills": false,
	})
	if err != nil || refreshedResult.IsError {
		t.Fatalf("refresh execution binding err=%v result=%#v", err, refreshedResult)
	}
	refreshed := refreshedResult.StructuredContent.(tools.ProjectContextResult).Summary.PlanExecution
	if refreshed == nil || refreshed.BaselineContentID != external.ContentID || refreshed.Phase.ID != "1A" {
		t.Fatalf("refreshed binding=%#v external=%#v", refreshed, external)
	}
	retryArgs := canonicalBoundUpdateArgs(t, created.Path, workspaceID, "stale-retry-plan", external.ContentID, true, "")
	retry, err := runtime.Call(ctx, tools.CreatePlanToolName, retryArgs)
	if err != nil || retry.IsError {
		t.Fatalf("retry progress err=%v result=%#v", err, retry)
	}
}

func TestPlanExecutionConcurrentSessionsCannotBothCloseSameBaselinePhase(t *testing.T) {
	runtime, workspaceID, _ := newPlanAuthoringRuntime(t)
	planBody, orderBody := agentTwoPhasePlanFixture(false, false, "")
	createdResult, err := runtime.Call(context.Background(), tools.CreatePlanToolName, map[string]any{
		"workspace_id": workspaceID, "mode": "create", "name": "race-plan",
		"plan_content": planBody, "implementation_order": orderBody,
	})
	if err != nil || createdResult.IsError {
		t.Fatalf("create plan err=%v result=%#v", err, createdResult)
	}
	created := createdResult.StructuredContent.(application.PlanAuthoringResult)
	contexts := []context.Context{
		tools.WithMCPSessionID(context.Background(), "race-session-a"),
		tools.WithMCPSessionID(context.Background(), "race-session-b"),
	}
	for index, ctx := range contexts {
		result, err := runtime.Call(ctx, "project_context", map[string]any{
			"workspace_id": workspaceID, "plan_name": "race-plan", "plan_execution": true,
			"include_git": false, "include_memory": false, "include_skills": false,
		})
		if index == 0 {
			if err != nil || result.IsError {
				t.Fatalf("first owner binding failed: %v %#v", err, result)
			}
		} else {
			assertToolErrorContains(t, result, err, "worktree_owned_by_another_session")
		}
	}
	completedPlan, completedOrder := agentTwoPhasePlanFixture(true, false, "")
	type outcome struct {
		result tools.Result
		err    error
	}
	outcomes := make(chan outcome, 2)
	var wg sync.WaitGroup
	for _, ctx := range contexts {
		wg.Add(1)
		go func(ctx context.Context) {
			defer wg.Done()
			result, err := runtime.Call(ctx, tools.CreatePlanToolName, map[string]any{
				"workspace_id": workspaceID, "mode": "update", "name": "race-plan",
				"plan_content": completedPlan, "implementation_order": completedOrder,
				"expected_content_id": created.ContentID,
			})
			outcomes <- outcome{result: result, err: err}
		}(ctx)
	}
	wg.Wait()
	close(outcomes)
	successes, failures := 0, 0
	for value := range outcomes {
		if value.err == nil && !value.result.IsError {
			successes++
		} else {
			failures++
		}
	}
	if successes != 1 || failures != 1 {
		t.Fatalf("concurrent progress successes=%d failures=%d, want 1/1", successes, failures)
	}
}

func TestPlanExecutionBindingsAreIsolatedByWorkspaceWithinOneSession(t *testing.T) {
	runtime, workspaceA, _ := newPlanAuthoringRuntime(t)
	otherRoot := t.TempDir()
	other, err := runtime.Workspaces.Register(otherRoot)
	if err != nil {
		t.Fatal(err)
	}
	runtime.SetPlanAuthoringProvider(application.NewAgentPlanAuthoringProvider(runtime.Workspaces, runtime.InstructionChanges))
	planBody, orderBody := agentTwoPhasePlanFixture(false, false, "")
	for _, target := range []struct{ workspace, name string }{{workspaceA, "workspace-a-plan"}, {other.ID, "workspace-b-plan"}} {
		result, err := runtime.Call(context.Background(), tools.CreatePlanToolName, map[string]any{
			"workspace_id": target.workspace, "mode": "create", "name": target.name,
			"plan_content": planBody, "implementation_order": orderBody,
		})
		if err != nil || result.IsError {
			t.Fatalf("create %s err=%v result=%#v", target.name, err, result)
		}
	}
	ctx := tools.WithMCPSessionID(context.Background(), "shared-workspace-session")
	for _, target := range []struct{ workspace, name string }{{workspaceA, "workspace-a-plan"}, {other.ID, "workspace-b-plan"}} {
		result, err := runtime.Call(ctx, "project_context", map[string]any{
			"workspace_id": target.workspace, "plan_name": target.name, "plan_execution": true,
			"include_git": false, "include_memory": false, "include_skills": false,
		})
		if err != nil || result.IsError {
			t.Fatalf("bind %s err=%v result=%#v", target.name, err, result)
		}
	}
}

func TestPlanExecutionBindingLossAcrossRuntimeRestartDoesNotMutatePersistedProgress(t *testing.T) {
	runtime, workspaceID, root := newPlanAuthoringRuntime(t)
	planBody, orderBody := agentTwoPhasePlanFixture(false, false, "")
	createdResult, err := runtime.Call(context.Background(), tools.CreatePlanToolName, map[string]any{
		"workspace_id": workspaceID, "mode": "create", "name": "restart-plan",
		"plan_content": planBody, "implementation_order": orderBody,
	})
	if err != nil || createdResult.IsError {
		t.Fatalf("create plan err=%v result=%#v", err, createdResult)
	}
	created := createdResult.StructuredContent.(application.PlanAuthoringResult)
	ctx := tools.WithMCPSessionID(context.Background(), "runtime-before-restart")
	bound, err := runtime.Call(ctx, "project_context", map[string]any{
		"workspace_id": workspaceID, "plan_name": "restart-plan", "plan_execution": true,
		"include_git": false, "include_memory": false, "include_skills": false,
	})
	if err != nil || bound.IsError {
		t.Fatalf("bind before restart err=%v result=%#v", err, bound)
	}

	restarted := tools.NewRuntime()
	item, err := restarted.Workspaces.Register(root)
	if err != nil {
		t.Fatal(err)
	}
	restarted.SetPlanAuthoringProvider(application.NewAgentPlanAuthoringProvider(restarted.Workspaces, restarted.InstructionChanges))
	readResult, err := restarted.Call(context.Background(), "project_context", map[string]any{
		"workspace_id": item.ID, "plan_name": "restart-plan",
		"include_git": false, "include_memory": false, "include_skills": false,
	})
	if err != nil || readResult.IsError {
		t.Fatalf("read after restart err=%v result=%#v", err, readResult)
	}
	selected := readResult.StructuredContent.(tools.ProjectContextResult).Summary.Plans.Selected
	if selected == nil || selected.ContentID != created.ContentID || selected.CompletedPhaseCount != 0 || selected.NextPhase == nil || selected.NextPhase.ID != "1A" {
		t.Fatalf("persisted progress changed across runtime restart: %#v", selected)
	}
	newCtx := tools.WithMCPSessionID(context.Background(), "runtime-after-restart")
	rebound, err := restarted.Call(newCtx, "project_context", map[string]any{
		"workspace_id": item.ID, "plan_name": "restart-plan", "plan_execution": true,
		"include_git": false, "include_memory": false, "include_skills": false,
	})
	assertToolErrorContains(t, rebound, err, "durable execution lease")
	staleMutation, mutationErr := restarted.Call(newCtx, tools.CreatePlanToolName, map[string]any{
		"workspace_id": item.ID, "name": "restart-plan", "mode": "update",
		"plan_content": planBody, "implementation_order": orderBody,
		"expected_content_id": created.ContentID,
	})
	assertToolErrorContains(t, staleMutation, mutationErr, "worktree execution lease is uncertain")
}

func TestFinalPhaseCompletionAdmitsTerminalAcceptanceBinding(t *testing.T) {
	runtime, workspaceID, _ := newPlanAuthoringRuntime(t)
	planBody, orderBody := finalPhasePlanFixture(false, false)
	createdResult, err := runtime.Call(context.Background(), tools.CreatePlanToolName, map[string]any{
		"workspace_id": workspaceID, "mode": "create", "name": "final-phase-plan",
		"plan_content": planBody, "implementation_order": orderBody,
	})
	if err != nil || createdResult.IsError {
		t.Fatalf("create plan err=%v result=%#v", err, createdResult)
	}
	created := createdResult.StructuredContent.(application.PlanAuthoringResult)
	ctx := planCompletionContext("final-phase-session", "final")
	bound, err := runtime.Call(ctx, "project_context", map[string]any{
		"workspace_id": workspaceID, "plan_name": "final-phase-plan", "plan_execution": true,
		"include_git": false, "include_memory": false, "include_skills": false,
	})
	if err != nil || bound.IsError {
		t.Fatalf("bind final phase err=%v result=%#v", err, bound)
	}
	completedPlan, completedOrder := finalPhasePlanFixture(true, false)
	updatedResult, err := runtime.Call(ctx, tools.CreatePlanToolName, map[string]any{
		"workspace_id": workspaceID, "mode": "update", "name": "final-phase-plan",
		"plan_content": completedPlan, "implementation_order": completedOrder,
		"expected_content_id": created.ContentID,
	})
	if err != nil || updatedResult.IsError {
		t.Fatalf("complete final phase err=%v result=%#v", err, updatedResult)
	}
	updated := updatedResult.StructuredContent.(application.PlanAuthoringResult)
	if updated.CompletedPhaseCount != 1 || updated.NextPhase != nil || updated.Status == "completed" {
		t.Fatalf("terminal acceptance should remain independent: %#v", updated)
	}
	completed, err := runtime.Call(ctx, tools.AgentCompleteToolName, map[string]any{
		"workspace_id": workspaceID, "status": "completed", "title": "Final phase finished",
	})
	if err != nil || completed.IsError {
		t.Fatalf("agent_complete after final phase err=%v result=%#v", err, completed)
	}
	newSession := tools.WithMCPSessionID(context.Background(), "after-final-session")
	finalAcceptance, err := runtime.Call(newSession, "project_context", map[string]any{
		"workspace_id": workspaceID, "plan_name": "final-phase-plan", "plan_execution": true,
		"include_git": false, "include_memory": false, "include_skills": false,
	})
	if err != nil || finalAcceptance.IsError {
		t.Fatalf("bind terminal acceptance err=%v result=%#v", err, finalAcceptance)
	}
	binding := finalAcceptance.StructuredContent.(tools.ProjectContextResult).Summary.PlanExecution
	if binding == nil || binding.PlanName != "final-phase-plan" || binding.Closed || binding.Phase.ID == "1A" {
		t.Fatalf("terminal acceptance binding=%#v", binding)
	}
}

func planCompletionContext(session, suffix string) context.Context {
	ctx := tools.WithMCPSessionID(context.Background(), session)
	ctx = tools.WithCallSource(ctx, "stdio")
	return tools.WithApprovalCorrelation(ctx, "apc_"+suffix, "apr_"+suffix)
}

func finalPhasePlanFixture(phaseComplete, terminalComplete bool) (string, string) {
	phase, terminal := " ", " "
	if phaseComplete {
		phase = "x"
	}
	if terminalComplete {
		terminal = "x"
	}
	return "# Final phase plan\n\n## Goal\nFinish one phase.\n\n## Phase 1A - Finish work\n\n- [" + phase + "] Finish the work.\n\n## Acceptance\nWork is implemented.",
		"## Execution rules\nComplete the phase.\n\n## Why this order\nThere is one phase.\n\n## Ordered phases\n\n- [" + phase + "] Phase 1A - Finish work\n\n## Terminal acceptance\n\n- [" + terminal + "] Final acceptance is independently complete."
}

func assertToolErrorContains(t *testing.T, result tools.Result, err error, expected string) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
	if !result.IsError || len(result.Content) == 0 || !strings.Contains(result.Content[0].Text, expected) {
		t.Fatalf("tool result=%#v, want error containing %q", result, expected)
	}
}

func workspaceStateFiles(t *testing.T, root string) []string {
	t.Helper()
	stateRoot := filepath.Join(root, workspacestate.DirectoryName)
	files := []string{}
	err := filepath.WalkDir(stateRoot, func(path string, entry os.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if entry.IsDir() {
			return nil
		}
		relative, err := filepath.Rel(stateRoot, path)
		if err != nil {
			return err
		}
		files = append(files, filepath.ToSlash(relative))
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	slices.Sort(files)
	return files
}

func mustPlanGit(t *testing.T, ctx context.Context, cwd string, args ...string) {
	t.Helper()
	result, err := gitpkg.OrThrow(ctx, cwd, args...)
	if err != nil {
		t.Fatalf("git %v: %v\nstdout=%s\nstderr=%s", args, err, result.Stdout, result.Stderr)
	}
}

func agentPlanFixture(completed bool) (string, string) {
	mark := " "
	if completed {
		mark = "x"
	}
	return "# Persisted plan\n\n## Goal\nPersist safely.\n\n## Phase 1A - Persist state\n\n- [" + mark + "] Persist the state.\n\n## Acceptance\nState is durable.",
		"## Execution rules\nComplete the phase.\n\n## Why this order\nPersistence comes first.\n\n## Ordered phases\n\n- [" + mark + "] Phase 1A - Persist state\n\n## Terminal acceptance\n\n- [" + mark + "] Durable-state validation passes."
}

func agentTwoPhasePlanFixture(firstDone, secondDone bool, futureNote string) (string, string) {
	first, second := " ", " "
	if firstDone {
		first = "x"
	}
	if secondDone {
		second = "x"
	}
	plan := "# Persisted plan\n\n## Goal\nPersist safely.\n\n## Phase 1A - Persist state\n\n- [" + first + "] Persist the state.\n\n## Phase 1B - Verify state\n\n- [" + second + "] Verify the state."
	if futureNote != "" {
		plan += "\n\n" + futureNote + "."
	}
	plan += "\n\n## Acceptance\nState is durable."
	order := "## Execution rules\nComplete one phase.\n\n## Why this order\nPersistence comes first.\n\n## Ordered phases\n\n- [" + first + "] Phase 1A - Persist state\n- [" + second + "] Phase 1B - Verify state\n\n## Terminal acceptance\n\n- [ ] Durable-state validation passes."
	return plan, order
}
