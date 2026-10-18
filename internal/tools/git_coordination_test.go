package tools

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"sync"
	"testing"
	"time"

	shellruntime "go.mewis.me/codemcp/internal/runtime/shell"
)

func TestGitMutationCoordinatorSerializesSameRepository(t *testing.T) {
	coordinator := newGitMutationCoordinator()
	releaseFirst, err := coordinator.acquire(context.Background(), "/repo/a")
	if err != nil {
		t.Fatal(err)
	}
	acquired := make(chan func(), 1)
	errorsCh := make(chan error, 1)
	go func() {
		release, err := coordinator.acquire(context.Background(), "/repo/a")
		if err != nil {
			errorsCh <- err
			return
		}
		acquired <- release
	}()
	select {
	case release := <-acquired:
		release()
		t.Fatal("same repository acquired concurrent mutation")
	case err := <-errorsCh:
		t.Fatal(err)
	case <-time.After(20 * time.Millisecond):
	}
	releaseOther, err := coordinator.acquire(context.Background(), "/repo/b")
	if err != nil {
		t.Fatalf("different repository blocked: %v", err)
	}
	releaseOther()
	releaseFirst()
	select {
	case release := <-acquired:
		release()
	case err := <-errorsCh:
		t.Fatal(err)
	case <-time.After(time.Second):
		t.Fatal("queued mutation never acquired after release")
	}
}

func TestGitMutationCoordinatorWaitRespectsCancellation(t *testing.T) {
	coordinator := newGitMutationCoordinator()
	release, err := coordinator.acquire(context.Background(), "/repo")
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if _, err := coordinator.acquire(ctx, "/repo"); !errors.Is(err, context.Canceled) {
		t.Fatalf("cancellation error: %v", err)
	}
	release()
	next, err := coordinator.acquire(context.Background(), "/repo")
	if err != nil {
		t.Fatal(err)
	}
	var group sync.WaitGroup
	group.Add(2)
	go func() { defer group.Done(); next() }()
	go func() { defer group.Done(); next() }()
	group.Wait()
	if len(coordinator.entries) != 0 {
		t.Fatalf("lock entries leaked: %d", len(coordinator.entries))
	}
}

func TestGitMutationCoordinatorUsesRepositoryRootAcrossDirectories(t *testing.T) {
	runtime, workspaceID, root := newGitToolTestRuntime(t)
	if err := os.Mkdir(filepath.Join(root, "nested"), 0700); err != nil {
		t.Fatal(err)
	}
	firstEntered := make(chan struct{})
	secondEntered := make(chan struct{})
	releaseFirst := make(chan struct{})
	wrapper := newGitMutationCoordinator().wrap(runtime.Workspaces, "git_add", func(_ context.Context, args map[string]any) (Result, error) {
		if args["path"] == "nested" {
			close(secondEntered)
		} else {
			close(firstEntered)
			<-releaseFirst
		}
		return JSONResult(map[string]any{"ok": true}), nil
	})
	done := make(chan error, 2)
	go func() {
		_, err := wrapper(context.Background(), map[string]any{"workspace_id": workspaceID})
		done <- err
	}()
	select {
	case <-firstEntered:
	case <-time.After(time.Second):
		t.Fatal("first Git handler never started")
	}
	go func() {
		_, err := wrapper(context.Background(), map[string]any{"workspace_id": workspaceID, "path": "nested"})
		done <- err
	}()
	select {
	case <-secondEntered:
		t.Fatal("separate directories in one repository must share mutation ownership")
	case <-time.After(100 * time.Millisecond):
	}
	close(releaseFirst)
	select {
	case <-secondEntered:
	case <-time.After(time.Second):
		t.Fatal("second Git handler never resumed")
	}
	for i := 0; i < 2; i++ {
		if err := <-done; err != nil {
			t.Fatal(err)
		}
	}
}
func TestManagedAgentGitRequiresExplicitStaging(t *testing.T) {
	runtime, workspaceID, _ := newGitToolTestRuntime(t)
	ctx := shellruntime.WithAgentIdentity(context.Background(), shellruntime.AgentIdentity{
		ID: "agent_1234567890abcdef", Generation: 1,
	})
	result, err := runtime.Call(ctx, "git_add", map[string]any{
		"workspace_id": workspaceID, "all": true,
	})
	if err != nil || !result.IsError {
		t.Fatalf("managed agent wildcard stage was not rejected: %v %#v", err, result)
	}
	result, err = runtime.Call(ctx, "git_commit", map[string]any{
		"workspace_id": workspaceID, "message": "unsafe stage all",
	})
	if err != nil || !result.IsError {
		t.Fatalf("managed agent commit stage_all was not rejected: %v %#v", err, result)
	}
}
func TestGitMutationOwnershipFencesExternalIndexChanges(t *testing.T) {
	runtime, workspaceID, root := newGitToolTestRuntime(t)
	runGitLocal := func(args ...string) {
		t.Helper()
		command := exec.Command("git", args...)
		command.Dir = root
		if output, err := command.CombinedOutput(); err != nil {
			t.Fatalf("git %v: %v: %s", args, err, output)
		}
	}
	path := filepath.Join(root, "owned.txt")
	if err := os.WriteFile(path, []byte("base"), 0644); err != nil {
		t.Fatal(err)
	}
	runGitLocal("add", "owned.txt")
	runGitLocal("commit", "-m", "initial")
	loc, err := resolveGitLocation(context.Background(), runtime.Workspaces, map[string]any{"workspace_id": workspaceID})
	if err != nil {
		t.Fatal(err)
	}
	indexPath, err := gitIndexPath(context.Background(), loc)
	if err != nil {
		t.Fatal(err)
	}
	before, existed, err := gitIndexBytes(indexPath)
	if err != nil || !existed {
		t.Fatalf("initial index: exists=%v err=%v", existed, err)
	}
	coordinator := newGitMutationCoordinator()
	hold, err := coordinator.acquire(context.Background(), loc.RepoRoot)
	if err != nil {
		t.Fatal(err)
	}
	ctx := shellruntime.WithAgentIdentity(context.Background(), shellruntime.AgentIdentity{ID: "agent_1234567890abcdef", Generation: 1})
	owner := gitMutationOwner(ctx)
	if err := os.WriteFile(path, []byte("owned"), 0644); err != nil {
		t.Fatal(err)
	}
	err = coordinator.staged(ctx, loc, owner, func() (*gitIndexChange, error) {
		runGitLocal("add", "owned.txt")
		after, _, err := gitIndexBytes(indexPath)
		if err != nil {
			return nil, err
		}
		return &gitIndexChange{path: indexPath, before: before, after: after, existed: true}, nil
	})
	hold()
	if err != nil {
		t.Fatal(err)
	}
	if err := coordinator.claimCommit(ctx, loc, owner); err != nil {
		t.Fatalf("own staged index rejected: %v", err)
	}
	if err := coordinator.claimCommit(ctx, loc, "other-session"); err == nil {
		t.Fatal("cross-agent staged index should be inaccessible")
	}
	if err := os.WriteFile(filepath.Join(root, "intruder.txt"), []byte("outside"), 0644); err != nil {
		t.Fatal(err)
	}
	runGitLocal("add", "intruder.txt")
	if err := coordinator.claimCommit(ctx, loc, owner); err == nil {
		t.Fatal("external staged index mutation was not detected")
	}
	if err := coordinator.releaseAgent(shellruntime.AgentIdentity{ID: "agent_1234567890abcdef", Generation: 1}); err == nil {
		t.Fatal("agent cleanup must not discard ownership after external index mutation")
	}
	if err := coordinator.claimCommit(ctx, loc, "other-session"); err == nil {
		t.Fatal("unowned staged changes became committable")
	}
}

