package app

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	sdkmcp "github.com/modelcontextprotocol/go-sdk/mcp"

	"go.mewis.me/codemcp/internal/auth"
	"go.mewis.me/codemcp/internal/config"
	"go.mewis.me/codemcp/internal/configformat"
	"go.mewis.me/codemcp/internal/mcp"
	"go.mewis.me/codemcp/internal/testutil"
)

func newStandardHTTPTestApp(t *testing.T, configure func(*config.Config)) *App {
	t.Helper()
	root, err := testutil.MkdirTemp("app-mcp-http-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = testutil.RemoveAll(root) })
	t.Setenv(configformat.EnvConfigDir, root)
	cfg := config.Default()
	cfg.HTTP.MCP.Enabled = true
	cfg.HTTP.MCP.Auth.Enabled = false
	cfg.HTTP.Security.AllowUnauthenticatedLoopback = true
	if configure != nil {
		configure(&cfg)
	}
	a, err := New(cfg)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = a.Stop() })
	return a
}

func standardHTTPRPC(t *testing.T, endpoint, method, payload, bearer string, modern bool) (int, map[string]any) {
	status, result, _ := standardHTTPRPCWithSession(t, endpoint, method, payload, bearer, modern, "")
	return status, result
}

func standardHTTPRPCWithSession(t *testing.T, endpoint, method, payload, bearer string, modern bool, sessionID string) (int, map[string]any, string) {
	t.Helper()
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, strings.NewReader(payload))
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Accept", "application/json, text/event-stream")
	if sessionID != "" {
		req.Header.Set("Mcp-Session-Id", sessionID)
	}
	if modern {
		req.Header.Set(mcp.ProtocolVersionHeader, mcp.SupportedProtocolVersion)
		req.Header.Set(mcp.MethodHeader, method)
	}
	if bearer != "" {
		req.Header.Set("Authorization", "Bearer "+bearer)
	}
	response, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer response.Body.Close()
	issuedSessionID := response.Header.Get("Mcp-Session-Id")
	data, err := io.ReadAll(io.LimitReader(response.Body, 1<<20))
	if err != nil {
		t.Fatal(err)
	}
	if response.StatusCode != http.StatusOK {
		return response.StatusCode, nil, issuedSessionID
	}
	if strings.HasPrefix(response.Header.Get("Content-Type"), "text/event-stream") {
		var message []byte
		for _, line := range strings.Split(string(data), "\n") {
			if strings.HasPrefix(line, "data:") {
				message = []byte(strings.TrimSpace(strings.TrimPrefix(line, "data:")))
			}
		}
		data = message
	}
	var rpc struct {
		Result map[string]any `json:"result"`
		Error  *struct {
			Code    int    `json:"code"`
			Message string `json:"message"`
		} `json:"error"`
	}
	if err := json.Unmarshal(data, &rpc); err != nil {
		t.Fatalf("%s response is not JSON-RPC: %v (%s)", method, err, data)
	}
	if rpc.Error != nil {
		t.Fatalf("%s returned JSON-RPC error %d: %s", method, rpc.Error.Code, rpc.Error.Message)
	}
	if rpc.Result == nil {
		t.Fatalf("%s returned no JSON-RPC result: %s", method, data)
	}
	return response.StatusCode, rpc.Result, issuedSessionID
}

const standardInitializeJSON = `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"codex-interop-regression","version":"1.0.0"}}}`
const standardToolsListJSON = `{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}`
const modernDiscoverJSON = `{"jsonrpc":"2.0","id":3,"method":"server/discover","params":{"_meta":{"io.modelcontextprotocol/protocolVersion":"2026-07-28","io.modelcontextprotocol/clientCapabilities":{},"io.modelcontextprotocol/clientInfo":{"name":"modern-regression","version":"1.0.0"}}}}`
const modernToolsListJSON = `{"jsonrpc":"2.0","id":4,"method":"tools/list","params":{"_meta":{"io.modelcontextprotocol/protocolVersion":"2026-07-28","io.modelcontextprotocol/clientCapabilities":{}}}}`

