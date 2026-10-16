package app

import (
	"context"
	"errors"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"go.mewis.me/codemcp/internal/config"
	"go.mewis.me/codemcp/internal/tools"
)

func TestLifecycleLaneCancellationNeverDisruptsCurrentOwner(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	a := &App{running: true, runtimeCtx: context.Background()}
	release, err := a.enterLifecycle(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	defer release()
	ctx, cancel := context.WithCancel(context.Background())
	blocked := make(chan error, 1)
	go func() { blocked <- a.RestartService(ctx, "tunnel") }()
	cancel()
	select {
	case err := <-blocked:
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("cancelled queued operation=%v", err)
		}
	case <-time.After(time.Second):
		t.Fatal("cancelled queued operation did not return")
	}
	if !a.runtimeRunning() {
		t.Fatal("cancelled operation altered runtime state")
	}
}

func TestLifecycleStopFencesRestartAndDrainsOldGeneration(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	a := &App{}
	workerCtx, cancel := context.WithCancel(context.Background())
	a.installGenerationCancel(cancel)
	a.transitionLifecycle(lifecycleReady, workerCtx)
	workerStarted := make(chan struct{})
	workerStopped := make(chan struct{})
	a.launchGenerationWorker(func() {
		close(workerStarted)
		<-workerCtx.Done()
		close(workerStopped)
	})
	<-workerStarted
	stopResult := make(chan error, 1)
	go func() { stopResult <- a.Stop() }()
	select {
	case err := <-stopResult:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("stop failed to cancel and drain generation worker")
	}
	select {
	case <-workerStopped:
	default:
		t.Fatal("Stop completed before generation worker finished")
	}
	if phase, _, runtimeCtx := a.lifecycleSnapshot(); phase != lifecycleStopped || runtimeCtx != nil {
		t.Fatalf("stopped phase=%v ctx=%v", phase, runtimeCtx)
	}
	if err := a.RestartService(context.Background(), "tunnel"); err == nil {
		t.Fatal("restart succeeded after shutdown")
	}
	if err := a.Stop(); err != nil {
		t.Fatalf("repeated stop must be idempotent: %v", err)
	}
	if err := a.Start(context.Background()); err == nil {
		t.Fatal("terminal App was restarted without reinitialization")
	}
}

