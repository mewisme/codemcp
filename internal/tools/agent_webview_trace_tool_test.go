package tools

import (
	"context"
	"encoding/json"
	"strings"
	"testing"

	"go.mewis.me/codemcp/internal/capability"
)

func TestAgentWebViewTraceRegistrationAndUnauthorizedPreflight(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	runtime := NewRuntime()
	if err := runtime.InitError(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = cleanupBootstrapRuntime(runtime) })
	schema, ok := runtime.Registry.Schema(AgentWebViewTraceToolName)
	if !ok {
		t.Fatal("managed agent WebView trace tool is not registered")
	}
	if id, ok := capability.ForMCPTool(AgentWebViewTraceToolName); !ok || id != capability.AgentWebViewTrace {
		t.Fatalf("trace tool capability is missing: %q, %t", id, ok)
	}
	if !strings.Contains(schema.Description, "same Desktop WebView2 userdata") {
		t.Fatal("trace tool must describe the shared profile and existing agent lease")
	}
	var definition struct {
		Properties map[string]json.RawMessage `json:"properties"`
		Required   []string                   `json:"required"`
	}
	if err := json.Unmarshal(schema.InputSchema, &definition); err != nil {
		t.Fatal(err)
	}
	if len(definition.Required) != 3 || len(definition.Properties) != 4 ||
		!strings.Contains(string(definition.Properties["suite"]), "connector") {
		t.Fatalf("trace tool schema is incomplete: %s", schema.InputSchema)
	}
	for _, input := range []map[string]any{
		{"workspace_id": "ws_invalid", "agent_id": "agent_0123456789abcdef", "action": "inspect"},
		{"workspace_id": "ws_invalid", "agent_id": "agent_0123456789abcdef", "action": "evaluate"},
		{"workspace_id": "ws_invalid", "agent_id": "agent_0123456789abcdef", "action": "test", "suite": "arbitrary-js"},
	} {
		result, err := runtime.Registry.Call(context.Background(), AgentWebViewTraceToolName, input)
		if err != nil || !result.IsError {
			t.Fatalf("unauthorized trace request was not rejected: %+v, %v", result, err)
		}
	}
}
