package shell

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"sync"
	"testing"
	"time"

	"go.mewis.me/codemcp/internal/configformat"
)

func agentTestContext(id string, generation uint64) context.Context {
	return WithAgentIdentity(context.Background(), AgentIdentity{ID: id, Generation: generation})
}

func TestAgentShellSessionsRemainIsolatedAndOrdinarySessionIsPersisted(t *testing.T) {
	t.Setenv(configformat.EnvConfigDir, t.TempDir())
	manager, workspaceID, root := newShellTestManager(t)
	first := agentTestContext("agent_1111111111111111", 1)
	second := agentTestContext("agent_2222222222222222", 1)
	retry := agentTestContext("agent_1111111111111111", 2)
	for _, dir := range []string{"first", "second", "ordinary"} {
		if err := os.Mkdir(filepath.Join(root, dir), 0755); err != nil {
			t.Fatal(err)
		}
	}
	for _, testcase := range []struct {
		ctx context.Context
		dir string
	}{
		{first, "first"}, {second, "second"}, {context.Background(), "ordinary"},
	} {
		if _, err := manager.ResetContext(testcase.ctx, workspaceID, filepath.Join(root, testcase.dir)); err != nil {
			t.Fatal(err)
		}
	}
	for _, testcase := range []struct {
		ctx context.Context
		dir string
	}{
		{first, "first"}, {second, "second"}, {retry, ""}, {context.Background(), "ordinary"},
	} {
		status, err := manager.StatusContext(testcase.ctx, workspaceID)
		if err != nil {
			t.Fatal(err)
		}
		want := root
		if testcase.dir != "" {
			want = filepath.Join(root, testcase.dir)
		}
		if status.CWD != want {
			t.Fatalf("cwd %q want %q", status.CWD, want)
		}
	}
	if err := manager.CleanupAgentResources(AgentIdentity{ID: "agent_1111111111111111", Generation: 1}); err != nil {
		t.Fatal(err)
	}
	if _, err := manager.StatusContext(first, workspaceID); !errors.Is(err, ErrAgentResourcesClosed) {
		t.Fatalf("cleaned attempt accepted: %v", err)
	}
	if _, err := manager.StatusContext(retry, workspaceID); err != nil {
		t.Fatalf("retry session was cleaned: %v", err)
	}
	reloaded := NewManager(manager.workspaces, t.TempDir())
	ordinary, err := reloaded.Status(workspaceID)
	if err != nil || ordinary.CWD != filepath.Join(root, "ordinary") {
		t.Fatalf("persisted ordinary session: %#v, %v", ordinary, err)
	}
	agent, err := reloaded.StatusContext(second, workspaceID)
	if err != nil || agent.CWD != root {
		t.Fatalf("managed state should not be persisted: %#v, %v", agent, err)
	}
}

func TestAgentProcessNamespaceAndCleanup(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX process tree fixture")
	}
	t.Setenv(configformat.EnvConfigDir, t.TempDir())
	shellManager, workspaceID, root := newShellTestManager(t)
	manager := NewProcessManager(shellManager.workspaces, shellManager)
	manager.SetAgentProcessSandbox(&testAgentProcessSandbox{})
	firstID := AgentIdentity{ID: "agent_9191919191919191", Generation: 1}
	first := WithAgentIdentity(context.Background(), firstID)
	second := agentTestContext("agent_9292929292929292", 1)
	ordinary := context.Background()
	firstDir := filepath.Join(root, "agent")
	if err := os.Mkdir(firstDir, 0755); err != nil {
		t.Fatal(err)
	}
	if _, err := shellManager.ResetContext(first, workspaceID, firstDir); err != nil {
		t.Fatal(err)
	}
	firstProcess, err := manager.Start(first, workspaceID, "printf agent-one; sleep 30")
	if err != nil {
		t.Fatal(err)
	}
	secondProcess, err := manager.Start(second, workspaceID, "printf agent-two; sleep 30")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = manager.Shutdown(context.Background()) })
	if firstProcess.CWD != firstDir || secondProcess.CWD != root {
		t.Fatalf("process cwd: first=%q second=%q", firstProcess.CWD, secondProcess.CWD)
	}
	for _, testcase := range []struct {
		ctx   context.Context
		own   string
		other string
	}{
		{first, firstProcess.ID, secondProcess.ID},
		{second, secondProcess.ID, firstProcess.ID},
		{ordinary, "", firstProcess.ID},
	} {
		items, err := manager.StatusContext(testcase.ctx, workspaceID, "")
		if err != nil {
			t.Fatal(err)
		}
		want := 1
		if testcase.own == "" {
			want = 0
		}
		if len(items) != want || (want > 0 && items[0].ID != testcase.own) {
			t.Fatalf("process list crossed owner: %#v", items)
		}
		if _, err := manager.OutputContext(testcase.ctx, workspaceID, testcase.other, 128); err == nil {
			t.Fatalf("read another owner's process %s", testcase.other)
		}
		if _, err := manager.StopContext(testcase.ctx, workspaceID, testcase.other, true); err == nil {
			t.Fatalf("stopped another owner's process %s", testcase.other)
		}
	}
	ctx, cancel := context.WithTimeout(context.Background(), 4*time.Second)
	defer cancel()
	if err := manager.CleanupAgentResources(ctx, firstID); err != nil {
		t.Fatal(err)
	}
	if _, err := manager.Start(first, workspaceID, "printf forbidden"); !errors.Is(err, ErrAgentResourcesClosed) {
		t.Fatalf("cleaned agent started process: %v", err)
	}
	retryID := AgentIdentity{ID: firstID.ID, Generation: firstID.Generation + 1}
	retry := WithAgentIdentity(context.Background(), retryID)
	retryProcess, err := manager.Start(retry, workspaceID, "printf retry")
	if err != nil {
		t.Fatalf("next attempt could not start its own process: %v", err)
	}
	if _, err := manager.OutputContext(first, workspaceID, retryProcess.ID, 128); err == nil {
		t.Fatal("retired attempt accessed retry process")
	}
	if err := manager.CleanupAgentResources(ctx, retryID); err != nil {
		t.Fatal(err)
	}
	if items, err := manager.StatusContext(first, workspaceID, ""); err != nil || len(items) != 0 {
		t.Fatalf("finished agent resources remain: %#v %v", items, err)
	}
	if items, err := manager.StatusContext(second, workspaceID, secondProcess.ID); err != nil || len(items) != 1 || !items[0].Running {
		t.Fatalf("second agent was affected by cleanup: %#v %v", items, err)
	}
	if _, err := manager.StopContext(second, workspaceID, secondProcess.ID, true); err != nil {
		t.Fatal(err)
	}
}

func TestAgentShellParallelSessionResetAndCleanup(t *testing.T) {
	t.Setenv(configformat.EnvConfigDir, t.TempDir())
	manager, workspaceID, root := newShellTestManager(t)
	const count = 8
	var wg sync.WaitGroup
	for i := 0; i < count; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			id := AgentIdentity{ID: "agent_aaaaaaaaaaaaaaaa", Generation: uint64(i + 1)}
			ctx := WithAgentIdentity(context.Background(), id)
			if _, err := manager.ResetContext(ctx, workspaceID, root); err != nil {
				t.Error(err)
			}
			if err := manager.CleanupAgentResources(id); err != nil {
				t.Error(err)
			}
			if _, err := manager.StatusContext(ctx, workspaceID); !errors.Is(err, ErrAgentResourcesClosed) {
				t.Errorf("generation %d remained open: %v", i, err)
			}
		}(i)
	}
	wg.Wait()
}
