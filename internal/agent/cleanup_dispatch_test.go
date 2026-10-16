package agent

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

// The injected backend deliberately ignores ctx. A timeout alone cannot
// stop a blocked provider and must not cause unbounded replacement workers.
type stubbornCleanupBackend struct {
	*managerTestBackend
	gate        <-chan struct{}
	started     chan struct{}
	active      atomic.Int32
	peak        atomic.Int32
	closeCalls  atomic.Int32
	cancelCalls atomic.Int32
}

type failingCleanupBackend struct {
	*managerTestBackend
}

type transientTerminalCloseBackend struct {
	*managerTestBackend
	closeCalls atomic.Int32
}

func (backend *transientTerminalCloseBackend) Close(context.Context, Handle) error {
	if backend.closeCalls.Add(1) == 1 {
		return errors.New("transient terminal close failure")
	}
	return nil
}

func (*failingCleanupBackend) Cancel(context.Context, Handle) error {
	return errors.New("cancel failure")
}

func (*failingCleanupBackend) Close(context.Context, Handle) error {
	return errors.New("close failure")
}

func (backend *stubbornCleanupBackend) Cancel(context.Context, Handle) error {
	active := backend.active.Add(1)
	for {
		max := backend.peak.Load()
		if active <= max || backend.peak.CompareAndSwap(max, active) {
			break
		}
	}
	backend.cancelCalls.Add(1)
	select {
	case backend.started <- struct{}{}:
	default:
	}
	<-backend.gate
	backend.active.Add(-1)
	return nil
}

func (backend *stubbornCleanupBackend) Close(context.Context, Handle) error {
	backend.closeCalls.Add(1)
	return nil
}

func waitCleanupOutstanding(t *testing.T, manager *Manager, expected int64) {
	t.Helper()
	deadline := time.NewTimer(3 * time.Second)
	defer deadline.Stop()
	ticker := time.NewTicker(time.Millisecond)
	defer ticker.Stop()
	for manager.cleanupOutstanding.Load() != expected {
		select {
		case <-deadline.C:
			t.Fatalf("cleanup outstanding=%d, want %d", manager.cleanupOutstanding.Load(), expected)
		case <-ticker.C:
		}
	}
}

