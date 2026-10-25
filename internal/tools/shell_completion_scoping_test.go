package tools

import (
	"context"
	"fmt"
	"testing"
	"time"
)

func TestPrimaryAgentCompletionStatusesPreserveOtherWorkspaceShell(t *testing.T) {
	for _, status := range []string{"completed", "partial", "blocked", "cancelled"} {
		t.Run(status, func(t *testing.T) {
			server, firstWorkspaceID := newCompletionToolRuntime(t)
			secondWorkspace, err := server.Workspaces.Register(t.TempDir())
			if err != nil {
				t.Fatal(err)
			}
			ctx := WithCallSource(WithTrustedControllerID(context.Background(), fmt.Sprintf("openai:multi-workspace-%s", status)), "tunnel")
			for _, workspaceID := range []string{firstWorkspaceID, secondWorkspace.ID} {
				initial, err := server.Call(ctx, "shell_status", map[string]any{"workspace_id": workspaceID})
				if err != nil || initial.IsError {
					t.Fatalf("initial shell_status for %s=%#v err=%v", workspaceID, initial, err)
				}
			}

			completion, err := server.Call(ctx, AgentCompleteToolName, map[string]any{
				"workspace_id": firstWorkspaceID,
				"status":       status,
				"title":        "Workspace task finished",
			})
			if err != nil || completion.IsError {
				t.Fatalf("agent_complete(%s)=%#v err=%v", status, completion, err)
			}

			time.Sleep(50 * time.Millisecond)
			for _, workspaceID := range []string{firstWorkspaceID, secondWorkspace.ID} {
				after, err := server.Call(ctx, "shell_status", map[string]any{"workspace_id": workspaceID})
				if err != nil || after.IsError {
					t.Fatalf("completion(%s) closed shell for %s: %#v err=%v", status, workspaceID, after, err)
				}
			}
		})
	}
}
