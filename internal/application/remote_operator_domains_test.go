package application

import (
	"encoding/json"
	"path/filepath"
	"testing"

	"go.mewis.me/codemcp/internal/capability"
	agentcompletion "go.mewis.me/codemcp/internal/history/completion"
	shellruntime "go.mewis.me/codemcp/internal/runtime/shell"
	"go.mewis.me/codemcp/internal/workspace"
)

func TestDesktopExecutionProcessCompletionDomainWorkspaceBound(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	manager := workspace.NewManager(filepath.Join(t.TempDir(), "workspaces.json"))
	first, err := manager.Register(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	second, err := manager.Register(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	completions, err := agentcompletion.NewWorkspaceService(manager, agentcompletion.Options{})
	if err != nil {
		t.Fatal(err)
	}
	defer completions.Close()
	rec, _, err := completions.Accept(agentcompletion.Identity{AgentID: "0123456789abcdef", Source: "test"},
		agentcompletion.Input{WorkspaceID: first.ID, Status: agentcompletion.StatusCompleted, Title: "Completed task"})
	if err != nil {
		t.Fatal(err)
	}
	hub := shellruntime.NewExecutionHub()
	defer hub.Close()
	execution, err := hub.Begin(shellruntime.ExecutionInput{WorkspaceID: first.ID, Tool: "run_command", Command: "pwd", CWD: first.Path})
	if err != nil {
		t.Fatal(err)
	}
	listed := hub.List(first.ID, 10)
	if len(listed) != 1 {
		t.Fatalf("execution list %#v", listed)
	}
	executionID := listed[0].ID
	_ = execution
	dispatcher := NewDispatcher()
	if err := BindRemoteOperatorOperations(dispatcher, RemoteOperatorServices{Executions: hub, Completions: completions}); err != nil {
		t.Fatal(err)
	}
	invoke := func(operation capability.ID, input any) (any, error) {
		t.Helper()
		raw, err := json.Marshal(input)
		if err != nil {
			t.Fatal(err)
		}
		var typed any
		switch operation {
		case capability.ExecutionList, capability.ExecutionView, capability.ExecutionFeed:
			var value ExecutionOperatorInput
			if err := json.Unmarshal(raw, &value); err != nil {
				t.Fatal(err)
			}
			typed = value
		case capability.CompletionList, capability.CompletionCurrent, capability.CompletionDoctor, capability.CompletionFeed:
			var value CompletionWorkspaceInput
			if err := json.Unmarshal(raw, &value); err != nil {
				t.Fatal(err)
			}
			typed = value
		case capability.CompletionView:
			var value CompletionDetailInput
			if err := json.Unmarshal(raw, &value); err != nil {
				t.Fatal(err)
			}
			typed = value
		case capability.ProcessClear:
			var value ProcessInput
			if err := json.Unmarshal(raw, &value); err != nil {
				t.Fatal(err)
			}
			typed = value
		default:
			t.Fatalf("unsupported test operation %s", operation)
		}
		result, err := dispatcher.Dispatch(t.Context(), DispatchRequest{Operation: operation, Input: typed})
		if err != nil {
			return nil, err
		}
		return result.Value, nil
	}
	for _, testcase := range []struct {
		operation capability.ID
		input     any
	}{
		{capability.ExecutionList, map[string]any{"workspace_id": first.ID, "limit": 10}},
		{capability.ExecutionView, map[string]any{"workspace_id": first.ID, "execution_id": executionID}},
		{capability.ExecutionFeed, map[string]any{"workspace_id": first.ID}},
		{capability.CompletionList, map[string]any{"workspace_id": first.ID, "limit": 10}},
		{capability.CompletionView, map[string]any{"workspace_id": first.ID, "id": rec.ID}},
		{capability.CompletionCurrent, map[string]any{"workspace_id": first.ID}},
		{capability.CompletionDoctor, map[string]any{"workspace_id": first.ID}},
		{capability.CompletionFeed, map[string]any{"workspace_id": first.ID, "limit": 10}},
	} {
		if _, err := invoke(testcase.operation, testcase.input); err != nil {
			t.Fatalf("%s canonical read failed: %v", testcase.operation, err)
		}
	}
	foreign, err := invoke(capability.ExecutionList, map[string]any{"workspace_id": second.ID})
	if err != nil {
		t.Fatal(err)
	}
	if rows, ok := foreign.([]shellruntime.ExecutionInfo); !ok || len(rows) != 0 {
		t.Fatalf("foreign execution leak: %#v", foreign)
	}
	for _, testcase := range []struct {
		operation capability.ID
		input     any
	}{
		{capability.ExecutionView, map[string]any{"workspace_id": second.ID, "execution_id": executionID}},
		{capability.CompletionView, map[string]any{"workspace_id": second.ID, "id": rec.ID}},
		{capability.ExecutionList, map[string]any{"workspace_id": ""}},
		{capability.CompletionList, map[string]any{"workspace_id": ""}},
		{capability.CompletionFeed, map[string]any{"workspace_id": ""}},
		{capability.ProcessClear, map[string]any{"workspace_id": first.ID, "id": "process_missing"}},
	} {
		if _, err := invoke(testcase.operation, testcase.input); err == nil {
			t.Fatalf("%s accepted foreign, invalid or unavailable operation", testcase.operation)
		}
	}
}
