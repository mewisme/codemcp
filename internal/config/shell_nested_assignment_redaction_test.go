package config

import "testing"

func TestNestedShellAssignmentRedaction(t *testing.T) {
	tree := map[string]any{
		"environment": map[string]any{"set": map[string]any{"ROOT_SECRET": "global-secret"}},
		"workspaces": map[string]any{
			"ws_a": map[string]any{
				"execution":   map[string]any{"mode": "sandbox"},
				"environment": map[string]any{"set": map[string]any{"WORKSPACE_SECRET": "workspace-secret"}},
			},
		},
	}
	redactShellEnvironmentAssignments(tree)
	root := tree["environment"].(map[string]any)["set"].(map[string]any)
	if root["ROOT_SECRET"] != RedactedValue {
		t.Fatal("global shell assignment leaked")
	}
	workspace := tree["workspaces"].(map[string]any)["ws_a"].(map[string]any)
	set := workspace["environment"].(map[string]any)["set"].(map[string]any)
	if set["WORKSPACE_SECRET"] != RedactedValue {
		t.Fatal("workspace shell assignment leaked")
	}
	if workspace["execution"].(map[string]any)["mode"] != "sandbox" {
		t.Fatal("redaction corrupted nonsecret workspace policy")
	}
}
