package shell

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"testing"
)

type scopedNativeRootFixture struct {
	nativeWorkerRootFixture
	scope    NativeWorkerRootScope
	identity AgentIdentity
}

func (f *scopedNativeRootFixture) ReleaseNativeWorkerRootScope(ctx context.Context, scope NativeWorkerRootScope) error {
	identity, ok := AgentIdentityFromContext(ctx)
	if !ok || identity != scope.Identity {
		return ErrNativeAgentLauncherUnavailable
	}
	f.scope, f.identity = scope, identity
	return f.nativeWorkerRootFixture.ReleaseNativeWorkerRoot(ctx, scope.Identity, scope.Root)
}

func TestNativeForegroundClaimPreservesWorkspaceRootForBrokerCleanup(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	manager, workspaceID, workspaceRoot := newShellTestManager(t)
	identity := AgentIdentity{ID: "agent_0123456789aabbcc", Generation: 3}
	ctx := WithAgentIdentity(t.Context(), identity)
	cleanupRejectedNativeAgentFixture(t, ctx)
	fixture := &scopedNativeRootFixture{nativeWorkerRootFixture: nativeWorkerRootFixture{remove: true, releasedTo: filepath.Join(t.TempDir(), "released")}}
	if err := manager.SetNativeAgentLauncher(fixture); err != nil {
		t.Fatal(err)
	}
	if _, err := manager.Exec(ctx, workspaceID, "echo scoped"); !errors.Is(err, ErrNativeAgentLauncherUnavailable) {
		t.Fatalf("fixture did not reject launch: %v", err)
	}
	manager.mu.Lock()
	claim := manager.nativeRoots[identity.key()]
	manager.mu.Unlock()
	if claim == nil || claim.scope.WorkspaceRoot != workspaceRoot || claim.scope.WorkspaceID != workspaceID || claim.scope.Identity != identity {
		t.Fatalf("foreground execution discarded full workspace scope: %+v", claim)
	}
	expected := claim.scope
	if err := manager.CleanupAgentResources(identity); err != nil {
		t.Fatal(err)
	}
	if fixture.scope != expected || fixture.identity != identity {
		t.Fatalf("broker cleanup did not retain trusted scope: %+v", fixture.scope)
	}
	if _, err := os.Lstat(expected.Root); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("broker fixture root retained: %v", err)
	}
}

func TestNativeCleanupUsesStoredScopeAndRejectsForeignOrCanceledContext(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	manager, workspaceID, workspaceRoot := newShellTestManager(t)
	identity := AgentIdentity{ID: "agent_112233445566aacc", Generation: 1}
	ctx := WithAgentIdentity(t.Context(), identity)
	cleanupRejectedNativeAgentFixture(t, ctx)
	root, err := ensureAgentEnvironmentRoot(identity)
	if err != nil {
		t.Fatal(err)
	}
	fixture := &scopedNativeRootFixture{nativeWorkerRootFixture: nativeWorkerRootFixture{remove: true, releasedTo: filepath.Join(t.TempDir(), "released")}}
	scope := NativeWorkerRootScope{WorkspaceID: workspaceID, WorkspaceRoot: workspaceRoot, Root: root, Identity: identity}
	if err := manager.claimNativeAgentScope(scope, fixture); err != nil {
		t.Fatal(err)
	}
	drift := scope
	drift.WorkspaceRoot = t.TempDir()
	if err := manager.claimNativeAgentScope(drift, fixture); !errors.Is(err, ErrNativeAgentLauncherUnavailable) {
		t.Fatalf("workspace-root drift accepted: %v", err)
	}
	if err := manager.fenceAgentResources(identity); err != nil {
		t.Fatal(err)
	}
	foreign := WithAgentIdentity(t.Context(), AgentIdentity{ID: identity.ID, Generation: 2})
	canceled, cancel := context.WithCancel(ctx)
	cancel()
	for _, invalid := range []context.Context{nil, foreign, canceled} {
		if err := manager.releaseAgentEnvironment(invalid, identity); err == nil {
			t.Fatal("invalid cleanup context reached protected releaser")
		}
	}
	if fixture.calls != 0 {
		t.Fatal("foreign or canceled context reached broker release")
	}
	if err := manager.releaseAgentEnvironment(context.Background(), identity); err != nil {
		t.Fatal(err)
	}
	if fixture.scope != scope || fixture.identity != identity || fixture.calls != 1 {
		t.Fatal("operator cleanup lost the original managed attempt scope")
	}
}
