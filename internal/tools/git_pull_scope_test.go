package tools

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestGitPullRequiresRepositoryRoot(t *testing.T) {
	app, workspaceID, root := newGitToolTestRuntime(t)
	if err := os.Mkdir(filepath.Join(root, "nested"), 0700); err != nil {
		t.Fatal(err)
	}
	result := gitToolCall(t, app, "git_pull", map[string]any{
		"workspace_id": workspaceID,
		"path":         "nested",
		"remote":       "origin",
	})
	if !result.IsError {
		t.Fatalf("pull from a nested directory should be rejected: %#v", result)
	}
	if len(result.Content) == 0 || !strings.Contains(result.Content[0].Text, "repository root") {
		t.Fatalf("expected repository-wide mutation guard, got %#v", result)
	}
}
