package tools

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"testing"
	"time"

	"go.mewis.me/codemcp/internal/approval"
	"go.mewis.me/codemcp/internal/capability"
	"go.mewis.me/codemcp/internal/integrations/browser"
	"go.mewis.me/codemcp/internal/integrations/chatgptweb"
)

func TestWebViewDebugAcceptsOnlyTransportPromotedCallerIdentity(t *testing.T) {
	if _, err := debugCallerSession(context.Background()); err == nil {
		t.Fatal("unidentified caller obtained an authenticated debug surface")
	}
	mcpSession := WithMCPSessionID(context.Background(), "session-one")
	owner, err := debugCallerSession(mcpSession)
	if err != nil || owner != "mcp:session-one" {
		t.Fatalf("MCP session identity not bound: owner=%q err=%v", owner, err)
	}
	controllerA := WithTrustedControllerID(context.Background(), "openai:connector-a")
	controllerB := WithTrustedControllerID(context.Background(), "openai:connector-b")
	ownerA, err := debugCallerSession(controllerA)
	if err != nil || ownerA != "controller:openai:connector-a" {
		t.Fatalf("trusted tunnel controller identity not bound: owner=%q err=%v", ownerA, err)
	}
	ownerB, err := debugCallerSession(controllerB)
	if err != nil || ownerB == ownerA {
		t.Fatalf("different transport controllers share a debug lease: owner=%q err=%v", ownerB, err)
	}
}

type debugApprovalFixture struct {
	session chatgptweb.DebugSession
	owner   string
	runs    int
	closed  bool
}

func (*debugApprovalFixture) ScreenshotLease(string) (browser.LeaseSnapshot, bool) {
	return browser.LeaseSnapshot{}, false
}

func (*debugApprovalFixture) CaptureScreenshot(context.Context, browser.ScreenshotRequest) ([]byte, error) {
	return nil, errors.New("no managed screenshot lease")
}

func (fixture *debugApprovalFixture) OpenWebViewDebug(_ context.Context, workspaceID, owner string) (chatgptweb.DebugSession, error) {
	fixture.session = chatgptweb.DebugSession{
		ID: "debug_0123456789abcdef", WorkspaceID: workspaceID, SurfaceID: "surface_0123456789abcdef",
		ExpiresAt: time.Now().Add(10 * time.Minute),
	}
	fixture.owner = owner
	return fixture.session, nil
}

func (fixture *debugApprovalFixture) CloseWebViewDebug(_ context.Context, id, workspaceID, owner string) error {
	if fixture.session.ID != id || fixture.session.WorkspaceID != workspaceID || fixture.owner != owner {
		return errors.New("debug session owner mismatch")
	}
	fixture.closed = true
	return nil
}

func (fixture *debugApprovalFixture) RunWebViewDebug(_ context.Context, id, workspaceID, owner string, command chatgptweb.DebugAction) (chatgptweb.DebugSession, chatgptweb.DebugActionResult, error) {
	if fixture.session.ID != id || fixture.session.WorkspaceID != workspaceID || fixture.owner != owner || fixture.closed {
		return chatgptweb.DebugSession{}, chatgptweb.DebugActionResult{}, errors.New("debug session owner mismatch")
	}
	fixture.runs++
	return fixture.session, chatgptweb.DebugActionResult{Kind: command.Kind, Count: 1, Executed: command.Kind == "click"}, nil
}

