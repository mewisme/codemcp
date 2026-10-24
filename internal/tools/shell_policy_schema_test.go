package tools

import (
	"context"
	"encoding/json"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"go.mewis.me/codemcp/internal/configformat"
	shellruntime "go.mewis.me/codemcp/internal/runtime/shell"
	"go.mewis.me/codemcp/internal/workspace"
)

func TestShellStatusSchemasReflectEffectiveExecutionMode(t *testing.T) {
	t.Setenv(configformat.EnvConfigDir, t.TempDir())
	workspaces := workspace.NewManager(filepath.Join(t.TempDir(), "workspaces.json"))
	item, err := workspaces.Register(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	shell := shellruntime.NewManager(workspaces, filepath.Join(t.TempDir(), "shell-state"))
	registry := NewRegistry()
	RegisterShellTools(registry, workspaces, shell, shellruntime.NewProcessManager(workspaces, shell))
	server := &Runtime{Registry: registry, Workspaces: workspaces}

	for _, tool := range []string{"shell_status", "shell_reset"} {
		schema, ok := registry.Schema(tool)
		if !ok {
			t.Fatalf("%s is not registered", tool)
		}
		if err := ValidateSchemaDocument(schema.OutputSchema, true); err != nil {
			t.Fatalf("%s output schema: %v", tool, err)
		}
		var output struct {
			Properties           map[string]json.RawMessage `json:"properties"`
			Required             []string                   `json:"required"`
			AdditionalProperties bool                       `json:"additionalProperties"`
		}
		if err := json.Unmarshal(schema.OutputSchema, &output); err != nil {
			t.Fatal(err)
		}
		if output.AdditionalProperties || !slices.Contains(output.Required, "execution_mode") {
			t.Fatalf("%s must require execution_mode and reject extra properties: %#v", tool, output)
		}
		var property struct {
			Type string   `json:"type"`
			Enum []string `json:"enum"`
		}
		if err := json.Unmarshal(output.Properties["execution_mode"], &property); err != nil {
			t.Fatal(err)
		}
		if property.Type != "string" || !slices.Equal(property.Enum, []string{"sandbox", "host"}) {
			t.Fatalf("%s execution_mode schema does not match runtime modes: %#v", tool, property)
		}
	}

	for _, mode := range []shellruntime.AgentSandboxMode{shellruntime.AgentSandboxModeIsolated, shellruntime.AgentSandboxModeHost} {
		if err := shell.SetAgentExecutionMode(mode); err != nil {
			t.Fatalf("set mode %s: %v", mode, err)
		}
		for _, tool := range []string{"shell_status", "shell_reset"} {
			result, err := server.Call(context.Background(), tool, map[string]any{"workspace_id": item.ID})
			if err != nil || result.IsError {
				t.Fatalf("%s in %s mode: result=%#v err=%v", tool, mode, result, err)
			}
			status, ok := result.StructuredContent.(shellruntime.Status)
			if !ok || status.ExecutionMode != mode {
				t.Fatalf("%s in %s mode returned %#v", tool, mode, result.StructuredContent)
			}
			encoded, err := json.Marshal(result.StructuredContent)
			if err != nil {
				t.Fatal(err)
			}
			var fields map[string]json.RawMessage
			if err := json.Unmarshal(encoded, &fields); err != nil {
				t.Fatal(err)
			}
			var wireMode string
			if err := json.Unmarshal(fields["execution_mode"], &wireMode); err != nil || wireMode != string(mode) {
				t.Fatalf("%s execution_mode on wire = %q, err=%v; want %q", tool, wireMode, err, mode)
			}
			schema, _ := registry.Schema(tool)
			var output struct {
				Properties map[string]json.RawMessage `json:"properties"`
				Required   []string                   `json:"required"`
			}
			if err := json.Unmarshal(schema.OutputSchema, &output); err != nil {
				t.Fatal(err)
			}
			for _, name := range output.Required {
				if _, ok := fields[name]; !ok {
					t.Fatalf("%s missing required output field %q", tool, name)
				}
			}
			for name := range fields {
				if _, ok := output.Properties[name]; !ok {
					t.Fatalf("%s returned undeclared output field %q", tool, name)
				}
			}
		}
	}
}

func TestShellToolCatalogExplainsTrustedHostIdentityWithoutChangingApprovals(t *testing.T) {
	t.Setenv(configformat.EnvConfigDir, t.TempDir())
	server, _, _ := newShellToolTestRuntime(t)
	for _, testcase := range []struct {
		name      string
		approval  bool
		fragments []string
	}{
		{"run_command", true, []string{"sandboxed worker", "trusted operator", "host process identity", "not sandbox isolation"}},
		{"start_process", true, []string{"sandboxed worker", "trusted operator", "host process identity", "without sandbox isolation", "process namespace"}},
		{"shell_status", false, []string{"execution_mode", "sandbox by default", "trusted operator", "host process identity"}},
		{"shell_reset", false, []string{"execution_mode", "never changes sandbox/host policy", "worker identity"}},
	} {
		schema, ok := server.Registry.Schema(testcase.name)
		if !ok {
			t.Fatalf("%s is not registered", testcase.name)
		}
		if (schema.Approval != nil) != testcase.approval {
			t.Fatalf("%s approval metadata changed: %#v", testcase.name, schema.Approval)
		}
		if len(schema.Description) > 320 {
			t.Fatalf("%s description exceeds 320 bytes", testcase.name)
		}
		for _, fragment := range testcase.fragments {
			if !strings.Contains(schema.Description, fragment) {
				t.Fatalf("%s description missing %q: %s", testcase.name, fragment, schema.Description)
			}
		}
	}
}
