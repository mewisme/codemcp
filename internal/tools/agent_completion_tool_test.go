package tools

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"

	managedagent "go.mewis.me/codemcp/internal/agent"
	agentcompletion "go.mewis.me/codemcp/internal/history/completion"
	plandoc "go.mewis.me/codemcp/internal/plan"
	shellruntime "go.mewis.me/codemcp/internal/runtime/shell"
)

type completionManagedBackend struct {
	mu     sync.Mutex
	phase  managedagent.BackendPhase
	result string
	closes int
}

type completionToolHook struct {
	name   string
	called chan agentcompletion.HookInvocation
}

func (hook completionToolHook) Name() string { return hook.name }

func (hook completionToolHook) Handle(_ context.Context, invocation agentcompletion.HookInvocation) error {
	if hook.called != nil {
		hook.called <- invocation
	}
	return nil
}

func (*completionManagedBackend) ID() managedagent.BackendID { return "completion-test" }
func (*completionManagedBackend) Ready(context.Context) (managedagent.Readiness, error) {
	return managedagent.Readiness{Available: true, Capacity: managedagent.Capacity{MaxParallel: 5}}, nil
}
func (backend *completionManagedBackend) Spawn(_ context.Context, request managedagent.BackendSpawnRequest) (managedagent.Handle, error) {
	if err := managedagent.ValidateBackendSpawnRequest(request); err != nil {
		return nil, err
	}
	backend.mu.Lock()
	backend.phase = managedagent.BackendPhaseWorking
	backend.mu.Unlock()
	return string(request.AgentID), nil
}
func (*completionManagedBackend) Send(context.Context, managedagent.Handle, managedagent.Message) error {
	return nil
}
func (backend *completionManagedBackend) Snapshot(context.Context, managedagent.Handle) (managedagent.BackendSnapshot, error) {
	backend.mu.Lock()
	defer backend.mu.Unlock()
	return managedagent.BackendSnapshot{Phase: backend.phase, Result: backend.result}, nil
}
func (*completionManagedBackend) Cancel(context.Context, managedagent.Handle) error { return nil }
func (backend *completionManagedBackend) Close(context.Context, managedagent.Handle) error {
	backend.mu.Lock()
	backend.closes++
	backend.mu.Unlock()
	return nil
}
func (backend *completionManagedBackend) finish(result string) {
	backend.mu.Lock()
	backend.phase = managedagent.BackendPhaseIdle
	backend.result = result
	backend.mu.Unlock()
}
func (backend *completionManagedBackend) closeCount() int {
	backend.mu.Lock()
	defer backend.mu.Unlock()
	return backend.closes
}

func awaitManagedBackendClose(t *testing.T, backend *completionManagedBackend) {
	t.Helper()
	deadline := time.After(3 * time.Second)
	for {
		count := backend.closeCount()
		if count == 1 {
			return
		}
		select {
		case <-deadline:
			t.Fatalf("managed backend cleanup count=%d want=1", count)
		case <-time.After(time.Millisecond):
		}
	}
}

func TestNewRuntimeRegistersAgentComplete(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	runtime := NewRuntime()
	if runtime.Completions == nil {
		t.Fatal("runtime completion service is missing")
	}
	if _, ok := runtime.Registry.Schema(AgentCompleteToolName); !ok {
		t.Fatal("agent_complete is missing from native runtime catalog")
	}
}

func TestAgentCompleteToolSchemaExcludesCallerControlledIdentity(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	runtime := NewRuntime()
	schema, ok := runtime.Registry.Schema(AgentCompleteToolName)
	if !ok {
		t.Fatal("agent_complete is not registered")
	}
	if schema.Title != "Complete Agent Work" || !strings.Contains(schema.Description, "final CodeMCP tool call") || !strings.Contains(schema.Description, "create_plan mode=update") || !strings.Contains(schema.Description, "matching embedded ordered phase") || !strings.Contains(schema.Description, "release the ephemeral plan binding") || !strings.Contains(schema.Description, "does not close the MCP transport") {
		t.Fatalf("schema=%#v", schema)
	}
	var input map[string]any
	if err := json.Unmarshal(schema.InputSchema, &input); err != nil {
		t.Fatal(err)
	}
	properties, _ := input["properties"].(map[string]any)
	if len(properties) != 5 {
		t.Fatalf("properties=%#v", properties)
	}
	if markdown, ok := properties["result_markdown"].(map[string]any); !ok || markdown["type"] != "string" {
		t.Fatalf("result_markdown not a string property: %#v", markdown)
	} else if _, capped := markdown["maxLength"]; capped {
		t.Fatal("result_markdown has an application-level size cap")
	}
	for _, forbidden := range []string{
		"agent_id", "caller_id", "generation_id", "session_id", "session_hash",
		"created_at", "timestamp", "sequence", "source", "supersedes_id",
	} {
		if _, exists := properties[forbidden]; exists {
			t.Fatalf("caller-controlled identity/timestamp field %q exposed in schema", forbidden)
		}
	}
	status := properties["status"].(map[string]any)
	if got := strings.Join(anyStringValues(status["enum"]), ","); got != "completed,partial,blocked,cancelled" {
		t.Fatalf("status enum=%q", got)
	}
	if got := properties["title"].(map[string]any)["maxLength"]; got != float64(agentcompletion.MaxTitleRunes) {
		t.Fatalf("title maxLength=%v", got)
	}
	if got := properties["summary"].(map[string]any)["maxLength"]; got != float64(agentcompletion.MaxSummaryBytes) {
		t.Fatalf("summary maxLength=%v", got)
	}
	if readOnly, _ := schema.Annotations["readOnlyHint"].(bool); readOnly {
		t.Fatal("agent_complete must remain a state mutation")
	}
	if idempotent, _ := schema.Annotations["idempotentHint"].(bool); !idempotent {
		t.Fatal("agent_complete duplicate semantics must be advertised as idempotent")
	}
}

