package tools

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"

	managedagent "go.mewis.me/codemcp/internal/agent"
	"go.mewis.me/codemcp/internal/workspace"
	workspacestate "go.mewis.me/codemcp/internal/workspace/state"
)

func TestTempDirectoryManagerCreatesAndReleasesOwnedProjectLocalTemp(t *testing.T) {
	manager, workspaceID, root := newTempDirectoryManagerForTest(t)
	created, err := manager.Create(workspaceID, "agent-one", "render-preview")
	if err != nil {
		t.Fatal(err)
	}
	wantRoot := workspacestate.New(root).TempRoot()
	if filepath.Dir(created.Path) != wantRoot {
		t.Fatalf("temp path=%q want parent=%q", created.Path, wantRoot)
	}
	if created.RelativePath != filepath.Join(workspacestate.DirectoryName, "tmp", created.Name) {
		t.Fatalf("relative path=%q", created.RelativePath)
	}
	if !strings.HasPrefix(created.Name, "render-preview-") {
		t.Fatalf("temp name=%q", created.Name)
	}
	if info, statErr := os.Stat(created.Path); statErr != nil || !info.IsDir() {
		t.Fatalf("temp directory info=%#v err=%v", info, statErr)
	}
	if err := os.WriteFile(filepath.Join(created.Path, "artifact.txt"), []byte("scratch"), 0o600); err != nil {
		t.Fatal(err)
	}
	if released, err := manager.Release(workspaceID, "agent-two", created.Path); err == nil || released {
		t.Fatalf("foreign agent release released=%t err=%v", released, err)
	}
	if _, err := os.Stat(created.Path); err != nil {
		t.Fatalf("foreign release mutated temp directory: %v", err)
	}
	if released, err := manager.Release(workspaceID, "agent-one", created.RelativePath); err != nil || !released {
		t.Fatalf("owner release released=%t err=%v", released, err)
	}
	if _, err := os.Stat(created.Path); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("released temp directory remains: %v", err)
	}
}

func TestTempDirectoryManagerCleanupAgentPreservesOtherAgent(t *testing.T) {
	manager, workspaceID, _ := newTempDirectoryManagerForTest(t)
	first, err := manager.Create(workspaceID, "agent-one", "first")
	if err != nil {
		t.Fatal(err)
	}
	second, err := manager.Create(workspaceID, "agent-two", "second")
	if err != nil {
		t.Fatal(err)
	}
	if err := manager.CleanupAgent(workspaceID, "agent-one"); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(first.Path); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("completed agent temp remains: %v", err)
	}
	if _, err := os.Stat(second.Path); err != nil {
		t.Fatalf("other agent temp was removed: %v", err)
	}
	if released, err := manager.Release(workspaceID, "agent-two", second.Path); err != nil || !released {
		t.Fatalf("cleanup release released=%t err=%v", released, err)
	}
}

func TestInactiveManagedTempCleanupPreservesActiveAndOrdinarySessions(t *testing.T) {
	runtime, workspaceID, _, spawned, credential := newClaimToolRuntime(t)
	ctx := WithMCPSessionID(context.Background(), "managed-temp-child")
	identity := RuntimeStateIdentity(ctx)
	claim, err := runtime.Call(ctx, AgentClaimToolName, map[string]any{
		"agent_id": string(spawned.ID), "token": credential.Token(),
	})
	if err != nil || claim.IsError {
		t.Fatalf("managed claim: %#v %v", claim, err)
	}
	managedTemp, err := runtime.TempDirectories.Create(workspaceID, identity, "managed-work")
	if err != nil {
		t.Fatal(err)
	}
	ordinaryTemp, err := runtime.TempDirectories.Create(workspaceID, "ordinary-session", "normal-work")
	if err != nil {
		t.Fatal(err)
	}
	if err := runtime.TempDirectories.CleanupInactiveManaged(runtime.Agents); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(managedTemp.Path); err != nil {
		t.Fatalf("active managed temp removed: %v", err)
	}
	if _, err := runtime.Agents.Cancel(t.Context(), managedagent.OperatorController(), spawned.ID); err != nil {
		t.Fatal(err)
	}
	if err := runtime.TempDirectories.CleanupInactiveManaged(runtime.Agents); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(managedTemp.Path); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("cancelled agent left temp: %v", err)
	}
	if _, err := os.Stat(ordinaryTemp.Path); err != nil {
		t.Fatalf("unmanaged temp unexpectedly deleted: %v", err)
	}
}

func TestTempDirectoryManagerCleanupAllRemovesStaleTempRoot(t *testing.T) {
	manager, workspaceID, root := newTempDirectoryManagerForTest(t)
	created, err := manager.Create(workspaceID, "agent-one", "active")
	if err != nil {
		t.Fatal(err)
	}
	stale := filepath.Join(workspacestate.New(root).TempRoot(), "untracked-stale", "artifact.txt")
	if err := os.MkdirAll(filepath.Dir(stale), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(stale, []byte("stale"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := manager.CleanupAll(); err != nil {
		t.Fatal(err)
	}
	for _, path := range []string{created.Path, filepath.Dir(stale), workspacestate.New(root).TempRoot()} {
		if _, err := os.Stat(path); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("cleanup left %s: %v", path, err)
		}
	}
}

func TestAgentCompleteCleansOwnedTempDirectories(t *testing.T) {
	runtime, workspaceID := newCompletionToolRuntime(t)
	ctx := WithMCPSessionID(context.Background(), "session-temp-cleanup")
	ctx = WithCallSource(ctx, "tunnel")
	ctx = WithApprovalCorrelation(ctx, "apc_temp_cleanup", "apr_temp_cleanup")
	result, err := runtime.Call(ctx, "create_temp_directory", map[string]any{"workspace_id": workspaceID, "name": "completion-scratch"})
	if err != nil || result.IsError {
		t.Fatalf("create temp result=%#v err=%v", result, err)
	}
	created, ok := result.StructuredContent.(TempDirectoryResult)
	if !ok {
		t.Fatalf("create temp structured content=%T %#v", result.StructuredContent, result.StructuredContent)
	}
	if err := os.WriteFile(filepath.Join(created.Path, "artifact.txt"), []byte("scratch"), 0o600); err != nil {
		t.Fatal(err)
	}
	result, err = runtime.Call(ctx, AgentCompleteToolName, map[string]any{"workspace_id": workspaceID, "status": "completed", "title": "Finished temp-backed work"})
	if err != nil || result.IsError {
		t.Fatalf("agent_complete result=%#v err=%v", result, err)
	}
	if _, err := os.Stat(created.Path); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("agent_complete left temp directory: %v", err)
	}
}

func TestTempDirectoryNameRejectsPathSegments(t *testing.T) {
	manager, workspaceID, _ := newTempDirectoryManagerForTest(t)
	for _, name := range []string{"../escape", "nested/path", `nested\\path`, ".", ".."} {
		if _, err := manager.Create(workspaceID, "agent-one", name); err == nil {
			t.Fatalf("unsafe temp name accepted: %q", name)
		}
	}
}

func newTempDirectoryManagerForTest(t *testing.T) (*TempDirectoryManager, string, string) {
	t.Helper()
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	workspaces := workspace.NewManager(filepath.Join(t.TempDir(), "workspaces.json"))
	root := t.TempDir()
	item, err := workspaces.Register(root)
	if err != nil {
		t.Fatal(err)
	}
	return NewTempDirectoryManager(workspaces), item.ID, root
}
