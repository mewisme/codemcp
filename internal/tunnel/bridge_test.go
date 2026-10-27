package tunnel

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	sdkmcp "github.com/modelcontextprotocol/go-sdk/mcp"
	"github.com/openai/tunnel-client/pkg/tunnelctx"

	managedagent "go.mewis.me/codemcp/internal/agent"
	"go.mewis.me/codemcp/internal/approval"
	"go.mewis.me/codemcp/internal/checkpoint"
	"go.mewis.me/codemcp/internal/controlguard"
	localmcp "go.mewis.me/codemcp/internal/mcp"
	mcpconfigwire "go.mewis.me/codemcp/internal/mcpconfig/wire"
	"go.mewis.me/codemcp/internal/tools"
	codemcpversion "go.mewis.me/codemcp/internal/version"
	"go.mewis.me/codemcp/internal/workspace"
)

type bridgeConfigReadProvider struct {
	setting mcpconfigwire.Setting
}

type bridgeManagedAgentBackend struct{}

type bridgeApprovalHarness struct {
	runtime    *tools.Runtime
	bridge     *sdkBridge
	workspaceA string
	workspaceB string
	executions *atomic.Int32
	executed   chan struct{}
}

type bridgeToolCallResult struct {
	result *sdkmcp.CallToolResult
	err    error
}

func bridgeModernOpenAIToolCall(t *testing.T, bridge *sdkBridge, session, name string, args map[string]any) *sdkmcp.CallToolResult {
	t.Helper()
	arguments, err := json.Marshal(args)
	if err != nil {
		t.Fatal(err)
	}
	request := &sdkmcp.CallToolRequest{Params: &sdkmcp.CallToolParamsRaw{
		Name:      name,
		Arguments: arguments,
		Meta: sdkmcp.Meta{
			sdkmcp.MetaKeyProtocolVersion: localmcp.SupportedProtocolVersion,
			"openai/session":              session,
		},
	}}
	result, err := bridge.toolHandler(name)(context.Background(), request)
	if err != nil {
		t.Fatalf("%s for %s: %v", name, session, err)
	}
	if result == nil {
		t.Fatalf("%s for %s returned no result", name, session)
	}
	return result
}

func bridgeBootstrapModernOpenAIRules(t *testing.T, bridge *sdkBridge, session, workspaceID string) {
	t.Helper()
	loaded := bridgeModernOpenAIToolCall(t, bridge, session, "load_rules", map[string]any{"workspace_id": workspaceID})
	if loaded.IsError {
		t.Fatalf("load_rules for %s: %#v", session, loaded)
	}
	var snapshot struct {
		WorkspaceID string `json:"workspace_id"`
		Revision    string `json:"revision"`
		Complete    bool   `json:"complete"`
	}
	data, err := json.Marshal(loaded.StructuredContent)
	if err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(data, &snapshot); err != nil || snapshot.WorkspaceID != workspaceID || snapshot.Revision == "" || !snapshot.Complete {
		t.Fatalf("incomplete load_rules for %s: %s (%v)", session, data, err)
	}
	acked := bridgeModernOpenAIToolCall(t, bridge, session, "ack_rules", map[string]any{"workspace_id": workspaceID, "revision": snapshot.Revision})
	if acked.IsError {
		t.Fatalf("ack_rules for %s: %#v", session, acked)
	}
	var receipt struct {
		WorkspaceID  string `json:"workspace_id"`
		Revision     string `json:"revision"`
		Acknowledged bool   `json:"acknowledged"`
	}
	data, err = json.Marshal(acked.StructuredContent)
	if err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(data, &receipt); err != nil || receipt.WorkspaceID != workspaceID || receipt.Revision != snapshot.Revision || !receipt.Acknowledged {
		t.Fatalf("invalid ack_rules for %s: %s (%v)", session, data, err)
	}
}

func (bridgeManagedAgentBackend) ID() managedagent.BackendID { return "bridge-agent-test" }
func (bridgeManagedAgentBackend) Ready(context.Context) (managedagent.Readiness, error) {
	return managedagent.Readiness{Available: true, Capacity: managedagent.Capacity{MaxParallel: 5}}, nil
}
func (bridgeManagedAgentBackend) Spawn(_ context.Context, request managedagent.BackendSpawnRequest) (managedagent.Handle, error) {
	return string(request.AgentID), nil
}
func (bridgeManagedAgentBackend) Send(context.Context, managedagent.Handle, managedagent.Message) error {
	return nil
}
func (bridgeManagedAgentBackend) Snapshot(context.Context, managedagent.Handle) (managedagent.BackendSnapshot, error) {
	return managedagent.BackendSnapshot{Phase: managedagent.BackendPhaseIdle}, nil
}
func (bridgeManagedAgentBackend) Cancel(context.Context, managedagent.Handle) error { return nil }
func (bridgeManagedAgentBackend) Close(context.Context, managedagent.Handle) error  { return nil }

