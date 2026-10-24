package shell

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"testing"
	"time"

	"go.mewis.me/codemcp/internal/configformat"
)

func TestNativeAgentCleanupWaitsForForegroundBeforeRemovingPrivateState(t *testing.T) {
	t.Setenv(configformat.EnvConfigDir, t.TempDir())
	manager, workspaceID, _ := newShellTestManager(t)
	processes := NewProcessManager(manager.workspaces, manager)
	identity := AgentIdentity{ID: "agent_aa44bb55cc66dd77", Generation: 1}
	ctx := WithAgentIdentity(context.Background(), identity)
	root, err := ensureAgentEnvironmentRoot(identity)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = CleanupAgentShellEnvironment(identity) })
	finish, err := manager.beginAgentForeground(ctx, workspaceID)
	if err != nil {
		t.Fatal(err)
	}
	cleanupCtx, cancel := context.WithTimeout(context.Background(), 25*time.Millisecond)
	defer cancel()
	if err := processes.CleanupAgentResources(cleanupCtx, identity); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("foreground activity did not block cleanup: %v", err)
	}
	if _, err := os.Stat(root); err != nil {
		t.Fatalf("private state deleted before foreground stopped: %v", err)
	}
	if _, err := manager.beginAgentForeground(ctx, workspaceID); !errors.Is(err, ErrAgentResourcesClosed) {
		t.Fatalf("closed agent was allowed new foreground work: %v", err)
	}
	finish()
	if err := processes.CleanupAgentResources(context.Background(), identity); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(root); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("private state remains after all work stopped: %v", err)
	}
}

func TestNativeForegroundTrackingAllowsIndependentAgentAttempts(t *testing.T) {
	t.Setenv(configformat.EnvConfigDir, t.TempDir())
	manager, workspaceID, _ := newShellTestManager(t)
	first := AgentIdentity{ID: "agent_1234567890abcdef", Generation: 1}
	second := AgentIdentity{ID: "agent_1234567890abcdef", Generation: 2}
	finishFirst, err := manager.beginAgentForeground(WithAgentIdentity(context.Background(), first), workspaceID)
	if err != nil {
		t.Fatal(err)
	}
	finishSecond, err := manager.beginAgentForeground(WithAgentIdentity(context.Background(), second), workspaceID)
	if err != nil {
		t.Fatal(err)
	}
	if err := manager.fenceAgentResources(first); err != nil {
		t.Fatal(err)
	}
	finishSecond()
	if err := manager.waitAgentForeground(context.Background(), second); err != nil {
		t.Fatalf("independent attempt cannot be waited on: %v", err)
	}
	finishFirst()
	if err := manager.waitAgentForeground(context.Background(), first); err != nil {
		t.Fatal(err)
	}
}

func TestNativeForegroundFenceRetainsWorkerHomeUntilLastCommandFinishes(t *testing.T) {
	t.Setenv(configformat.EnvConfigDir, t.TempDir())
	manager, workspaceID, _ := newShellTestManager(t)
	identity := AgentIdentity{ID: "agent_1234567890abcdec", Generation: 1}
	ctx := WithAgentIdentity(context.Background(), identity)
	root, err := ensureAgentEnvironmentRoot(identity)
	if err != nil {
		t.Fatal(err)
	}
	fixture := &nativeWorkerRootFixture{remove: true, releasedTo: filepath.Join(t.TempDir(), "broker-released")}
	if err := manager.claimNativeAgentRoot(identity, "workspace-test", root, fixture); err != nil {
		t.Fatal(err)
	}
	finish, err := manager.beginAgentForeground(ctx, workspaceID)
	if err != nil {
		t.Fatal(err)
	}
	if err := manager.fenceAgentResources(identity); err != nil {
		t.Fatal(err)
	}
	if err := manager.releaseAgentEnvironment(context.Background(), identity); !errors.Is(err, ErrNativeAgentLauncherUnavailable) {
		t.Fatalf("native root was released before foreground finished: %v", err)
	}
	if fixture.calls != 0 {
		t.Fatalf("native worker broker release ran while foreground was active: %d", fixture.calls)
	}
	finish()
	if err := manager.waitAgentForeground(context.Background(), identity); err != nil {
		t.Fatal(err)
	}
	if err := manager.releaseAgentEnvironment(context.Background(), identity); err != nil {
		t.Fatal(err)
	}
	if fixture.calls != 1 {
		t.Fatalf("native worker root was not released exactly once: %d", fixture.calls)
	}
}
