package mcp

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"

	managedagent "go.mewis.me/codemcp/internal/agent"
	"go.mewis.me/codemcp/internal/auth"
	"go.mewis.me/codemcp/internal/tools"
)

type managedAgentMCPHandle struct {
	mu    sync.Mutex
	phase managedagent.BackendPhase
}

type managedAgentMCPBackend struct {
	defaultPhase managedagent.BackendPhase
}

func (managedAgentMCPBackend) ID() managedagent.BackendID { return "mcp-agent-test" }
func (managedAgentMCPBackend) Ready(context.Context) (managedagent.Readiness, error) {
	return managedagent.Readiness{Available: true, Capacity: managedagent.Capacity{MaxParallel: 5}}, nil
}
func (b managedAgentMCPBackend) Spawn(context.Context, managedagent.BackendSpawnRequest) (managedagent.Handle, error) {
	phase := b.defaultPhase
	if phase == "" {
		phase = managedagent.BackendPhaseIdle
	}
	return &managedAgentMCPHandle{phase: phase}, nil
}
func (managedAgentMCPBackend) Send(_ context.Context, raw managedagent.Handle, _ managedagent.Message) error {
	handle := raw.(*managedAgentMCPHandle)
	handle.mu.Lock()
	handle.phase = managedagent.BackendPhaseIdle
	handle.mu.Unlock()
	return nil
}
func (managedAgentMCPBackend) Snapshot(_ context.Context, raw managedagent.Handle) (managedagent.BackendSnapshot, error) {
	handle := raw.(*managedAgentMCPHandle)
	handle.mu.Lock()
	defer handle.mu.Unlock()
	return managedagent.BackendSnapshot{Phase: handle.phase}, nil
}
func (managedAgentMCPBackend) Cancel(context.Context, managedagent.Handle) error { return nil }
func (managedAgentMCPBackend) Close(context.Context, managedagent.Handle) error  { return nil }

