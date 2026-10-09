package mcp

import (
	"context"
	"encoding/json"
	"strings"
	"testing"

	"go.mewis.me/codemcp/internal/tools"
)

type cliResolverHiddenProfile struct{ baseProfile }

func (cliResolverHiddenProfile) ID() ProfileID { return "without-cli" }

func (cliResolverHiddenProfile) IncludeTool(tool ToolDescriptor) bool {
	return tool.Name != tools.CLICommandResolveTool
}

func TestCLIResolverMCPProfilesOnlyExposeAllowedTool(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	registry := tools.NewRegistry()
	if err := tools.RegisterCLICommandResolver(registry); err != nil {
		t.Fatal(err)
	}
	runtime := &tools.Runtime{Registry: registry}
	for _, tc := range []struct {
		name    string
		profile Profile
		allowed bool
	}{
		{"base", BaseProfile(), true},
		{"openai", OpenAIProfile(), true},
		{"filtered", cliResolverHiddenProfile{}, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			server := NewRuntimeWithProfile(runtime, tc.profile)
			listed, err := server.Handle(context.Background(), "tools/list", nil)
			if err != nil {
				t.Fatal(err)
			}
			data, err := json.Marshal(listed)
			if err != nil {
				t.Fatal(err)
			}
			shown := strings.Contains(string(data), `"name":"cli_command_resolve"`)
			if shown != tc.allowed {
				t.Fatalf("profile %s tools/list visibility=%t expected %t: %s", tc.name, shown, tc.allowed, data)
			}
			effective := EffectiveToolSchemas(tc.profile, runtime.List())
			if len(effective) != btoi(tc.allowed) {
				t.Fatalf("profile %s effective registry size=%d expected %d", tc.name, len(effective), btoi(tc.allowed))
			}
			call, err := server.Handle(context.Background(), "tools/call", map[string]any{
				"name": tools.CLICommandResolveTool, "arguments": map[string]any{"mode": "list", "limit": 1},
			})
			if tc.allowed {
				if err != nil {
					t.Fatalf("allowed tool call failed: %v", err)
				}
				result, ok := call.(tools.Result)
				if !ok || result.IsError {
					t.Fatalf("allowed tools/call result=%#v", call)
				}
			} else if err == nil {
				t.Fatalf("filtered profile permitted resolver tools/call: %#v", call)
			}
		})
	}
}

func btoi(v bool) int {
	if v {
		return 1
	}
	return 0
}
