package tools

import (
	"context"
	"errors"
	"sync"
	"time"

	"testing"

	shellruntime "go.mewis.me/codemcp/internal/runtime/shell"

	managedagent "go.mewis.me/codemcp/internal/agent"
)

func TestManagedResourceReaperTerminalAndRetryAreGenerationFenced(t *testing.T) {
	var mu sync.Mutex
	var cleaned []uint64
	reaper := newManagedResourceReaper(func(snapshot managedagent.Snapshot) {
		mu.Lock()
		cleaned = append(cleaned, snapshot.AttemptGeneration)
		mu.Unlock()
	})
	id := managedagent.ID("agent_1234567890abcdef")
	reaper.observe(managedagent.Snapshot{ID: id, AttemptGeneration: 1, State: managedagent.StateWorking})
	if len(cleaned) != 0 {
		t.Fatal("active attempt must not be reaped")
	}
	reaper.observe(managedagent.Snapshot{ID: id, AttemptGeneration: 2, State: managedagent.StateWorking})
	reaper.observe(managedagent.Snapshot{ID: id, AttemptGeneration: 2, State: managedagent.StateCompleted})
	reaper.observe(managedagent.Snapshot{ID: id, AttemptGeneration: 1, State: managedagent.StateCompleted})
	reaper.observe(managedagent.Snapshot{ID: id, AttemptGeneration: 2, State: managedagent.StateCompleted})
	mu.Lock()
	defer mu.Unlock()
	if len(cleaned) != 2 || cleaned[0] != 1 || cleaned[1] != 2 {
		t.Fatalf("expected cleanup once per generation, got %v", cleaned)
	}
}

func TestManagedResourceReaperIgnoresMissingAgentIdentity(t *testing.T) {
	reaper := newManagedResourceReaper(func(managedagent.Snapshot) {
		t.Error("must not reap a missing agent identity")
	})
	reaper.observe(managedagent.Snapshot{State: managedagent.StateCompleted})
	reaper.observe(managedagent.Snapshot{ID: managedagent.ID("agent_1234567890abcdef"), State: managedagent.StateCompleted})
}

func TestManagedResourceReaperStartsAtRecoveredGeneration(t *testing.T) {
	var cleaned []uint64
	reaper := newManagedResourceReaper(func(snapshot managedagent.Snapshot) {
		cleaned = append(cleaned, snapshot.AttemptGeneration)
	})
	id := managedagent.ID("agent_1234567890abcdef")
	reaper.observe(managedagent.Snapshot{ID: id, AttemptGeneration: 3, State: managedagent.StateWorking})
	reaper.observe(managedagent.Snapshot{ID: id, AttemptGeneration: 2, State: managedagent.StateWorking})
	if len(cleaned) != 2 || cleaned[0] != 1 || cleaned[1] != 2 {
		t.Fatalf("earlier attempts missing from first recovered snapshot: %v", cleaned)
	}
	reaper.observe(managedagent.Snapshot{ID: id, AttemptGeneration: 3, State: managedagent.StateCompleted})
	if len(cleaned) != 3 || cleaned[2] != 3 {
		t.Fatalf("current attempt cleanup was not deferred until terminal: %v", cleaned)
	}
}