func TestManagedAgentMCPToolsIsolateSessionsAndRejectNestedSpawn(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	toolRuntime := tools.NewRuntime()
	defer toolRuntime.CompletionHooks.Stop()
	if err := toolRuntime.Agents.RegisterBackend(managedAgentMCPBackend{}); err != nil {
		t.Fatal(err)
	}
	workspace, err := toolRuntime.Workspaces.Register(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	runtime := NewRuntimeWithProfile(toolRuntime, BaseProfile())
	parentA := tools.WithMCPSessionID(context.Background(), "parent-a")
	parentB := tools.WithMCPSessionID(context.Background(), "parent-b")
	bootstrapProfileRules(t, runtime, parentA, workspace.ID)

	spawn := callManagedAgentMCP(t, runtime, parentA, tools.AgentSpawnToolName, map[string]any{
		"workspace_id": workspace.ID,
		"prompt":       "inspect one independent subsystem",
		"backend":      "mcp-agent-test",
	})
	if spawn.IsError {
		t.Fatalf("session A spawn failed: %#v", spawn)
	}
	var child managedagent.Snapshot
	decodeManagedAgentStructured(t, spawn.StructuredContent, &child)
	if child.ID == "" || child.WorkspaceID != workspace.ID {
		t.Fatalf("spawned child=%#v", child)
	}

	listA := callManagedAgentMCP(t, runtime, parentA, tools.AgentListToolName, map[string]any{})
	if listA.IsError {
		t.Fatalf("session A list failed: %#v", listA)
	}
	var owned []managedagent.Snapshot
	decodeManagedAgentStructured(t, listA.StructuredContent, &owned)
	if len(owned) != 1 || owned[0].ID != child.ID {
		t.Fatalf("session A list=%#v", owned)
	}

	listB := callManagedAgentMCP(t, runtime, parentB, tools.AgentListToolName, map[string]any{})
	if listB.IsError {
		t.Fatalf("session B list failed: %#v", listB)
	}
	var foreign []managedagent.Snapshot
	decodeManagedAgentStructured(t, listB.StructuredContent, &foreign)
	if len(foreign) != 0 {
		t.Fatalf("session B enumerated session A agents: %#v", foreign)
	}
	for _, name := range []string{tools.AgentWaitToolName, tools.AgentCancelToolName} {
		args := map[string]any{"agent_id": string(child.ID)}
		if name == tools.AgentWaitToolName {
			args["timeout_ms"] = 0
		}
		result := callManagedAgentMCP(t, runtime, parentB, name, args)
		if !result.IsError || !strings.Contains(result.Content[0].Text, managedagent.ErrAgentNotFound.Error()) {
			t.Fatalf("session B %s foreign agent result=%#v", name, result)
		}
	}

	// Refresh through the owner so the idle backend state becomes visible,
	// then prove send works only through the owning MCP session.
	wait := callManagedAgentMCP(t, runtime, parentA, tools.AgentWaitToolName, map[string]any{
		"agent_id": string(child.ID), "after_revision": int(child.Revision), "timeout_ms": 10,
	})
	if wait.IsError {
		t.Fatalf("owner wait failed: %#v", wait)
	}
	sent := callManagedAgentMCP(t, runtime, parentA, tools.AgentSendToolName, map[string]any{
		"agent_id": string(child.ID), "message": "follow up",
	})
	if sent.IsError {
		t.Fatalf("owner send failed: %#v", sent)
	}

	credential, err := toolRuntime.Agents.IssueClaim(child.ID)
	if err != nil {
		t.Fatal(err)
	}
	childContext := tools.WithMCPSessionID(context.Background(), "child-session")
	claim := callManagedAgentMCP(t, runtime, childContext, tools.AgentClaimToolName, map[string]any{
		"agent_id": string(child.ID), "token": credential.Token(),
	})
	if claim.IsError {
		t.Fatalf("child claim failed: %#v", claim)
	}
	bootstrapProfileRules(t, runtime, childContext, workspace.ID)
	nested := callManagedAgentMCP(t, runtime, childContext, tools.AgentSpawnToolName, map[string]any{
		"workspace_id": workspace.ID,
		"prompt":       "attempt grandchild",
		"backend":      "mcp-agent-test",
	})
	if !nested.IsError || !strings.Contains(nested.Content[0].Text, "nested managed-agent delegation is disabled") {
		t.Fatalf("claimed child spawned nested agent: %#v", nested)
	}
}

func TestManagedAgentMCPToolsUseTrustedOpenAIControllerIdentity(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	toolRuntime := tools.NewRuntime()
	defer toolRuntime.CompletionHooks.Stop()
	if err := toolRuntime.Agents.RegisterBackend(managedAgentMCPBackend{defaultPhase: managedagent.BackendPhaseWorking}); err != nil {
		t.Fatal(err)
	}
	workspace, err := toolRuntime.Workspaces.Register(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	other, err := toolRuntime.Workspaces.Register(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	runtime := NewRuntimeWithProfile(toolRuntime, OpenAIProfile())
	trusted := func(session string) context.Context {
		return WithIngressIdentity(context.Background(), OpenAIProfile(), map[string]any{
			openAISessionMetaKey: session,
		}, IngressIdentityOptions{TrustProfileController: true})
	}
	parentA := trusted("parent-a")
	parentB := trusted("parent-b")
	if tools.MCPSessionID(parentA) != "" || tools.TrustedControllerID(parentA) != "openai:parent-a" {
		t.Fatalf("OpenAI parent identity controller=%q mcp=%q", tools.TrustedControllerID(parentA), tools.MCPSessionID(parentA))
	}
	bootstrapProfileRules(t, runtime, parentA, workspace.ID)

	spawn := callManagedAgentMCP(t, runtime, parentA, tools.AgentSpawnToolName, map[string]any{
		"workspace_id": workspace.ID,
		"prompt":       "inspect one independent subsystem",
		"backend":      "mcp-agent-test",
	})
	if spawn.IsError {
		t.Fatalf("OpenAI controller spawn failed: %#v", spawn)
	}
	var child managedagent.Snapshot
	decodeManagedAgentStructured(t, spawn.StructuredContent, &child)
	if child.ID == "" || child.WorkspaceID != workspace.ID {
		t.Fatalf("spawned child=%#v", child)
	}

	foreign := callManagedAgentMCP(t, runtime, parentB, tools.AgentListToolName, map[string]any{})
	if foreign.IsError {
		t.Fatalf("foreign controller list failed: %#v", foreign)
	}
	var foreignAgents []managedagent.Snapshot
	decodeManagedAgentStructured(t, foreign.StructuredContent, &foreignAgents)
	if len(foreignAgents) != 0 {
		t.Fatalf("foreign OpenAI controller enumerated agents: %#v", foreignAgents)
	}

	credential, err := toolRuntime.Agents.IssueClaim(child.ID)
	if err != nil {
		t.Fatal(err)
	}
	childCtx := trusted("child-a")
	claim := callManagedAgentMCP(t, runtime, childCtx, tools.AgentClaimToolName, map[string]any{
		"agent_id": string(child.ID), "token": credential.Token(),
	})
	if claim.IsError {
		t.Fatalf("OpenAI child claim failed: %#v", claim)
	}
	bootstrapProfileRules(t, runtime, childCtx, workspace.ID)
	resolution, err := toolRuntime.ResolveWorkspaceAccess(childCtx, workspace.ID)
	if err != nil || resolution.SessionAccess != tools.SessionWorkspaceAccessClaimed {
		t.Fatalf("claimed OpenAI workspace resolution=%#v err=%v", resolution, err)
	}
	if _, err := toolRuntime.ResolveWorkspaceAccess(childCtx, other.ID); err == nil || !strings.Contains(err.Error(), "bound to workspace") {
		t.Fatalf("claimed OpenAI child escaped workspace: %v", err)
	}

	nested := callManagedAgentMCP(t, runtime, childCtx, tools.AgentSpawnToolName, map[string]any{
		"workspace_id": workspace.ID,
		"prompt":       "attempt grandchild",
		"backend":      "mcp-agent-test",
	})
	if !nested.IsError || !strings.Contains(nested.Content[0].Text, "nested managed-agent delegation is disabled") {
		t.Fatalf("claimed OpenAI child spawned nested agent: %#v", nested)
	}

	completed := callManagedAgentMCP(t, runtime, childCtx, tools.AgentCompleteToolName, map[string]any{
		"workspace_id":    workspace.ID,
		"status":          "completed",
		"title":           "Managed child finished",
		"result_markdown": "Child work finished successfully",
	})
	if completed.IsError {
		t.Fatalf("OpenAI child completion failed: %#v", completed)
	}

	// After child completes, parent must retain full access to its agent tools.
	waited := callManagedAgentMCP(t, runtime, parentA, tools.AgentWaitToolName, map[string]any{
		"agent_id": string(child.ID),
	})
	if waited.IsError {
		t.Fatalf("OpenAI parent wait after child completion failed: %#v", waited)
	}
	var waitedChild managedagent.Snapshot
	decodeManagedAgentStructured(t, waited.StructuredContent, &waitedChild)
	if waitedChild.State != managedagent.StateCompleted {
		t.Fatalf("waited child state=%v, want %v", waitedChild.State, managedagent.StateCompleted)
	}

	listed := callManagedAgentMCP(t, runtime, parentA, tools.AgentListToolName, map[string]any{})
	if listed.IsError {
		t.Fatalf("OpenAI parent list after child completion failed: %#v", listed)
	}
	var listedAgents []managedagent.Snapshot
	decodeManagedAgentStructured(t, listed.StructuredContent, &listedAgents)
	if len(listedAgents) != 1 || listedAgents[0].ID != child.ID {
		t.Fatalf("OpenAI parent list returned %#v", listedAgents)
	}

	// Terminal child cannot issue further tool calls.
	childPostComplete := callManagedAgentMCP(t, runtime, childCtx, tools.AgentListToolName, map[string]any{})
	if !childPostComplete.IsError || !strings.Contains(childPostComplete.Content[0].Text, "managed agent claim rejected") {
		t.Fatalf("child tool call after terminal state was not rejected: %#v", childPostComplete)
	}
}

func TestManagedAgentMCPToolsRequireTrustedControllerAndBoundWait(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	toolRuntime := tools.NewRuntime()
	defer toolRuntime.CompletionHooks.Stop()
	if err := toolRuntime.Agents.RegisterBackend(managedAgentMCPBackend{defaultPhase: managedagent.BackendPhaseWorking}); err != nil {
		t.Fatal(err)
	}
	workspace, err := toolRuntime.Workspaces.Register(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	runtime := NewRuntimeWithProfile(toolRuntime, BaseProfile())

	noSession := callManagedAgentMCP(t, runtime, context.Background(), tools.AgentSpawnToolName, map[string]any{
		"workspace_id": workspace.ID, "prompt": "no session", "backend": "mcp-agent-test",
	})
	if !noSession.IsError || !strings.Contains(noSession.Content[0].Text, "trusted session identity") {
		t.Fatalf("untrusted spawn=%#v", noSession)
	}

	trusted := tools.WithMCPSessionID(context.Background(), "bounded-wait")
	bootstrapProfileRules(t, runtime, trusted, workspace.ID)
	spawn := callManagedAgentMCP(t, runtime, trusted, tools.AgentSpawnToolName, map[string]any{
		"workspace_id": workspace.ID, "prompt": "bounded wait", "backend": "mcp-agent-test",
	})
	var child managedagent.Snapshot
	decodeManagedAgentStructured(t, spawn.StructuredContent, &child)
	tooLong := callManagedAgentMCP(t, runtime, trusted, tools.AgentWaitToolName, map[string]any{
		"agent_id": string(child.ID), "timeout_ms": 10001,
	})
	if !tooLong.IsError {
		t.Fatalf("wait accepted timeout above 10 seconds: %#v", tooLong)
	}
}

func callManagedAgentMCP(t *testing.T, runtime *Runtime, ctx context.Context, name string, args map[string]any) tools.Result {
	t.Helper()
	value, err := runtime.Handle(ctx, "tools/call", map[string]any{"name": name, "arguments": args})
	if err != nil {
		t.Fatalf("%s protocol call failed: %v", name, err)
	}
	result, ok := value.(tools.Result)
	if !ok {
		t.Fatalf("%s returned %T, want tools.Result", name, value)
	}
	return result
}

func decodeManagedAgentStructured(t *testing.T, value any, target any) {
	t.Helper()
	data, err := json.Marshal(value)
	if err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(data, target); err != nil {
		t.Fatalf("decode managed agent structured content: %v data=%s", err, data)
	}
}

func TestManagedAgentStreamableHTTPCloudflareClaimIsolation(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	toolRuntime := tools.NewRuntime()
	defer toolRuntime.CompletionHooks.Stop()
	if err := toolRuntime.Agents.RegisterBackend(managedAgentMCPBackend{defaultPhase: managedagent.BackendPhaseWorking}); err != nil {
		t.Fatal(err)
	}
	workspace, err := toolRuntime.Workspaces.Register(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	runtime := NewHTTPRuntimeWithTools(toolRuntime)
	t.Cleanup(runtime.CloseSubscriptions)
	compatibleHandler, err := runtime.CompatibleHandler(true)
	if err != nil {
		t.Fatal(err)
	}
	token := "cf-secret-token"
	handler := auth.HashedMiddleware(true, auth.HashToken(token), compatibleHandler)

	reqID := 0
	call := func(metaSession, toolName string, args map[string]any) *httptest.ResponseRecorder {
		t.Helper()
		reqID++
		payload := map[string]any{
			"jsonrpc": "2.0",
			"id":      reqID,
			"method":  "tools/call",
			"params": map[string]any{
				"name":      toolName,
				"arguments": args,
				"_meta": map[string]any{
					"io.modelcontextprotocol/protocolVersion":    "2026-07-28",
					"io.modelcontextprotocol/clientInfo":         map[string]any{"name": "test-client", "version": "1.0"},
					"io.modelcontextprotocol/clientCapabilities": map[string]any{},
					openAISessionMetaKey:                        metaSession,
				},
			},
		}
		data, err := json.Marshal(payload)
		if err != nil {
			t.Fatal(err)
		}
		req := httptest.NewRequest(http.MethodPost, "/mcp", strings.NewReader(string(data)))
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Accept", "application/json, text/event-stream")
		req.Header.Set(ProtocolVersionHeader, "2026-07-28")
		req.Header.Set(MethodHeader, "tools/call")
		req.Header.Set(NameHeader, toolName)
		req.Header.Set("Authorization", "Bearer "+token)
		res := httptest.NewRecorder()
		handler.ServeHTTP(res, req)
		return res
	}

	bootstrapRules := func(session string) {
		t.Helper()
		loadRes := call(session, "load_rules", map[string]any{"workspace_id": workspace.ID})
		if loadRes.Code != http.StatusOK {
			t.Fatalf("load_rules status %d: %s", loadRes.Code, loadRes.Body.String())
		}
		var loadRPC struct {
			Result struct {
				StructuredContent struct {
					Revision string `json:"revision"`
					Complete bool   `json:"complete"`
				} `json:"structuredContent"`
			} `json:"result"`
		}
		if err := json.Unmarshal(loadRes.Body.Bytes(), &loadRPC); err != nil {
			t.Fatalf("decode load_rules rpc: %v", err)
		}
		ackRes := call(session, "ack_rules", map[string]any{
			"workspace_id": workspace.ID,
			"revision":     loadRPC.Result.StructuredContent.Revision,
		})
		if ackRes.Code != http.StatusOK {
			t.Fatalf("ack_rules status %d: %s", ackRes.Code, ackRes.Body.String())
		}
	}
	bootstrapRules("parent-chat")

	// 1. Parent spawns subagent over Cloudflare
	spawnRes := call("parent-chat", tools.AgentSpawnToolName, map[string]any{
		"workspace_id": workspace.ID,
		"prompt":       "perform subagent task",
		"backend":      "mcp-agent-test",
	})
	if spawnRes.Code != http.StatusOK {
		t.Fatalf("spawn http status %d: %s", spawnRes.Code, spawnRes.Body.String())
	}
	var spawnRPC struct {
		Result struct {
			IsError           bool                    `json:"isError"`
			Content           []struct{ Text string } `json:"content"`
			StructuredContent managedagent.Snapshot   `json:"structuredContent"`
		} `json:"result"`
		Error any `json:"error"`
	}
	if err := json.Unmarshal(spawnRes.Body.Bytes(), &spawnRPC); err != nil {
		t.Fatalf("decode spawn rpc: %v body=%s", err, spawnRes.Body.String())
	}
	if spawnRPC.Error != nil || spawnRPC.Result.IsError {
		t.Fatalf("spawn failed: err=%v result=%#v", spawnRPC.Error, spawnRPC.Result)
	}
	child := spawnRPC.Result.StructuredContent
	if child.ID == "" {
		t.Fatalf("empty child id in spawn: %#v", spawnRPC.Result)
	}

	// 2. Child claims subagent session over Cloudflare with its own chat session
	credential, err := toolRuntime.Agents.IssueClaim(child.ID)
	if err != nil {
		t.Fatal(err)
	}
	claimRes := call("child-chat", tools.AgentClaimToolName, map[string]any{
		"agent_id": string(child.ID),
		"token":    credential.Token(),
	})
	if claimRes.Code != http.StatusOK {
		t.Fatalf("claim http status %d: %s", claimRes.Code, claimRes.Body.String())
	}
	var claimRPC struct {
		Result struct {
			IsError bool                    `json:"isError"`
			Content []struct{ Text string } `json:"content"`
		} `json:"result"`
		Error any `json:"error"`
	}
	if err := json.Unmarshal(claimRes.Body.Bytes(), &claimRPC); err != nil {
		t.Fatalf("decode claim rpc: %v body=%s", err, claimRes.Body.String())
	}
	if claimRPC.Error != nil || claimRPC.Result.IsError {
		t.Fatalf("claim failed: err=%v result=%#v", claimRPC.Error, claimRPC.Result)
	}
	bootstrapRules("child-chat")

	// 3. Parent calls agent_wait while child is working - succeeds
	waitRes1 := call("parent-chat", tools.AgentWaitToolName, map[string]any{
		"agent_id":   string(child.ID),
		"timeout_ms": 100,
	})
	if waitRes1.Code != http.StatusOK {
		t.Fatalf("parent wait http status %d: %s", waitRes1.Code, waitRes1.Body.String())
	}
	var waitRPC1 struct {
		Result struct {
			IsError bool `json:"isError"`
		} `json:"result"`
		Error any `json:"error"`
	}
	if err := json.Unmarshal(waitRes1.Body.Bytes(), &waitRPC1); err != nil {
		t.Fatalf("decode wait rpc 1: %v body=%s", err, waitRes1.Body.String())
	}
	if waitRPC1.Error != nil || waitRPC1.Result.IsError {
		t.Fatalf("parent wait 1 failed: err=%v result=%#v", waitRPC1.Error, waitRPC1.Result)
	}

	// 4. Child completes
	completeRes := call("child-chat", tools.AgentCompleteToolName, map[string]any{
		"workspace_id":    workspace.ID,
		"status":          "completed",
		"title":           "child finished successfully",
		"result_markdown": "child finished successfully",
	})
	if completeRes.Code != http.StatusOK {
		t.Fatalf("complete http status %d: %s", completeRes.Code, completeRes.Body.String())
	}
	var completeRPC struct {
		Result struct {
			IsError bool                    `json:"isError"`
			Content []struct{ Text string } `json:"content"`
		} `json:"result"`
		Error any `json:"error"`
	}
	if err := json.Unmarshal(completeRes.Body.Bytes(), &completeRPC); err != nil {
		t.Fatalf("decode complete rpc: %v body=%s", err, completeRes.Body.String())
	}
	if completeRPC.Error != nil || completeRPC.Result.IsError {
		t.Fatalf("complete failed: err=%v result=%#v", completeRPC.Error, completeRPC.Result)
	}

	// 5. Parent calls agent_wait after child completion - MUST NOT fail with claim rejection!
	waitRes2 := call("parent-chat", tools.AgentWaitToolName, map[string]any{
		"agent_id": string(child.ID),
	})
	if waitRes2.Code != http.StatusOK {
		t.Fatalf("parent wait 2 http status %d: %s", waitRes2.Code, waitRes2.Body.String())
	}
	var waitRPC2 struct {
		Result struct {
			IsError           bool                    `json:"isError"`
			Content           []struct{ Text string } `json:"content"`
			StructuredContent managedagent.Snapshot   `json:"structuredContent"`
		} `json:"result"`
		Error any `json:"error"`
	}
	if err := json.Unmarshal(waitRes2.Body.Bytes(), &waitRPC2); err != nil {
		t.Fatalf("decode wait rpc 2: %v body=%s", err, waitRes2.Body.String())
	}
	if waitRPC2.Error != nil || waitRPC2.Result.IsError {
		t.Fatalf("parent wait 2 after child completion failed: err=%v result=%#v", waitRPC2.Error, waitRPC2.Result)
	}
	if waitRPC2.Result.StructuredContent.State != managedagent.StateCompleted {
		t.Fatalf("child state=%v, want %v", waitRPC2.Result.StructuredContent.State, managedagent.StateCompleted)
	}

	// 6. Parent calls agent_list after child completion - MUST NOT fail with claim rejection!
	listRes := call("parent-chat", tools.AgentListToolName, map[string]any{})
	if listRes.Code != http.StatusOK {
		t.Fatalf("parent list http status %d: %s", listRes.Code, listRes.Body.String())
	}
	var listRPC struct {
		Result struct {
			IsError           bool                    `json:"isError"`
			Content           []struct{ Text string } `json:"content"`
			StructuredContent []managedagent.Snapshot `json:"structuredContent"`
		} `json:"result"`
		Error any `json:"error"`
	}
	if err := json.Unmarshal(listRes.Body.Bytes(), &listRPC); err != nil {
		t.Fatalf("decode list rpc: %v body=%s", err, listRes.Body.String())
	}
	if listRPC.Error != nil || listRPC.Result.IsError {
		t.Fatalf("parent list after child completion failed: err=%v result=%#v", listRPC.Error, listRPC.Result)
	}
	if len(listRPC.Result.StructuredContent) != 1 || listRPC.Result.StructuredContent[0].ID != child.ID {
		t.Fatalf("parent list returned %#v", listRPC.Result.StructuredContent)
	}

	// 7. Child tool call after completion MUST be rejected with claim rejection.
	childPostRes := call("child-chat", tools.AgentListToolName, map[string]any{})
	if childPostRes.Code != http.StatusOK {
		t.Fatalf("child post http status %d: %s", childPostRes.Code, childPostRes.Body.String())
	}
	var childPostRPC struct {
		Result struct {
			IsError bool                    `json:"isError"`
			Content []struct{ Text string } `json:"content"`
		} `json:"result"`
		Error any `json:"error"`
	}
	if err := json.Unmarshal(childPostRes.Body.Bytes(), &childPostRPC); err != nil {
		t.Fatalf("decode child post rpc: %v body=%s", err, childPostRes.Body.String())
	}
	if !childPostRPC.Result.IsError || len(childPostRPC.Result.Content) == 0 || !strings.Contains(childPostRPC.Result.Content[0].Text, "managed agent claim rejected") {
		t.Fatalf("expected claim rejection on terminal child, got %#v", childPostRPC)
	}
}