func TestCleanupWorkerLimitAndShutdownDeadlineWithContextIgnoringBackend(t *testing.T) {
	const handles = 12
	gate := make(chan struct{})
	defer func() {
		select {
		case <-gate:
		default:
			close(gate)
		}
	}()
	backend := &stubbornCleanupBackend{
		managerTestBackend: newManagerTestBackend("stubborn", handles),
		gate:               gate, started: make(chan struct{}, handles),
	}
	manager, err := NewManager(ManagerOptions{
		DefaultBackend:       "stubborn",
		GlobalCapacity:       Capacity{MaxParallel: handles},
		OrphanCleanupTimeout: 35 * time.Millisecond,
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := manager.RegisterBackend(backend); err != nil {
		t.Fatal(err)
	}
	owner := OperatorController()
	ids := make([]ID, handles)
	for i := range ids {
		snapshot, err := manager.Spawn(t.Context(), owner, ManagedSpawnRequest{
			Input: SpawnInput{WorkspaceID: "ws_cleanup", Prompt: fmt.Sprintf("attempt %d", i)},
		})
		if err != nil {
			t.Fatal(err)
		}
		ids[i] = snapshot.ID
	}
	start := time.Now()
	for _, id := range ids {
		snapshot, err := manager.Cancel(t.Context(), owner, id)
		if err != nil || snapshot.State != StateCancelled {
			t.Fatalf("cancel state=%#v err=%v", snapshot, err)
		}
	}
	if elapsed := time.Since(start); elapsed > time.Second {
		t.Fatalf("logical Cancel waited for unresponsive backend: %s", elapsed)
	}
	for i := 0; i < DefaultCleanupWorkers; i++ {
		select {
		case <-backend.started:
		case <-time.After(time.Second):
			t.Fatalf("only %d backend cleanup workers started", i)
		}
	}
	if backend.peak.Load() > DefaultCleanupWorkers {
		t.Fatalf("backend calls exceeded worker limit: %d", backend.peak.Load())
	}
	if got := manager.cleanupOutstanding.Load(); got != handles {
		t.Fatalf("cleanup owned %d handles, want %d", got, handles)
	}
	// A repeated cancellation must not allocate another cleanup worker.
	_, _ = manager.Cancel(t.Context(), owner, ids[0])
	if got := manager.cleanupOutstanding.Load(); got != handles {
		t.Fatalf("idempotent cancel double-counted cleanup: %d", got)
	}
	start = time.Now()
	err = manager.Shutdown(context.Background())
	if !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("stuck cleanup shutdown result=%v", err)
	}
	if elapsed := time.Since(start); elapsed > time.Second {
		t.Fatalf("shutdown hung behind backend ignoring ctx: %s", elapsed)
	}
	if errAgain := manager.Shutdown(context.Background()); !errors.Is(errAgain, context.DeadlineExceeded) {
		t.Fatalf("second shutdown falsely claimed success: %v", errAgain)
	}
	close(gate)
	waitCleanupOutstanding(t, manager, 0)
	if count := backend.closeCalls.Load(); count != handles {
		t.Fatalf("physical Close call count=%d want %d", count, handles)
	}
	if backend.peak.Load() > DefaultCleanupWorkers {
		t.Fatalf("stubborn backend concurrency peaked at %d", backend.peak.Load())
	}
	for _, id := range ids {
		record, getErr := manager.Get(context.Background(), owner, id)
		if getErr != nil || record.State != StateCancelled {
			t.Fatalf("terminal state changed after delayed cleanup: %#v %v", record, getErr)
		}
	}
}

func TestSweepExpiredTerminalizesWithoutWaitingForStubbornCleanup(t *testing.T) {
	const handles = 11
	gate := make(chan struct{})
	defer func() {
		if gate != nil {
			close(gate)
		}
	}()
	backend := &stubbornCleanupBackend{
		managerTestBackend: newManagerTestBackend("expiry-stubborn", handles),
		gate:               gate, started: make(chan struct{}, handles),
	}
	now := time.Date(2026, 10, 15, 0, 0, 0, 0, time.UTC)
	manager, err := NewManager(ManagerOptions{
		DefaultBackend: "expiry-stubborn", GlobalCapacity: Capacity{MaxParallel: handles},
		IdleTTL: time.Minute, Now: func() time.Time { return now },
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := manager.RegisterBackend(backend); err != nil {
		t.Fatal(err)
	}
	owner := OperatorController()
	ids := make([]ID, handles)
	for i := range ids {
		created, err := manager.Spawn(t.Context(), owner, ManagedSpawnRequest{Input: SpawnInput{
			WorkspaceID: "ws_expired", Prompt: fmt.Sprintf("expiry %d", i),
		}})
		if err != nil {
			t.Fatal(err)
		}
		ids[i] = created.ID
		backend.setSnapshot(created.ID, BackendSnapshot{Phase: BackendPhaseIdle})
		if _, err := manager.Get(t.Context(), owner, created.ID); err != nil {
			t.Fatal(err)
		}
	}
	now = now.Add(2 * time.Minute)
	start := time.Now()
	if n := manager.SweepExpired(context.Background()); n != handles {
		t.Fatalf("expired=%d want %d", n, handles)
	}
	if elapsed := time.Since(start); elapsed > time.Second {
		t.Fatalf("expiration sweep blocked in backend cleanup for %s", elapsed)
	}
	for _, id := range ids {
		snapshot, err := manager.Get(t.Context(), owner, id)
		if err != nil || snapshot.State != StateExpired {
			t.Fatalf("sweep did not terminalize %s: %#v %v", id, snapshot, err)
		}
	}
	if manager.cleanupOutstanding.Load() != handles {
		t.Fatalf("missing cleanup ownership: %d", manager.cleanupOutstanding.Load())
	}
	// Gate is opened by cleanup; ensure the test never leaks workers.
	close(gate)
	gate = nil
	waitCleanupOutstanding(t, manager, 0)
}

func TestCleanupBackpressureRefusesUnboundedPhysicalHandleChurn(t *testing.T) {
	gate := make(chan struct{})
	defer func() {
		select {
		case <-gate:
		default:
			close(gate)
		}
	}()
	backend := &stubbornCleanupBackend{
		managerTestBackend: newManagerTestBackend("cleanup-ceiling", 4),
		gate:               gate, started: make(chan struct{}, MaxParallelLimit),
	}
	manager, err := NewManager(ManagerOptions{
		DefaultBackend: backend.ID(),
		GlobalCapacity: Capacity{MaxParallel: 4},
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := manager.RegisterBackend(backend); err != nil {
		t.Fatal(err)
	}
	owner := OperatorController()
	for i := 0; i < MaxParallelLimit; i++ {
		agent, err := manager.Spawn(t.Context(), owner, ManagedSpawnRequest{
			Input: SpawnInput{WorkspaceID: "ws_churn_limit", Prompt: fmt.Sprintf("handle %d", i)},
		})
		if err != nil {
			t.Fatalf("admission %d failed too early: %v", i, err)
		}
		if snapshot, err := manager.Cancel(t.Context(), owner, agent.ID); err != nil || snapshot.State != StateCancelled {
			t.Fatalf("cancel %d failed: %#v %v", i, snapshot, err)
		}
	}
	if outstanding := manager.cleanupOutstanding.Load(); outstanding != MaxParallelLimit {
		t.Fatalf("unreleased physical resource count=%d want %d", outstanding, MaxParallelLimit)
	}
	_, err = manager.Spawn(context.Background(), owner, ManagedSpawnRequest{
		Input: SpawnInput{WorkspaceID: "ws_churn_limit", Prompt: "must not create more physical resources"},
	})
	if !errors.Is(err, ErrCapacityReached) || !strings.Contains(err.Error(), "cleanup") {
		t.Fatalf("unsafe spawn not rejected at physical cleanup saturation: %v", err)
	}
	if backend.peak.Load() > DefaultCleanupWorkers {
		t.Fatalf("physical callback count exceeded cap: %d", backend.peak.Load())
	}
	close(gate)
	waitCleanupOutstanding(t, manager, 0)
	if _, err := manager.Spawn(t.Context(), owner, ManagedSpawnRequest{
		Input: SpawnInput{WorkspaceID: "ws_churn_limit", Prompt: "allowed after cleanup"},
	}); err != nil {
		t.Fatalf("physical cleanup did not release admission: %v", err)
	}
}

func TestSpawnFailureCannotOverrideConcurrentCancelTerminalWinner(t *testing.T) {
	gate := make(chan struct{})
	started := make(chan struct{}, 1)
	backend := newManagerTestBackend("spawn-late-error", 2)
	backend.spawnStarted, backend.spawnGate = started, gate
	backend.spawnErr = errors.New("late backend failure after cancellation")
	manager := newTestManager(t, ManagerOptions{}, backend)
	owner := OperatorController()
	type result struct {
		snapshot Snapshot
		err      error
	}
	spawned := make(chan result, 1)
	go func() {
		snapshot, err := manager.Spawn(context.Background(), owner, ManagedSpawnRequest{
			Input: SpawnInput{WorkspaceID: "ws_spawn_winner", Prompt: "cancel while starting"},
		})
		spawned <- result{snapshot, err}
	}()
	select {
	case <-started:
	case <-time.After(time.Second):
		t.Fatal("backend Spawn did not enter blocked state")
	}
	list, err := manager.List(context.Background(), owner)
	if err != nil || len(list) != 1 || list[0].State != StateStarting {
		t.Fatalf("starting state not visible: %#v %v", list, err)
	}
	cancelled, err := manager.Cancel(t.Context(), owner, list[0].ID)
	if err != nil || cancelled.State != StateCancelled {
		t.Fatalf("cancel winner failed: %#v %v", cancelled, err)
	}
	close(gate)
	var got result
	select {
	case got = <-spawned:
	case <-time.After(time.Second):
		t.Fatal("late Spawn never returned")
	}
	if got.snapshot.State != StateCancelled || got.err == nil ||
		!strings.Contains(got.err.Error(), "terminated during spawn") {
		t.Fatalf("late backend failure overwrote cancel: %#v", got)
	}
	waitCleanupOutstanding(t, manager, 0)
	final, err := manager.Get(t.Context(), owner, list[0].ID)
	if err != nil || final.State != StateCancelled ||
		strings.Contains(final.Error, "late backend failure") {
		t.Fatalf("late spawn failure corrupted terminal winner: %#v err=%v", final, err)
	}
}

func TestBackendCleanupErrorsDoNotReplaceCanonicalCompletedResult(t *testing.T) {
	backend := &failingCleanupBackend{managerTestBackend: newManagerTestBackend("fail-cleanup", 2)}
	manager, err := NewManager(ManagerOptions{DefaultBackend: backend.ID()})
	if err != nil {
		t.Fatal(err)
	}
	if err := manager.RegisterBackend(backend); err != nil {
		t.Fatal(err)
	}
	owner := OperatorController()
	created, err := manager.Spawn(t.Context(), owner, ManagedSpawnRequest{
		Input: SpawnInput{WorkspaceID: "ws_result", Prompt: "provide markdown"},
	})
	if err != nil {
		t.Fatal(err)
	}
	const markdown = "# Completed\n\nThe agent's original canonical result."
	event := CompletionEvent{
		AgentID: created.ID, WorkspaceID: created.WorkspaceID,
		AttemptGeneration: created.AttemptGeneration,
		Status:            StateCompleted, ResultMarkdown: markdown,
	}
	if err := manager.ObserveAcceptedCompletion(event); err != nil {
		t.Fatal(err)
	}
	// Physical close is deferred for the successful agent_complete response.
	if err := manager.waitTerminalCleanup(context.Background()); err == nil ||
		!strings.Contains(err.Error(), "close failure") {
		t.Fatalf("backend cleanup failure not retained: %v", err)
	}
	snapshot, err := manager.Get(context.Background(), owner, created.ID)
	if err != nil || snapshot.State != StateCompleted ||
		snapshot.Result != markdown || snapshot.ResultFormat != ResultFormatMarkdown {
		t.Fatalf("cleanup changed authoritative completed result: %#v %v", snapshot, err)
	}
	if !strings.Contains(snapshot.Error, "close failure") {
		t.Fatalf("physical cleanup failure not visible in terminal record: %#v", snapshot)
	}
	if !manager.IsIdempotentCanonicalCompletion(event) {
		t.Fatal("physical cleanup error broke terminal idempotence")
	}
}

func TestCancelledCleanupRetainsBothCancelAndCloseFailures(t *testing.T) {
	backend := &failingCleanupBackend{managerTestBackend: newManagerTestBackend("fail-cancel", 2)}
	manager, err := NewManager(ManagerOptions{DefaultBackend: backend.ID()})
	if err != nil {
		t.Fatal(err)
	}
	if err := manager.RegisterBackend(backend); err != nil {
		t.Fatal(err)
	}
	owner := OperatorController()
	created, err := manager.Spawn(t.Context(), owner, ManagedSpawnRequest{
		Input: SpawnInput{WorkspaceID: "ws_cancel_fail", Prompt: "cancel"},
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := manager.Cancel(t.Context(), owner, created.ID); err != nil {
		t.Fatal(err)
	}
	if err := manager.waitTerminalCleanup(context.Background()); err == nil ||
		!strings.Contains(err.Error(), "cancel failure") {
		t.Fatalf("cancel error missing from cleanup result: %v", err)
	}
	snapshot, err := manager.Get(context.Background(), owner, created.ID)
	if err != nil || snapshot.State != StateCancelled ||
		!strings.Contains(snapshot.Error, "cancel failure") ||
		!strings.Contains(snapshot.Error, "close failure") {
		t.Fatalf("cleanup failure diagnostics were discarded: %#v %v", snapshot, err)
	}
}

func TestTerminalCloseFailureIsRetriedWithoutReopeningAgent(t *testing.T) {
	backend := &transientTerminalCloseBackend{managerTestBackend: newManagerTestBackend("terminal-retry", 2)}
	manager, err := NewManager(ManagerOptions{
		DefaultBackend: backend.ID(), OrphanRetryInterval: time.Millisecond,
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := manager.RegisterBackend(backend); err != nil {
		t.Fatal(err)
	}
	owner := OperatorController()
	created, err := manager.Spawn(t.Context(), owner, ManagedSpawnRequest{
		Input: SpawnInput{WorkspaceID: "ws_terminal_retry", Prompt: "close after cancellation"},
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := manager.Cancel(t.Context(), owner, created.ID); err != nil {
		t.Fatal(err)
	}
	waitCleanupOutstanding(t, manager, 0)
	deadline := time.Now().Add(2 * time.Second)
	for {
		manager.reapOrphans()
		if backend.closeCalls.Load() >= 2 && manager.OrphanStats().Pending == 0 {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("terminal close was not retried: calls=%d orphans=%#v", backend.closeCalls.Load(), manager.OrphanStats())
		}
		time.Sleep(time.Millisecond)
	}
	state, err := manager.Get(t.Context(), owner, created.ID)
	if err != nil || state.State != StateCancelled || !strings.Contains(state.Error, "transient terminal close failure") {
		t.Fatalf("retry changed terminal authority or dropped cleanup diagnostics: %#v err=%v", state, err)
	}
}

func TestDefaultTerminalRetentionChurnKeepsNewest256Records(t *testing.T) {
	backend := newManagerTestBackend("churn", 4)
	manager := newTestManager(t, ManagerOptions{}, backend)
	owner := OperatorController()
	var first, last ID
	for i := 0; i < DefaultMaxTerminal+25; i++ {
		created, err := manager.Spawn(t.Context(), owner, ManagedSpawnRequest{
			Input: SpawnInput{WorkspaceID: "ws_churn", Prompt: fmt.Sprintf("turn %d", i)},
		})
		if err != nil {
			t.Fatal(err)
		}
		if i == 0 {
			first = created.ID
		}
		last = created.ID
		if _, err := manager.Cancel(t.Context(), owner, created.ID); err != nil {
			t.Fatal(err)
		}
		// Churn is sequential: assert that each physical handle is closed so
		// the result tests retention, not the independent physical safety cap.
		waitCleanupOutstanding(t, manager, 0)
	}
	if _, err := manager.Get(t.Context(), owner, first); !errors.Is(err, ErrAgentNotFound) {
		t.Fatalf("oldest evicted record did not return NotFound: %v", err)
	}
	got, err := manager.Get(t.Context(), owner, last)
	if err != nil || got.State != StateCancelled {
		t.Fatalf("latest terminal not available: %#v err=%v", got, err)
	}
	items, err := manager.List(t.Context(), owner)
	if err != nil || len(items) != DefaultMaxTerminal {
		t.Fatalf("default bounded terminal retention changed: len=%d err=%v", len(items), err)
	}
}