func TestAgentCompleteUsesTrustedRuntimeCorrelationAndCanonicalWorkspace(t *testing.T) {
	runtime, workspaceID := newCompletionToolRuntime(t)
	sessionID := "transport-session-must-not-be-authority"
	ctx := WithMCPSessionID(context.Background(), sessionID)
	ctx = WithCallSource(ctx, "tunnel")
	ctx = WithApprovalCorrelation(ctx, "apc_trusted", "apr_request")
	ctx = WithAgentCompletionCorrelation(ctx, "apc_forged", "instance_forged", "forged")

	for _, key := range []string{"agent_id", "caller_id", "generation_id", "session_id", "session_hash", "created_at", "timestamp", "source"} {
		result, err := runtime.Call(ctx, AgentCompleteToolName, map[string]any{
			"workspace_id": workspaceID,
			"status":       "completed",
			"title":        "Finished work",
			key:            "attacker",
		})
		if err == nil && !result.IsError {
			t.Fatalf("caller-controlled field %q unexpectedly accepted: %#v", key, result)
		}
	}
	if recent, err := runtime.Completions.Recent(10); err != nil || len(recent) != 0 {
		t.Fatalf("spoof attempts history=%#v err=%v", recent, err)
	}

	result, err := runtime.Call(ctx, AgentCompleteToolName, map[string]any{
		"workspace_id": workspaceID,
		"status":       "completed",
		"title":        "Finished work",
		"summary":      "Verified",
	})
	if err != nil || result.IsError {
		t.Fatalf("result=%#v err=%v", result, err)
	}
	value, ok := result.StructuredContent.(AgentCompleteResult)
	if !ok {
		t.Fatalf("structured content=%T %#v", result.StructuredContent, result.StructuredContent)
	}
	wantAgentID := agentcompletion.DeriveAgentID(RuntimeStateIdentity(ctx), runtime.runtimeInstanceID())
	if !value.Created || value.Record.WorkspaceID != workspaceID || value.Record.AgentID != wantAgentID || value.Record.Source != "tunnel" {
		t.Fatalf("completion=%#v want_agent=%s", value, wantAgentID)
	}
	if strings.Contains(value.Record.AgentID, sessionID) {
		t.Fatalf("completion identity leaked raw transport session: %#v", value.Record)
	}
}

func TestAgentCompleteDuplicateCallsRemainDomainIdempotent(t *testing.T) {
	runtime, workspaceID := newCompletionToolRuntime(t)
	ctx := WithMCPSessionID(context.Background(), "session-duplicate")
	ctx = WithCallSource(ctx, "stdio")
	ctx = WithApprovalCorrelation(ctx, "apc_duplicate", "apr_duplicate")
	sub, _ := runtime.Completions.SubscribeSnapshot(0)
	defer runtime.Completions.Unsubscribe(sub)

	args := map[string]any{
		"workspace_id": workspaceID,
		"status":       "blocked",
		"title":        "Waiting for access",
		"summary":      "A concrete credential is required",
	}
	var firstID string
	for index := 0; index < 4; index++ {
		result, err := runtime.Call(ctx, AgentCompleteToolName, args)
		if err != nil || result.IsError {
			t.Fatalf("call %d result=%#v err=%v", index, result, err)
		}
		value := result.StructuredContent.(AgentCompleteResult)
		if index == 0 {
			if !value.Created {
				t.Fatalf("first call created=false: %#v", value)
			}
			firstID = value.Record.ID
		} else if value.Created || value.Record.ID != firstID {
			t.Fatalf("duplicate call %d=%#v first=%s", index, value, firstID)
		}
	}
	recent, err := runtime.Completions.Recent(10)
	if err != nil || len(recent) != 1 || recent[0].ID != firstID {
		t.Fatalf("history=%#v err=%v", recent, err)
	}
	select {
	case event := <-sub.Events:
		if event.Name != agentcompletion.EventAccepted || event.Record.ID != firstID {
			t.Fatalf("event=%#v", event)
		}
	case <-time.After(time.Second):
		t.Fatal("canonical completion event missing")
	}
	select {
	case event := <-sub.Events:
		t.Fatalf("duplicate completion event=%#v", event)
	default:
	}
}

