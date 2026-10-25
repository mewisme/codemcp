package tools

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"testing"

	shellruntime "go.mewis.me/codemcp/internal/runtime/shell"
)

func TestManagedAttemptCleanupNeverFencesPrimarySessionIdentity(t *testing.T) {
	server, workspaceID := newCompletionToolRuntime(t)
	ctx := WithMCPSessionID(context.Background(), "reused-primary-shell-owner")
	initial, err := server.Call(ctx, "shell_status", map[string]any{"workspace_id": workspaceID})
	if err != nil || initial.IsError {
		t.Fatalf("create primary shell: %#v err=%v", initial, err)
	}

	digest := sha256.Sum256([]byte(RuntimeStateIdentity(ctx)))
	server.cleanupManagedAttempt(shellruntime.AgentIdentity{
		Session:    hex.EncodeToString(digest[:]),
		Generation: 1,
	})

	after, err := server.Call(ctx, "shell_status", map[string]any{"workspace_id": workspaceID})
	if err != nil || after.IsError {
		t.Fatalf("managed-attempt cleanup fenced a primary MCP session: %#v err=%v", after, err)
	}
}
