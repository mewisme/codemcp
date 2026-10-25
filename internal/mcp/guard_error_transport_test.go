package mcp

import (
	"context"
	"encoding/json"
	"io"
	"net/http/httptest"
	"reflect"
	"strings"
	"testing"
	"time"

	sdkmcp "github.com/modelcontextprotocol/go-sdk/mcp"

	"go.mewis.me/codemcp/internal/controlguard"
	"go.mewis.me/codemcp/internal/tools"
)

func TestNonapprovableGuardDiagnosticsAcrossHTTPAndStdio(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	const canary = "PRIVATE_GUARD_INVOCATION_CANARY_74ef"
	registry := tools.NewRegistry()
	registry.MustRegister("guard_transport_probe", tools.Schema{Name: "guard_transport_probe", InputSchema: json.RawMessage(`{"type":"object","additionalProperties":false}`)}, func(context.Context, map[string]any) (tools.Result, error) {
		return tools.Result{}, controlguard.NewReason(controlguard.CodeProtectedState, "protected_state_path_token", "control-plane state access denied from MCP shell", false, &controlguard.Invocation{Program: canary, Args: []string{canary}, Command: canary})
	})
	runtime := &tools.Runtime{Registry: registry}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	call := func(t *testing.T, session *sdkmcp.ClientSession) map[string]any {
		t.Helper()
		result, err := session.CallTool(ctx, &sdkmcp.CallToolParams{Name: "guard_transport_probe", Arguments: map[string]any{}})
		if err != nil {
			t.Fatalf("guard tool call: %v", err)
		}
		wire, err := json.Marshal(result)
		if err != nil {
			t.Fatal(err)
		}
		if strings.Contains(string(wire), canary) {
			t.Fatalf("private invocation leaked over transport: %s", wire)
		}
		if !result.IsError {
			t.Fatalf("guard denial must be a tool error: %s", wire)
		}
		var decoded map[string]any
		if err := json.Unmarshal(wire, &decoded); err != nil {
			t.Fatal(err)
		}
		structured, ok := decoded["structuredContent"].(map[string]any)
		if !ok {
			t.Fatalf("missing structuredContent: %s", wire)
		}
		diagnostic, ok := structured["error"].(map[string]any)
		if !ok {
			t.Fatalf("missing structuredContent.error: %s", wire)
		}
		if diagnostic["code"] != "protected_state_access" || diagnostic["reason_code"] != "protected_state_path_token" || diagnostic["guard"] != "workspace.shell.protected_state" || diagnostic["approvable"] != false || diagnostic["retryable"] != false {
			t.Fatalf("incorrect typed guard diagnostic: %#v", diagnostic)
		}
		recovery, ok := diagnostic["recovery"].(map[string]any)
		if !ok || recovery["action"] != "use_supported_tool" || recovery["suggestion"] == "" {
			t.Fatalf("missing actionable recovery: %#v", diagnostic)
		}
		return diagnostic
	}

	handler, err := NewSDKHTTPHandler(runtime, "", false)
	if err != nil {
		t.Fatal(err)
	}
	httpServer := httptest.NewServer(handler)
	defer httpServer.Close()
	httpClient := sdkmcp.NewClient(&sdkmcp.Implementation{Name: "guard-http-test", Version: "1.0.0"}, nil)
	httpSession, err := httpClient.Connect(ctx, &sdkmcp.StreamableClientTransport{Endpoint: httpServer.URL + "/mcp", DisableStandaloneSSE: true}, nil)
	if err != nil {
		t.Fatal(err)
	}
	httpDiagnostic := call(t, httpSession)
	if err := httpSession.Close(); err != nil {
		t.Fatal(err)
	}

	clientToServerReader, clientToServerWriter := io.Pipe()
	serverToClientReader, serverToClientWriter := io.Pipe()
	stdioServer, err := NewStdioRuntime(runtime, clientToServerReader, serverToClientWriter)
	if err != nil {
		t.Fatal(err)
	}
	stdioDone := make(chan error, 1)
	go func() { stdioDone <- stdioServer.Run(ctx) }()
	stdioClient := sdkmcp.NewClient(&sdkmcp.Implementation{Name: "guard-stdio-test", Version: "1.0.0"}, nil)
	stdioSession, err := stdioClient.Connect(ctx, &sdkmcp.IOTransport{Reader: serverToClientReader, Writer: clientToServerWriter}, nil)
	if err != nil {
		t.Fatal(err)
	}
	stdioDiagnostic := call(t, stdioSession)
	if err := stdioSession.Close(); err != nil {
		t.Fatal(err)
	}
	select {
	case err := <-stdioDone:
		if err != nil && err != context.Canceled {
			t.Fatalf("stdio server: %v", err)
		}
	case <-time.After(time.Second):
		cancel()
	}
	if !reflect.DeepEqual(httpDiagnostic, stdioDiagnostic) {
		t.Fatalf("guard diagnostic drift: http=%#v stdio=%#v", httpDiagnostic, stdioDiagnostic)
	}
}