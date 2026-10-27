package mcp

import (
	"context"
	"encoding/json"
	"testing"

	"go.mewis.me/codemcp/internal/tools"
)

func bootstrapProfileRules(t *testing.T, server *Runtime, ctx context.Context, workspaceID string) {
	t.Helper()
	call := func(name string, args map[string]any) tools.Result {
		t.Helper()
		value, err := server.Handle(ctx, "tools/call", map[string]any{"name": name, "arguments": args})
		if err != nil {
			t.Fatalf("%s protocol error: %v", name, err)
		}
		result, ok := value.(tools.Result)
		if !ok || result.IsError {
			t.Fatalf("%s result: %#v", name, value)
		}
		return result
	}
	loaded := call("load_rules", map[string]any{"workspace_id": workspaceID})
	var snapshot struct {
		Revision string `json:"revision"`
		Complete bool   `json:"complete"`
	}
	data, err := json.Marshal(loaded.StructuredContent)
	if err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(data, &snapshot); err != nil || snapshot.Revision == "" || !snapshot.Complete {
		t.Fatalf("incomplete rules load: %s (%v)", data, err)
	}
	call("ack_rules", map[string]any{"workspace_id": workspaceID, "revision": snapshot.Revision})
}