func newBridgeApprovalHarness(t *testing.T, approvedHandler func(context.Context, map[string]any, string) (tools.Result, error)) bridgeApprovalHarness {
	t.Helper()
	manager := workspace.NewManager(filepath.Join(t.TempDir(), "workspaces.json"))
	workspaceA, err := manager.Register(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	workspaceB, err := manager.Register(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	identity, err := manager.Instance()
	if err != nil {
		t.Fatal(err)
	}
	registry := tools.NewRegistry()
	runtime := &tools.Runtime{
		Registry: registry, Workspaces: manager, SessionAccess: tools.NewSessionWorkspaceAccessManager(),
		Approvals: approval.NewManager(identity.ID),
	}
	executions := &atomic.Int32{}
	executed := make(chan struct{}, 8)
	register := func(name string) {
		registry.MustRegister(name, tools.Schema{
			Name:        name,
			InputSchema: json.RawMessage(`{"type":"object","properties":{"workspace_id":{"type":"string"},"command":{"type":"string"}},"required":["workspace_id","command"],"additionalProperties":false}`),
			Approval:    &tools.ApprovalMetadata{Inline: true},
		}, func(ctx context.Context, args map[string]any) (tools.Result, error) {
			if requestID := tools.ApprovalRequestID(ctx); requestID != "" {
				executions.Add(1)
				select {
				case executed <- struct{}{}:
				default:
				}
				if approvedHandler != nil {
					return approvedHandler(ctx, args, requestID)
				}
				return tools.JSONResult(map[string]any{"approved_request": requestID, "command": args["command"], "result": "executed"}), nil
			}
			command, _ := args["command"].(string)
			return tools.Result{}, controlguard.New(
				controlguard.CodeControlPlaneMutation,
				"guarded action requires approval",
				true,
				&controlguard.Invocation{Program: "cm", Args: []string{"update"}, Command: command},
			)
		})
	}
	register("guarded_controller_action")
	register("other_guarded_controller_action")
	bridge, err := newSDKBridge(runtime)
	if err != nil {
		t.Fatal(err)
	}
	if bridge.tasks != nil {
		t.Cleanup(bridge.tasks.Close)
	}
	return bridgeApprovalHarness{
		runtime: runtime, bridge: bridge, workspaceA: workspaceA.ID, workspaceB: workspaceB.ID,
		executions: executions, executed: executed,
	}
}

func callBridgeApprovalTool(ctx context.Context, bridge *sdkBridge, session, name string, args map[string]any) (*sdkmcp.CallToolResult, error) {
	arguments, err := json.Marshal(args)
	if err != nil {
		return nil, err
	}
	request := &sdkmcp.CallToolRequest{Params: &sdkmcp.CallToolParamsRaw{
		Name: name, Arguments: arguments,
		Meta: sdkmcp.Meta{
			sdkmcp.MetaKeyProtocolVersion: localmcp.SupportedProtocolVersion,
			"openai/session":              session,
		},
	}}
	return bridge.toolHandler(name)(ctx, request)
}

func bridgeApprovalChallengeID(t *testing.T, result *sdkmcp.CallToolResult) string {
	t.Helper()
	if result == nil || !result.IsError {
		t.Fatalf("approval challenge result=%#v", result)
	}
	body, ok := result.StructuredContent.(map[string]any)
	if !ok || body["code"] != "approval_required" {
		t.Fatalf("approval challenge body=%#v", result.StructuredContent)
	}
	id, _ := body["challenge_id"].(string)
	if id == "" {
		t.Fatalf("approval challenge id missing: %#v", body)
	}
	return id
}

func bridgeInlineApprovalArgs(args map[string]any, challengeID, title string) map[string]any {
	result := make(map[string]any, len(args)+1)
	for key, value := range args {
		result[key] = value
	}
	result[tools.InlineApprovalArgumentKey] = map[string]any{
		tools.InlineApprovalChallengeID: challengeID,
		tools.InlineApprovalTitle:       title,
	}
	return result
}

func waitForBridgeApproval(t *testing.T, manager *approval.Manager) approval.Request {
	t.Helper()
	deadline := time.Now().Add(time.Second)
	for time.Now().Before(deadline) {
		requests := manager.List(approval.Filter{Status: approval.StatusPending})
		if len(requests) == 1 {
			return requests[0]
		}
		time.Sleep(time.Millisecond)
	}
	t.Fatal("approval request did not become pending")
	return approval.Request{}
}

func (provider bridgeConfigReadProvider) List(context.Context, string) ([]mcpconfigwire.Setting, mcpconfigwire.ErrorCode) {
	return []mcpconfigwire.Setting{provider.setting}, ""
}

func (provider bridgeConfigReadProvider) Get(context.Context, string) (mcpconfigwire.Setting, mcpconfigwire.ErrorCode) {
	return provider.setting, ""
}

func TestSDKBridgeConfigGetUsesSameSanitizedWireResult(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	value := "41001"
	want := mcpconfigwire.GetResult{Setting: mcpconfigwire.Setting{
		Key: "http.mcp.port", Label: "MCP port", Section: "server", Kind: "int",
		Readable: true, Writable: true, Value: &value,
	}}
	runtime := tools.NewRuntime()
	runtime.SetConfigReadProvider(bridgeConfigReadProvider{setting: want.Setting})
	bridge, err := newSDKBridge(runtime)
	if err != nil {
		t.Fatal(err)
	}
	serverTransport, clientTransport := sdkmcp.NewInMemoryTransports()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	serverDone := make(chan error, 1)
	go func() { serverDone <- bridge.Run(ctx, serverTransport) }()
	client := sdkmcp.NewClient(&sdkmcp.Implementation{Name: "config-tunnel-test", Version: "1.0.0"}, nil)
	session, err := client.Connect(ctx, clientTransport, nil)
	if err != nil {
		t.Fatal(err)
	}
	result, err := session.CallTool(ctx, &sdkmcp.CallToolParams{
		Name: mcpconfigwire.GetToolName, Arguments: map[string]any{"key": "http.mcp.port"},
	})
	if err != nil {
		t.Fatal(err)
	}
	if result.IsError || len(result.Content) != 1 {
		t.Fatalf("result=%#v", result)
	}
	text, ok := result.Content[0].(*sdkmcp.TextContent)
	if !ok {
		t.Fatalf("content=%#v", result.Content)
	}
	var got mcpconfigwire.GetResult
	if err := json.Unmarshal([]byte(text.Text), &got); err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("tunnel result=%#v want=%#v", got, want)
	}
	if err := session.Close(); err != nil {
		t.Fatal(err)
	}
	cancel()
	select {
	case err := <-serverDone:
		if err != nil && err != context.Canceled {
			t.Fatalf("bridge run: %v", err)
		}
	case <-time.After(time.Second):
		t.Fatal("bridge did not stop")
	}
}

func TestSDKBridgeUsesCanonicalOpenAIFeatureRegistry(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	runtime := tools.NewRuntime()
	canonical := localmcp.FeatureRegistryForRuntime(runtime)
	bridge, err := newSDKBridge(runtime)
	if err != nil {
		t.Fatal(err)
	}
	if bridge.tasks != nil {
		t.Cleanup(bridge.tasks.Close)
	}
	if bridge.featureRegistry != canonical {
		t.Fatal("Secure MCP bridge created a competing feature registry")
	}
	if bridge.profile == nil || bridge.profile.ID() != localmcp.OpenAIProfileID {
		t.Fatalf("Secure MCP bridge profile=%v, want OpenAI", bridge.profile)
	}
	if bridge.features == nil || bridge.features.Profile == nil || bridge.features.Profile.ID() != localmcp.OpenAIProfileID {
		t.Fatalf("Secure MCP feature executor did not preserve OpenAI projection: %#v", bridge.features)
	}
	if bridge.tasks == nil {
		t.Fatal("OpenAI background task projection was not installed")
	}
}

func TestSDKBridgeConfigToolsKeepCanonicalSchemasAndEffects(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	runtime := tools.NewRuntime()
	bridge, err := newSDKBridge(runtime)
	if err != nil {
		t.Fatal(err)
	}
	serverTransport, clientTransport := sdkmcp.NewInMemoryTransports()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	serverDone := make(chan error, 1)
	go func() { serverDone <- bridge.Run(ctx, serverTransport) }()
	client := sdkmcp.NewClient(&sdkmcp.Implementation{Name: "config-tunnel-contract-test", Version: "1.0.0"}, nil)
	session, err := client.Connect(ctx, clientTransport, nil)
	if err != nil {
		t.Fatal(err)
	}
	listed, err := session.ListTools(ctx, nil)
	if err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{mcpconfigwire.ListToolName, mcpconfigwire.GetToolName, mcpconfigwire.SetToolName} {
		schema, ok := runtime.Registry.Schema(name)
		if !ok {
			t.Fatalf("missing canonical schema %q", name)
		}
		expected, err := localmcp.ProjectSDKTool(localmcp.BaseProfile(), localmcp.DescribeTool(schema), localmcp.ToolProjectionOptions{})
		if err != nil {
			t.Fatal(err)
		}
		var actual *sdkmcp.Tool
		for _, tool := range listed.Tools {
			if tool != nil && tool.Name == name {
				actual = tool
				break
			}
		}
		if actual == nil {
			t.Fatalf("tunnel discovery missing %q", name)
		}
		if expected.Name != actual.Name ||
			!bridgeSchemaSemanticEqual(expected.InputSchema, actual.InputSchema) ||
			!bridgeSchemaSemanticEqual(expected.OutputSchema, actual.OutputSchema) ||
			!reflect.DeepEqual(expected.Annotations, actual.Annotations) {
			t.Fatalf("tunnel config contract drift for %q\nexpected=%#v\nactual=%#v", name, expected, actual)
		}
	}
	if err := session.Close(); err != nil {
		t.Fatal(err)
	}
	cancel()
	select {
	case err := <-serverDone:
		if err != nil && err != context.Canceled {
			t.Fatalf("bridge run: %v", err)
		}
	case <-time.After(time.Second):
		t.Fatal("bridge did not stop")
	}
}

func TestSDKBridgeCreatePlanKeepsCanonicalSchemaAndEffects(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	runtime := tools.NewRuntime()
	bridge, err := newSDKBridge(runtime)
	if err != nil {
		t.Fatal(err)
	}
	serverTransport, clientTransport := sdkmcp.NewInMemoryTransports()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	serverDone := make(chan error, 1)
	go func() { serverDone <- bridge.Run(ctx, serverTransport) }()
	client := sdkmcp.NewClient(&sdkmcp.Implementation{Name: "plan-tunnel-contract-test", Version: "1.0.0"}, nil)
	session, err := client.Connect(ctx, clientTransport, nil)
	if err != nil {
		t.Fatal(err)
	}
	listed, err := session.ListTools(ctx, nil)
	if err != nil {
		t.Fatal(err)
	}
	schema, ok := runtime.Registry.Schema(tools.CreatePlanToolName)
	if !ok {
		t.Fatal("create_plan schema missing")
	}
	expected, err := localmcp.ProjectSDKTool(localmcp.OpenAIProfile(), localmcp.DescribeTool(schema), localmcp.ToolProjectionOptions{})
	if err != nil {
		t.Fatal(err)
	}
	var actual *sdkmcp.Tool
	for _, tool := range listed.Tools {
		if tool != nil && tool.Name == tools.CreatePlanToolName {
			actual = tool
			break
		}
	}
	if actual == nil {
		t.Fatal("tunnel discovery missing create_plan")
	}
	if expected.Name != actual.Name ||
		!bridgeSchemaSemanticEqual(expected.InputSchema, actual.InputSchema) ||
		!bridgeSchemaSemanticEqual(expected.OutputSchema, actual.OutputSchema) ||
		!reflect.DeepEqual(expected.Annotations, actual.Annotations) {
		t.Fatalf("tunnel create_plan contract drift\nexpected=%#v\nactual=%#v", expected, actual)
	}
	if err := session.Close(); err != nil {
		t.Fatal(err)
	}
	cancel()
	select {
	case err := <-serverDone:
		if err != nil && err != context.Canceled {
			t.Fatalf("bridge run: %v", err)
		}
	case <-time.After(time.Second):
		t.Fatal("bridge did not stop")
	}
}

func bridgeSchemaSemanticEqual(left, right any) bool {
	leftJSON, leftErr := json.Marshal(left)
	rightJSON, rightErr := json.Marshal(right)
	if leftErr != nil || rightErr != nil {
		return false
	}
	var leftValue, rightValue any
	if json.Unmarshal(leftJSON, &leftValue) != nil || json.Unmarshal(rightJSON, &rightValue) != nil {
		return false
	}
	return reflect.DeepEqual(leftValue, rightValue)
}

func TestSDKBridgePropagatesTunnelSessionID(t *testing.T) {
	registry := tools.NewRegistry()
	seen := make(chan string, 1)
	registry.MustRegister("session_probe", tools.Schema{Name: "session_probe", InputSchema: json.RawMessage(`{"type":"object"}`)}, func(ctx context.Context, _ map[string]any) (tools.Result, error) {
		seen <- tools.MCPSessionID(ctx)
		return tools.TextResult("ok"), nil
	})
	bridge, err := newSDKBridge(&tools.Runtime{Registry: registry})
	if err != nil {
		t.Fatal(err)
	}
	handler := bridge.toolHandler("session_probe")
	ctx := tunnelctx.ContextWithSessionID(context.Background(), "session-a")
	if _, err := handler(ctx, &sdkmcp.CallToolRequest{Params: &sdkmcp.CallToolParamsRaw{Name: "session_probe", Arguments: json.RawMessage(`{}`)}}); err != nil {
		t.Fatal(err)
	}
	if got := <-seen; got != "session-a" {
		t.Fatalf("session id = %q", got)
	}
}

func TestSDKBridgeModernRequestPropagatesTrustedTunnelSessionToManagedAgentTools(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	runtime := tools.NewRuntime()
	bridge, err := newSDKBridge(runtime)
	if err != nil {
		t.Fatal(err)
	}
	request := &sdkmcp.CallToolRequest{Params: &sdkmcp.CallToolParamsRaw{
		Name:      tools.AgentListToolName,
		Arguments: json.RawMessage(`{}`),
		Meta: sdkmcp.Meta{
			sdkmcp.MetaKeyProtocolVersion: localmcp.SupportedProtocolVersion,
			sessionMetaKey:                "session-modern",
		},
	}}
	result, err := bridge.toolHandler(tools.AgentListToolName)(context.Background(), request)
	if err != nil {
		t.Fatal(err)
	}
	if result == nil || result.IsError {
		t.Fatalf("agent_list result = %#v", result)
	}
	if _, exists := request.Params.Meta[sessionMetaKey]; exists {
		t.Fatal("internal session metadata was not consumed")
	}
}

func TestSDKBridgeModernOpenAISessionPromotesTrustedControllerWithoutMCPSession(t *testing.T) {
	registry := tools.NewRegistry()
	type observed struct {
		controller string
		session    string
	}
	seen := make(chan observed, 1)
	registry.MustRegister("controller_probe", tools.Schema{Name: "controller_probe"}, func(ctx context.Context, _ map[string]any) (tools.Result, error) {
		seen <- observed{controller: tools.TrustedControllerID(ctx), session: tools.MCPSessionID(ctx)}
		return tools.TextResult("ok"), nil
	})
	bridge, err := newSDKBridge(&tools.Runtime{Registry: registry})
	if err != nil {
		t.Fatal(err)
	}
	request := &sdkmcp.CallToolRequest{Params: &sdkmcp.CallToolParamsRaw{
		Name:      "controller_probe",
		Arguments: json.RawMessage(`{}`),
		Meta: sdkmcp.Meta{
			sdkmcp.MetaKeyProtocolVersion: localmcp.SupportedProtocolVersion,
			"openai/session":              "chat-session-a",
		},
	}}
	if _, err := bridge.toolHandler("controller_probe")(context.Background(), request); err != nil {
		t.Fatal(err)
	}
	value := <-seen
	if value.controller != "openai:chat-session-a" {
		t.Fatalf("trusted controller = %q", value.controller)
	}
	if value.session != "" {
		t.Fatalf("modern OpenAI session was promoted to MCP authorization identity: %q", value.session)
	}
}

func TestSDKBridgeModernOpenAISessionScopesApprovalCallerPerController(t *testing.T) {
	registry := tools.NewRegistry()
	seen := make(chan tools.ApprovalCorrelation, 3)
	registry.MustRegister("approval_scope_probe", tools.Schema{Name: "approval_scope_probe"}, func(ctx context.Context, _ map[string]any) (tools.Result, error) {
		seen <- tools.ApprovalCorrelationFromContext(ctx)
		return tools.TextResult("ok"), nil
	})
	bridge, err := newSDKBridge(&tools.Runtime{Registry: registry})
	if err != nil {
		t.Fatal(err)
	}
	call := func(session string) tools.ApprovalCorrelation {
		t.Helper()
		request := &sdkmcp.CallToolRequest{Params: &sdkmcp.CallToolParamsRaw{
			Name:      "approval_scope_probe",
			Arguments: json.RawMessage(`{}`),
			Meta: sdkmcp.Meta{
				sdkmcp.MetaKeyProtocolVersion: localmcp.SupportedProtocolVersion,
				"openai/session":              session,
			},
		}}
		if _, err := bridge.toolHandler("approval_scope_probe")(context.Background(), request); err != nil {
			t.Fatal(err)
		}
		return <-seen
	}
	first := call("chat-session-a")
	firstAgain := call("chat-session-a")
	second := call("chat-session-b")
	if first.CallerID == "" || first.CallerID != firstAgain.CallerID || first.CallerID == second.CallerID {
		t.Fatalf("approval caller scopes=%#v / %#v / %#v", first, firstAgain, second)
	}
	if first.RequestID == firstAgain.RequestID || first.RequestID == second.RequestID || firstAgain.RequestID == second.RequestID {
		t.Fatalf("approval request correlations were not per-call: %#v / %#v / %#v", first, firstAgain, second)
	}
}

func TestSDKBridgeInlineApprovalReturnsActualResultOnSecondCall(t *testing.T) {
	harness := newBridgeApprovalHarness(t, nil)
	serverTransport, clientTransport := sdkmcp.NewInMemoryTransports()
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	serverDone := make(chan error, 1)
	go func() { serverDone <- harness.bridge.Run(ctx, serverTransport) }()
	client := sdkmcp.NewClient(&sdkmcp.Implementation{Name: "bridge-inline-approval-test", Version: "1.0.0"}, nil)
	session, err := client.Connect(ctx, clientTransport, nil)
	if err != nil {
		t.Fatal(err)
	}
	args := map[string]any{"workspace_id": harness.workspaceA, "command": "cm update"}
	first, err := session.CallTool(ctx, &sdkmcp.CallToolParams{Name: "guarded_controller_action", Arguments: args})
	if err != nil {
		t.Fatal(err)
	}
	challengeID := bridgeApprovalChallengeID(t, first)
	resultCh := make(chan bridgeToolCallResult, 1)
	go func() {
		result, callErr := session.CallTool(ctx, &sdkmcp.CallToolParams{
			Name:      "guarded_controller_action",
			Arguments: bridgeInlineApprovalArgs(args, challengeID, "Update CodeMCP"),
		})
		resultCh <- bridgeToolCallResult{result: result, err: callErr}
	}()
	request := waitForBridgeApproval(t, harness.runtime.Approvals)
	if harness.executions.Load() != 0 {
		t.Fatalf("guarded handler executed before approval: %d", harness.executions.Load())
	}
	if _, err := harness.runtime.Approvals.Approve(request.ID, "reviewer", "reviewed"); err != nil {
		t.Fatal(err)
	}
	resolved := <-resultCh
	if resolved.err != nil || resolved.result == nil || resolved.result.IsError {
		t.Fatalf("second call=%#v err=%v", resolved.result, resolved.err)
	}
	payload, ok := resolved.result.StructuredContent.(map[string]any)
	if !ok || payload["approved_request"] != request.ID || payload["command"] != "cm update" || payload["result"] != "executed" {
		t.Fatalf("actual guarded-tool result=%#v", resolved.result.StructuredContent)
	}
	if harness.executions.Load() != 1 {
		t.Fatalf("guarded handler executions=%d", harness.executions.Load())
	}
	consumed, ok := harness.runtime.Approvals.Get(request.ID)
	if !ok || consumed.Status != approval.StatusConsumed {
		t.Fatalf("approval request=%#v ok=%t", consumed, ok)
	}
	if err := session.Close(); err != nil {
		t.Fatal(err)
	}
	cancel()
	select {
	case err := <-serverDone:
		if err != nil && err != context.Canceled {
			t.Fatalf("bridge run: %v", err)
		}
	case <-time.After(time.Second):
		t.Fatal("bridge server did not stop")
	}
}

func TestSDKBridgeInlineApprovalRejectsRetargetedInvocationBeforeReview(t *testing.T) {
	tests := []struct {
		name    string
		session string
		tool    string
		mutate  func(bridgeApprovalHarness, map[string]any) map[string]any
	}{
		{name: "caller", session: "chat-session-b", tool: "guarded_controller_action"},
		{name: "workspace", session: "chat-session-a", tool: "guarded_controller_action", mutate: func(h bridgeApprovalHarness, args map[string]any) map[string]any {
			args["workspace_id"] = h.workspaceB
			return args
		}},
		{name: "tool", session: "chat-session-a", tool: "other_guarded_controller_action"},
		{name: "arguments", session: "chat-session-a", tool: "guarded_controller_action", mutate: func(_ bridgeApprovalHarness, args map[string]any) map[string]any {
			args["command"] = "cm restart"
			return args
		}},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			harness := newBridgeApprovalHarness(t, nil)
			base := map[string]any{"workspace_id": harness.workspaceA, "command": "cm update"}
			first, err := callBridgeApprovalTool(context.Background(), harness.bridge, "chat-session-a", "guarded_controller_action", base)
			if err != nil {
				t.Fatal(err)
			}
			challengeID := bridgeApprovalChallengeID(t, first)
			secondArgs := map[string]any{"workspace_id": harness.workspaceA, "command": "cm update"}
			if tc.mutate != nil {
				secondArgs = tc.mutate(harness, secondArgs)
			}
			secondArgs = bridgeInlineApprovalArgs(secondArgs, challengeID, "Update CodeMCP")
			callCtx, cancel := context.WithTimeout(context.Background(), 250*time.Millisecond)
			defer cancel()
			second, err := callBridgeApprovalTool(callCtx, harness.bridge, tc.session, tc.tool, secondArgs)
			if err != nil {
				t.Fatal(err)
			}
			if second == nil || !second.IsError {
				t.Fatalf("retargeted call unexpectedly succeeded: %#v", second)
			}
			if harness.executions.Load() != 0 {
				t.Fatalf("retargeted call dispatched handler: %d", harness.executions.Load())
			}
			if pending := harness.runtime.Approvals.List(approval.Filter{Status: approval.StatusPending}); len(pending) != 0 {
				t.Fatalf("retargeted call created pending review: %#v", pending)
			}
		})
	}
}