func TestAgentCompleteCorrelatesClaimedManagedAgentAfterDurableAccept(t *testing.T) {
	runtime, workspaceID := newCompletionToolRuntime(t)
	completionEvents, _ := runtime.Completions.SubscribeSnapshot(0)
	defer runtime.Completions.Unsubscribe(completionEvents)
	notificationCalls := make(chan agentcompletion.HookInvocation, 1)
	otherCalls := make(chan agentcompletion.HookInvocation, 1)
	if err := runtime.CompletionHooks.Register(completionToolHook{name: "notification", called: notificationCalls}); err != nil {
		t.Fatal(err)
	}
	if err := runtime.CompletionHooks.Register(completionToolHook{name: "audit-test", called: otherCalls}); err != nil {
		t.Fatal(err)
	}
	backend := &completionManagedBackend{}
	if err := runtime.Agents.RegisterBackend(backend); err != nil {
		t.Fatal(err)
	}
	if err := runtime.Agents.Configure("completion-test", managedagent.Capacity{MaxParallel: 5}); err != nil {
		t.Fatal(err)
	}
	spawned, err := runtime.Agents.Spawn(context.Background(), managedagent.OperatorController(), managedagent.ManagedSpawnRequest{Input: managedagent.SpawnInput{
		WorkspaceID: workspaceID, Prompt: "managed child task",
	}})
	if err != nil {
		t.Fatal(err)
	}
	credential, err := runtime.Agents.IssueClaim(spawned.ID)
	if err != nil {
		t.Fatal(err)
	}
	ctx := WithTrustedControllerID(context.Background(), "openai:claimed-completion-session")
	if MCPSessionID(ctx) != "" {
		t.Fatal("controller-only managed completion unexpectedly has MCP session identity")
	}
	if _, err := runtime.Agents.ConsumeClaim(spawned.ID, credential.Token(), RuntimeStateIdentity(ctx)); err != nil {
		t.Fatal(err)
	}
	ctx = WithCallSource(ctx, "tunnel")
	ctx = WithApprovalCorrelation(ctx, "apc_managed_child", "apr_managed_child")
	result, err := runtime.Call(ctx, AgentCompleteToolName, map[string]any{
		"workspace_id": workspaceID, "status": "completed", "title": "Managed child finished",
	})
	if err != nil || result.IsError {
		t.Fatalf("agent_complete result=%#v err=%v", result, err)
	}
	select {
	case invocation := <-otherCalls:
		if invocation.Event.Record.WorkspaceID != workspaceID {
			t.Fatalf("non-notification hook invocation=%#v", invocation)
		}
	case <-time.After(time.Second):
		t.Fatal("managed child completion did not dispatch non-notification hook")
	}
	select {
	case invocation := <-notificationCalls:
		t.Fatalf("managed child agent_complete emitted notification hook: %#v", invocation)
	default:
	}
	select {
	case event := <-completionEvents.Events:
		t.Fatalf("managed child agent_complete emitted live completion event: %#v", event)
	default:
	}
	value := result.StructuredContent.(AgentCompleteResult)
	if !value.Created || value.Record.Status != agentcompletion.StatusCompleted {
		t.Fatalf("durable completion=%#v", value)
	}
	recent, err := runtime.Completions.Recent(10)
	if err != nil || len(recent) != 1 || recent[0].ID != value.Record.ID {
		t.Fatalf("durable history=%#v err=%v", recent, err)
	}
	pending, err := runtime.Agents.Get(context.Background(), managedagent.OperatorController(), spawned.ID)
	if err != nil || pending.State != managedagent.StateCompletionPending {
		t.Fatalf("managed pending=%#v err=%v", pending, err)
	}
	if backend.closeCount() != 0 {
		t.Fatal("managed backend closed at agent_complete before browser final response")
	}
	backend.finish("browser final response")
	terminal, err := runtime.Agents.Get(context.Background(), managedagent.OperatorController(), spawned.ID)
	if err != nil || terminal.State != managedagent.StateCompleted || terminal.Result != "browser final response" {
		t.Fatalf("managed terminal=%#v err=%v", terminal, err)
	}
	awaitManagedBackendClose(t, backend)
	if err := runtime.Agents.Shutdown(context.Background()); err != nil {
		t.Fatal(err)
	}
	restartedAgents, err := managedagent.NewManager(managedagent.ManagerOptions{})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := restartedAgents.Get(context.Background(), managedagent.OperatorController(), spawned.ID); !errors.Is(err, managedagent.ErrAgentNotFound) {
		t.Fatalf("fresh managed runtime restored terminal agent: %v", err)
	}
	persisted, found, err := runtime.Completions.Current(value.Record.AgentID, workspaceID)
	if err != nil || !found || persisted.ID != value.Record.ID || persisted.Status != agentcompletion.StatusCompleted {
		t.Fatalf("durable completion after managed restart=%#v found=%t err=%v", persisted, found, err)
	}
}

