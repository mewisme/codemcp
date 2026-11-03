package app

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	sdkmcp "github.com/modelcontextprotocol/go-sdk/mcp"

	"go.mewis.me/codemcp/internal/auth"
	"go.mewis.me/codemcp/internal/config"
	"go.mewis.me/codemcp/internal/mcp"
	"go.mewis.me/codemcp/internal/testutil"
	"go.mewis.me/codemcp/internal/tools"
)

const codexStreamableProtocol = "2025-06-18"

func TestMCPHTTPClosedRuntimeRejectsPriorSession(t *testing.T) {
	a := newStandardHTTPTestApp(t, nil)
	server := httptest.NewServer(a.MCPHandler())
	defer server.Close()
	endpoint := server.URL + "/mcp"
	status, _, sessionID := standardHTTPRPCWithSession(t, endpoint, "initialize", standardInitializeJSON, "", false, "")
	if status != http.StatusOK || sessionID == "" {
		t.Fatalf("initialize status=%d sessionID=%q", status, sessionID)
	}
	a.mcpSnapshot().CloseSubscriptions()
	status, _, _ = standardHTTPRPCWithSession(t, endpoint, "tools/list", standardToolsListJSON, "", false, sessionID)
	if status != http.StatusServiceUnavailable {
		t.Fatalf("closed runtime continued to serve session: %d", status)
	}
}

func TestMCPHTTPModernSessionlessDoesNotClaimController(t *testing.T) {
	a := newStandardHTTPTestApp(t, nil)
	server := httptest.NewServer(a.MCPHandler())
	defer server.Close()
	client := sdkmcp.NewClient(&sdkmcp.Implementation{Name: "modern-controller-test", Version: "1.0"}, nil)
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	session, err := client.Connect(ctx, &sdkmcp.StreamableClientTransport{Endpoint: server.URL + "/mcp", DisableStandaloneSSE: true}, &sdkmcp.ClientSessionOptions{ProtocolVersion: mcp.SupportedProtocolVersion})
	if err != nil {
		t.Fatalf("modern Streamable HTTP connect: %v", err)
	}
	defer session.Close()
	if initialized := session.InitializeResult(); initialized == nil || initialized.ProtocolVersion != mcp.SupportedProtocolVersion {
		t.Fatalf("modern protocol negotiation failed: %#v", initialized)
	}
	if session.ID() != "" {
		t.Fatalf("modern sessionless protocol unexpectedly has a session ID: %q", session.ID())
	}
	listed, err := session.ListTools(ctx, nil)
	if err != nil || len(listed.Tools) == 0 {
		t.Fatalf("modern sessionless tools/list failed: tools=%#v error=%v", listed, err)
	}
	version, err := session.CallTool(ctx, &sdkmcp.CallToolParams{Name: "get_version", Arguments: map[string]any{}})
	if err != nil || version == nil || version.IsError {
		t.Fatalf("modern sessionless get_version failed: result=%#v error=%v", version, err)
	}
	result, err := session.CallTool(ctx, &sdkmcp.CallToolParams{Name: "agent_list", Arguments: map[string]any{}})
	if err != nil || result == nil || !result.IsError {
		t.Fatalf("sessionless protocol unexpectedly gained controller authority: result=%#v error=%v", result, err)
	}
}