func TestSDKBridgeInlineApprovalCancellationAndDeadlineNeverDispatchLate(t *testing.T) {
	tests := []struct {
		name    string
		context func() (context.Context, context.CancelFunc)
	}{
		{name: "cancel", context: func() (context.Context, context.CancelFunc) {
			return context.WithCancel(context.Background())
		}},
		{name: "deadline", context: func() (context.Context, context.CancelFunc) {
			return context.WithTimeout(context.Background(), 120*time.Millisecond)
		}},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			harness := newBridgeApprovalHarness(t, nil)
			args := map[string]any{"workspace_id": harness.workspaceA, "command": "cm update"}
			first, err := callBridgeApprovalTool(context.Background(), harness.bridge, "chat-session-a", "guarded_controller_action", args)
			if err != nil {
				t.Fatal(err)
			}
			challengeID := bridgeApprovalChallengeID(t, first)
			callCtx, cancelCall := tc.context()
			resultCh := make(chan bridgeToolCallResult, 1)
			go func() {
				result, callErr := callBridgeApprovalTool(
					callCtx, harness.bridge, "chat-session-a", "guarded_controller_action",
					bridgeInlineApprovalArgs(args, challengeID, "Update CodeMCP"),
				)
				resultCh <- bridgeToolCallResult{result: result, err: callErr}
			}()
			request := waitForBridgeApproval(t, harness.runtime.Approvals)
			if tc.name == "cancel" {
				cancelCall()
			} else {
				defer cancelCall()
			}
			resolved := <-resultCh
			if resolved.err != nil || resolved.result == nil || !resolved.result.IsError {
				t.Fatalf("interrupted inline call=%#v err=%v", resolved.result, resolved.err)
			}
			if harness.executions.Load() != 0 {
				t.Fatalf("interrupted inline call dispatched handler: %d", harness.executions.Load())
			}
			pending, ok := harness.runtime.Approvals.Get(request.ID)
			if !ok || pending.Status != approval.StatusPending {
				t.Fatalf("interrupted request=%#v ok=%t", pending, ok)
			}
			if _, err := harness.runtime.Approvals.Approve(request.ID, "reviewer", "approved after waiter ended"); err != nil {
				t.Fatal(err)
			}
			select {
			case <-harness.executed:
				t.Fatal("approval after interrupted waiter caused late background execution")
			case <-time.After(30 * time.Millisecond):
			}
			recovered, err := callBridgeApprovalTool(context.Background(), harness.bridge, "chat-session-a", "guarded_controller_action", args)
			if err != nil || recovered == nil || recovered.IsError {
				t.Fatalf("exact recovery=%#v err=%v", recovered, err)
			}
			if harness.executions.Load() != 1 {
				t.Fatalf("recovery executions=%d", harness.executions.Load())
			}
		})
	}
}

