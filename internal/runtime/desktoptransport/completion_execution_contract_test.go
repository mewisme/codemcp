package desktoptransport

import (
	"context"
	"encoding/json"
	"path/filepath"
	"testing"

	"go.mewis.me/codemcp/internal/application"
	"go.mewis.me/codemcp/internal/capability"
	agentcompletion "go.mewis.me/codemcp/internal/history/completion"
	"go.mewis.me/codemcp/internal/runtime/desktopprotocol"
	shellruntime "go.mewis.me/codemcp/internal/runtime/shell"
	"go.mewis.me/codemcp/internal/workspace"
)

func TestDesktopCompletionAndExecutionCanonicalOfflineReads(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	manager := workspace.NewManager(filepath.Join(t.TempDir(), "workspaces.json"))
	first, err := manager.Register(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	foreign, err := manager.Register(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	completionOwner, err := agentcompletion.NewWorkspaceService(manager, agentcompletion.Options{})
	if err != nil {
		t.Fatal(err)
	}
	defer completionOwner.Close()
	record, _, err := completionOwner.Accept(agentcompletion.Identity{AgentID: "0123456789abcdef", Source: "test"}, agentcompletion.Input{WorkspaceID: first.ID, Status: agentcompletion.StatusCompleted, Title: "Local completion"})
	if err != nil {
		t.Fatal(err)
	}
	hub := shellruntime.NewExecutionHub()
	defer hub.Close()
	run, err := hub.Begin(shellruntime.ExecutionInput{WorkspaceID: first.ID, Tool: "run_command", Command: "offline only", CWD: first.Path})
	if err != nil {
		t.Fatal(err)
	}
	dispatcher := application.NewDispatcher()
	if err := application.BindRemoteOperatorOperations(dispatcher, application.RemoteOperatorServices{Executions: hub, Completions: completionOwner}); err != nil {
		t.Fatal(err)
	}
	invoke := func(id capability.ID, input any) (any, error) {
		t.Helper()
		wire, err := json.Marshal(InvokePayload{Input: mustJSON(t, input)})
		if err != nil {
			t.Fatal(err)
		}
		return dispatchDesktopOperation(t.Context(), dispatcher, string(id), wire)
	}
	ids := []capability.ID{capability.CompletionCurrent, capability.CompletionDoctor, capability.CompletionList, capability.CompletionView, capability.CompletionFeed, capability.ExecutionList, capability.ExecutionView, capability.ExecutionFeed}
	for _, id := range ids {
		spec, ok := capability.Lookup(id)
		if !ok || !dispatcher.Bound(id) || spec.Authorization != capability.AuthorizationOperator {
			t.Fatalf("%s missing canonical Go owner", id)
		}
		contract, ok := spec.Surface(capability.SurfaceDesktop)
		if !ok || contract.State == capability.SurfaceExempt || requiresDesktopConfirmation(spec) {
			t.Fatalf("%s unsupported Desktop read", id)
		}
	}
	for _, tc := range []struct {
		id    capability.ID
		input any
	}{
		{capability.CompletionCurrent, map[string]any{"workspace_id": first.ID}},
		{capability.CompletionDoctor, map[string]any{"workspace_id": first.ID}},
		{capability.CompletionList, map[string]any{"workspace_id": first.ID, "limit": 1}},
		{capability.CompletionView, map[string]any{"workspace_id": first.ID, "id": record.ID}},
		{capability.CompletionFeed, map[string]any{"workspace_id": first.ID, "limit": 1}},
		{capability.ExecutionList, map[string]any{"workspace_id": first.ID, "limit": 1}},
		{capability.ExecutionView, map[string]any{"workspace_id": first.ID, "execution_id": run.ID()}},
		{capability.ExecutionFeed, map[string]any{"workspace_id": first.ID, "limit": 1}},
	} {
		if _, err := invoke(tc.id, tc.input); err != nil {
			t.Errorf("%s: %v", tc.id, err)
		}
	}
	for _, tc := range []struct {
		id    capability.ID
		input any
	}{
		{capability.CompletionView, map[string]any{"workspace_id": foreign.ID, "id": record.ID}},
		{capability.ExecutionView, map[string]any{"workspace_id": foreign.ID, "execution_id": run.ID()}},
		{capability.CompletionView, map[string]any{"workspace_id": first.ID, "id": "missing"}},
		{capability.ExecutionView, map[string]any{"workspace_id": first.ID, "execution_id": "missing"}},
		{capability.CompletionList, map[string]any{"workspace_id": first.ID, "limit": 501}},
		{capability.ExecutionList, map[string]any{"workspace_id": first.ID, "limit": 501}},
		{capability.CompletionFeed, map[string]any{"workspace_id": first.ID, "limit": -1}},
		{capability.ExecutionFeed, map[string]any{"workspace_id": first.ID, "limit": -1}},
		{capability.CompletionCurrent, map[string]any{"workspace_id": ""}},
		{capability.ExecutionList, map[string]any{"workspace_id": ""}},
	} {
		value, err := invoke(tc.id, tc.input)
		if err == nil {
			t.Errorf("%s accepted invalid or foreign input: %#v", tc.id, value)
		}
	}
	if _, err := invoke(capability.ExecutionList, map[string]any{"workspace_id": foreign.ID}); err != nil {
		t.Fatal(err)
	}
	if _, err := invoke(capability.ExecutionFeed, map[string]any{"workspace_id": foreign.ID}); err != nil {
		t.Fatal(err)
	}
	if _, err := invoke(capability.CompletionList, map[string]any{"workspace_id": foreign.ID}); err != nil {
		t.Fatal(err)
	}
	if _, err := invoke(capability.CompletionFeed, map[string]any{"workspace_id": foreign.ID}); err != nil {
		t.Fatal(err)
	}
	if err := run.Finish(shellruntime.ExecutionStatusSuccess, nil, false); err != nil {
		t.Fatal(err)
	}
	result, err := invoke(capability.ExecutionView, map[string]any{"workspace_id": first.ID, "execution_id": run.ID()})
	if err != nil {
		t.Fatal(err)
	}
	snapshot, ok := result.(shellruntime.ExecutionSnapshot)
	if !ok || snapshot.Execution.Status != shellruntime.ExecutionStatusSuccess {
		t.Fatalf("terminal execution state: %#v", result)
	}
}

func TestDesktopCompletionExecutionStreamsAreWorkspaceScopedAndOffline(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	manager := workspace.NewManager(filepath.Join(t.TempDir(), "workspaces.json"))
	first, err := manager.Register(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	foreign, err := manager.Register(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	completions, err := agentcompletion.NewWorkspaceService(manager, agentcompletion.Options{})
	if err != nil {
		t.Fatal(err)
	}
	defer completions.Close()
	if _, _, err := completions.Accept(agentcompletion.Identity{AgentID: "0123456789abcdef", Source: "test"}, agentcompletion.Input{WorkspaceID: first.ID, Status: agentcompletion.StatusCompleted, Title: "Offline completion"}); err != nil {
		t.Fatal(err)
	}
	hub := shellruntime.NewExecutionHub()
	defer hub.Close()
	if _, err := hub.Begin(shellruntime.ExecutionInput{WorkspaceID: first.ID, Tool: "offline", Command: "not executed"}); err != nil {
		t.Fatal(err)
	}
	server := &Server{}
	server.streams.Executions = hub
	server.streams.Completions = completions
	for _, tc := range []struct {
		name string
		open func(context.Context, SubscribePayload) (desktopStreamSource, error)
	}{
		{StreamExecutions, server.openExecutions},
		{StreamCompletions, server.openCompletions},
	} {
		for _, scoped := range []struct {
			workspace string
			expect    bool
		}{{first.ID, true}, {foreign.ID, false}} {
			source, err := tc.open(t.Context(), SubscribePayload{WorkspaceID: scoped.workspace, SnapshotLimit: 10})
			if err != nil {
				t.Fatalf("%s %s: %v", tc.name, scoped.workspace, err)
			}
			var snapshot map[string][]json.RawMessage
			if err := json.Unmarshal(source.state, &snapshot); err != nil {
				t.Fatal(err)
			}
			count := 0
			for _, values := range snapshot {
				count += len(values)
			}
			if (count != 0) != scoped.expect || (len(source.retained) != 0) != scoped.expect {
				t.Errorf("%s %s snapshot=%s retained=%d", tc.name, scoped.workspace, source.state, len(source.retained))
			}
			if source.close != nil {
				source.close()
			}
		}
	}
	empty := &Server{}
	if _, err := empty.openExecutions(t.Context(), SubscribePayload{}); !desktopprotocol.IsErrorCode(err, desktopprotocol.ErrorUnavailable) {
		t.Fatalf("unbound execution stream: %v", err)
	}
	if _, err := empty.openCompletions(t.Context(), SubscribePayload{}); !desktopprotocol.IsErrorCode(err, desktopprotocol.ErrorUnavailable) {
		t.Fatalf("unbound completion stream: %v", err)
	}
}
