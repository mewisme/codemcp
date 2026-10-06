package plan

import (
	"context"
	"os"
	"path/filepath"
	"testing"

	gitpkg "go.mewis.me/codemcp/internal/git"
)

func TestResolveWorktreeDistinguishesMainAndLinkedWorktree(t *testing.T) {
	root := t.TempDir()
	ctx := context.Background()
	mustGit(t, ctx, root, "init")
	mustGit(t, ctx, root, "config", "user.email", "test@example.com")
	mustGit(t, ctx, root, "config", "user.name", "Test")
	if err := os.WriteFile(filepath.Join(root, "seed.txt"), []byte("seed\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	mustGit(t, ctx, root, "add", "seed.txt")
	mustGit(t, ctx, root, "commit", "-m", "seed")

	linkedRoot := filepath.Join(root, ".cm", "worktree", "feature")
	if err := os.MkdirAll(filepath.Dir(linkedRoot), 0o700); err != nil {
		t.Fatal(err)
	}
	mustGit(t, ctx, root, "worktree", "add", "-b", "feature", linkedRoot, "HEAD")

	main, err := ResolveWorktree(ctx, root, root)
	if err != nil {
		t.Fatal(err)
	}
	linked, err := ResolveWorktree(ctx, root, linkedRoot)
	if err != nil {
		t.Fatal(err)
	}
	if main.ID != MainWorktreeID {
		t.Fatalf("main id = %q", main.ID)
	}
	if linked.ID == "" || linked.ID == MainWorktreeID {
		t.Fatalf("linked id = %q", linked.ID)
	}
	if linked.Root != linkedRoot {
		t.Fatalf("linked root = %q, want %q", linked.Root, linkedRoot)
	}
	if again, err := ResolveWorktree(ctx, root, linkedRoot); err != nil || again.ID != linked.ID {
		t.Fatalf("linked identity is unstable: %#v err=%v", again, err)
	}
}

func TestExecutionManagerScopesBindingsByWorktree(t *testing.T) {
	manager := NewExecutionManager()
	const linkedID = "wt_0123456789abcdef0123456789abcdef"
	main := ExecutionBinding{
		WorkspaceID: "ws_test", WorktreeID: MainWorktreeID, PlanName: "same-plan",
		BaselineContentID: "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
		Phase:             Phase{ID: "1A", Title: "Main phase"},
	}
	linked := ExecutionBinding{
		WorkspaceID: "ws_test", WorktreeID: linkedID, PlanName: "same-plan",
		BaselineContentID: "sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
		Phase:             Phase{ID: "1A", Title: "Linked phase"},
	}
	if _, err := manager.Bind("session", main); err != nil {
		t.Fatal(err)
	}
	if _, err := manager.Bind("session", linked); err != nil {
		t.Fatal(err)
	}
	if got, ok := manager.LookupWorktree("session", "ws_test", MainWorktreeID); !ok || got.Phase.Title != "Main phase" {
		t.Fatalf("main binding = %#v ok=%v", got, ok)
	}
	if got, ok := manager.LookupWorktree("session", "ws_test", linkedID); !ok || got.Phase.Title != "Linked phase" {
		t.Fatalf("linked binding = %#v ok=%v", got, ok)
	}
	if !manager.ReleaseWorktree("session", "ws_test", MainWorktreeID) {
		t.Fatal("main binding was not released")
	}
	if _, ok := manager.LookupWorktree("session", "ws_test", linkedID); !ok {
		t.Fatal("releasing main also released linked binding")
	}
}

func mustGit(t *testing.T, ctx context.Context, cwd string, args ...string) {
	t.Helper()
	result, err := gitpkg.OrThrow(ctx, cwd, args...)
	if err != nil {
		t.Fatalf("git %v: %v\nstdout=%s\nstderr=%s", args, err, result.Stdout, result.Stderr)
	}
}
