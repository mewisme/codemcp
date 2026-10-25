package tools

import (
	"context"
	"runtime"
	"testing"
	"time"

	shellruntime "go.mewis.me/codemcp/internal/runtime/shell"
)

func TestPrimaryCompletionKeepsOwnedBackgroundProcessAccessible(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX process lifecycle fixture")
	}
	server, workspaceID := newCompletionToolRuntime(t)
	defer func() {
		if err := server.Processes.Shutdown(context.Background()); err != nil {
			t.Errorf("shutdown process manager: %v", err)
		}
	}()
	ctx := WithCallSource(WithMCPSessionID(context.Background(), "primary-background-process-session"), "tunnel")
	start, err := server.Call(ctx, "start_process", map[string]any{
		"workspace_id": workspaceID,
		"command":      "sleep 20",
	})
	if err != nil || start.IsError {
		t.Fatalf("start_process: %#v err=%v", start, err)
	}
	processID := start.StructuredContent.(shellruntime.StartResult).ID

	complete, err := server.Call(ctx, AgentCompleteToolName, map[string]any{
		"workspace_id": workspaceID,
		"status":       "completed",
		"title":        "Background task continues",
	})
	if err != nil || complete.IsError {
		t.Fatalf("agent_complete: %#v err=%v", complete, err)
	}
	time.Sleep(80 * time.Millisecond)

	processes, err := server.Call(ctx, "process_status", map[string]any{
		"workspace_id": workspaceID,
		"id":           processID,
	})
	if err != nil || processes.IsError {
		t.Fatalf("primary session cannot inspect background process after completion: %#v err=%v", processes, err)
	}
	items := processes.StructuredContent.(ProcessStatusResult).Processes
	if len(items) != 1 || !items[0].Running {
		t.Fatalf("agent_complete terminated a live ordinary-session process: %#v", items)
	}

	stop, err := server.Call(ctx, "stop_process", map[string]any{
		"workspace_id": workspaceID,
		"id":           processID,
		"force":        true,
	})
	if err != nil || stop.IsError {
		t.Fatalf("stop_process after completion: %#v err=%v", stop, err)
	}
}