func TestMCPHTTPStandardStreamableCodexInterop(t *testing.T) {
	a := newStandardHTTPTestApp(t, nil)
	server := httptest.NewServer(a.MCPHandler())
	defer server.Close()

	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	client := sdkmcp.NewClient(&sdkmcp.Implementation{Name: "codex-interop-regression", Version: "1.0.0"}, nil)
	session, err := client.Connect(ctx, &sdkmcp.StreamableClientTransport{Endpoint: server.URL + "/mcp", DisableStandaloneSSE: true}, nil)
	if err != nil {
		t.Fatalf("official SDK Streamable HTTP initialize: %v", err)
	}
	defer session.Close()
	listed, err := session.ListTools(ctx, nil)
	if err != nil {
		t.Fatalf("official SDK tools/list: %v", err)
	}
	foundVersion, foundProjectContext := false, false
	for _, tool := range listed.Tools {
		if tool.Name == "get_version" {
			foundVersion = true
		}
		if tool.Name == "project_context" {
			foundProjectContext = true
		}
	}
	if !foundVersion || !foundProjectContext {
		t.Fatalf("official SDK discovered %d tools without get_version/project_context (version=%t context=%t)", len(listed.Tools), foundVersion, foundProjectContext)
	}
	result, err := session.CallTool(ctx, &sdkmcp.CallToolParams{Name: "get_version", Arguments: map[string]any{}})
	if err != nil || result == nil || result.IsError || len(result.Content) == 0 {
		t.Fatalf("official SDK get_version result=%#v err=%v", result, err)
	}
	versionText, ok := result.Content[0].(*sdkmcp.TextContent)
	if !ok {
		t.Fatalf("get_version returned content=%#v", result.Content[0])
	}
	var version map[string]any
	if err := json.Unmarshal([]byte(versionText.Text), &version); err != nil || version["version"] == nil {
		t.Fatalf("get_version payload=%q err=%v", versionText.Text, err)
	}
}

func TestMCPHTTPStandardRawInitializeAndToolsList(t *testing.T) {
	a := newStandardHTTPTestApp(t, nil)
	server := httptest.NewServer(a.MCPHandler())
	defer server.Close()
	endpoint := server.URL + "/mcp"
	status, initialized, sessionID := standardHTTPRPCWithSession(t, endpoint, "initialize", standardInitializeJSON, "", false, "")
	if status != http.StatusOK || initialized["protocolVersion"] == "" || sessionID == "" {
		t.Fatalf("initialize status=%d result=%#v sessionID=%q", status, initialized, sessionID)
	}
	status, listed, _ := standardHTTPRPCWithSession(t, endpoint, "tools/list", standardToolsListJSON, "", false, sessionID)
	tools, ok := listed["tools"].([]any)
	if status != http.StatusOK || !ok || len(tools) == 0 {
		t.Fatalf("tools/list status=%d result=%#v", status, listed)
	}
}

func TestMCPHTTPStandardInitializedNotification(t *testing.T) {
	a := newStandardHTTPTestApp(t, nil)
	server := httptest.NewServer(a.MCPHandler())
	defer server.Close()
	req, err := http.NewRequestWithContext(t.Context(), http.MethodPost, server.URL+"/mcp", strings.NewReader(`{"jsonrpc":"2.0","method":"notifications/initialized"}`))
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Accept", "application/json, text/event-stream")
	response, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusAccepted {
		data, _ := io.ReadAll(io.LimitReader(response.Body, 2048))
		t.Fatalf("initialized notification status=%d body=%s", response.StatusCode, data)
	}
}

func TestMCPHTTPMalformedExtendedHeadersDoNotFallBackToSDK(t *testing.T) {
	a := newStandardHTTPTestApp(t, nil)
	handler := a.MCPHandler()
	for _, test := range []struct {
		name, key, value string
	}{
		{name: "empty method header", key: mcp.MethodHeader},
		{name: "name without method", key: mcp.NameHeader, value: "get_version"},
		{name: "parameter without method", key: "Mcp-Param-Workspace-Id", value: "ws_fake"},
		{name: "incorrect method header", key: mcp.MethodHeader, value: "tools/call"},
	} {
		t.Run(test.name, func(t *testing.T) {
			req := httptest.NewRequest(http.MethodPost, "/mcp", strings.NewReader(standardToolsListJSON))
			req.Header.Set("Content-Type", "application/json")
			req.Header.Set(mcp.ProtocolVersionHeader, mcp.SupportedProtocolVersion)
			req.Header.Set(test.key, test.value)
			response := httptest.NewRecorder()
			handler.ServeHTTP(response, req)
			if response.Code != http.StatusBadRequest {
				t.Fatalf("malformed extended header was not rejected: %d %s", response.Code, response.Body.String())
			}
		})
	}
}

func TestMCPHTTPModernDiscoveryPreservesMirroredHeaders(t *testing.T) {
	a := newStandardHTTPTestApp(t, nil)
	server := httptest.NewServer(a.MCPHandler())
	defer server.Close()
	status, discovered := standardHTTPRPC(t, server.URL+"/mcp", "server/discover", modernDiscoverJSON, "", true)
	versions, ok := discovered["supportedVersions"].([]any)
	if status != http.StatusOK || !ok || len(versions) == 0 || versions[0] != mcp.SupportedProtocolVersion {
		t.Fatalf("modern discover status=%d result=%#v", status, discovered)
	}
	status, listed := standardHTTPRPC(t, server.URL+"/mcp", "tools/list", modernToolsListJSON, "", true)
	tools, ok := listed["tools"].([]any)
	if status != http.StatusOK || !ok || len(tools) == 0 {
		t.Fatalf("modern tools/list status=%d result=%#v", status, listed)
	}
}