func TestMCPHTTPModernAuthenticatedCredentialCanAcknowledgeRules(t *testing.T) {
	const loopToken, cloudToken = "shared-modern-credential", "shared-modern-credential"
	a := newStandardHTTPTestApp(t, func(cfg *config.Config) {
		cfg.HTTP.MCP.Auth.Enabled = true
		cfg.HTTP.MCP.Auth.TokenHash = auth.HashToken(loopToken)
		cfg.Integrations.Cloudflare.Quick.Enabled = true
		cfg.Integrations.Cloudflare.Auth.Enabled = true
		cfg.Integrations.Cloudflare.Auth.TokenHash = auth.HashToken(cloudToken)
		cfg.Shell.Execution.Mode = config.ShellExecutionHost
	})
	root, err := testutil.MkdirTemp("modern-credential-workspace-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = testutil.RemoveAll(root) })
	workspace, err := a.Tools.Workspaces.Register(root)
	if err != nil {
		t.Fatal(err)
	}
	loopback := httptest.NewServer(a.MCPHandler())
	defer loopback.Close()
	cloudflare := httptest.NewServer(a.CloudflareMCPHandler())
	defer cloudflare.Close()
	for _, test := range []struct{ name, endpoint string }{
		{name: "loopback", endpoint: loopback.URL + "/mcp?token=" + loopToken},
		{name: "cloudflare", endpoint: cloudflare.URL + "/mcp?token=" + cloudToken},
	} {
		t.Run(test.name, func(t *testing.T) {
			client := sdkmcp.NewClient(&sdkmcp.Implementation{Name: "modern-credential-client", Version: "1.0"}, nil)
			session, err := client.Connect(t.Context(), &sdkmcp.StreamableClientTransport{Endpoint: test.endpoint, DisableStandaloneSSE: true}, &sdkmcp.ClientSessionOptions{ProtocolVersion: mcp.SupportedProtocolVersion})
			if err != nil {
				t.Fatal(err)
			}
			defer session.Close()
			if session.ID() != "" {
				t.Fatalf("unexpected session ID for modern request: %q", session.ID())
			}
			preflight, err := session.CallTool(t.Context(), &sdkmcp.CallToolParams{
				Name: "fanout_turn", Arguments: map[string]any{"workspace_id": workspace.ID, "action": "status", "prompt": "inspect"},
			})
			if err != nil || preflight == nil || !preflight.IsError {
				t.Fatalf("unauthorized rules preflight accepted: result=%#v error=%v", preflight, err)
			}
			ctx := codexStreamableJSON(t, callCodexStreamableTool(t, session, &sdkmcp.CallToolParams{
				Name: "project_context", Arguments: map[string]any{"workspace_id": workspace.ID, "strict_rules": true, "include_memory": false, "include_skills": false},
			}))
			if ctx["workspace_id"] != workspace.ID {
				t.Fatalf("modern context failed: %#v", ctx)
			}
			loaded := codexStreamableJSON(t, callCodexStreamableTool(t, session, &sdkmcp.CallToolParams{
				Name: "load_rules", Arguments: map[string]any{"workspace_id": workspace.ID},
			}))
			if loaded["complete"] != true {
				t.Fatalf("modern rules incomplete: %#v", loaded)
			}
			ack := codexStreamableJSON(t, callCodexStreamableTool(t, session, &sdkmcp.CallToolParams{
				Name: "ack_rules", Arguments: map[string]any{"workspace_id": workspace.ID, "revision": loaded["revision"]},
			}))
			if ack["acknowledged"] != true {
				t.Fatalf("modern rules not acknowledged: %#v", ack)
			}
			result := codexStreamableJSON(t, callCodexStreamableTool(t, session, &sdkmcp.CallToolParams{
				Name: "fanout_turn", Arguments: map[string]any{"workspace_id": workspace.ID, "action": "status", "prompt": "inspect"},
			}))
			if _, ok := result["mode"].(string); !ok {
				t.Fatalf("modern tool lacked controller authority: %#v", result)
			}
			command := codexStreamableJSON(t, callCodexStreamableTool(t, session, &sdkmcp.CallToolParams{
				Name: "run_command", Arguments: map[string]any{"workspace_id": workspace.ID, "command": "pwd"},
			}))
			if command["exit_code"] != float64(0) {
				t.Fatalf("modern shell rejected an acknowledged controller: %#v", command)
			}
		})
	}
}

func connectCodexStreamableSession(t *testing.T, endpoint string) *sdkmcp.ClientSession {
	t.Helper()
	client := sdkmcp.NewClient(&sdkmcp.Implementation{Name: "codex-trusted-controller-test", Version: "1.0.0"}, nil)
	session, err := client.Connect(t.Context(), &sdkmcp.StreamableClientTransport{Endpoint: endpoint, DisableStandaloneSSE: true}, &sdkmcp.ClientSessionOptions{ProtocolVersion: codexStreamableProtocol})
	if err != nil {
		t.Fatalf("Codex Streamable HTTP connect: %v", err)
	}
	t.Cleanup(func() { _ = session.Close() })
	if initialized := session.InitializeResult(); initialized == nil || initialized.ProtocolVersion != codexStreamableProtocol {
		t.Fatalf("negotiated protocol = %#v; want %s", initialized, codexStreamableProtocol)
	}
	if session.ID() == "" {
		t.Fatal("Codex Streamable HTTP session ID is empty")
	}
	return session
}

func callCodexStreamableTool(t *testing.T, session *sdkmcp.ClientSession, params *sdkmcp.CallToolParams) *sdkmcp.CallToolResult {
	t.Helper()
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	result, err := session.CallTool(ctx, params)
	if err != nil {
		t.Fatalf("%s tools/call failed: %v", params.Name, err)
	}
	if result == nil || result.IsError || len(result.Content) == 0 {
		if result != nil && result.IsError && len(result.Content) > 0 {
			if message, ok := result.Content[0].(*sdkmcp.TextContent); ok {
				t.Fatalf("%s tools/call returned error: %s", params.Name, message.Text)
			}
		}
		t.Fatalf("%s tools/call result = %#v", params.Name, result)
	}
	return result
}

func codexStreamableJSON(t *testing.T, result *sdkmcp.CallToolResult) map[string]any {
	t.Helper()
	content, ok := result.Content[0].(*sdkmcp.TextContent)
	if !ok {
		t.Fatalf("unexpected tools/call content: %#v", result.Content)
	}
	var payload map[string]any
	if err := json.Unmarshal([]byte(content.Text), &payload); err != nil {
		t.Fatalf("invalid tools/call JSON: %v (%s)", err, content.Text)
	}
	return payload
}

func TestMCPHTTPTrustedCodexReadOnlyControllerTools(t *testing.T) {
	a := newStandardHTTPTestApp(t, nil)
	workspaceRoot, err := testutil.MkdirTemp("codex-controller-workspace-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = testutil.RemoveAll(workspaceRoot) })
	workspace, err := a.Tools.Workspaces.Register(workspaceRoot)
	if err != nil {
		t.Fatal(err)
	}
	server := httptest.NewServer(a.MCPHandler())
	defer server.Close()
	session := connectCodexStreamableSession(t, server.URL+"/mcp")

	t.Run("fanout status requires negotiated rules acknowledgement", func(t *testing.T) {
		ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
		defer cancel()
		result, err := session.CallTool(ctx, &sdkmcp.CallToolParams{
			Name: "fanout_turn", Arguments: map[string]any{"workspace_id": workspace.ID, "prompt": "inspect current fanout mode", "action": "status"},
		})
		if err != nil || result == nil || !result.IsError || len(result.Content) == 0 {
			t.Fatalf("fanout status without rules receipt: result=%#v error=%v", result, err)
		}
		content, ok := result.Content[0].(*sdkmcp.TextContent)
		if !ok || !strings.Contains(content.Text, "rules acknowledgement required") {
			t.Fatalf("unexpected fanout rules error: %#v", result.Content)
		}
	})
	t.Run("project context without plan execution remains read only", func(t *testing.T) {
		value := codexStreamableJSON(t, callCodexStreamableTool(t, session, &sdkmcp.CallToolParams{
			Name: "project_context", Arguments: map[string]any{"workspace_id": workspace.ID, "plan_execution": false, "include_memory": false, "include_skills": false},
		}))
		if value["workspace_id"] != workspace.ID || value["instruction_context"] == nil {
			t.Fatalf("read-only project_context result: %#v", value)
		}
	})
	loaded := codexStreamableJSON(t, callCodexStreamableTool(t, session, &sdkmcp.CallToolParams{
		Name: "load_rules", Arguments: map[string]any{"workspace_id": workspace.ID},
	}))
	revision, ok := loaded["revision"].(string)
	if !ok || revision == "" || loaded["complete"] != true {
		t.Fatalf("incomplete negotiated rules load: %#v", loaded)
	}
	acknowledged := codexStreamableJSON(t, callCodexStreamableTool(t, session, &sdkmcp.CallToolParams{
		Name: "ack_rules", Arguments: map[string]any{"workspace_id": workspace.ID, "revision": revision},
	}))
	if acknowledged["acknowledged"] != true {
		t.Fatalf("rules acknowledgement failed: %#v", acknowledged)
	}
	t.Run("fanout status requires the transport controller", func(t *testing.T) {
		value := codexStreamableJSON(t, callCodexStreamableTool(t, session, &sdkmcp.CallToolParams{
			Name: "fanout_turn", Arguments: map[string]any{"workspace_id": workspace.ID, "prompt": "inspect current fanout mode", "action": "status"},
		}))
		if _, ok := value["mode"].(string); !ok {
			t.Fatalf("fanout status missing mode: %#v", value)
		}
	})
	t.Run("agent list requires the transport controller", func(t *testing.T) {
		callCodexStreamableTool(t, session, &sdkmcp.CallToolParams{Name: "agent_list", Arguments: map[string]any{}})
	})
}

func TestMCPHTTPTrustedCodexSessionsHaveIndependentRuntimeIdentities(t *testing.T) {
	a := newStandardHTTPTestApp(t, nil)
	a.Tools.Registry.MustRegister("trusted_http_identity_probe", tools.Schema{
		Name:        "trusted_http_identity_probe",
		InputSchema: json.RawMessage(`{"type":"object","properties":{"controller_id":{"type":"string"},"session_id":{"type":"string"}},"additionalProperties":false}`),
		Annotations: tools.ToolAnnotations(tools.RiskRead),
	}, func(ctx context.Context, _ map[string]any) (tools.Result, error) {
		return tools.JSONResult(map[string]any{
			"runtime_identity": tools.RuntimeStateIdentity(ctx),
			"controller_id":    tools.TrustedControllerID(ctx),
			"session_id":       tools.MCPSessionID(ctx),
		}), nil
	})
	server := httptest.NewServer(a.MCPHandler())
	defer server.Close()
	first := connectCodexStreamableSession(t, server.URL+"/mcp")
	second := connectCodexStreamableSession(t, server.URL+"/mcp")
	if first.ID() == second.ID() {
		t.Fatalf("independent clients share MCP session ID %q", first.ID())
	}

	probe := func(session *sdkmcp.ClientSession, spoof string) string {
		t.Helper()
		params := &sdkmcp.CallToolParams{Name: "trusted_http_identity_probe", Arguments: map[string]any{
			"controller_id": spoof, "session_id": spoof,
		}, Meta: sdkmcp.Meta{"controller_id": spoof, "session_id": spoof, "go.mewis.me/codemcp/mcp-session-id": spoof}}
		value := codexStreamableJSON(t, callCodexStreamableTool(t, session, params))
		want := "mcp:" + session.ID()
		if value["runtime_identity"] != want || value["controller_id"] != want || value["session_id"] != session.ID() {
			t.Fatalf("session=%q spoof=%q identity probe=%#v; want %q", session.ID(), spoof, value, want)
		}
		return value["runtime_identity"].(string)
	}

	firstIdentity := probe(first, "caller-controlled-identity")
	secondIdentity := probe(second, first.ID())
	if firstIdentity == secondIdentity {
		t.Fatalf("independent clients share runtime identity %q", firstIdentity)
	}
	if repeated := probe(first, second.ID()); repeated != firstIdentity {
		t.Fatalf("first client's identity changed across requests: %q -> %q", firstIdentity, repeated)
	}
	if repeated := probe(second, "mcp:"+first.ID()); repeated != secondIdentity {
		t.Fatalf("second client's identity changed across requests: %q -> %q", secondIdentity, repeated)
	}
}

func TestMCPHTTPTrustedCodexCloudflareRequiresToken(t *testing.T) {
	a := newStandardHTTPTestApp(t, func(cfg *config.Config) {
		cfg.Integrations.Cloudflare.Quick.Enabled = true
		cfg.Integrations.Cloudflare.Auth.Enabled = true
		cfg.Integrations.Cloudflare.Auth.TokenHash = auth.HashToken("trusted-codex-cloudflare-token")
	})
	cloudflare := httptest.NewServer(a.CloudflareMCPHandler())
	defer cloudflare.Close()
	for _, test := range []struct{ name, bearer string }{
		{name: "missing token"},
		{name: "invalid token", bearer: "caller-provided-invalid-token"},
	} {
		t.Run(test.name, func(t *testing.T) {
			status, _ := standardHTTPRPC(t, cloudflare.URL+"/mcp", "initialize", standardInitializeJSON, test.bearer, false)
			if status != http.StatusUnauthorized {
				t.Fatalf("Cloudflare initialize status=%d, want 401", status)
			}
		})
	}
}

func TestMCPHTTPTrustedCodexTransportSessionsCannotCrossIngress(t *testing.T) {
	const token = "cloudflare-isolated-session-test"
	a := newStandardHTTPTestApp(t, func(cfg *config.Config) {
		cfg.Integrations.Cloudflare.Quick.Enabled = true
		cfg.Integrations.Cloudflare.Auth.Enabled = true
		cfg.Integrations.Cloudflare.Auth.TokenHash = auth.HashToken(token)
	})
	loopback := httptest.NewServer(a.MCPHandler())
	defer loopback.Close()
	cloudflare := httptest.NewServer(a.CloudflareMCPHandler())
	defer cloudflare.Close()
	loopURL, cfURL := loopback.URL+"/mcp", cloudflare.URL+"/mcp"
	status, _, loopID := standardHTTPRPCWithSession(t, loopURL, "initialize", standardInitializeJSON, "", false, "")
	if status != http.StatusOK || loopID == "" {
		t.Fatalf("loopback initialization status=%d session=%q", status, loopID)
	}
	status, _, cfID := standardHTTPRPCWithSession(t, cfURL, "initialize", standardInitializeJSON, token, false, "")
	if status != http.StatusOK || cfID == "" || cfID == loopID {
		t.Fatalf("Cloudflare initialization status=%d session=%q loopback=%q", status, cfID, loopID)
	}
	status, _, _ = standardHTTPRPCWithSession(t, cfURL, "tools/list", standardToolsListJSON, "", false, cfID)
	if status != http.StatusUnauthorized {
		t.Fatalf("Cloudflare session without authorization returned status %d", status)
	}
	for _, tc := range []struct{ endpoint, bearer, foreignID string }{
		{cfURL, token, loopID}, {loopURL, "", cfID},
	} {
		status, _, _ := standardHTTPRPCWithSession(t, tc.endpoint, "tools/list", standardToolsListJSON, tc.bearer, false, tc.foreignID)
		if status == http.StatusOK {
			t.Fatalf("foreign session %q was accepted on %s", tc.foreignID, tc.endpoint)
		}
	}
	for _, tc := range []struct{ endpoint, bearer, sessionID string }{
		{loopURL, "", loopID}, {cfURL, token, cfID},
	} {
		status, tools, _ := standardHTTPRPCWithSession(t, tc.endpoint, "tools/list", standardToolsListJSON, tc.bearer, false, tc.sessionID)
		if status != http.StatusOK || tools["tools"] == nil {
			t.Fatalf("native session unavailable status=%d tools=%#v", status, tools)
		}
	}
}