func TestWebViewDebugApprovalAndCallerIsolation(t *testing.T) {
	runtime, workspaceID := newApprovalRuntime(t)
	fixture := &debugApprovalFixture{}
	runtime.SetBrowserScreenshotProvider(fixture)
	RegisterWebViewDebugTools(runtime.Registry, runtime)
	ctx := approvalContext("session-webview")
	open := map[string]any{"workspace_id": workspaceID, "action": "open"}
	first, err := runtime.Call(ctx, WebViewDebugSessionToolName, open)
	if err != nil || !first.IsError {
		t.Fatalf("unapproved debug open did not request approval: %+v err=%v", first, err)
	}
	challenge, ok := first.StructuredContent.(approvalRequiredResponse)
	if !ok {
		t.Fatalf("debug open did not produce approval challenge: %+v", first.StructuredContent)
	}
	request, _, err := runtime.Approvals.CreateRequestWithTitle(challenge.ChallengeID, "session-webview", workspaceID, "Open WebView debug")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := runtime.Approvals.Approve(request.ID, "local-reviewer", "approved debug session"); err != nil {
		t.Fatal(err)
	}
	opened, err := runtime.Call(ctx, WebViewDebugSessionToolName, open)
	if err != nil || opened.IsError || fixture.owner != "mcp:session-webview" || fixture.session.WorkspaceID != workspaceID {
		t.Fatalf("approved debug session did not open: %+v err=%v", opened, err)
	}
	if consumed, found := runtime.Approvals.Get(request.ID); !found || consumed.Status != approval.StatusConsumed {
		t.Fatalf("debug approval was not consumed: %+v found=%v", consumed, found)
	}
	query := map[string]any{"workspace_id": workspaceID, "session_id": fixture.session.ID, "action": "inspect", "selector": "[role=slider]"}
	result, err := runtime.Call(ctx, WebViewDebugQueryToolName, query)
	if err != nil || result.IsError || fixture.runs != 1 {
		t.Fatalf("same-session debug DOM query failed: %+v err=%v", result, err)
	}
	foreign, err := runtime.Call(approvalContext("session-webview-other"), WebViewDebugQueryToolName, query)
	if err != nil || !foreign.IsError || fixture.runs != 1 {
		t.Fatalf("another MCP session reached debug surface: %+v err=%v", foreign, err)
	}
	mutate := map[string]any{"workspace_id": workspaceID, "session_id": fixture.session.ID, "action": "click", "selector": "button[aria-haspopup=menu]"}
	blocked, err := runtime.Call(ctx, WebViewDebugActionToolName, mutate)
	if err != nil || !blocked.IsError || fixture.runs != 1 {
		t.Fatalf("unapproved UI mutation was admitted: %+v err=%v", blocked, err)
	}
	mutationChallenge, ok := blocked.StructuredContent.(approvalRequiredResponse)
	if !ok {
		t.Fatalf("UI mutation did not create approval challenge: %+v", blocked.StructuredContent)
	}
	mutateRequest, _, err := runtime.Approvals.CreateRequestWithTitle(mutationChallenge.ChallengeID, "session-webview", workspaceID, "Debug menu click")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := runtime.Approvals.Approve(mutateRequest.ID, "local-reviewer", "approved menu control"); err != nil {
		t.Fatal(err)
	}
	clicked, err := runtime.Call(ctx, WebViewDebugActionToolName, mutate)
	if err != nil || clicked.IsError || fixture.runs != 2 {
		t.Fatalf("approved UI mutation failed: %+v err=%v", clicked, err)
	}
	closeArgs := map[string]any{"workspace_id": workspaceID, "session_id": fixture.session.ID, "action": "close"}
	closed, err := runtime.Call(ctx, WebViewDebugSessionToolName, closeArgs)
	if err != nil || closed.IsError || !fixture.closed {
		t.Fatalf("owner could not release debug surface: %+v err=%v", closed, err)
	}
}

func TestWebViewDebugApprovalWithTrustedControllerAndNoMCPSession(t *testing.T) {
	runtime, workspaceID := newApprovalRuntime(t)
	fixture := &debugApprovalFixture{}
	runtime.SetBrowserScreenshotProvider(fixture)
	RegisterWebViewDebugTools(runtime.Registry, runtime)
	ctx := WithApprovalCorrelation(
		WithCallSource(WithTrustedControllerID(context.Background(), "openai:trusted-debug-operator"), "tunnel"),
		"trusted-operator", "apr-debug-session",
	)
	if MCPSessionID(ctx) != "" {
		t.Fatal("controller-only test unexpectedly carries MCP session ID")
	}
	args := map[string]any{"workspace_id": workspaceID, "action": "open"}
	blocked, err := runtime.Call(ctx, WebViewDebugSessionToolName, args)
	if err != nil || !blocked.IsError {
		t.Fatalf("trusted controller bypassed approval: %+v err=%v", blocked, err)
	}
	challenge, ok := blocked.StructuredContent.(approvalRequiredResponse)
	if !ok {
		t.Fatalf("trusted controller did not receive approval challenge: %+v", blocked.StructuredContent)
	}
	request, _, err := runtime.Approvals.CreateRequestWithTitle(challenge.ChallengeID, "trusted-operator", workspaceID, "Open trusted controller debug")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := runtime.Approvals.Approve(request.ID, "local-reviewer", "approved"); err != nil {
		t.Fatal(err)
	}
	opened, err := runtime.Call(ctx, WebViewDebugSessionToolName, args)
	if err != nil || opened.IsError || fixture.owner != "controller:openai:trusted-debug-operator" {
		t.Fatalf("trusted controller approval failed: %+v err=%v owner=%q", opened, err, fixture.owner)
	}
	query := map[string]any{"workspace_id": workspaceID, "session_id": fixture.session.ID, "action": "inspect", "selector": "[role=slider]"}
	foreign := WithApprovalCorrelation(
		WithCallSource(WithTrustedControllerID(context.Background(), "openai:other-operator"), "tunnel"),
		"other-operator", "apr-other",
	)
	denied, err := runtime.Call(foreign, WebViewDebugQueryToolName, query)
	if err != nil || !denied.IsError || fixture.runs != 0 {
		t.Fatalf("other trusted operator accessed a foreign debug lease: %+v err=%v", denied, err)
	}
	allowed, err := runtime.Call(ctx, WebViewDebugQueryToolName, query)
	if err != nil || allowed.IsError || fixture.runs != 1 {
		t.Fatalf("owning trusted operator could not inspect debug lease: %+v err=%v", allowed, err)
	}
	if err := fixture.CloseWebViewDebug(context.Background(), fixture.session.ID, workspaceID, fixture.owner); err != nil {
		t.Fatal(err)
	}
}