func TestAgentCompleteCanonicalUnlimitedMarkdownPrecedesBrowserResult(t *testing.T) {
	runtime, workspaceID := newCompletionToolRuntime(t)
	backend := &completionManagedBackend{}
	if err := runtime.Agents.RegisterBackend(backend); err != nil {
		t.Fatal(err)
	}
	if err := runtime.Agents.Configure("completion-test", managedagent.Capacity{MaxParallel: 5}); err != nil {
		t.Fatal(err)
	}
	spawned, err := runtime.Agents.Spawn(context.Background(), managedagent.OperatorController(), managedagent.ManagedSpawnRequest{Input: managedagent.SpawnInput{
		WorkspaceID: workspaceID, Prompt: "large Markdown without truncation",
	}})
	if err != nil {
		t.Fatal(err)
	}
	credential, err := runtime.Agents.IssueClaim(spawned.ID)
	if err != nil {
		t.Fatal(err)
	}
	ctx := WithTrustedControllerID(context.Background(), "openai:unlimited-markdown-child")
	if _, err := runtime.Agents.ConsumeClaim(spawned.ID, credential.Token(), RuntimeStateIdentity(ctx)); err != nil {
		t.Fatal(err)
	}
	ctx = WithCallSource(ctx, "tunnel")
	invalid, err := runtime.Call(ctx, AgentCompleteToolName, map[string]any{
		"workspace_id": workspaceID, "status": "completed",
		"title": "Invalid Markdown", "result_markdown": "# broken\xff",
	})
	if err == nil && !invalid.IsError {
		t.Fatal("malformed UTF-8 Markdown was accepted")
	}
	if history, err := runtime.Completions.Recent(10); err != nil || len(history) != 0 {
		t.Fatalf("invalid Markdown wrote completion history: %#v err=%v", history, err)
	}
	// Larger than the pre-existing 256 KiB DOM/browser result bound. Both
	// the original line breaks and Unicode must survive unchanged.
	markdown := "# Final\n\n**original**\n\n| Item | Status |\n|---|---|\n| 🐈 | ✅ |\n\n" +
		strings.Repeat("- [x] agent_complete is source of truth\n", 20000) +
		"\n```go\nfmt.Println(\"done\")\n```\n"
	if len(markdown) <= managedagent.MaxResultBytes {
		t.Fatal("test Markdown unexpectedly fits legacy 256 KiB limit")
	}
	args := map[string]any{
		"workspace_id": workspaceID, "status": "completed",
		"title": "Large Markdown report", "summary": "Done",
		"result_markdown": markdown,
	}
	result, err := runtime.Call(ctx, AgentCompleteToolName, args)
	if err != nil || result.IsError {
		t.Fatalf("full Markdown completion rejected: result=%#v err=%v", result, err)
	}
	accepted := result.StructuredContent.(AgentCompleteResult)
	if !accepted.Created {
		t.Fatal("initial full Markdown completion was not created")
	}
	if len(accepted.Record.Summary) != len("Done") || strings.Contains(fmt.Sprint(result.StructuredContent), markdown) {
		t.Fatal("completion metadata response leaked full result_markdown")
	}
	// Trusted Markdown is terminal immediately after durable acceptance;
	// browser UI completion is no longer a prerequisite.
	terminal, err := runtime.Agents.Get(context.Background(), managedagent.OperatorController(), spawned.ID)
	if err != nil || terminal.State != managedagent.StateCompleted ||
		terminal.ResultFormat != managedagent.ResultFormatMarkdown || terminal.Result != markdown {
		t.Fatalf("canonical immediate Markdown not preserved: state=%s format=%s bytes=%d err=%v", terminal.State, terminal.ResultFormat, len(terminal.Result), err)
	}
	if backend.closeCount() != 0 {
		t.Fatal("canonical completion prematurely closed browser")
	}
	if binding, ok := runtime.Agents.SessionBinding(RuntimeStateIdentity(ctx)); !ok || !runtime.Agents.IsIdempotentCanonicalCompletion(managedagent.CompletionEvent{AgentID: binding.AgentID, WorkspaceID: workspaceID, Status: managedagent.StateCompleted, AttemptGeneration: binding.AttemptGeneration, ResultMarkdown: markdown}) {
		t.Fatalf("terminal canonical replay identity unavailable: binding=%+v ok=%v", binding, ok)
	}
	duplicate, err := runtime.Call(ctx, AgentCompleteToolName, args)
	if err != nil || duplicate.IsError || duplicate.StructuredContent.(AgentCompleteResult).Created {
		t.Fatalf("identical completion not idempotent: %#v err=%v", duplicate, err)
	}
	conflict := map[string]any{
		"workspace_id": workspaceID, "status": "completed", "title": "Large Markdown report",
		"summary": "Done", "result_markdown": markdown + "injected",
	}
	conflicting, err := runtime.Call(ctx, AgentCompleteToolName, conflict)
	if err == nil && !conflicting.IsError {
		t.Fatal("conflicting duplicate result_markdown replaced accepted answer")
	}
	for _, mutation := range []struct {
		name  string
		key   string
		value string
	}{
		{"title", "title", "Different report title"},
		{"summary", "summary", "Different summary"},
		{"missing summary", "summary", ""},
	} {
		t.Run(mutation.name, func(t *testing.T) {
			changed := make(map[string]any, len(args))
			for key, value := range args {
				changed[key] = value
			}
			changed[mutation.key] = mutation.value
			before := runtime.Completions.LatestSequence()
			result, err := runtime.Call(ctx, AgentCompleteToolName, changed)
			if err == nil && !result.IsError {
				t.Fatal("metadata drift was accepted as an idempotent retry")
			}
			if after := runtime.Completions.LatestSequence(); after != before {
				t.Fatalf("metadata drift appended history: before=%d after=%d", before, after)
			}
		})
	}
	current, found, err := runtime.Completions.Current(accepted.Record.AgentID, workspaceID)
	if err != nil || !found || current.ID != accepted.Record.ID || current.Title != "Large Markdown report" || current.Summary != "Done" {
		t.Fatalf("metadata drift changed the durable completion: %#v found=%v err=%v", current, found, err)
	}
	persistInvoked := false
	stale := managedagent.CompletionEvent{
		AgentID: spawned.ID, WorkspaceID: workspaceID,
		Status: managedagent.StateCompleted, AttemptGeneration: spawned.AttemptGeneration + 1,
		ResultMarkdown: "## stale generation",
	}
	if err := runtime.Agents.CommitAcceptedCompletion(stale, func() error {
		persistInvoked = true
		return nil
	}); err == nil || persistInvoked {
		t.Fatal("stale generation accepted Markdown or invoked durable persistence")
	}
	backend.finish("last browser response without formatting")
	terminal, err = runtime.Agents.Get(context.Background(), managedagent.OperatorController(), spawned.ID)
	if err != nil || terminal.State != managedagent.StateCompleted ||
		terminal.Result != markdown || terminal.ResultFormat != managedagent.ResultFormatMarkdown {
		t.Fatalf("browser result displaced canonical Markdown: state=%s format=%s bytes=%d err=%v", terminal.State, terminal.ResultFormat, len(terminal.Result), err)
	}
	awaitManagedBackendClose(t, backend)
	stored, found, err := runtime.Completions.Current(accepted.Record.AgentID, workspaceID)
	if err != nil || !found || stored.Summary != "Done" || strings.Contains(fmt.Sprint(stored), markdown) {
		t.Fatal("completion history leaked large result or lost short summary")
	}
}