func TestMCPHTTPCloudflareAuthIndependentOfLoopback(t *testing.T) {
	a := newStandardHTTPTestApp(t, func(cfg *config.Config) {
		cfg.Integrations.Cloudflare.Quick.Enabled = true
		cfg.Integrations.Cloudflare.Auth.Enabled = true
		cfg.Integrations.Cloudflare.Auth.TokenHash = auth.HashToken("cf-test-token")
	})
	loopback := httptest.NewServer(a.MCPHandler())
	defer loopback.Close()
	cloudflare := httptest.NewServer(a.CloudflareMCPHandler())
	defer cloudflare.Close()
	for _, test := range []struct {
		name, endpoint, method, payload, bearer string
		modern                                  bool
		wantStatus                              int
	}{
		{name: "loopback-standard-no-token", endpoint: loopback.URL + "/mcp", method: "initialize", payload: standardInitializeJSON, wantStatus: http.StatusOK},
		{name: "loopback-modern-no-token", endpoint: loopback.URL + "/mcp", method: "server/discover", payload: modernDiscoverJSON, modern: true, wantStatus: http.StatusOK},
		{name: "cloudflare-standard-no-token", endpoint: cloudflare.URL + "/mcp", method: "initialize", payload: standardInitializeJSON, wantStatus: http.StatusUnauthorized},
		{name: "cloudflare-modern-no-token", endpoint: cloudflare.URL + "/mcp", method: "server/discover", payload: modernDiscoverJSON, modern: true, wantStatus: http.StatusUnauthorized},
		{name: "cloudflare-standard-bearer", endpoint: cloudflare.URL + "/mcp", method: "initialize", payload: standardInitializeJSON, bearer: "cf-test-token", wantStatus: http.StatusOK},
		{name: "cloudflare-modern-bearer", endpoint: cloudflare.URL + "/mcp", method: "server/discover", payload: modernDiscoverJSON, bearer: "cf-test-token", modern: true, wantStatus: http.StatusOK},
	} {
		t.Run(test.name, func(t *testing.T) {
			status, _ := standardHTTPRPC(t, test.endpoint, test.method, test.payload, test.bearer, test.modern)
			if status != test.wantStatus {
				t.Fatalf("status=%d want=%d", status, test.wantStatus)
			}
		})
	}
}

func TestMCPHTTPLoopbackAuthRejectsCloudflareBearer(t *testing.T) {
	a := newStandardHTTPTestApp(t, func(cfg *config.Config) {
		cfg.HTTP.MCP.Auth.Enabled = true
		cfg.HTTP.MCP.Auth.TokenHash = auth.HashToken("loopback-test-token")
		cfg.Integrations.Cloudflare.Quick.Enabled = true
		cfg.Integrations.Cloudflare.Auth.Enabled = true
		cfg.Integrations.Cloudflare.Auth.TokenHash = auth.HashToken("cf-test-token")
	})
	loopback := httptest.NewServer(a.MCPHandler())
	defer loopback.Close()
	cloudflare := httptest.NewServer(a.CloudflareMCPHandler())
	defer cloudflare.Close()
	for _, test := range []struct {
		name, endpoint, bearer string
		wantStatus             int
	}{
		{name: "no-loopback-token", endpoint: loopback.URL + "/mcp", wantStatus: http.StatusUnauthorized},
		{name: "cloudflare-token-not-loopback", endpoint: loopback.URL + "/mcp", bearer: "cf-test-token", wantStatus: http.StatusUnauthorized},
		{name: "loopback-token-authorized", endpoint: loopback.URL + "/mcp", bearer: "loopback-test-token", wantStatus: http.StatusOK},
		{name: "loopback-token-not-cloudflare", endpoint: cloudflare.URL + "/mcp", bearer: "loopback-test-token", wantStatus: http.StatusUnauthorized},
		{name: "cloudflare-token-authorized", endpoint: cloudflare.URL + "/mcp", bearer: "cf-test-token", wantStatus: http.StatusOK},
	} {
		t.Run(test.name, func(t *testing.T) {
			status, _ := standardHTTPRPC(t, test.endpoint, "initialize", standardInitializeJSON, test.bearer, false)
			if status != test.wantStatus {
				t.Fatalf("status=%d want=%d", status, test.wantStatus)
			}
		})
	}
}