func TestLifecycleConcurrentReloadsSerializeBeforeConfigCommit(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	cfg := config.Default()
	cfg.HTTP.MCP.Auth.Enabled = false
	cfg.HTTP.Security.AllowUnauthenticatedLoopback = true
	a, err := New(cfg)
	if err != nil {
		t.Fatal(err)
	}
	// The first caller owns the lane before its config commit. The second
	// cannot take a snapshot based on stale state or overwrite its result.
	release, err := a.enterLifecycle(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	first := cfg
	first.Shell.Path = []string{t.TempDir()}
	second := cfg
	second.Shell.Path = []string{t.TempDir()}
	var wg sync.WaitGroup
	results := make(chan error, 2)
	wg.Add(2)
	go func() { defer wg.Done(); results <- a.ReloadConfig(first) }()
	go func() { defer wg.Done(); results <- a.ReloadConfig(second) }()
	// Both remain pending until the currently admitted transaction finishes.
	select {
	case err := <-results:
		t.Fatalf("reload escaped lifecycle lane: %v", err)
	case <-time.After(25 * time.Millisecond):
	}
	release()
	wg.Wait()
	close(results)
	for err := range results {
		if err != nil {
			t.Fatal(err)
		}
	}
	final := a.Config.Snapshot().Shell.Path
	if len(final) != 1 || (final[0] != first.Shell.Path[0] && final[0] != second.Shell.Path[0]) {
		t.Fatalf("final serialized config=%v", final)
	}
	if got := a.Tools.Workspaces.ShellPath(); len(got) != 1 || got[0] != final[0] {
		t.Fatalf("runtime config diverged from committed config: %v, want %v", got, final)
	}
}

func TestLifecycleTransitionSnapshotDoesNotHoldMemoryLockOverIO(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	a := &App{}
	release, err := a.enterLifecycle(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	defer release()
	a.transitionLifecycle(lifecycleStarting, context.Background())
	var wg sync.WaitGroup
	wg.Add(1)
	done := make(chan struct{})
	go func() {
		defer wg.Done()
		defer close(done)
		for i := 0; i < 200; i++ {
			_, _, _ = a.lifecycleSnapshot()
		}
	}()
	select {
	case <-done:
	case <-time.After(time.Second):
		t.Fatal("state snapshot blocked behind long-running transaction")
	}
	wg.Wait()
}

func TestFailedReloadRollbackCannotOverwriteFollowingSuccessfulReload(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	cfg := config.Default()
	cfg.HTTP.MCP.Auth.Enabled = false
	cfg.HTTP.Security.AllowUnauthenticatedLoopback = true
	a, err := New(cfg)
	if err != nil {
		t.Fatal(err)
	}
	if err := a.Tools.Registry.ReplaceOwned("integration:ponytail", nil); err != nil {
		t.Fatal(err)
	}
	if err := a.Tools.Registry.Register("ponytail_turn", tools.Schema{Name: "ponytail_turn"}, func(context.Context, map[string]any) (tools.Result, error) {
		return tools.TextResult("conflict"), nil
	}); err != nil {
		t.Fatal(err)
	}
	bad := cfg
	bad.Integrations.Ponytail.Active = !cfg.Integrations.Ponytail.Active
	bad.Shell.Path = []string{t.TempDir()}
	good := cfg
	good.Shell.Path = []string{t.TempDir()}
	entered := make(chan struct{})
	resume := make(chan struct{})
	var first atomic.Bool
	reloadTestAfterCommit = func() {
		if first.CompareAndSwap(false, true) {
			close(entered)
			<-resume
		}
	}
	t.Cleanup(func() { reloadTestAfterCommit = nil })
	badResult := make(chan error, 1)
	go func() { badResult <- a.ReloadConfig(bad) }()
	select {
	case <-entered:
	case <-time.After(2 * time.Second):
		t.Fatal("failing reload never committed")
	}
	goodResult := make(chan error, 1)
	go func() { goodResult <- a.ReloadConfig(good) }()
	select {
	case err := <-goodResult:
		t.Fatalf("second reload interleaved with first: %v", err)
	case <-time.After(25 * time.Millisecond):
	}
	close(resume)
	if err := <-badResult; err == nil {
		t.Fatal("test fixture failed to force rollback")
	}
	if err := <-goodResult; err != nil {
		t.Fatalf("second reload after rollback failed: %v", err)
	}
	actual := a.Config.Snapshot()
	if len(actual.Shell.Path) != 1 || actual.Shell.Path[0] != good.Shell.Path[0] ||
		actual.Integrations.Ponytail.Active != cfg.Integrations.Ponytail.Active {
		t.Fatalf("failed rollback clobbered later config: %+v", actual)
	}
	if got := a.Tools.Workspaces.ShellPath(); len(got) != 1 || got[0] != good.Shell.Path[0] {
		t.Fatalf("runtime shell path diverged from final config: %v", got)
	}
}

func TestStartAndStopNeverPublishReadyAfterTerminalShutdown(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	cfg := config.Default()
	cfg.HTTP.MCP.Auth.Enabled = false
	cfg.HTTP.Security.AllowUnauthenticatedLoopback = true
	a, err := New(cfg)
	if err != nil {
		t.Fatal(err)
	}
	startResult := make(chan error, 1)
	go func() { startResult <- a.Start(t.Context()) }()
	// The lifecycle turn makes Stop either wait for startup's completed
	// transaction or perform teardown first; either way, no late worker may
	// republish ready after terminal shutdown.
	stopResult := make(chan error, 1)
	go func() { stopResult <- a.Stop() }()
	startErr := <-startResult
	stopErr := <-stopResult
	if startErr != nil && !strings.Contains(startErr.Error(), "already closed") {
		t.Fatalf("unexpected concurrent start error: %v", startErr)
	}
	if stopErr != nil {
		t.Fatal(stopErr)
	}
	phase, _, ctx := a.lifecycleSnapshot()
	if phase != lifecycleStopped || ctx != nil || a.runtimeRunning() {
		t.Fatalf("terminal lifecycle drift: phase=%v ctx=%v", phase, ctx)
	}
}

func TestStoppingGenerationRejectsQueuedTargetRestart(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	a := &App{}
	ctx, cancel := context.WithCancel(context.Background())
	a.installGenerationCancel(cancel)
	a.transitionLifecycle(lifecycleReady, ctx)
	workerCancelled := make(chan struct{})
	releaseWorker := make(chan struct{})
	a.launchGenerationWorker(func() {
		<-ctx.Done()
		close(workerCancelled)
		<-releaseWorker
	})
	stopResult := make(chan error, 1)
	go func() { stopResult <- a.Stop() }()
	select {
	case <-workerCancelled:
	case <-time.After(2 * time.Second):
		t.Fatal("Stop did not cancel old generation before teardown")
	}
	restartResult := make(chan error, 1)
	go func() { restartResult <- a.RestartService(context.Background(), "tunnel") }()
	select {
	case err := <-restartResult:
		t.Fatalf("target restart bypassed stopping-generation gate: %v", err)
	case <-time.After(25 * time.Millisecond):
	}
	close(releaseWorker)
	if err := <-stopResult; err != nil {
		t.Fatal(err)
	}
	if err := <-restartResult; err == nil {
		t.Fatal("restart succeeded after old generation drained and stopped")
	}
}