func TestAgentCompleteRejectsUnclaimedResultMarkdown(t *testing.T) {
	runtime, workspaceID := newCompletionToolRuntime(t)
	ctx := WithMCPSessionID(context.Background(), "not-claimed-markdown-session")
	ctx = WithCallSource(ctx, "stdio")
	result, err := runtime.Call(ctx, AgentCompleteToolName, map[string]any{
		"workspace_id": workspaceID, "status": "completed",
		"title": "unclaimed", "result_markdown": "# should not be accepted",
	})
	if err == nil && !result.IsError {
		t.Fatal("unclaimed session submitted canonical managed Markdown")
	}
	if history, err := runtime.Completions.Recent(10); err != nil || len(history) != 0 {
		t.Fatalf("unclaimed result caused durable write: history=%#v err=%v", history, err)
	}
}

func TestManagedClaimIdentitySuppressesUserNotificationsOnlyForChild(t *testing.T) {
	runtime, workspaceID := newCompletionToolRuntime(t)
	backend := &completionManagedBackend{}
	if err := runtime.Agents.RegisterBackend(backend); err != nil {
		t.Fatal(err)
	}
	if err := runtime.Agents.Configure("completion-test", managedagent.Capacity{MaxParallel: 5}); err != nil {
		t.Fatal(err)
	}
	spawned, err := runtime.Agents.Spawn(context.Background(), managedagent.OperatorController(), managedagent.ManagedSpawnRequest{Input: managedagent.SpawnInput{
		WorkspaceID: workspaceID, Prompt: "managed child notification identity",
	}})
	if err != nil {
		t.Fatal(err)
	}
	credential, err := runtime.Agents.IssueClaim(spawned.ID)
	if err != nil {
		t.Fatal(err)
	}
	childCtx := WithTrustedControllerID(context.Background(), "openai:managed-child-notifications")
	childIdentity := RuntimeStateIdentity(childCtx)
	if _, err := runtime.Agents.ConsumeClaim(spawned.ID, credential.Token(), childIdentity); err != nil {
		t.Fatal(err)
	}
	if !runtime.suppressNotificationsForIdentity(childIdentity) {
		t.Fatal("claimed managed child identity did not suppress user notifications")
	}
	if runtime.suppressNotificationsForIdentity("mcp:parent-session") {
		t.Fatal("ordinary parent identity unexpectedly suppresses user notifications")
	}
	if _, err := runtime.Agents.Cancel(context.Background(), managedagent.OperatorController(), spawned.ID); err != nil {
		t.Fatal(err)
	}
	if !runtime.suppressNotificationsForIdentity(childIdentity) {
		t.Fatal("retained managed-child tombstone stopped suppressing late user notifications")
	}
}

func TestAgentCompleteRejectsInvalidManagedCorrelationBeforePersistence(t *testing.T) {
	runtime, workspaceID := newCompletionToolRuntime(t)
	backend := &completionManagedBackend{}
	if err := runtime.Agents.RegisterBackend(backend); err != nil {
		t.Fatal(err)
	}
	if err := runtime.Agents.Configure("completion-test", managedagent.Capacity{MaxParallel: 5}); err != nil {
		t.Fatal(err)
	}
	spawned, err := runtime.Agents.Spawn(context.Background(), managedagent.OperatorController(), managedagent.ManagedSpawnRequest{Input: managedagent.SpawnInput{WorkspaceID: workspaceID, Prompt: "managed child task"}})
	if err != nil {
		t.Fatal(err)
	}
	credential, err := runtime.Agents.IssueClaim(spawned.ID)
	if err != nil {
		t.Fatal(err)
	}
	ctx := WithTrustedControllerID(context.Background(), "openai:invalid-completion-state")
	if _, err := runtime.Agents.ConsumeClaim(spawned.ID, credential.Token(), RuntimeStateIdentity(ctx)); err != nil {
		t.Fatal(err)
	}
	backend.finish("idle before completion")
	if _, err := runtime.Agents.Get(context.Background(), managedagent.OperatorController(), spawned.ID); err != nil {
		t.Fatal(err)
	}
	ctx = WithCallSource(ctx, "tunnel")
	ctx = WithApprovalCorrelation(ctx, "apc_invalid_managed", "apr_invalid_managed")
	result, err := runtime.Call(ctx, AgentCompleteToolName, map[string]any{"workspace_id": workspaceID, "status": "completed", "title": "Should not persist"})
	if err == nil && !result.IsError {
		t.Fatalf("invalid managed completion state persisted: %#v", result)
	}
	if recent, historyErr := runtime.Completions.Recent(10); historyErr != nil || len(recent) != 0 {
		t.Fatalf("invalid managed completion history=%#v err=%v", recent, historyErr)
	}
}

