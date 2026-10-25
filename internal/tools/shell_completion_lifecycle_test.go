package tools

import (
	"context"
	"os"
	"runtime"
	"strings"
	"testing"
	"time"

	shellruntime "go.mewis.me/codemcp/internal/runtime/shell"
)

func TestPrimaryAgentCompletePreservesReusableSessionShell(t *testing.T) {
	for _, tc := range []struct {
		name string
		ctx  context.Context
	}{
		{name: "mcp_session", ctx: WithMCPSessionID(context.Background(), "reusable-mcp-completion-session")},
		{name: "trusted_controller", ctx: WithTrustedControllerID(context.Background(), "openai:reusable-controller-completion")},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if runtime.GOOS != "windows" && os.Getenv("SHELL") == "" {
				t.Setenv("SHELL", "/bin/sh")
			}
			server, workspaceID := newCompletionToolRuntime(t)
			ctx := WithCallSource(tc.ctx, "tunnel")
			workspaceArgs := map[string]any{"workspace_id": workspaceID}
			initial, err := server.Call(ctx, "shell_status", workspaceArgs)
			if err != nil || initial.IsError {
				t.Fatalf("initial shell_status=%#v err=%v", initial, err)
			}
			initialShell := initial.StructuredContent.(shellruntime.Status)

			completeArgs := map[string]any{
				"workspace_id": workspaceID,
				"status":       "completed",
				"title":        "First task finished",
			}
			for i := 0; i < 2; i++ {
				complete, err := server.Call(ctx, AgentCompleteToolName, completeArgs)
				if err != nil || complete.IsError {
					t.Fatalf("agent_complete attempt %d: %#v err=%v", i, complete, err)
				}
			}

			time.Sleep(100 * time.Millisecond)
			after, err := server.Call(ctx, "shell_status", workspaceArgs)
			if err != nil || after.IsError {
				t.Fatalf("completed session cannot reuse shell: %#v err=%v", after, err)
			}
			shell := after.StructuredContent.(shellruntime.Status)
			if !shell.Active || shell.StartedAt != initialShell.StartedAt || shell.CWD != initialShell.CWD {
				t.Fatalf("completion replaced the reusable session shell: before=%#v after=%#v", initialShell, shell)
			}

			command, err := server.Call(ctx, "run_command", map[string]any{
				"workspace_id": workspaceID,
				"command":      "go version",
			})
			if err != nil || command.IsError {
				t.Fatalf("Go toolchain blocked after agent_complete: %#v err=%v", command, err)
			}
			result := command.StructuredContent.(shellruntime.ExecResult)
			if !strings.Contains(result.Stdout, "go version") {
				t.Fatalf("unexpected Go toolchain output: %#v", result)
			}
		})
	}
}