func TestManagedAgentCancelReapsDedicatedShell(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	runtime := NewRuntime()
	if err := runtime.InitError(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if err := cleanupBootstrapRuntime(runtime); err != nil {
			t.Error(err)
		}
	})
	workspace, err := runtime.Workspaces.Register(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	backend := &completionManagedBackend{}
	if err := runtime.Agents.RegisterBackend(backend); err != nil {
		t.Fatal(err)
	}
	spawned, err := runtime.Agents.Spawn(context.Background(), managedagent.OperatorController(),
		managedagent.ManagedSpawnRequest{Input: managedagent.SpawnInput{
			WorkspaceID: workspace.ID, Prompt: "inspect isolated shell", Backend: "completion-test",
		}})
	if err != nil {
		t.Fatal(err)
	}
	credential, err := runtime.Agents.IssueClaim(spawned.ID)
	if err != nil {
		t.Fatal(err)
	}
	agentCtx := WithTrustedControllerID(context.Background(), "openai:agent-shell-cleanup-test")
	if _, err := runtime.Agents.ConsumeClaim(spawned.ID, credential.Token(), RuntimeStateIdentity(agentCtx)); err != nil {
		t.Fatal(err)
	}
	result, err := runtime.Call(agentCtx, "shell_status", map[string]any{"workspace_id": workspace.ID})
	if err != nil || result.IsError {
		t.Fatalf("agent shell unavailable: %v %#v", err, result)
	}
	identity := shellruntime.AgentIdentity{ID: string(spawned.ID), Generation: spawned.AttemptGeneration}
	if _, err := runtime.Shell.StatusContext(shellruntime.WithAgentIdentity(context.Background(), identity), workspace.ID); err != nil {
		t.Fatalf("agent isolated shell was not created: %v", err)
	}
	if _, err := runtime.Agents.Cancel(context.Background(), managedagent.OperatorController(), spawned.ID); err != nil {
		t.Fatal(err)
	}
	deadline := time.Now().Add(3 * time.Second)
	for {
		_, err := runtime.Shell.StatusContext(shellruntime.WithAgentIdentity(context.Background(), identity), workspace.ID)
		if errors.Is(err, shellruntime.ErrAgentResourcesClosed) {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("agent shell survived cancellation: %v", err)
		}
		time.Sleep(5 * time.Millisecond)
	}
	if _, err := runtime.Shell.Status(workspace.ID); err != nil {
		t.Fatalf("ordinary workspace shell was damaged: %v", err)
	}
}

func TestManagedAgentAcceptedCompletionCleansShellBeforeBrowserClose(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	runtime := NewRuntime()
	if err := runtime.InitError(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if err := cleanupBootstrapRuntime(runtime); err != nil {
			t.Error(err)
		}
	})
	workspace, err := runtime.Workspaces.Register(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	if err := runtime.Agents.RegisterBackend(&completionManagedBackend{}); err != nil {
		t.Fatal(err)
	}
	spawned, err := runtime.Agents.Spawn(context.Background(), managedagent.OperatorController(),
		managedagent.ManagedSpawnRequest{Input: managedagent.SpawnInput{
			WorkspaceID: workspace.ID, Prompt: "complete isolated shell", Backend: "completion-test",
		}})
	if err != nil {
		t.Fatal(err)
	}
	credential, err := runtime.Agents.IssueClaim(spawned.ID)
	if err != nil {
		t.Fatal(err)
	}
	ctx := WithTrustedControllerID(context.Background(), "openai:agent-shell-completion-test")
	if _, err := runtime.Agents.ConsumeClaim(spawned.ID, credential.Token(), RuntimeStateIdentity(ctx)); err != nil {
		t.Fatal(err)
	}
	status, err := runtime.Call(ctx, "shell_status", map[string]any{"workspace_id": workspace.ID})
	if err != nil || status.IsError {
		t.Fatalf("shell_status: %#v %v", status, err)
	}
	result, err := runtime.Call(WithCallSource(ctx, "tunnel"), AgentCompleteToolName,
		map[string]any{"workspace_id": workspace.ID, "status": "completed", "title": "Agent task accepted"})
	if err != nil || result.IsError {
		t.Fatalf("agent_complete: %#v %v", result, err)
	}
	identity := shellruntime.AgentIdentity{ID: string(spawned.ID), Generation: spawned.AttemptGeneration}
	deadline := time.Now().Add(3 * time.Second)
	for {
		_, err := runtime.Shell.StatusContext(shellruntime.WithAgentIdentity(context.Background(), identity), workspace.ID)
		if errors.Is(err, shellruntime.ErrAgentResourcesClosed) {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("shell not reclaimed after durable agent_complete: %v", err)
		}
		time.Sleep(5 * time.Millisecond)
	}
}