func TestWebViewDebugMCPContractsAreTypedAndApprovalGated(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	runtime := NewRuntime()
	if err := runtime.InitError(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = cleanupBootstrapRuntime(runtime) })
	for _, tc := range []struct {
		name     string
		capID    capability.ID
		approval bool
	}{
		{WebViewDebugSessionToolName, capability.AgentWebViewDebugSession, true},
		{WebViewDebugQueryToolName, capability.AgentWebViewDebugQuery, false},
		{WebViewDebugActionToolName, capability.AgentWebViewDebugAction, true},
		{WebViewDebugCaptureToolName, capability.AgentWebViewDebugCapture, true},
	} {
		schema, exists := runtime.Registry.Schema(tc.name)
		if !exists {
			t.Fatalf("missing dynamic WebView MCP tool %s", tc.name)
		}
		if id, ok := capability.ForMCPTool(tc.name); !ok || id != tc.capID {
			t.Fatalf("canonical debug tool capability missing %s", tc.name)
		}
		if (schema.Approval != nil) != tc.approval {
			t.Fatalf("incorrect explicit approval metadata on %s", tc.name)
		}
		if strings.Contains(string(schema.InputSchema), "expression") || strings.Contains(string(schema.InputSchema), "script") ||
			strings.Contains(string(schema.InputSchema), "navigate") {
			t.Fatalf("unrestricted browser execution entered public MCP schema %s", tc.name)
		}
		var parsed struct {
			Properties map[string]json.RawMessage `json:"properties"`
		}
		if err := json.Unmarshal(schema.InputSchema, &parsed); err != nil {
			t.Fatalf("invalid MCP input schema %s: %v", tc.name, err)
		}
		if _, ok := parsed.Properties["workspace_id"]; !ok {
			t.Fatalf("workspace-scoped debug tool %s lacks workspace field", tc.name)
		}
	}
	query, _ := runtime.Registry.Schema(WebViewDebugQueryToolName)
	if !strings.Contains(string(query.InputSchema), "agent_id") || !strings.Contains(string(query.InputSchema), "oneOf") {
		t.Fatal("read-only attach path must require exactly one debug session or owned managed agent")
	}
	for _, id := range []string{"debug_000000000000000", "debug_0123456789abcdef0", "debug_Z123456789abcdef", "agent_0123456789abcdef"} {
		if validateWebViewDebugID(id) == nil {
			t.Fatalf("invalid or foreign debug identity was accepted: %s", id)
		}
	}
	if err := validateWebViewDebugID("debug_0123456789abcdef"); err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		name string
		args map[string]any
	}{
		{WebViewDebugSessionToolName, map[string]any{"workspace_id": "ws_missing", "action": "open"}},
		{WebViewDebugActionToolName, map[string]any{"workspace_id": "ws_missing", "session_id": "debug_0123456789abcdef", "action": "text", "text": "token"}},
	} {
		result, err := runtime.Registry.Call(context.Background(), tc.name, tc.args)
		if err == nil && !result.IsError {
			t.Fatalf("untrusted WebView debugger call was accepted: %s", tc.name)
		}
	}
}