func TestAgentCompleteRejectsClaimedManagedWorkspaceMismatchBeforePersistence(t *testing.T) {
	runtime, workspaceID := newCompletionToolRuntime(t)
	other, err := runtime.Workspaces.Register(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	backend := &completionManagedBackend{}
	if err := runtime.Agents.RegisterBackend(backend); err != nil {
		t.Fatal(err)
	}
	if err := runtime.Agents.Configure("completion-test", managedagent.Capacity{MaxParallel: 5}); err != nil {
		t.Fatal(err)
	}
	spawned, err := runtime.Agents.Spawn(context.Background(), managedagent.OperatorController(), managedagent.ManagedSpawnRequest{Input: managedagent.SpawnInput{
		WorkspaceID: workspaceID, Prompt: "managed child task",
	}})
	if err != nil {
		t.Fatal(err)
	}
	credential, err := runtime.Agents.IssueClaim(spawned.ID)
	if err != nil {
		t.Fatal(err)
	}
	const sessionID = "claimed-workspace-mismatch"
	ctx := WithMCPSessionID(context.Background(), sessionID)
	if _, err := runtime.Agents.ConsumeClaim(spawned.ID, credential.Token(), RuntimeStateIdentity(ctx)); err != nil {
		t.Fatal(err)
	}
	ctx = WithCallSource(ctx, "tunnel")
	ctx = WithApprovalCorrelation(ctx, "apc_mismatch", "apr_mismatch")
	result, err := runtime.Call(ctx, AgentCompleteToolName, map[string]any{
		"workspace_id": other.ID, "status": "completed", "title": "Wrong workspace",
	})
	if err == nil && !result.IsError {
		t.Fatalf("workspace mismatch unexpectedly persisted: %#v", result)
	}
	if !strings.Contains(completionErrorText(result, err), "bound to workspace") {
		t.Fatalf("workspace mismatch error=%q", completionErrorText(result, err))
	}
	if recent, recentErr := runtime.Completions.Recent(10); recentErr != nil || len(recent) != 0 {
		t.Fatalf("mismatched managed completion history=%#v err=%v", recent, recentErr)
	}
	pending, getErr := runtime.Agents.Get(context.Background(), managedagent.OperatorController(), spawned.ID)
	if getErr != nil || pending.State != managedagent.StateWorking {
		t.Fatalf("managed state changed after rejected completion=%#v err=%v", pending, getErr)
	}
}

func TestAgentCompleteRejectsBoundPlanBeforePersistedPhaseCompletion(t *testing.T) {
	runtime, workspaceID := newCompletionToolRuntime(t)
	ctx := WithMCPSessionID(context.Background(), "session-plan-guard")
	ctx = WithCallSource(ctx, "tunnel")
	ctx = WithApprovalCorrelation(ctx, "apc_plan_guard", "apr_plan_guard")
	sessionKey := RuntimeStateKey(ctx)
	if _, err := runtime.PlanExecutions.Bind(sessionKey, plandoc.ExecutionBinding{
		WorkspaceID: workspaceID, PlanName: "guard-plan",
		BaselineContentID: "sha256:" + strings.Repeat("a", 64),
		Phase:             plandoc.Phase{ID: "2A", Title: "Gate agent completion"},
	}); err != nil {
		t.Fatal(err)
	}
	sub, _ := runtime.Completions.SubscribeSnapshot(0)
	defer runtime.Completions.Unsubscribe(sub)

	result, err := runtime.Call(ctx, AgentCompleteToolName, map[string]any{
		"workspace_id": workspaceID,
		"status":       "completed",
		"title":        "Finished work",
	})
	if err == nil && !result.IsError {
		t.Fatalf("premature completed unexpectedly succeeded: %#v", result)
	}
	message := completionErrorText(result, err)
	for _, expected := range []string{"guard-plan", "2A", "Gate agent completion", "create_plan mode=update"} {
		if !strings.Contains(message, expected) {
			t.Fatalf("guard error missing %q: %q", expected, message)
		}
	}
	if recent, recentErr := runtime.Completions.Recent(10); recentErr != nil || len(recent) != 0 {
		t.Fatalf("premature completion history=%#v err=%v", recent, recentErr)
	}
	select {
	case event := <-sub.Events:
		t.Fatalf("premature completion emitted event=%#v", event)
	default:
	}
}

func TestAgentCompleteAllowsCompletedAfterPersistedPlanTransitionClosesBinding(t *testing.T) {
	runtime, workspaceID := newCompletionToolRuntime(t)
	basePlan, baseOrder := completionPlanFixture(false)
	base, err := plandoc.ParseParts(basePlan, baseOrder)
	if err != nil {
		t.Fatal(err)
	}
	completedPlan, completedOrder := completionPlanFixture(true)
	completed, err := plandoc.ParseParts(completedPlan, completedOrder)
	if err != nil {
		t.Fatal(err)
	}

	ctx := WithMCPSessionID(context.Background(), "session-plan-completed")
	ctx = WithCallSource(ctx, "tunnel")
	ctx = WithApprovalCorrelation(ctx, "apc_plan_completed", "apr_plan_completed")
	sessionKey := RuntimeStateKey(ctx)
	if _, err := runtime.PlanExecutions.Bind(sessionKey, plandoc.ExecutionBinding{
		WorkspaceID: workspaceID, PlanName: "completion-plan",
		BaselineContentID: base.ContentID(),
		Phase:             plandoc.Phase{ID: "2A", Title: "Gate agent completion"},
	}); err != nil {
		t.Fatal(err)
	}
	transition, err := runtime.PlanExecutions.PrepareUpdate(sessionKey, workspaceID, "completion-plan", base.ContentID(), completed)
	if err != nil {
		t.Fatal(err)
	}
	if err := runtime.PlanExecutions.CommitUpdate(sessionKey, transition); err != nil {
		t.Fatal(err)
	}

	result, err := runtime.Call(ctx, AgentCompleteToolName, map[string]any{
		"workspace_id": workspaceID,
		"status":       "completed",
		"title":        "Finished bound phase",
		"summary":      "Canonical phase progress persisted",
	})
	if err != nil || result.IsError {
		t.Fatalf("agent_complete result=%#v err=%v", result, err)
	}
	value := result.StructuredContent.(AgentCompleteResult)
	if !value.Created || value.Record.Status != agentcompletion.StatusCompleted {
		t.Fatalf("completion=%#v", value)
	}
	if _, ok := runtime.PlanExecutions.Lookup(sessionKey, workspaceID); ok {
		t.Fatal("completed plan binding was not released")
	}
	rebind := plandoc.ExecutionBinding{
		WorkspaceID: workspaceID, PlanName: "completion-plan",
		BaselineContentID: completed.ContentID(),
		Phase:             plandoc.Phase{ID: "2B", Title: "Continue next phase"},
	}
	if _, err := runtime.PlanExecutions.Bind(sessionKey, rebind); err != nil {
		t.Fatalf("rebind after completed phase failed: %v", err)
	}
}

func TestAgentCompleteNonCompletedStatusesReleasePlanBindingAfterAccept(t *testing.T) {
	for _, status := range []string{"partial", "blocked", "cancelled"} {
		t.Run(status, func(t *testing.T) {
			runtime, workspaceID := newCompletionToolRuntime(t)
			ctx := WithMCPSessionID(context.Background(), "session-release-"+status)
			ctx = WithCallSource(ctx, "stdio")
			ctx = WithApprovalCorrelation(ctx, "apc_release_"+status, "apr_release_"+status)
			sessionKey := RuntimeStateKey(ctx)
			binding := plandoc.ExecutionBinding{
				WorkspaceID: workspaceID, PlanName: "release-plan",
				BaselineContentID: "sha256:" + strings.Repeat("b", 64),
				Phase:             plandoc.Phase{ID: "2A", Title: "Gate agent completion"},
			}
			if _, err := runtime.PlanExecutions.Bind(sessionKey, binding); err != nil {
				t.Fatal(err)
			}
			result, err := runtime.Call(ctx, AgentCompleteToolName, map[string]any{
				"workspace_id": workspaceID, "status": status, "title": "Stopped before phase completion",
			})
			if err != nil || result.IsError {
				t.Fatalf("agent_complete result=%#v err=%v", result, err)
			}
			if _, ok := runtime.PlanExecutions.Lookup(sessionKey, workspaceID); ok {
				t.Fatal("plan binding was not released")
			}
			resume := binding
			resume.BaselineContentID = "sha256:" + strings.Repeat("c", 64)
			if _, err := runtime.PlanExecutions.Bind(sessionKey, resume); err != nil {
				t.Fatalf("rebind after terminal %s failed: %v", status, err)
			}
		})
	}
}

func TestAgentCompleteRejectsMalformedInputDeterministically(t *testing.T) {
	runtime, workspaceID := newCompletionToolRuntime(t)
	ctx := WithMCPSessionID(context.Background(), "session-invalid")
	ctx = WithCallSource(ctx, "http")
	ctx = WithApprovalCorrelation(ctx, "apc_invalid", "apr_invalid")

	cases := []map[string]any{
		nil,
		{},
		{"workspace_id": workspaceID, "status": "running", "title": "No"},
		{"workspace_id": workspaceID, "status": "completed", "title": strings.Repeat("x", agentcompletion.MaxTitleRunes+1)},
		{"workspace_id": workspaceID, "status": "completed", "title": "Done", "summary": strings.Repeat("x", agentcompletion.MaxSummaryBytes+1)},
		{"workspace_id": workspaceID, "status": "completed", "title": "Done", "summary": 42},
		{"workspace_id": workspaceID, "status": "completed", "title": 42},
		{"workspace_id": workspaceID, "status": "completed", "title": "Done", "unexpected": true},
		{"workspace_id": "ws_missing", "status": "completed", "title": "Done"},
	}
	for index, args := range cases {
		first, firstErr := runtime.Call(ctx, AgentCompleteToolName, args)
		second, secondErr := runtime.Call(ctx, AgentCompleteToolName, args)
		if firstErr == nil && !first.IsError {
			t.Fatalf("case %d unexpectedly succeeded: %#v", index, first)
		}
		if secondErr == nil && !second.IsError {
			t.Fatalf("case %d second call unexpectedly succeeded: %#v", index, second)
		}
		if completionErrorText(first, firstErr) != completionErrorText(second, secondErr) {
			t.Fatalf("case %d nondeterministic errors: first=%q second=%q", index, completionErrorText(first, firstErr), completionErrorText(second, secondErr))
		}
	}
	recent, err := runtime.Completions.Recent(10)
	if err != nil || len(recent) != 0 {
		t.Fatalf("invalid calls created history=%#v err=%v", recent, err)
	}

	untrusted := WithAgentCompletionCorrelation(context.Background(), "apc_forged", "instance_forged", "forged")
	result, err := runtime.Call(untrusted, AgentCompleteToolName, map[string]any{
		"workspace_id": workspaceID, "status": "completed", "title": "Done",
	})
	if err == nil && !result.IsError {
		t.Fatalf("missing trusted runtime correlation unexpectedly succeeded: %#v", result)
	}
}

func TestCompletionProductionSignalHasSingleAuthoritativeWriter(t *testing.T) {
	_, file, _, ok := runtime.Caller(0)
	if !ok {
		t.Fatal("resolve test source")
	}
	root := filepath.Dir(filepath.Dir(filepath.Dir(file)))
	var writers []string
	err := filepath.Walk(filepath.Join(root, "internal"), func(path string, info os.FileInfo, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		if info.IsDir() || !strings.HasSuffix(path, ".go") || strings.HasSuffix(path, "_test.go") {
			return nil
		}
		data, err := os.ReadFile(path)
		if err != nil {
			return err
		}
		if strings.Contains(string(data), "agentcompletion.Input{") {
			writers = append(writers, path)
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	if len(writers) != 1 || filepath.Base(writers[0]) != "agent_completion_tool.go" {
		t.Fatalf("completion writers=%v; only agent_complete may construct authoritative completion input", writers)
	}
}

func TestProjectContextIncludesTerminalCompletionGuidance(t *testing.T) {
	runtime, workspaceID := newCompletionToolRuntime(t)
	result, err := runtime.Call(context.Background(), "project_context", map[string]any{
		"workspace_id": workspaceID,
		"include_git":  false,
	})
	if err != nil || result.IsError {
		t.Fatalf("project_context=%#v err=%v", result, err)
	}
	project, ok := result.StructuredContent.(ProjectContextResult)
	if !ok {
		t.Fatalf("structured content=%T %#v", result.StructuredContent, result.StructuredContent)
	}
	for _, expected := range []string{
		"agent_complete is available in the current tool profile",
		"finish verification first",
		"final CodeMCP tool call",
		"completed only when",
		"partial",
		"blocked",
		"cancelled",
		"MCP disconnect",
		"never successful completion",
		"does not close the MCP transport",
	} {
		if !strings.Contains(project.InstructionContext.AgentWorkflow, expected) {
			t.Fatalf("project workflow missing %q: %s", expected, project.InstructionContext.AgentWorkflow)
		}
	}
}

func newCompletionToolRuntime(t *testing.T) (*Runtime, string) {
	t.Helper()
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	runtime := NewRuntime()
	if err := runtime.Shell.SetAgentExecutionMode(shellruntime.AgentSandboxModeHost); err != nil {
		t.Fatal(err)
	}
	runtime.CompletionHooks.Unregister("codegraph")
	t.Cleanup(runtime.CompletionHooks.Stop)
	item, err := runtime.Workspaces.Register(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	return runtime, item.ID
}

func anyStringValues(value any) []string {
	items, _ := value.([]any)
	result := make([]string, 0, len(items))
	for _, item := range items {
		text, _ := item.(string)
		result = append(result, text)
	}
	return result
}

func completionErrorText(result Result, err error) string {
	if err != nil {
		return err.Error()
	}
	if len(result.Content) > 0 {
		return result.Content[0].Text
	}
	return ""
}

func completionPlanFixture(completed bool) (string, string) {
	mark := " "
	acceptance := " "
	if completed {
		mark = "x"
	}
	return "# Completion plan\n\n## Goal\nGuard completion.\n\n## Phase 2A - Gate agent completion\n\n- [" + mark + "] Persist phase completion.\n\n## Acceptance\nPhase completion is guarded.",
		"## Execution rules\nComplete one phase.\n\n## Why this order\nGuard after binding.\n\n## Ordered phases\n\n- [" + mark + "] Phase 2A - Gate agent completion\n\n## Terminal acceptance\n\n- [" + acceptance + "] Completion guard passes."
}
