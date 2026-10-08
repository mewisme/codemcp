package tools

import (
	"context"
	"encoding/json"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	managedagent "go.mewis.me/codemcp/internal/agent"
)

func TestFencedManagedSessionCannotExecuteToolsOrPersistCompletion(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	runtime := NewRuntime()
	if err := runtime.InitError(); err != nil {
		t.Fatal(err)
	}
	workspace, err := runtime.Workspaces.Register(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	var timestamp atomic.Int64
	timestamp.Store(time.Date(2026, 10, 9, 0, 0, 0, 0, time.UTC).UnixNano())
	manager, err := managedagent.NewManager(managedagent.ManagerOptions{Now: func() time.Time { return time.Unix(0, timestamp.Load()).UTC() }})
	if err != nil {
		t.Fatal(err)
	}
	if err := manager.RegisterBackend(claimToolBackend{}); err != nil {
		t.Fatal(err)
	}
	runtime.Agents = manager
	registry := NewRegistry()
	runtime.Registry = registry
	RegisterAgentClaimTool(registry, runtime)
	RegisterAgentCheckpointTool(registry, runtime)
	RegisterAgentCompletionTool(registry, runtime.Completions, runtime.PlanExecutions, manager, runtime.TempDirectories, runtime.PlanWorktrees)
	var executions atomic.Int32
	registry.MustRegister("fence_probe", Schema{
		Name: "fence_probe", InputSchema: json.RawMessage(`{"type":"object","additionalProperties":false}`),
		Annotations: ToolAnnotations(RiskRead),
	}, func(context.Context, map[string]any) (Result, error) {
		executions.Add(1)
		return TextResult("executed"), nil
	})

	spawned, err := manager.Spawn(t.Context(), managedagent.OperatorController(), managedagent.ManagedSpawnRequest{
		Input: managedagent.SpawnInput{WorkspaceID: workspace.ID, Prompt: "recover safely", Backend: "claim-test"},
	})
	if err != nil {
		t.Fatal(err)
	}
	credential, err := manager.IssueClaim(spawned.ID)
	if err != nil {
		t.Fatal(err)
	}
	childCtx := WithMCPSessionID(context.Background(), "fenced-tool-session")
	claim, err := runtime.Call(childCtx, AgentClaimToolName, map[string]any{
		"agent_id": string(spawned.ID), "token": credential.Token(),
	})
	if err != nil || claim.IsError {
		t.Fatalf("initial claim failed: %#v err=%v", claim, err)
	}
	initial, err := manager.Get(t.Context(), managedagent.OperatorController(), spawned.ID)
	if err != nil || initial.LastActivityAt == nil {
		t.Fatalf("claim activity missing: %#v err=%v", initial, err)
	}
	probe, err := runtime.Call(childCtx, "fence_probe", map[string]any{})
	if err != nil || probe.IsError || executions.Load() != 1 {
		t.Fatalf("initial tool rejected: %#v err=%v", probe, err)
	}
	checkpoint, err := runtime.Call(childCtx, AgentCheckpointToolName, map[string]any{"summary": "before fencing"})
	if err != nil || checkpoint.IsError {
		t.Fatalf("initial checkpoint failed: %#v err=%v", checkpoint, err)
	}

	timestamp.Add(int64(11 * time.Minute))
	if count := manager.SweepStalled(); count != 1 {
		t.Fatalf("fenced=%d", count)
	}
	if _, err := runtime.ResolveWorkspaceAccess(childCtx, workspace.ID); err == nil || !strings.Contains(err.Error(), "no longer active") {
		t.Fatalf("stale workspace access error=%v", err)
	}
	blockedCalls := []struct {
		name string
		args map[string]any
	}{
		{"fence_probe", map[string]any{}},
		{AgentCheckpointToolName, map[string]any{"summary": "after fencing"}},
		{AgentCompleteToolName, map[string]any{"workspace_id": workspace.ID, "status": "completed", "title": "stale completion"}},
		{AgentClaimToolName, map[string]any{"agent_id": string(spawned.ID), "token": credential.Token()}},
	}
	for _, call := range blockedCalls {
		result, callErr := runtime.Call(childCtx, call.name, call.args)
		if callErr == nil && !result.IsError {
			t.Fatalf("fenced session executed %q: %#v", call.name, result)
		}
	}
	if executions.Load() != 1 {
		t.Fatalf("stale probe ran %d times", executions.Load())
	}
	records, err := runtime.Completions.Recent(10)
	if err != nil || len(records) != 0 {
		t.Fatalf("stale completion persisted: %d records err=%v", len(records), err)
	}
	journal, _, err := manager.Continuation(spawned.ID)
	if err != nil || journal != "before fencing" {
		t.Fatalf("stale checkpoint overwrote recovery journal: %q err=%v", journal, err)
	}
	// Ordinary controllers remain unaffected by a different session's fence.
	parentCtx := WithMCPSessionID(context.Background(), "healthy-parent-session")
	healthy, err := runtime.Call(parentCtx, "fence_probe", map[string]any{})
	if err != nil || healthy.IsError || executions.Load() != 2 {
		t.Fatalf("healthy controller blocked: %#v err=%v", healthy, err)
	}
}
