package tools

import (
	"context"
	"os"
	"path/filepath"
	"runtime"
	"testing"
	"time"

	shellruntime "go.mewis.me/codemcp/internal/runtime/shell"
)

func TestTrustedAgentSessionsKeepShellAndProcessOwnershipUntilCompletion(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX shell test")
	}
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	server := NewRuntime()
	if err := server.InitError(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if err := cleanupBootstrapRuntime(server); err != nil {
			t.Error(err)
		}
	})
	workspace, err := server.Workspaces.Register(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	otherDir := filepath.Join(workspace.Path, "private")
	if err := os.Mkdir(otherDir, 0700); err != nil {
		t.Fatal(err)
	}
	a := WithTrustedControllerID(context.Background(), "openai:primary-agent-a")
	b := WithTrustedControllerID(context.Background(), "openai:primary-agent-b")
	call := func(ctx context.Context, name string, args map[string]any) Result {
		t.Helper()
		value, err := server.Call(ctx, name, args)
		if err != nil || value.IsError {
			t.Fatalf("%s failed: %#v %v", name, value, err)
		}
		return value
	}
	call(a, "run_command", map[string]any{"workspace_id": workspace.ID, "command": "cd private"})
	for _, testcase := range []struct {
		ctx context.Context
		cwd string
	}{
		{a, otherDir}, {b, workspace.Path},
	} {
		value := call(testcase.ctx, "shell_status", map[string]any{"workspace_id": workspace.ID})
		if got := value.StructuredContent.(shellruntime.Status).CWD; got != testcase.cwd {
			t.Fatalf("agent session CWD=%q want %q", got, testcase.cwd)
		}
		workspaceStatus := call(testcase.ctx, "workspace_status", map[string]any{"workspace_id": workspace.ID})
		if got := workspaceStatus.StructuredContent.(WorkspaceStatusResult).ShellCWD; got != testcase.cwd {
			t.Fatalf("agent workspace_status CWD=%q want %q", got, testcase.cwd)
		}
	}
	started := call(a, "start_process", map[string]any{"workspace_id": workspace.ID, "command": "sleep 30"})
	process := started.StructuredContent.(shellruntime.StartResult)
	hidden := call(b, "process_status", map[string]any{"workspace_id": workspace.ID})
	if len(hidden.StructuredContent.(ProcessStatusResult).Processes) != 0 {
		t.Fatal("agent B can inspect agent A process")
	}
	completionCtx := WithCallSource(a, "tunnel")
	call(completionCtx, AgentCompleteToolName, map[string]any{
		"workspace_id": workspace.ID, "status": "completed", "title": "Primary agent completed",
	})
	deadline := time.Now().Add(5 * time.Second)
	for {
		result, err := server.Call(a, "shell_status", map[string]any{"workspace_id": workspace.ID})
		if err != nil || result.IsError {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("completed session retained its shell")
		}
		time.Sleep(10 * time.Millisecond)
	}
	result, err := server.Call(a, "process_output", map[string]any{
		"workspace_id": workspace.ID, "id": process.ID,
	})
	if err == nil && !result.IsError {
		t.Fatal("completed primary agent retained access to its process")
	}
	for {
		items, err := server.Processes.Status(workspace.ID, process.ID)
		if err != nil {
			t.Fatal(err)
		}
		if len(items) == 0 {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("completed primary agent still owns running process: %#v", items)
		}
		time.Sleep(10 * time.Millisecond)
	}
	call(b, "shell_status", map[string]any{"workspace_id": workspace.ID})
}
