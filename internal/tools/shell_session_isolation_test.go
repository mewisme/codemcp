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

func TestTrustedPrimarySessionsRetainShellAndProcessOwnershipAcrossCompletion(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX shell test")
	}
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	server := NewRuntime()
	if err := server.InitError(); err != nil {
		t.Fatal(err)
	}
	if err := server.Shell.SetAgentExecutionMode(shellruntime.AgentSandboxModeHost); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if err := cleanupBootstrapRuntime(server); err != nil {
			t.Error(err)
		}
	})
	t.Cleanup(func() {
		if err := server.Processes.Shutdown(context.Background()); err != nil {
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
	time.Sleep(80 * time.Millisecond)
	retained := call(a, "shell_status", map[string]any{"workspace_id": workspace.ID})
	if got := retained.StructuredContent.(shellruntime.Status).CWD; got != otherDir {
		t.Fatalf("completion reset the primary session CWD: got %q want %q", got, otherDir)
	}
	output := call(a, "process_output", map[string]any{"workspace_id": workspace.ID, "id": process.ID})
	if !output.StructuredContent.(shellruntime.OutputResult).Running {
		t.Fatal("completion stopped the primary session process")
	}
	visible := call(a, "process_status", map[string]any{"workspace_id": workspace.ID})
	items := visible.StructuredContent.(ProcessStatusResult).Processes
	if len(items) != 1 || items[0].ID != process.ID || !items[0].Running {
		t.Fatalf("completion dropped primary process ownership: %#v", items)
	}
	hidden = call(b, "process_status", map[string]any{"workspace_id": workspace.ID})
	if len(hidden.StructuredContent.(ProcessStatusResult).Processes) != 0 {
		t.Fatal("another primary session gained access after completion")
	}
	call(a, "stop_process", map[string]any{"workspace_id": workspace.ID, "id": process.ID, "force": true})
	call(b, "shell_status", map[string]any{"workspace_id": workspace.ID})
}
