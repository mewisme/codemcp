package agent

import (
	"context"
	"errors"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

type recoveryTestClock struct{ nanos atomic.Int64 }

func newRecoveryTestClock() *recoveryTestClock {
	clock := &recoveryTestClock{}
	clock.nanos.Store(time.Date(2026, 10, 9, 0, 0, 0, 0, time.UTC).UnixNano())
	return clock
}
func (clock *recoveryTestClock) Now() time.Time           { return time.Unix(0, clock.nanos.Load()).UTC() }
func (clock *recoveryTestClock) Advance(by time.Duration) { clock.nanos.Add(int64(by)) }

func claimedRecoveryAgent(t *testing.T, manager *Manager, owner Controller, session string) Snapshot {
	t.Helper()
	spawned := spawnTestAgent(t, manager, owner, "")
	credential, err := manager.IssueClaim(spawned.ID)
	if err != nil {
		t.Fatal(err)
	}
	if _, err = manager.ConsumeClaim(spawned.ID, credential.Token(), session); err != nil {
		t.Fatal(err)
	}
	manager.FinishClaimActivity(session)
	return spawned
}

func TestWatchdogRequiresClaimCompletedResponseAndNoInflightCalls(t *testing.T) {
	clock := newRecoveryTestClock()
	backend := newManagerTestBackend("test", 5)
	manager := newTestManager(t, ManagerOptions{Now: clock.Now}, backend)
	owner, _ := NewMCPController("parent")
	spawned := claimedRecoveryAgent(t, manager, owner, "child-stalled")
	initial, err := manager.Get(t.Context(), owner, spawned.ID)
	if err != nil {
		t.Fatal(err)
	}
	clock.Advance(10*time.Minute - time.Nanosecond)
	if count := manager.SweepStalled(); count != 0 {
		t.Fatalf("early sweep=%d", count)
	}
	binding, ok := manager.BeginToolCall("child-stalled")
	if !ok {
		t.Fatal("claimed child could not begin tool")
	}
	clock.Advance(45 * time.Minute)
	if count := manager.SweepStalled(); count != 0 {
		t.Fatalf("inflight sweep=%d", count)
	}
	mid, err := manager.Get(t.Context(), owner, spawned.ID)
	if err != nil || mid.InflightToolCalls != 1 || !mid.LastActivityAt.Equal(*initial.LastActivityAt) {
		t.Fatalf("inflight snapshot=%#v err=%v", mid, err)
	}
	manager.FinishToolCall(binding)
	if count := manager.SweepStalled(); count != 0 {
		t.Fatalf("just finished sweep=%d", count)
	}
	clock.Advance(10 * time.Minute)
	if count := manager.SweepStalled(); count != 1 {
		t.Fatalf("stalled sweep=%d", count)
	}
	if count := manager.SweepStalled(); count != 0 {
		t.Fatalf("duplicate sweep=%d", count)
	}
	stale, ok := manager.SessionBinding("child-stalled")
	if !ok || stale.Active || stale.AttemptGeneration != 1 {
		t.Fatalf("stale binding=%#v ok=%t", stale, ok)
	}
	if _, ok := manager.BeginToolCall("child-stalled"); ok {
		t.Fatal("stale tool admitted")
	}
	if err := manager.SaveCheckpoint("child-stalled", "stale checkpoint"); !errors.Is(err, ErrClaimRejected) {
		t.Fatalf("checkpoint error=%v", err)
	}
	if _, err := manager.IssueClaim(spawned.ID); !errors.Is(err, ErrClaimRejected) {
		t.Fatalf("recovery claim=%v", err)
	}
	recovered, err := manager.Get(t.Context(), owner, spawned.ID)
	if err != nil || recovered.State != StateWorking || recovered.AttemptGeneration != 2 || recovered.RecoveryState != RecoveryFencing ||
		recovered.InflightToolCalls != 0 || recovered.LastActivityAt != nil || recovered.ClaimedAt != nil ||
		!strings.Contains(recovered.RecoveryReason, "stopped returning tool responses") || recovered.Revision <= initial.Revision {
		t.Fatalf("recovery=%#v err=%v", recovered, err)
	}
	backend.setSnapshot(spawned.ID, BackendSnapshot{Phase: BackendPhaseFailed, Error: "old attempt"})
	manager.failBackend(spawned.ID, manager.entries[spawned.ID], 1, errors.New("late stale failure"))
	if err := manager.applyBackendSnapshot(spawned.ID, manager.entries[spawned.ID], 1, BackendSnapshot{Phase: BackendPhaseIdle, Result: "late stale result"}); err != nil {
		t.Fatal(err)
	}
	current, err := manager.Get(t.Context(), owner, spawned.ID)
	if err != nil || current.State != StateWorking || current.RecoveryState != RecoveryFencing || current.Revision != recovered.Revision {
		t.Fatalf("late backend changed fenced agent: %#v err=%v", current, err)
	}
	if _, err := manager.Send(t.Context(), owner, spawned.ID, Message{Content: "not idle"}); !errors.Is(err, ErrAgentBusy) {
		t.Fatalf("recovery send error=%v", err)
	}
}

func TestWatchdogRecoversUnclaimedAttemptsAndIgnoresCompletionPending(t *testing.T) {
	clock := newRecoveryTestClock()
	manager := newTestManager(t, ManagerOptions{Now: clock.Now}, newManagerTestBackend("test", 5))
	owner, _ := NewMCPController("parent")
	neverClaimed := spawnTestAgent(t, manager, owner, "")
	credential, err := manager.IssueClaim(neverClaimed.ID)
	if err != nil {
		t.Fatal(err)
	}
	claimedWithoutResponse := spawnTestAgent(t, manager, owner, "")
	second, err := manager.IssueClaim(claimedWithoutResponse.ID)
	if err != nil {
		t.Fatal(err)
	}
	if _, err = manager.ConsumeClaim(claimedWithoutResponse.ID, second.Token(), "not-finished-claim"); err != nil {
		t.Fatal(err)
	}
	pending := claimedRecoveryAgent(t, manager, owner, "completion-pending")
	if err := manager.ObserveAcceptedCompletion(CompletionEvent{AgentID: pending.ID, WorkspaceID: "ws_test", Status: StateCompleted}); err != nil {
		t.Fatal(err)
	}
	clock.Advance(24 * time.Hour)
	if got := manager.SweepStalled(); got != 2 {
		t.Fatalf("unclaimed attempts fenced=%d, want 2", got)
	}
	for _, id := range []ID{neverClaimed.ID, claimedWithoutResponse.ID} {
		snapshot, err := manager.Get(t.Context(), owner, id)
		if err != nil || snapshot.AttemptGeneration != 2 || snapshot.RecoveryState != RecoveryFencing ||
			!strings.Contains(snapshot.RecoveryReason, "did not complete its claim") {
			t.Fatalf("unexpected recovery %#v err=%v", snapshot, err)
		}
	}
	if _, err := manager.ConsumeClaim(neverClaimed.ID, credential.Token(), "expired-claim"); err == nil {
		t.Fatal("expired credential accepted")
	}
	completion, err := manager.Get(t.Context(), owner, pending.ID)
	if err != nil || completion.State != StateCompletionPending {
		t.Fatalf("completion=%#v err=%v", completion, err)
	}
}

func TestConcurrentWatchdogTicksHaveExactlyOneWinner(t *testing.T) {
	clock := newRecoveryTestClock()
	manager := newTestManager(t, ManagerOptions{Now: clock.Now}, newManagerTestBackend("test", 5))
	owner, _ := NewMCPController("parent")
	spawned := claimedRecoveryAgent(t, manager, owner, "concurrent-child")
	clock.Advance(11 * time.Minute)
	const callers = 64
	var wg sync.WaitGroup
	outcomes := make(chan int, callers)
	for range callers {
		wg.Add(1)
		go func() { defer wg.Done(); outcomes <- manager.SweepStalled() }()
	}
	wg.Wait()
	close(outcomes)
	transitions := 0
	for count := range outcomes {
		transitions += count
	}
	if transitions != 1 {
		t.Fatalf("fencing transitions=%d", transitions)
	}
	snapshot, err := manager.Get(t.Context(), owner, spawned.ID)
	if err != nil || snapshot.AttemptGeneration != 2 || snapshot.RecoveryState != RecoveryFencing {
		t.Fatalf("snapshot=%#v err=%v", snapshot, err)
	}
}

func TestWatchdogCancelAndCompletionRacesSerialize(t *testing.T) {
	for i := 0; i < 32; i++ {
		clock := newRecoveryTestClock()
		manager := newTestManager(t, ManagerOptions{Now: clock.Now}, newManagerTestBackend("test", 5))
		owner, _ := NewMCPController("parent")
		spawned := claimedRecoveryAgent(t, manager, owner, "racy-child")
		clock.Advance(11 * time.Minute)
		var wg sync.WaitGroup
		wg.Add(2)
		go func() { defer wg.Done(); manager.SweepStalled() }()
		var cancelErr error
		go func() { defer wg.Done(); _, cancelErr = manager.Cancel(context.Background(), owner, spawned.ID) }()
		wg.Wait()
		if cancelErr != nil {
			t.Fatal(cancelErr)
		}
		snapshot, err := manager.Get(t.Context(), owner, spawned.ID)
		if err != nil || snapshot.State != StateCancelled || snapshot.AttemptGeneration > 2 {
			t.Fatalf("cancel race=%#v err=%v", snapshot, err)
		}
		if binding, ok := manager.SessionBinding("racy-child"); !ok || binding.Active {
			t.Fatalf("cancel race leaked authority=%#v ok=%t", binding, ok)
		}
	}
	for i := 0; i < 32; i++ {
		clock := newRecoveryTestClock()
		manager := newTestManager(t, ManagerOptions{Now: clock.Now}, newManagerTestBackend("test", 5))
		owner, _ := NewMCPController("parent")
		spawned := claimedRecoveryAgent(t, manager, owner, "racy-completion")
		clock.Advance(11 * time.Minute)
		var wg sync.WaitGroup
		persisted := false
		var completionErr error
		wg.Add(2)
		go func() { defer wg.Done(); manager.SweepStalled() }()
		go func() {
			defer wg.Done()
			completionErr = manager.CommitAcceptedCompletion(CompletionEvent{
				AgentID: spawned.ID, WorkspaceID: "ws_test", Status: StateCompleted, AttemptGeneration: 1,
			}, func() error { persisted = true; return nil })
		}()
		wg.Wait()
		snapshot, err := manager.Get(t.Context(), owner, spawned.ID)
		if err != nil {
			t.Fatal(err)
		}
		if persisted {
			if completionErr != nil || snapshot.State != StateCompletionPending || snapshot.AttemptGeneration != 1 || snapshot.RecoveryState != RecoveryNone {
				t.Fatalf("accepted completion lost to watchdog: %#v err=%v", snapshot, completionErr)
			}
		} else if !errors.Is(completionErr, ErrClaimRejected) || snapshot.RecoveryState != RecoveryFencing || snapshot.AttemptGeneration != 2 {
			t.Fatalf("fenced completion persisted or revived: %#v err=%v", snapshot, completionErr)
		}
	}
}

func TestWatchdogLifecycleStopsBeforeShutdown(t *testing.T) {
	clock := newRecoveryTestClock()
	manager := newTestManager(t, ManagerOptions{Now: clock.Now, WatchdogInterval: time.Millisecond}, newManagerTestBackend("test", 5))
	owner, _ := NewMCPController("parent")
	spawned := claimedRecoveryAgent(t, manager, owner, "watched-child")
	if err := manager.StartWatchdog(); err != nil {
		t.Fatal(err)
	}
	if err := manager.StartWatchdog(); err != nil {
		t.Fatal(err)
	}
	clock.Advance(11 * time.Minute)
	deadline := time.After(2 * time.Second)
	for {
		snapshot, err := manager.Get(t.Context(), owner, spawned.ID)
		if err != nil {
			t.Fatal(err)
		}
		if snapshot.AttemptGeneration == 2 {
			break
		}
		select {
		case <-deadline:
			t.Fatal("watchdog did not fence claimed stale generation")
		case <-time.After(time.Millisecond):
		}
	}
	if err := manager.Shutdown(t.Context()); err != nil {
		t.Fatal(err)
	}
	if got := manager.SweepStalled(); got != 0 {
		t.Fatalf("post-shutdown watchdog sweep=%d", got)
	}
	if err := manager.StartWatchdog(); !errors.Is(err, ErrManagerClosed) {
		t.Fatalf("restart watchdog after shutdown=%v", err)
	}
	result, err := manager.Get(t.Context(), owner, spawned.ID)
	if err != nil || result.State != StateCancelled {
		t.Fatalf("shutdown result=%#v err=%v", result, err)
	}
}

func TestWatchdogExpiresIdleWithoutParentPolling(t *testing.T) {
	clock := newRecoveryTestClock()
	backend := newManagerTestBackend("test", 5)
	manager := newTestManager(t, ManagerOptions{
		Now: clock.Now, IdleTTL: time.Minute, WatchdogInterval: time.Millisecond,
	}, backend)
	owner, _ := NewMCPController("parent")
	spawned := claimedRecoveryAgent(t, manager, owner, "idle-child")
	backend.setSnapshot(spawned.ID, BackendSnapshot{Phase: BackendPhaseIdle})
	if snapshot, err := manager.Get(t.Context(), owner, spawned.ID); err != nil || snapshot.State != StateIdle {
		t.Fatalf("failed to enter idle: %#v %v", snapshot, err)
	}
	if err := manager.StartWatchdog(); err != nil {
		t.Fatal(err)
	}
	clock.Advance(2 * time.Minute)
	deadline := time.After(2 * time.Second)
	for {
		manager.mu.RLock()
		snapshot := manager.entries[spawned.ID].record.Snapshot()
		manager.mu.RUnlock()
		if snapshot.State == StateExpired {
			break
		}
		select {
		case <-deadline:
			t.Fatalf("watchdog did not expire unpolled idle agent: %#v", snapshot)
		case <-time.After(time.Millisecond):
		}
	}
}

func TestWatchdogExhaustedAttemptFailsAndReleasesBackend(t *testing.T) {
	clock := newRecoveryTestClock()
	backend := newManagerTestBackend("test", 5)
	manager := newTestManager(t, ManagerOptions{Now: clock.Now, MaxAttempts: 1}, backend)
	owner, _ := NewMCPController("parent")
	spawned := claimedRecoveryAgent(t, manager, owner, "exhausted-child")
	clock.Advance(10 * time.Minute)
	if count := manager.SweepStalled(); count != 1 {
		t.Fatalf("exhaustion sweep=%d", count)
	}
	snapshot, err := manager.Get(t.Context(), owner, spawned.ID)
	if err != nil || snapshot.State != StateFailed || snapshot.AttemptGeneration != 1 ||
		!strings.Contains(snapshot.Error, "recovery attempts exhausted") {
		t.Fatalf("exhausted agent=%#v err=%v", snapshot, err)
	}
	if count := manager.SweepStalled(); count != 0 {
		t.Fatalf("terminal agent retried=%d", count)
	}
	if binding, exists := manager.SessionBinding("exhausted-child"); !exists || binding.Active {
		t.Fatalf("exhausted child retained authority=%#v exists=%t", binding, exists)
	}
	waitOrphanCleanup(t, manager)
	_, _, cancels, closes := backend.counts()
	if cancels != 1 || closes != 1 {
		t.Fatalf("exhausted cleanup: cancel=%d close=%d", cancels, closes)
	}
}

func TestLateBackendGenerationCannotMutateHealthyReplacement(t *testing.T) {
	clock := newRecoveryTestClock()
	backend := newManagerTestBackend("test", 5)
	manager := newTestManager(t, ManagerOptions{Now: clock.Now}, backend)
	owner, _ := NewMCPController("parent")
	spawned := claimedRecoveryAgent(t, manager, owner, "old-child")
	clock.Advance(11 * time.Minute)
	if count := manager.SweepStalled(); count != 1 {
		t.Fatal("old generation was not fenced")
	}
	manager.mu.Lock()
	item := manager.entries[spawned.ID]
	// Simulate the new backend returning to healthy state; actual
	// replacement and re-claim belong to the subsequent recovery stage.
	item.record.RecoveryState = RecoveryNone
	before := item.record.Snapshot()
	manager.mu.Unlock()
	if err := manager.applyBackendSnapshot(spawned.ID, item, 1, BackendSnapshot{
		Phase: BackendPhaseIdle, Result: "delayed old-generation result",
	}); err != nil {
		t.Fatal(err)
	}
	manager.failBackend(spawned.ID, item, 1, errors.New("delayed old-generation failure"))
	after, err := manager.Get(t.Context(), owner, spawned.ID)
	if err != nil || after.State != StateWorking || after.Revision != before.Revision ||
		after.Result != "" || after.Error != "" || after.AttemptGeneration != 2 {
		t.Fatalf("late generation corrupted replacement: %#v err=%v", after, err)
	}
}
