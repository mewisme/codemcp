package tools

import (
	"context"
	"os"
	"path/filepath"
	"runtime"
	"testing"

	"go.mewis.me/codemcp/internal/configformat"
	shellruntime "go.mewis.me/codemcp/internal/runtime/shell"
)

func TestShellToolsEnforceAgentProcessAndCWDNamespace(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX shell fixture")
	}
	t.Setenv(configformat.EnvConfigDir, t.TempDir())
	server, workspaceID, root := newShellToolTestRuntime(t)
	a := shellruntime.WithAgentIdentity(context.Background(), shellruntime.AgentIdentity{ID: "agent_aaaaaaaaaaaaaaaa", Generation: 1})
	b := shellruntime.WithAgentIdentity(context.Background(), shellruntime.AgentIdentity{ID: "agent_bbbbbbbbbbbbbbbb", Generation: 1})
	child := filepath.Join(root, "owned")
	if err := os.Mkdir(child, 0755); err != nil {
		t.Fatal(err)
	}
	shellArgs := map[string]any{"workspace_id": workspaceID, "command": "cd owned"}
	if result, err := server.Call(a, "run_command", shellArgs); err != nil || result.IsError {
		t.Fatalf("agent shell command: %#v %v", result, err)
	}
	for _, testcase := range []struct {
		ctx  context.Context
		want string
	}{
		{a, child}, {b, root}, {context.Background(), root},
	} {
		result, err := server.Call(testcase.ctx, "shell_status", map[string]any{"workspace_id": workspaceID})
		if err != nil || result.IsError {
			t.Fatalf("shell status: %#v %v", result, err)
		}
		if got := result.StructuredContent.(shellruntime.Status).CWD; got != testcase.want {
			t.Fatalf("shell status cwd %q want %q", got, testcase.want)
		}
	}
	start := func(ctx context.Context, command string) shellruntime.StartResult {
		t.Helper()
		result, err := server.Call(ctx, "start_process", map[string]any{"workspace_id": workspaceID, "command": command})
		if err != nil || result.IsError {
			t.Fatalf("start_process: %#v %v", result, err)
		}
		return result.StructuredContent.(shellruntime.StartResult)
	}
	first := start(a, "sleep 30")
	second := start(b, "sleep 30")
	defer func() {
		for _, testcase := range []struct {
			ctx context.Context
			id  string
		}{{a, first.ID}, {b, second.ID}} {
			_, _ = server.Call(testcase.ctx, "stop_process", map[string]any{
				"workspace_id": workspaceID, "id": testcase.id, "force": true,
			})
		}
	}()
	for _, testcase := range []struct {
		ctx   context.Context
		own   string
		other string
	}{
		{a, first.ID, second.ID},
		{b, second.ID, first.ID},
		{context.Background(), "", first.ID},
	} {
		result, err := server.Call(testcase.ctx, "process_status", map[string]any{"workspace_id": workspaceID})
		if err != nil || result.IsError {
			t.Fatalf("process_status: %#v %v", result, err)
		}
		items := result.StructuredContent.(ProcessStatusResult).Processes
		if testcase.own == "" && len(items) != 0 || testcase.own != "" && (len(items) != 1 || items[0].ID != testcase.own) {
			t.Fatalf("process namespace: %#v", items)
		}
		for _, name := range []string{"process_output", "stop_process"} {
			result, err := server.Call(testcase.ctx, name, map[string]any{"workspace_id": workspaceID, "id": testcase.other})
			if err == nil && !result.IsError {
				t.Fatalf("%s accepted another owner's process: %#v", name, result)
			}
		}
	}
}
