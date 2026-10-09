package tools

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	managedagent "go.mewis.me/codemcp/internal/agent"
)

// This backend records the real Manager-issued per-attempt claim credentials
// and inputs while keeping the test independent of installed browsers.
type recoveryE2EBackend struct {
	mu       sync.Mutex
	agents   *managedagent.Manager
	requests []managedagent.BackendSpawnRequest
	tokens   map[uint64]string
}

func (*recoveryE2EBackend) ID() managedagent.BackendID { return "recovery-e2e" }
func (*recoveryE2EBackend) Ready(context.Context) (managedagent.Readiness, error) {
	return managedagent.Readiness{Available: true, Capacity: managedagent.Capacity{MaxParallel: 4}}, nil
}
func (backend *recoveryE2EBackend) Spawn(_ context.Context, request managedagent.BackendSpawnRequest) (managedagent.Handle, error) {
	credential, err := backend.agents.IssueClaim(request.AgentID)
	if err != nil {
		return nil, err
	}
	backend.mu.Lock()
	backend.requests = append(backend.requests, request)
	backend.tokens[request.AttemptGeneration] = credential.Token()
	backend.mu.Unlock()
	return request.AttemptGeneration, nil
}
func (*recoveryE2EBackend) Send(context.Context, managedagent.Handle, managedagent.Message) error {
	return nil
}
func (*recoveryE2EBackend) Snapshot(context.Context, managedagent.Handle) (managedagent.BackendSnapshot, error) {
	return managedagent.BackendSnapshot{Phase: managedagent.BackendPhaseWorking}, nil
}
func (*recoveryE2EBackend) Cancel(context.Context, managedagent.Handle) error { return nil }
func (*recoveryE2EBackend) Close(context.Context, managedagent.Handle) error  { return nil }
func (backend *recoveryE2EBackend) attempt(generation uint64) (managedagent.BackendSpawnRequest, string, bool) {
	backend.mu.Lock()
	defer backend.mu.Unlock()
	for _, request := range backend.requests {
		if request.AttemptGeneration == generation {
			return request, backend.tokens[generation], true
		}
	}
	return managedagent.BackendSpawnRequest{}, "", false
}