func TestGitMutationOwnershipRollbackAtAgentTermination(t *testing.T) {
	runtime, workspaceID, root := newGitToolTestRuntime(t)
	file := filepath.Join(root, "feature.txt")
	if err := os.WriteFile(file, []byte("initial"), 0644); err != nil {
		t.Fatal(err)
	}
	run := func(args ...string) {
		t.Helper()
		command := exec.Command("git", args...)
		command.Dir = root
		if output, err := command.CombinedOutput(); err != nil {
			t.Fatalf("git %v: %v: %s", args, err, output)
		}
	}
	run("add", "feature.txt")
	run("commit", "-m", "initial")
	location, err := resolveGitLocation(context.Background(), runtime.Workspaces, map[string]any{"workspace_id": workspaceID})
	if err != nil {
		t.Fatal(err)
	}
	indexPath, err := gitIndexPath(context.Background(), location)
	if err != nil {
		t.Fatal(err)
	}
	initial, exists, err := gitIndexBytes(indexPath)
	if err != nil || !exists {
		t.Fatalf("baseline: %v %v", exists, err)
	}
	if err := os.WriteFile(file, []byte("agent staged but not committed"), 0644); err != nil {
		t.Fatal(err)
	}
	agent := shellruntime.AgentIdentity{ID: "agent_1234567890abcdef", Generation: 2}
	ctx := shellruntime.WithAgentIdentity(context.Background(), agent)
	coordinator := newGitMutationCoordinator()
	handler := coordinator.wrap(runtime.Workspaces, "git_add", func(ctx context.Context, _ map[string]any) (Result, error) {
		loc, err := resolveGitLocation(ctx, runtime.Workspaces, map[string]any{"workspace_id": workspaceID})
		if err != nil {
			return Result{}, err
		}
		err = coordinator.staged(ctx, loc, gitMutationOwner(ctx), func() (*gitIndexChange, error) {
			run("add", "feature.txt")
			after, _, err := gitIndexBytes(indexPath)
			if err != nil {
				return nil, err
			}
			return &gitIndexChange{path: indexPath, before: initial, after: after, existed: true}, nil
		})
		if err != nil {
			return Result{}, err
		}
		return JSONResult(map[string]any{"ok": true}), nil
	})
	if _, err := handler(ctx, map[string]any{"workspace_id": workspaceID}); err != nil {
		t.Fatal(err)
	}
	if err := coordinator.releaseAgent(agent); err != nil {
		t.Fatalf("agent Git cleanup: %v", err)
	}
	if err := gitIndexEquals(indexPath, initial, true); err != nil {
		t.Fatalf("agent index was not reset: %v", err)
	}
	if err := coordinator.claimCommit(ctx, location, "other-session"); err != nil {
		t.Fatalf("other agent remained blocked after cleanup: %v", err)
	}
	if current, err := os.ReadFile(file); err != nil || string(current) != "agent staged but not committed" {
		t.Fatalf("cleanup mutated worktree content: %q %v", current, err)
	}
}