func TestSDKBridgeInlineApprovalClaimedExecutionCancellationRemainsOneShot(t *testing.T) {
	entered := make(chan struct{}, 1)
	harness := newBridgeApprovalHarness(t, func(ctx context.Context, _ map[string]any, _ string) (tools.Result, error) {
		select {
		case entered <- struct{}{}:
		default:
		}
		<-ctx.Done()
		return tools.Result{}, ctx.Err()
	})
	args := map[string]any{"workspace_id": harness.workspaceA, "command": "cm update"}
	first, err := callBridgeApprovalTool(context.Background(), harness.bridge, "chat-session-a", "guarded_controller_action", args)
	if err != nil {
		t.Fatal(err)
	}
	challengeID := bridgeApprovalChallengeID(t, first)
	callCtx, cancelCall := context.WithCancel(context.Background())
	resultCh := make(chan bridgeToolCallResult, 1)
	go func() {
		result, callErr := callBridgeApprovalTool(
			callCtx, harness.bridge, "chat-session-a", "guarded_controller_action",
			bridgeInlineApprovalArgs(args, challengeID, "Update CodeMCP"),
		)
		resultCh <- bridgeToolCallResult{result: result, err: callErr}
	}()
	request := waitForBridgeApproval(t, harness.runtime.Approvals)
	if _, err := harness.runtime.Approvals.Approve(request.ID, "reviewer", "reviewed"); err != nil {
		t.Fatal(err)
	}
	select {
	case <-entered:
	case <-time.After(time.Second):
		t.Fatal("approved handler did not start")
	}
	claimed, ok := harness.runtime.Approvals.Get(request.ID)
	if !ok || claimed.Status != approval.StatusConsumed {
		t.Fatalf("claimed request=%#v ok=%t", claimed, ok)
	}
	cancelCall()
	resolved := <-resultCh
	if resolved.err != nil || resolved.result == nil || !resolved.result.IsError {
		t.Fatalf("cancelled execution=%#v err=%v", resolved.result, resolved.err)
	}
	if harness.executions.Load() != 1 {
		t.Fatalf("cancelled execution count=%d", harness.executions.Load())
	}
	retry, err := callBridgeApprovalTool(context.Background(), harness.bridge, "chat-session-a", "guarded_controller_action", args)
	if err != nil {
		t.Fatal(err)
	}
	freshChallengeID := bridgeApprovalChallengeID(t, retry)
	if freshChallengeID == challengeID || harness.executions.Load() != 1 {
		t.Fatalf("claimed approval replayed: old=%q new=%q executions=%d", challengeID, freshChallengeID, harness.executions.Load())
	}
}