func TestManagedAgentFullRecoveryThroughActualMCPResponseBoundary(t *testing.T) {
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
	var clock atomic.Int64
	clock.Store(time.Date(2026, 10, 9, 3, 0, 0, 0, time.UTC).UnixNano())
	now := func() time.Time { return time.Unix(0, clock.Load()).UTC() }
	agents, err := managedagent.NewManager(managedagent.ManagerOptions{
		Now: now, WatchdogInterval: time.Millisecond, RetryBackoff: time.Millisecond, MaxRetryBackoff: 5 * time.Millisecond,
	})
	if err != nil {
		t.Fatal(err)
	}
	backend := &recoveryE2EBackend{agents: agents, tokens: map[uint64]string{}}
	if err := agents.RegisterBackend(backend); err != nil {
		t.Fatal(err)
	}
	runtime.Agents = agents
	registry := NewRegistry()
	runtime.Registry = registry
	RegisterAgentClaimTool(registry, runtime)
	RegisterAgentCheckpointTool(registry, runtime)
	RegisterAgentCompletionTool(registry, runtime.Completions, runtime.PlanExecutions, agents, runtime.TempDirectories, runtime.PlanWorktrees)
	RegisterFilesystemTools(registry, runtime.Workspaces, runtime.Checkpoints)
	started := make(chan struct{})
	finish := make(chan struct{})
	registry.MustRegister("run_command", Schema{
		Name:        "run_command",
		InputSchema: json.RawMessage(`{"type":"object","properties":{"workspace_id":{"type":"string"},"command":{"type":"string"}},"required":["workspace_id","command"]}`),
		Annotations: ToolAnnotations(RiskRead),
	}, func(context.Context, map[string]any) (Result, error) {
		close(started)
		<-finish
		return JSONResult(map[string]any{"exit_code": 0, "stdout": "private-output-do-not-transfer", "timed_out": false}), nil
	})
	owner := managedagent.OperatorController()
	spawned, err := agents.Spawn(t.Context(), owner, managedagent.ManagedSpawnRequest{
		Input: managedagent.SpawnInput{WorkspaceID: workspace.ID, Prompt: "Implement the delegated test task", Backend: "recovery-e2e"},
	})
	if err != nil {
		t.Fatal(err)
	}
	_, firstToken, ok := backend.attempt(1)
	if !ok {
		t.Fatal("initial backend did not spawn")
	}
	first := WithCallSource(WithMCPSessionID(context.Background(), "e2e-first-generation"), "tunnel")
	claim, err := runtime.Call(first, AgentClaimToolName, map[string]any{"agent_id": string(spawned.ID), "token": firstToken})
	if err != nil || claim.IsError {
		t.Fatalf("initial claim result=%#v err=%v", claim, err)
	}
	if initial, err := agents.Get(t.Context(), owner, spawned.ID); err != nil || initial.LastActivityAt == nil ||
		!initial.LastActivityAt.Equal(now()) {
		t.Fatalf("claim clock=%#v err=%v", initial, err)
	}
	check, err := runtime.Call(first, AgentCheckpointToolName, map[string]any{"summary": "Prepared the implementation; validate changed files"})
	if err != nil || check.IsError {
		t.Fatalf("initial checkpoint=%#v err=%v", check, err)
	}
	write, err := runtime.Call(first, "write_file", map[string]any{
		"workspace_id": workspace.ID, "path": "feature.go", "content": "package feature\n",
	})
	if err != nil || write.IsError {
		t.Fatalf("real file mutation=%#v err=%v", write, err)
	}
	if got, err := os.ReadFile(filepath.Join(workspace.Path, "feature.go")); err != nil || string(got) != "package feature\n" {
		t.Fatalf("actual mutation missing: %q %v", got, err)
	}
	clock.Add(int64(9*time.Minute + 59*time.Second))
	returned := make(chan Result, 1)
	go func() {
		result, _ := runtime.Call(first, "run_command", map[string]any{"workspace_id": workspace.ID, "command": "go test ./..."})
		returned <- result
	}()
	select {
	case <-started:
	case <-time.After(2 * time.Second):
		t.Fatal("tool never became in-flight")
	}
	inflight, err := agents.Get(t.Context(), owner, spawned.ID)
	if err != nil || inflight.InflightToolCalls != 1 {
		t.Fatalf("tracked inflight=%#v err=%v", inflight, err)
	}
	clock.Add(int64(2 * time.Minute))
	if count := agents.SweepStalled(); count != 0 {
		t.Fatalf("fenced in-flight tool: %d", count)
	}
	close(finish)
	select {
	case result := <-returned:
		if result.IsError {
			t.Fatalf("completed tool error: %#v", result)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("completed tool never returned")
	}
	completed, err := agents.Get(t.Context(), owner, spawned.ID)
	if err != nil || completed.InflightToolCalls != 0 || completed.LastActivityAt == nil ||
		!completed.LastActivityAt.Equal(now()) {
		t.Fatalf("completion clock=%#v err=%v", completed, err)
	}
	checkpoint, facts, err := agents.Continuation(spawned.ID)
	if err != nil || checkpoint == "" || len(facts) < 2 {
		t.Fatalf("missing server-observed continuation: %q %q %v", checkpoint, facts, err)
	}
	joined := strings.Join(facts, "\n")
	for _, expected := range []string{"changed path: feature.go", "validation completed: exit_code=0"} {
		if !strings.Contains(joined, expected) {
			t.Fatalf("missing fact %q: %s", expected, joined)
		}
	}
	if strings.Contains(joined, "private-output") || strings.Contains(joined, "go test ./...") {
		t.Fatalf("untrusted tool content leaked: %s", joined)
	}
	clock.Add(int64(10*time.Minute - time.Nanosecond))
	if count := agents.SweepStalled(); count != 0 {
		t.Fatalf("early fence after completed response=%d", count)
	}
	clock.Add(1)
	if count := agents.SweepStalled(); count != 1 {
		t.Fatalf("exact threshold did not fence=%d", count)
	}
	stale, err := runtime.Call(first, AgentCheckpointToolName, map[string]any{"summary": "overwrite from stale generation"})
	if err == nil && !stale.IsError {
		t.Fatal("stale checkpoint accepted")
	}
	stale, err = runtime.Call(first, AgentCompleteToolName, map[string]any{
		"workspace_id": workspace.ID, "status": "completed", "title": "False stale completion",
	})
	if err == nil && !stale.IsError {
		t.Fatal("stale completion accepted")
	}
	if err := agents.StartWatchdog(); err != nil {
		t.Fatal(err)
	}
	deadline := time.Now().Add(3 * time.Second)
	var replacement managedagent.BackendSpawnRequest
	var nextToken string
	for {
		if request, token, exists := backend.attempt(2); exists {
			replacement, nextToken = request, token
			current, err := agents.Get(t.Context(), owner, spawned.ID)
			if err != nil {
				t.Fatal(err)
			}
			if current.RecoveryState == managedagent.RecoveryNone {
				break
			}
		}
		if time.Now().After(deadline) {
			t.Fatal("replacement did not start")
		}
		time.Sleep(time.Millisecond)
	}
	if replacement.AgentID != spawned.ID || replacement.Prompt != "Implement the delegated test task" ||
		!strings.Contains(replacement.Continuation, "feature.go") ||
		!strings.Contains(replacement.Continuation, "validation completed") ||
		!strings.Contains(replacement.Continuation, checkpoint) ||
		strings.Contains(replacement.Continuation, "private-output") {
		t.Fatalf("replacement lost bounded verified input: %#v", replacement)
	}
	second := WithCallSource(WithMCPSessionID(context.Background(), "e2e-second-generation"), "tunnel")
	second = WithApprovalCorrelation(second, "apc_e2e_recovery", "apr_e2e_recovery")
	claimed, err := runtime.Call(second, AgentClaimToolName, map[string]any{
		"agent_id": string(spawned.ID), "token": nextToken,
	})
	if err != nil || claimed.IsError {
		t.Fatalf("replacement claim=%#v err=%v", claimed, err)
	}
	if prior, ok := agents.SessionBinding(RuntimeStateIdentity(first)); !ok || prior.Active {
		t.Fatalf("old session regained authority: %#v ok=%t", prior, ok)
	}
	done, err := runtime.Call(second, AgentCompleteToolName, map[string]any{
		"workspace_id": workspace.ID, "status": "completed",
		"title": "Recovered task complete", "summary": "Verified filesystem and tests",
	})
	if err != nil || done.IsError {
		t.Fatalf("durable completion=%#v err=%v", done, err)
	}
	records, err := runtime.Completions.Recent(5)
	if err != nil || len(records) != 1 || records[0].Title != "Recovered task complete" {
		t.Fatalf("exactly-once durable completion=%#v err=%v", records, err)
	}
	latest, err := agents.Get(t.Context(), owner, spawned.ID)
	if err != nil || latest.ID != spawned.ID || latest.AttemptGeneration != 2 ||
		latest.State != managedagent.StateCompletionPending {
		t.Fatalf("parent continuity/completion=%#v err=%v", latest, err)
	}
	if err := agents.Shutdown(t.Context()); err != nil {
		t.Fatal(err)
	}
	if _, ok := agents.BeginToolCall(RuntimeStateIdentity(second)); ok {
		t.Fatal("shutdown left claimed child authority")
	}
	fresh, err := managedagent.NewManager(managedagent.ManagerOptions{})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = fresh.Shutdown(context.Background()) })
	list, err := fresh.List(t.Context(), owner)
	if err != nil || len(list) != 0 {
		t.Fatalf("runtime restart resurrected managed children: %#v err=%v", list, err)
	}
}
