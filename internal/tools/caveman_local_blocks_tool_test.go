package tools

import (
	"context"
	"encoding/json"
	"strings"
	"testing"

	"go.mewis.me/codemcp/internal/integrations"
	"go.mewis.me/codemcp/internal/integrations/caveman/localblocks"
)

func TestCavemanLocalSuggestOptInAndStrictInput(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	runtime, workspaceID, _ := newAdvancedRuntime(t)
	schema, ok := runtime.Registry.Schema("caveman_local_suggest")
	if !ok {
		t.Fatal("missing local suggestion tool")
	}
	var input struct {
		Required             []string                   `json:"required"`
		Properties           map[string]json.RawMessage `json:"properties"`
		AdditionalProperties bool                       `json:"additionalProperties"`
	}
	if err := json.Unmarshal(schema.InputSchema, &input); err != nil {
		t.Fatal(err)
	}
	if input.AdditionalProperties || len(input.Required) != 2 || input.Required[0] != "workspace_id" || input.Required[1] != "command" || len(input.Properties) != 2 {
		t.Fatalf("unexpected schema: %s", schema.InputSchema)
	}
	for _, active := range []bool{false, true, false} {
		cfg := integrations.Default()
		cfg.Caveman.Active = active
		if err := runtime.SyncIntegrations(cfg); err != nil {
			t.Fatal(err)
		}
		updated, ok := runtime.Registry.Schema("caveman_local_suggest")
		if !ok || string(updated.InputSchema) != string(schema.InputSchema) {
			t.Fatalf("registration changed active=%t", active)
		}
	}
	for _, command := range []string{"pwd", "git status", "cat file.go", "ls src"} {
		result, err := runtime.Call(context.Background(), "caveman_local_suggest", map[string]any{"workspace_id": workspaceID, "command": command})
		if err != nil || result.IsError {
			t.Fatalf("%q failed: %v %#v", command, err, result)
		}
		got, ok := result.StructuredContent.([]localblocks.Suggestion)
		if !ok || len(got) != 1 || got[0] != localblocks.Suggest(command)[0] {
			t.Fatalf("%q: %#v", command, result.StructuredContent)
		}
	}
	for _, command := range []string{"", "git status; echo unsafe", "cat $(whoami)", "ls -la", "cat 'quoted'", strings.Repeat("a", 1025)} {
		result, err := runtime.Call(context.Background(), "caveman_local_suggest", map[string]any{"workspace_id": workspaceID, "command": command})
		if err != nil || result.IsError {
			continue
		}
		got, ok := result.StructuredContent.([]localblocks.Suggestion)
		if !ok || len(got) != 0 {
			t.Fatalf("unsafe command suggested: %q %#v", command, got)
		}
	}
	for _, args := range []map[string]any{
		{"workspace_id": "ws_unknown", "command": "pwd"},
		{"workspace_id": workspaceID, "command": 42},
		{"workspace_id": workspaceID, "command": "pwd", "extra": "bad"},
	} {
		result, err := runtime.Call(context.Background(), "caveman_local_suggest", args)
		if err == nil && !result.IsError {
			t.Fatalf("accepted invalid input: %#v", args)
		}
	}
}