func TestSDKBridgeModernOpenAISessionIsolatesFanoutControllerState(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	runtime := tools.NewRuntime()
	defer runtime.CompletionHooks.Stop()
	item, err := runtime.Workspaces.Register(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	bridge, err := newSDKBridge(runtime)
	if err != nil {
		t.Fatal(err)
	}
	call := func(session, prompt string) {
		t.Helper()
		result := bridgeModernOpenAIToolCall(t, bridge, session, "fanout_turn", map[string]any{"workspace_id": item.ID, "prompt": prompt})
		if result.IsError {
			t.Fatalf("fanout result for %s = %#v", session, result)
		}
	}
	bridgeBootstrapModernOpenAIRules(t, bridge, "chat-session-a", item.ID)
	unacknowledged := bridgeModernOpenAIToolCall(t, bridge, "chat-session-b", "fanout_turn", map[string]any{"workspace_id": item.ID, "prompt": "continue", "action": "turn"})
	if !unacknowledged.IsError {
		t.Fatalf("session B inherited session A rules acknowledgement: %#v", unacknowledged)
	}
	bridgeBootstrapModernOpenAIRules(t, bridge, "chat-session-b", item.ID)
	call("chat-session-a", "/fanout aggressive")
	call("chat-session-b", "continue")

	resultA, err := runtime.Call(tools.WithTrustedControllerID(context.Background(), "openai:chat-session-a"), "fanout_turn", map[string]any{"workspace_id": item.ID, "prompt": "continue", "action": "status"})
	if err != nil || resultA.IsError {
		t.Fatalf("session A status err=%v result=%#v", err, resultA)
	}
	var fanoutA map[string]any
	fanoutAData, err := json.Marshal(resultA.StructuredContent)
	if err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(fanoutAData, &fanoutA); err != nil {
		t.Fatal(err)
	}
	if fanoutA["mode"] != "aggressive" {
		t.Fatalf("session A mode = %#v", fanoutA["mode"])
	}
	resultB, err := runtime.Call(tools.WithTrustedControllerID(context.Background(), "openai:chat-session-b"), "fanout_turn", map[string]any{"workspace_id": item.ID, "prompt": "continue", "action": "status"})
	if err != nil || resultB.IsError {
		t.Fatalf("session B status err=%v result=%#v", err, resultB)
	}
	var fanoutB map[string]any
	fanoutBData, err := json.Marshal(resultB.StructuredContent)
	if err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(fanoutBData, &fanoutB); err != nil {
		t.Fatal(err)
	}
	if fanoutB["mode"] != "auto" {
		t.Fatalf("session B mode = %#v", fanoutB["mode"])
	}
}

func TestSDKBridgeModernOpenAISessionCanSpawnManagedAgent(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	runtime := tools.NewRuntime()
	defer runtime.CompletionHooks.Stop()
	if err := runtime.Agents.RegisterBackend(bridgeManagedAgentBackend{}); err != nil {
		t.Fatal(err)
	}
	item, err := runtime.Workspaces.Register(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	bridge, err := newSDKBridge(runtime)
	if err != nil {
		t.Fatal(err)
	}
	call := func(session, name string, args map[string]any) *sdkmcp.CallToolResult {
		t.Helper()
		result := bridgeModernOpenAIToolCall(t, bridge, session, name, args)
		if result.IsError {
			t.Fatalf("%s result for %s = %#v", name, session, result)
		}
		return result
	}

	bridgeBootstrapModernOpenAIRules(t, bridge, "chat-session-a", item.ID)
	spawn := call("chat-session-a", tools.AgentSpawnToolName, map[string]any{
		"workspace_id": item.ID,
		"prompt":       "inspect one independent subsystem",
		"backend":      "bridge-agent-test",
	})
	if spawn.StructuredContent == nil {
		t.Fatalf("spawn returned no structured content: %#v", spawn)
	}
	owned := call("chat-session-a", tools.AgentListToolName, map[string]any{})
	foreign := call("chat-session-b", tools.AgentListToolName, map[string]any{})
	ownedData, err := json.Marshal(owned.StructuredContent)
	if err != nil {
		t.Fatal(err)
	}
	foreignData, err := json.Marshal(foreign.StructuredContent)
	if err != nil {
		t.Fatal(err)
	}
	var ownedAgents []managedagent.Snapshot
	if err := json.Unmarshal(ownedData, &ownedAgents); err != nil {
		t.Fatal(err)
	}
	var foreignAgents []managedagent.Snapshot
	if err := json.Unmarshal(foreignData, &foreignAgents); err != nil {
		t.Fatal(err)
	}
	if len(ownedAgents) != 1 || len(foreignAgents) != 0 {
		t.Fatalf("controller ownership leaked: owned=%#v foreign=%#v", ownedAgents, foreignAgents)
	}
}

func TestSDKBridgeConsumesInternalSessionMetaWithoutLoggingIt(t *testing.T) {
	registry := tools.NewRegistry()
	seen := make(chan string, 1)
	registry.MustRegister("session_probe", tools.Schema{Name: "session_probe", InputSchema: json.RawMessage(`{"type":"object"}`)}, func(ctx context.Context, _ map[string]any) (tools.Result, error) {
		seen <- tools.MCPSessionID(ctx)
		return tools.TextResult("ok"), nil
	})
	runtime := &tools.Runtime{Registry: registry}
	observed := make(chan tools.CallObservation, 2)
	runtime.SetCallObserver(func(value tools.CallObservation) { observed <- value })
	bridge, err := newSDKBridge(runtime)
	if err != nil {
		t.Fatal(err)
	}
	handler := bridge.toolHandler("session_probe")
	request := &sdkmcp.CallToolRequest{Params: &sdkmcp.CallToolParamsRaw{Name: "session_probe", Arguments: json.RawMessage(`{}`), Meta: sdkmcp.Meta{sessionMetaKey: "session-meta", "client": "keep"}}}
	if _, err := handler(context.Background(), request); err != nil {
		t.Fatal(err)
	}
	if got := <-seen; got != "session-meta" {
		t.Fatalf("session id = %q", got)
	}
	if _, exists := request.Params.Meta[sessionMetaKey]; exists {
		t.Fatal("internal session metadata was not consumed")
	}
	for i := 0; i < 2; i++ {
		value := <-observed
		data, err := json.Marshal(value.Raw)
		if err != nil {
			t.Fatal(err)
		}
		if strings.Contains(string(data), "session-meta") || strings.Contains(string(data), sessionMetaKey) {
			t.Fatalf("raw activity leaked session metadata: %s", data)
		}
	}
}

func TestSDKBridgeCallsSharedToolsRuntime(t *testing.T) {
	registry := tools.NewRegistry()
	registry.MustRegister("echo", tools.Schema{
		Name: "echo", Description: "Echo text.",
		InputSchema: json.RawMessage(`{"type":"object","properties":{"text":{"type":"string"}},"required":["text"]}`),
		Annotations: tools.ToolAnnotations(tools.RiskRead),
	}, func(_ context.Context, args map[string]any) (tools.Result, error) {
		text, _ := args["text"].(string)
		return tools.TextResult("echo:" + text), nil
	})
	runtime := &tools.Runtime{Registry: registry}
	bridge, err := newSDKBridge(runtime)
	if err != nil {
		t.Fatal(err)
	}

	serverTransport, clientTransport := sdkmcp.NewInMemoryTransports()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	serverDone := make(chan error, 1)
	go func() { serverDone <- bridge.Run(ctx, serverTransport) }()

	client := sdkmcp.NewClient(&sdkmcp.Implementation{Name: "bridge-test", Version: "1.0.0"}, nil)
	session, err := client.Connect(ctx, clientTransport, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer session.Close()

	result, err := session.CallTool(ctx, &sdkmcp.CallToolParams{Name: "echo", Arguments: map[string]any{"text": "hello"}})
	if err != nil {
		t.Fatal(err)
	}
	if result.IsError || len(result.Content) != 1 {
		t.Fatalf("result = %#v", result)
	}
	text, ok := result.Content[0].(*sdkmcp.TextContent)
	if !ok || text.Text != "echo:hello" {
		t.Fatalf("content = %#v", result.Content)
	}

	registry.MustRegister("later", tools.Schema{Name: "later", InputSchema: json.RawMessage(`{"type":"object"}`)}, func(context.Context, map[string]any) (tools.Result, error) {
		return tools.TextResult("later-ok"), nil
	})
	deadline := time.Now().Add(time.Second)
	for {
		result, err = session.CallTool(ctx, &sdkmcp.CallToolParams{Name: "later", Arguments: map[string]any{}})
		if err == nil {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("dynamic tool did not reach SDK server: %v", err)
		}
		time.Sleep(10 * time.Millisecond)
	}
	text, ok = result.Content[0].(*sdkmcp.TextContent)
	if !ok || text.Text != "later-ok" {
		t.Fatalf("dynamic content = %#v", result.Content)
	}

	cancel()
	select {
	case <-serverDone:
	case <-time.After(time.Second):
		t.Fatal("bridge server did not stop")
	}
}

func TestSDKBridgeAdvertisesCanonicalCodeMCPVersionAndInstructions(t *testing.T) {
	previous := codemcpversion.Version
	defer func() { codemcpversion.Version = previous }()
	codemcpversion.Version = "8.9.10"

	bridge, err := newSDKBridge(&tools.Runtime{Registry: tools.NewRegistry()})
	if err != nil {
		t.Fatal(err)
	}
	serverTransport, clientTransport := sdkmcp.NewInMemoryTransports()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	serverDone := make(chan error, 1)
	go func() { serverDone <- bridge.Run(ctx, serverTransport) }()

	client := sdkmcp.NewClient(&sdkmcp.Implementation{Name: "bridge-version-test", Version: "1.0.0"}, nil)
	session, err := client.Connect(ctx, clientTransport, nil)
	if err != nil {
		t.Fatal(err)
	}
	initialized := session.InitializeResult()
	if initialized == nil || initialized.ServerInfo == nil || initialized.ServerInfo.Name != "codemcp" || initialized.ServerInfo.Version != codemcpversion.Version {
		t.Fatalf("tunnel server info = %#v", initialized)
	}
	if initialized.Instructions != localmcp.ProjectServerInstructions(localmcp.OpenAIProfile()) {
		t.Fatalf("tunnel instructions drifted from OpenAI profile")
	}
	if err := session.Close(); err != nil {
		t.Fatal(err)
	}
	cancel()
	select {
	case <-serverDone:
	case <-time.After(time.Second):
		t.Fatal("bridge server did not stop")
	}
}

func TestSDKBridgeUsesOpenAIProfileToolProjection(t *testing.T) {
	registry := tools.NewRegistry()
	registry.MustRegister("profile_probe", tools.Schema{
		Name:        "profile_probe",
		Title:       "Profile Probe",
		Description: "Verify tunnel projection.",
		InputSchema: json.RawMessage(`{"type":"object","additionalProperties":false}`),
		Annotations: tools.ToolAnnotations(tools.RiskRead),
	}, func(context.Context, map[string]any) (tools.Result, error) {
		return tools.TextResult("ok"), nil
	})
	bridge, err := newSDKBridge(&tools.Runtime{Registry: registry})
	if err != nil {
		t.Fatal(err)
	}
	serverTransport, clientTransport := sdkmcp.NewInMemoryTransports()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	serverDone := make(chan error, 1)
	go func() { serverDone <- bridge.Run(ctx, serverTransport) }()
	client := sdkmcp.NewClient(&sdkmcp.Implementation{Name: "bridge-profile-test", Version: "1.0.0"}, nil)
	session, err := client.Connect(ctx, clientTransport, nil)
	if err != nil {
		t.Fatal(err)
	}
	listed, err := session.ListTools(ctx, nil)
	if err != nil {
		t.Fatal(err)
	}
	if len(listed.Tools) != 1 {
		t.Fatalf("tools=%#v", listed.Tools)
	}
	want, err := localmcp.ProjectSDKTool(localmcp.OpenAIProfile(), localmcp.DescribeTool(tools.Schema{
		Name:        "profile_probe",
		Title:       "Profile Probe",
		Description: "Verify tunnel projection.",
		InputSchema: json.RawMessage(`{"type":"object","additionalProperties":false}`),
		Annotations: tools.ToolAnnotations(tools.RiskRead),
	}), localmcp.ToolProjectionOptions{})
	if err != nil {
		t.Fatal(err)
	}
	if listed.Tools[0].Title != want.Title || listed.Tools[0].Description != want.Description || !reflect.DeepEqual(listed.Tools[0].Meta, want.Meta) {
		t.Fatalf("tunnel projection=%#v want=%#v", listed.Tools[0], want)
	}
	_ = session.Close()
	cancel()
	<-serverDone
}

func TestSDKBridgeAcceptsIntegerArgumentsForBuiltInTools(t *testing.T) {
	root := t.TempDir()
	if err := os.WriteFile(filepath.Join(root, "sample.ts"), []byte("ValkeyRedis\n"), 0644); err != nil {
		t.Fatal(err)
	}
	workspaces := workspace.NewManager(filepath.Join(t.TempDir(), "workspaces.json"))
	item, err := workspaces.Register(root)
	if err != nil {
		t.Fatal(err)
	}
	checkpoints := checkpoint.NewStore(filepath.Join(t.TempDir(), "checkpoints"))
	registry := tools.NewRegistry()
	tools.RegisterFilesystemTools(registry, workspaces, checkpoints)
	bridge, err := newSDKBridge(&tools.Runtime{Registry: registry, Workspaces: workspaces, Checkpoints: checkpoints})
	if err != nil {
		t.Fatal(err)
	}
	arguments, err := json.Marshal(map[string]any{
		"workspace_id": item.ID,
		"path":         root,
		"pattern":      "ValkeyRedis",
		"glob":         "*.ts",
		"output_mode":  "files_with_matches",
		"head_limit":   200,
	})
	if err != nil {
		t.Fatal(err)
	}
	result, err := bridge.toolHandler("grep")(context.Background(), &sdkmcp.CallToolRequest{Params: &sdkmcp.CallToolParamsRaw{Name: "grep", Arguments: arguments}})
	if err != nil {
		t.Fatal(err)
	}
	if result.IsError {
		t.Fatalf("grep returned tool error: %#v", result)
	}
}

func TestSDKBridgeModernRequestsDoNotUseServerSessionAsApplicationIdentity(t *testing.T) {
	registry := tools.NewRegistry()
	type observed struct {
		session     string
		correlation tools.ApprovalCorrelation
	}
	seen := make(chan observed, 2)
	registry.MustRegister("session_probe", tools.Schema{Name: "session_probe", InputSchema: json.RawMessage(`{"type":"object"}`)}, func(ctx context.Context, _ map[string]any) (tools.Result, error) {
		seen <- observed{session: tools.MCPSessionID(ctx), correlation: tools.ApprovalCorrelationFromContext(ctx)}
		return tools.TextResult("ok"), nil
	})
	bridge, err := newSDKBridge(&tools.Runtime{Registry: registry})
	if err != nil {
		t.Fatal(err)
	}
	serverTransport, clientTransport := sdkmcp.NewInMemoryTransports()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	serverDone := make(chan error, 1)
	go func() { serverDone <- bridge.Run(ctx, serverTransport) }()
	client := sdkmcp.NewClient(&sdkmcp.Implementation{Name: "bridge-session-test", Version: "1.0.0"}, nil)
	session, err := client.Connect(ctx, clientTransport, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer session.Close()
	for range 2 {
		if _, err := session.CallTool(ctx, &sdkmcp.CallToolParams{Name: "session_probe", Arguments: map[string]any{}}); err != nil {
			t.Fatal(err)
		}
	}
	first, second := <-seen, <-seen
	if first.session != "" || second.session != "" {
		t.Fatalf("modern SDK requests inherited server session ids = %q, %q", first.session, second.session)
	}
	if first.correlation.CallerID == "" || first.correlation.CallerID != second.correlation.CallerID || first.correlation.RequestID == second.correlation.RequestID {
		t.Fatalf("modern approval correlations = %#v / %#v", first.correlation, second.correlation)
	}
	cancel()
	select {
	case <-serverDone:
	case <-time.After(time.Second):
		t.Fatal("bridge server did not stop")
	}
}

func TestSDKResultPreservesMRTRWireShape(t *testing.T) {
	result, err := sdkResultFromTools(tools.Result{
		ResultType:   "input_required",
		RequestState: "opaque-state",
		InputRequests: map[string]any{
			"confirm": map[string]any{
				"method": "elicitation/create",
				"params": map[string]any{"message": "Continue?", "requestedSchema": map[string]any{"type": "object"}},
			},
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	data, err := json.Marshal(result)
	if err != nil {
		t.Fatal(err)
	}
	text := string(data)
	for _, expected := range []string{`"resultType":"input_required"`, `"requestState":"opaque-state"`, `"inputRequests"`} {
		if !strings.Contains(text, expected) {
			t.Fatalf("missing %s in %s", expected, text)
		}
	}
	if !strings.Contains(text, `"content":[]`) {
		t.Fatalf("official Go MCP SDK CallToolResult must marshal its required empty content field: %s", text)
	}
}

func TestSDKToolConversionPreservesAnnotationsAndHeaderSchema(t *testing.T) {
	readOnly := true
	schema := tools.Schema{
		Name: "probe", Title: "Probe", Description: "Probe tool.",
		InputSchema: json.RawMessage(`{"type":"object","properties":{"tenant":{"type":"string","x-mcp-header":"Tenant"}}}`),
		Annotations: map[string]any{"readOnlyHint": readOnly, "openWorldHint": false},
	}
	tool, err := localmcp.ProjectSDKTool(localmcp.BaseProfile(), localmcp.DescribeTool(schema), localmcp.ToolProjectionOptions{})
	if err != nil {
		t.Fatal(err)
	}
	if tool.Name != "probe" || tool.Title != "Probe" || tool.Annotations == nil || !tool.Annotations.ReadOnlyHint {
		t.Fatalf("tool = %#v", tool)
	}
	data, err := json.Marshal(tool.InputSchema)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(data), `"x-mcp-header":"Tenant"`) {
		t.Fatalf("input schema lost x-mcp-header: %s", data)
	}
}

type bridgeFeatureParams struct {
	sdkmcp.ParamsBase
	Value string `json:"value,omitempty"`
}

type bridgeFeatureResult struct {
	sdkmcp.ResultBase
	Value string `json:"value,omitempty"`
}

func TestSDKBridgeUsesCanonicalFeatureRegistry(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	runtime := &tools.Runtime{Registry: tools.NewRegistry()}
	registry := localmcp.FeatureRegistryForRuntime(runtime)
	const method = "io.codemcp.test/tunnel-feature"
	if err := registry.Register(localmcp.FeatureRegistration{
		ID: "tunnel-feature", Family: localmcp.FeatureSkills,
		Capabilities: localmcp.FeatureCapabilities{
			Extensions: map[string]any{"io.codemcp.test/tunnel-feature": map[string]any{"version": "1"}},
		},
		Methods: []localmcp.FeatureMethod{{
			Name: method, Scope: localmcp.FeatureScopeGlobal, Custom: true,
			Handler: func(_ context.Context, request localmcp.FeatureRequest) (map[string]any, error) {
				value, _ := request.Params["value"].(string)
				return map[string]any{"value": value}, nil
			},
		}},
	}); err != nil {
		t.Fatal(err)
	}
	bridge, err := newSDKBridge(runtime)
	if err != nil {
		t.Fatal(err)
	}
	if bridge.featureRegistry != registry {
		t.Fatal("tunnel bridge created a profile-specific feature registry")
	}

	serverTransport, clientTransport := sdkmcp.NewInMemoryTransports()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	serverDone := make(chan error, 1)
	go func() { serverDone <- bridge.Run(ctx, serverTransport) }()

	client := sdkmcp.NewClient(&sdkmcp.Implementation{Name: "feature-tunnel-test", Version: "1.0.0"}, nil)
	if err := sdkmcp.AddSendingCustomMethod[*bridgeFeatureParams, *bridgeFeatureResult](client, method); err != nil {
		t.Fatal(err)
	}
	session, err := client.Connect(ctx, clientTransport, nil)
	if err != nil {
		t.Fatal(err)
	}
	initialized := session.InitializeResult()
	if initialized == nil || initialized.Capabilities == nil {
		t.Fatal("tunnel initialize capabilities unavailable")
	}
	if _, ok := initialized.Capabilities.Extensions["io.codemcp.test/tunnel-feature"]; !ok {
		t.Fatalf("tunnel feature extension missing: %#v", initialized.Capabilities.Extensions)
	}
	result, err := sdkmcp.CallCustomMethod[*bridgeFeatureParams, *bridgeFeatureResult](
		ctx, session, method, &bridgeFeatureParams{Value: "shared-registry"},
	)
	if err != nil || result.Value != "shared-registry" {
		t.Fatalf("tunnel feature result=%#v err=%v", result, err)
	}
	if err := session.Close(); err != nil {
		t.Fatal(err)
	}
	cancel()
	select {
	case err := <-serverDone:
		if err != nil && err != context.Canceled {
			t.Fatalf("bridge run: %v", err)
		}
	case <-time.After(time.Second):
		t.Fatal("bridge did not stop")
	}
}
