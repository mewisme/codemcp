package agent

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"sync"
	"testing"
	"time"
)

type recoveryHandle struct{ generation uint64 }

type recoveryBackend struct {
	mu                 sync.Mutex
	manager            *Manager
	requests           []BackendSpawnRequest
	tokens             map[uint64]string
	events             []string
	fail               map[uint64]error
	spawnGate          <-chan struct{}
	spawnStarted       chan<- uint64
	claimBeforeFailure bool
	closeGate          <-chan struct{}
	closeFailures      int
	closeGeneration    uint64
	phase              BackendPhase
	sends              int
}

func (backend *recoveryBackend) ID() BackendID { return "recovery-test" }
func (*recoveryBackend) Ready(context.Context) (Readiness, error) {
	return Readiness{Available: true, Capacity: Capacity{MaxParallel: 5}}, nil
}
func (backend *recoveryBackend) Spawn(ctx context.Context, request BackendSpawnRequest) (Handle, error) {
	if err := ValidateBackendSpawnRequest(request); err != nil {
		return nil, err
	}
	credential, err := backend.manager.IssueClaim(request.AgentID)
	if err != nil {
		return nil, err
	}
	backend.mu.Lock()
	backend.requests = append(backend.requests, request)
	backend.tokens[request.AttemptGeneration] = credential.Token()
	backend.events = append(backend.events, fmt.Sprintf("spawn-%d", request.AttemptGeneration))
	failure := backend.fail[request.AttemptGeneration]
	claimBeforeFailure := backend.claimBeforeFailure
	gate := backend.spawnGate
	started := backend.spawnStarted
	backend.mu.Unlock()
	if request.AttemptGeneration > 1 && started != nil {
		select {
		case started <- request.AttemptGeneration:
		default:
		}
	}
	if request.AttemptGeneration > 1 && gate != nil {
		select {
		case <-ctx.Done():
			return nil, ctx.Err()
		case <-gate:
		}
	}
	if failure != nil && claimBeforeFailure {
		// Model a provider that launched a child and observed a successful
		// claim before reporting a backend creation failure.
		if _, err := backend.manager.ConsumeClaim(request.AgentID, credential.Token(),
			fmt.Sprintf("failed-generation-%d", request.AttemptGeneration)); err != nil {
			return nil, err
		}
	}
	if failure != nil {
		return nil, failure
	}
	return recoveryHandle{generation: request.AttemptGeneration}, nil
}
func (backend *recoveryBackend) Send(context.Context, Handle, Message) error {
	backend.mu.Lock()
	backend.sends++
	backend.mu.Unlock()
	return nil
}
func (backend *recoveryBackend) Snapshot(context.Context, Handle) (BackendSnapshot, error) {
	backend.mu.Lock()
	defer backend.mu.Unlock()
	return BackendSnapshot{Phase: backend.phase, Result: "replacement result"}, nil
}
func (backend *recoveryBackend) Cancel(_ context.Context, handle Handle) error {
	backend.mu.Lock()
	backend.events = append(backend.events, fmt.Sprintf("cancel-%d", handle.(recoveryHandle).generation))
	backend.mu.Unlock()
	return nil
}
func (backend *recoveryBackend) Close(ctx context.Context, handle Handle) error {
	backend.mu.Lock()
	generation := handle.(recoveryHandle).generation
	backend.events = append(backend.events, fmt.Sprintf("close-%d", generation))
	gate, blocked := backend.closeGate, backend.closeGeneration == generation
	shouldFail := backend.closeFailures > 0 && blocked
	if shouldFail {
		backend.closeFailures--
	}
	backend.mu.Unlock()
	if gate != nil && blocked {
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-gate:
		}
	}
	if shouldFail {
		return errors.New("injected physical cleanup failure")
	}
	return nil
}
func (backend *recoveryBackend) state() ([]BackendSpawnRequest, map[uint64]string, []string, int) {
	backend.mu.Lock()
	defer backend.mu.Unlock()
	requests := append([]BackendSpawnRequest(nil), backend.requests...)
	tokens := make(map[uint64]string, len(backend.tokens))
	for generation, token := range backend.tokens {
		tokens[generation] = token
	}
	return requests, tokens, append([]string(nil), backend.events...), backend.sends
}

func newRecoveryFixture(t *testing.T, options ManagerOptions) (*Manager, *recoveryBackend, *recoveryTestClock, Controller, Snapshot) {
	t.Helper()
	clock := newRecoveryTestClock()
	options.Now = clock.Now
	options.DefaultBackend = "recovery-test"
	if options.RetryBackoff == 0 {
		options.RetryBackoff = time.Millisecond
	}
	if options.MaxRetryBackoff == 0 {
		options.MaxRetryBackoff = 8 * time.Millisecond
	}
	if options.WatchdogInterval == 0 {
		options.WatchdogInterval = time.Millisecond
	}
	manager, err := NewManager(options)
	if err != nil {
		t.Fatal(err)
	}
	backend := &recoveryBackend{manager: manager, tokens: map[uint64]string{}, fail: map[uint64]error{}, phase: BackendPhaseWorking}
	if err = manager.RegisterBackend(backend); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		manager.mu.RLock()
		closed := manager.closed
		manager.mu.RUnlock()
		if closed {
			return
		}
		if err := manager.Shutdown(context.Background()); err != nil {
			t.Error(err)
		}
	})
	owner, _ := NewMCPController("parent")
	spawned, err := manager.Spawn(t.Context(), owner, ManagedSpawnRequest{
		Input: SpawnInput{WorkspaceID: "ws_test", Prompt: "Original delegated task: implement feature", Backend: "recovery-test", Model: "model-test", Effort: "high", ConnectorName: "HWSL"},
	})
	if err != nil {
		t.Fatal(err)
	}
	_, tokens, _, _ := backend.state()
	if _, err = manager.ConsumeClaim(spawned.ID, tokens[1], "child-generation-1"); err != nil {
		t.Fatal(err)
	}
	manager.FinishClaimActivity("child-generation-1")
	return manager, backend, clock, owner, spawned
}

func waitRecoveryState(t *testing.T, manager *Manager, owner Controller, id ID, ready func(Snapshot) bool) Snapshot {
	t.Helper()
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		snapshot, err := manager.Get(t.Context(), owner, id)
		if err != nil {
			t.Fatal(err)
		}
		if ready(snapshot) {
			return snapshot
		}
		time.Sleep(time.Millisecond)
	}
	snapshot, _ := manager.Get(t.Context(), owner, id)
	t.Fatalf("timed out waiting for recovery: %#v", snapshot)
	return Snapshot{}
}

func waitOrphanCleanup(t *testing.T, manager *Manager) {
	t.Helper()
	deadline := time.Now().Add(3 * time.Second)
	for {
		stats := manager.OrphanStats()
		if stats.Pending == 0 {
			return
		}
		if time.Now().After(deadline) {
			t.Fatalf("orphan cleanup timed out: %#v", stats)
		}
		time.Sleep(time.Millisecond)
	}
}

func TestRetryReusesAgentIDWithFreshBackendCredentialAndBoundedContinuation(t *testing.T) {
	manager, backend, clock, owner, spawned := newRecoveryFixture(t, ManagerOptions{})
	if err := manager.SaveCheckpoint("child-generation-1", "Reviewed service boundaries and updated implementation"); err != nil {
		t.Fatal(err)
	}
	binding, ok := manager.BeginToolCall("child-generation-1")
	if !ok {
		t.Fatal("failed to begin a trusted child tool call")
	}
	manager.RecordToolFact(binding, "git_commit: completed successfully")
	manager.FinishToolCall(binding)
	initial, err := manager.Get(t.Context(), owner, spawned.ID)
	if err != nil {
		t.Fatal(err)
	}
	clock.Advance(11 * time.Minute)
	if count := manager.SweepStalled(); count != 1 {
		t.Fatalf("stalled=%d", count)
	}
	fenced, err := manager.Wait(t.Context(), owner, spawned.ID, initial.Revision, time.Second)
	if err != nil || fenced.ID != spawned.ID || fenced.AttemptGeneration != 2 || fenced.Revision <= initial.Revision {
		t.Fatalf("parent wait continuity: %#v err=%v", fenced, err)
	}
	if _, err := manager.Send(t.Context(), owner, spawned.ID, Message{Content: "follow-up during recovery"}); !errors.Is(err, ErrAgentBusy) {
		t.Fatalf("send while recovering: %v", err)
	}
	manager.scheduleRecoveries()
	manager.scheduleRecoveries()
	recovered := waitRecoveryState(t, manager, owner, spawned.ID, func(s Snapshot) bool { return s.AttemptGeneration == 2 && s.RecoveryState == RecoveryNone })
	if recovered.ID != spawned.ID || recovered.Turn != spawned.Turn || recovered.State != StateWorking {
		t.Fatalf("replacement broke controller identity: %#v", recovered)
	}
	requests, tokens, _, _ := backend.state()
	if len(requests) != 2 || requests[0].AttemptGeneration != 1 || requests[1].AttemptGeneration != 2 {
		t.Fatalf("attempt requests=%#v", requests)
	}
	if requests[1].AgentID != spawned.ID || requests[1].Prompt != requests[0].Prompt ||
		requests[1].WorkspaceID != requests[0].WorkspaceID || requests[1].Model != requests[0].Model || requests[1].Effort != "high" ||
		requests[0].ConnectorName != "HWSL" || requests[1].ConnectorName != requests[0].ConnectorName ||
		!strings.Contains(requests[1].Continuation, "Reviewed service boundaries") ||
		!strings.Contains(requests[1].Continuation, "git_commit: completed successfully") ||
		strings.Contains(requests[1].Continuation, "Original delegated task") {
		t.Fatalf("unsafe or incomplete recovery input: %#v", requests[1])
	}
	if len(requests[1].Continuation) > MaxContinuationContextBytes {
		t.Fatal("continuation input exceeds bound")
	}
	waitOrphanCleanup(t, manager)
	_, _, events, _ := backend.state()
	if !strings.Contains(strings.Join(events, ","), "close-1") {
		t.Fatalf("old attempt was not reaped: %v", events)
	}
	if tokens[1] == tokens[2] || len(tokens[2]) != 43 {
		t.Fatal("retry did not issue fresh 256-bit claim")
	}
	if _, err := manager.ConsumeClaim(spawned.ID, tokens[2], "child-generation-1"); !errors.Is(err, ErrSessionBound) {
		t.Fatalf("stale session reclaimed new attempt: %v", err)
	}
	if _, err := manager.ConsumeClaim(spawned.ID, tokens[2], "child-generation-2"); err != nil {
		t.Fatal(err)
	}
	manager.FinishClaimActivity("child-generation-2")
	if old, exists := manager.SessionBinding("child-generation-1"); !exists || old.Active {
		t.Fatalf("stale binding active: %#v", old)
	}
	if err := manager.SaveCheckpoint("child-generation-1", "overwrite new generation"); !errors.Is(err, ErrClaimRejected) {
		t.Fatalf("stale checkpoint: %v", err)
	}
	if err := manager.SaveCheckpoint("child-generation-2", "fresh progress"); err != nil {
		t.Fatal(err)
	}
	journal, _, err := manager.Continuation(spawned.ID)
	if err != nil || journal != "fresh progress" {
		t.Fatalf("checkpoint preservation: %q %v", journal, err)
	}
	backend.mu.Lock()
	backend.phase = BackendPhaseIdle
	backend.mu.Unlock()
	idle, err := manager.Get(t.Context(), owner, spawned.ID)
	if err != nil || idle.State != StateIdle {
		t.Fatalf("new backend could not become idle: %#v err=%v", idle, err)
	}
	if _, err := manager.Send(t.Context(), owner, spawned.ID, Message{Content: "healthy follow-up"}); err != nil {
		t.Fatal(err)
	}
	_, _, _, sends := backend.state()
	if sends != 1 {
		t.Fatalf("follow-up did not use recovered handle: sends=%d", sends)
	}
}

func TestRecoveryRetriesFailedSpawnsAndExhaustsBudget(t *testing.T) {
	manager, backend, clock, owner, spawned := newRecoveryFixture(t, ManagerOptions{})
	backend.mu.Lock()
	backend.fail[2] = errors.New("transient create failure")
	backend.fail[3] = errors.New("second create failure")
	backend.claimBeforeFailure = true
	backend.mu.Unlock()
	clock.Advance(11 * time.Minute)
	if manager.SweepStalled() != 1 {
		t.Fatal("missing initial fence")
	}
	manager.scheduleRecoveries()
	failed := waitRecoveryState(t, manager, owner, spawned.ID, func(s Snapshot) bool { return s.State == StateFailed })
	if failed.ID != spawned.ID || failed.AttemptGeneration != 3 ||
		!strings.Contains(failed.Error, "retry attempts exhausted") ||
		!strings.Contains(failed.Error, "second create failure") || failed.Revision > 16 {
		t.Fatalf("unbounded/inaccurate exhaustion: %#v", failed)
	}
	requests, tokens, _, _ := backend.state()
	if len(requests) != 3 || len(tokens) != 3 || tokens[1] == tokens[2] || tokens[2] == tokens[3] {
		t.Fatalf("retry attempts and credentials: requests=%d tokens=%d", len(requests), len(tokens))
	}
	for _, generation := range []uint64{2, 3} {
		if binding, ok := manager.SessionBinding(fmt.Sprintf("failed-generation-%d", generation)); !ok || binding.Active {
			t.Fatalf("failed attempt %d retained claimed authority: %#v exists=%t", generation, binding, ok)
		}
	}
	waitOrphanCleanup(t, manager)
	_, _, events, _ := backend.state()
	if !strings.Contains(strings.Join(events, ","), "close-1") {
		t.Fatalf("stale handle was not reaped: %v", events)
	}
	manager.scheduleRecoveries()
	if manager.SweepStalled() != 0 {
		t.Fatal("terminal agent was retried")
	}
	if _, ok := manager.BeginToolCall("child-generation-1"); ok {
		t.Fatal("exhausted child retained authority")
	}
	if delay := manager.retryDelay(2); delay != time.Millisecond {
		t.Fatalf("first backoff=%v", delay)
	}
	if delay := manager.retryDelay(3); delay != 2*time.Millisecond {
		t.Fatalf("second backoff=%v", delay)
	}
	if delay := manager.retryDelay(20); delay != manager.maxRetryBackoff {
		t.Fatalf("uncapped backoff=%v", delay)
	}
}

func TestRepeatedClaimedStallsDoNotGrowContinuation(t *testing.T) {
	manager, backend, clock, owner, spawned := newRecoveryFixture(t, ManagerOptions{})
	if err := manager.SaveCheckpoint("child-generation-1", strings.Repeat("A", MaxCheckpointBytes)); err != nil {
		t.Fatal(err)
	}
	first, ok := manager.BeginToolCall("child-generation-1")
	if !ok {
		t.Fatal("missing first binding")
	}
	for i := 0; i < MaxContinuationFacts+9; i++ {
		manager.RecordToolFact(first, strings.Repeat("f", MaxContinuationFactBytes))
	}
	manager.FinishToolCall(first)
	for generation := uint64(2); generation <= 3; generation++ {
		clock.Advance(11 * time.Minute)
		if count := manager.SweepStalled(); count != 1 {
			t.Fatalf("stall gen%d count=%d", generation, count)
		}
		manager.scheduleRecoveries()
		waitRecoveryState(t, manager, owner, spawned.ID, func(s Snapshot) bool { return s.AttemptGeneration == generation && s.RecoveryState == RecoveryNone })
		_, tokens, _, _ := backend.state()
		session := fmt.Sprintf("child-generation-%d", generation)
		if _, err := manager.ConsumeClaim(spawned.ID, tokens[generation], session); err != nil {
			t.Fatal(err)
		}
		manager.FinishClaimActivity(session)
	}
	requests, _, _, _ := backend.state()
	if len(requests) != 3 || len(requests[1].Continuation) != len(requests[2].Continuation) ||
		requests[1].Continuation != requests[2].Continuation ||
		len(requests[2].Continuation) > MaxContinuationContextBytes {
		t.Fatalf("retries compounded continuation: lengths=%d/%d", len(requests[1].Continuation), len(requests[2].Continuation))
	}
	clock.Advance(11 * time.Minute)
	if count := manager.SweepStalled(); count != 1 {
		t.Fatalf("last-generation exhaustion=%d", count)
	}
	if snapshot, err := manager.Get(t.Context(), owner, spawned.ID); err != nil || snapshot.State != StateFailed ||
		snapshot.AttemptGeneration != 3 {
		t.Fatalf("final generation=%#v err=%v", snapshot, err)
	}
}

func TestCancelOrShutdownStopsRecoveryReplacement(t *testing.T) {
	for _, action := range []string{"cancel-backoff", "cancel-spawn", "shutdown-spawn"} {
		t.Run(action, func(t *testing.T) {
			options := ManagerOptions{}
			if action == "cancel-backoff" {
				options.RetryBackoff = 150 * time.Millisecond
				options.MaxRetryBackoff = 200 * time.Millisecond
			}
			manager, backend, clock, owner, spawned := newRecoveryFixture(t, options)
			gate := make(chan struct{})
			started := make(chan uint64, 1)
			if action != "cancel-backoff" {
				backend.mu.Lock()
				backend.spawnGate = gate
				backend.spawnStarted = started
				backend.mu.Unlock()
			}
			clock.Advance(11 * time.Minute)
			if manager.SweepStalled() != 1 {
				t.Fatal("missing fence")
			}
			manager.scheduleRecoveries()
			if action == "cancel-backoff" {
				waitRecoveryState(t, manager, owner, spawned.ID, func(s Snapshot) bool { return s.RecoveryState == RecoveryBackoff })
			} else {
				select {
				case generation := <-started:
					if generation != 2 {
						t.Fatalf("started generation=%d", generation)
					}
				case <-time.After(2 * time.Second):
					t.Fatal("retry spawn never started")
				}
			}
			if _, err := manager.Send(t.Context(), owner, spawned.ID, Message{Content: "must not queue during recovery"}); !errors.Is(err, ErrAgentBusy) {
				t.Fatalf("send during recovery was not rejected: %v", err)
			}
			if action == "shutdown-spawn" {
				if err := manager.Shutdown(t.Context()); err != nil {
					t.Fatal(err)
				}
			} else {
				if _, err := manager.Cancel(t.Context(), owner, spawned.ID); err != nil {
					t.Fatal(err)
				}
			}
			close(gate)
			if action == "cancel-backoff" {
				time.Sleep(160 * time.Millisecond)
			}
			current, err := manager.Get(t.Context(), owner, spawned.ID)
			if err != nil || current.State != StateCancelled {
				t.Fatalf("cancelled recovery=%#v err=%v", current, err)
			}
			requests, _, _, _ := backend.state()
			if action == "cancel-backoff" && len(requests) != 1 {
				t.Fatalf("cancelled backoff spawned=%d", len(requests))
			}
			if action != "cancel-backoff" && len(requests) != 2 {
				t.Fatalf("cancelled spawn attempts=%d", len(requests))
			}
		})
	}
}

func TestBackendStartupRejectsFencedGenerationAfterReplacement(t *testing.T) {
	manager, _, clock, owner, spawned := newRecoveryFixture(t, ManagerOptions{})
	clock.Advance(11 * time.Minute)
	if manager.SweepStalled() != 1 {
		t.Fatal("watchdog failed to fence old backend")
	}
	manager.scheduleRecoveries()
	waitRecoveryState(t, manager, owner, spawned.ID, func(s Snapshot) bool {
		return s.AttemptGeneration == 2 && s.RecoveryState == RecoveryNone
	})
	if err := manager.WaitBackendAttemptRunnable(t.Context(), spawned.ID, 1); !errors.Is(err, ErrClaimRejected) {
		t.Fatalf("previous-generation startup regained backend authority: %v", err)
	}
	if err := manager.WaitBackendAttemptRunnable(t.Context(), spawned.ID, 2); err != nil {
		t.Fatalf("current-generation startup failed: %v", err)
	}
}

func TestOrphanCleanupDoesNotDelayReplacement(t *testing.T) {
	manager, backend, clock, owner, spawned := newRecoveryFixture(t, ManagerOptions{
		MaxOrphans: 1, OrphanCleanupTimeout: time.Second,
	})
	gate := make(chan struct{})
	backend.mu.Lock()
	backend.closeGate = gate
	backend.closeGeneration = 1
	backend.mu.Unlock()
	clock.Advance(11 * time.Minute)
	if manager.SweepStalled() != 1 {
		t.Fatal("no fenced generation")
	}
	manager.scheduleRecoveries()
	replacement := waitRecoveryState(t, manager, owner, spawned.ID, func(s Snapshot) bool {
		return s.AttemptGeneration == 2 && s.RecoveryState == RecoveryNone
	})
	manager.mu.RLock()
	logicalCount := manager.activeCountLocked()
	manager.mu.RUnlock()
	if replacement.ID != spawned.ID || logicalCount != 1 {
		t.Fatalf("orphan consumed normal logical capacity: %#v", replacement)
	}
	stats := manager.OrphanStats()
	if stats.Pending != 1 || stats.Ceiling != 1 {
		t.Fatalf("orphan safety budget=%#v", stats)
	}
	close(gate)
	waitOrphanCleanup(t, manager)
	if _, err := manager.Get(t.Context(), owner, spawned.ID); err != nil {
		t.Fatal(err)
	}
}

func TestOrphanCeilingDelaysPhysicalAttemptsInsteadOfLeakingSurfaces(t *testing.T) {
	manager, backend, clock, owner, first := newRecoveryFixture(t, ManagerOptions{
		MaxOrphans: 1, OrphanCleanupTimeout: time.Second,
	})
	second, err := manager.Spawn(t.Context(), owner, ManagedSpawnRequest{
		Input: SpawnInput{WorkspaceID: "ws_test", Prompt: "independent child", Backend: "recovery-test"},
	})
	if err != nil {
		t.Fatal(err)
	}
	_, tokens, _, _ := backend.state()
	if _, err := manager.ConsumeClaim(second.ID, tokens[1], "other-child"); err != nil {
		t.Fatal(err)
	}
	manager.FinishClaimActivity("other-child")
	gate := make(chan struct{})
	backend.mu.Lock()
	backend.closeGate = gate
	backend.closeGeneration = 1
	backend.mu.Unlock()
	clock.Advance(11 * time.Minute)
	if count := manager.SweepStalled(); count != 2 {
		t.Fatalf("fenced=%d", count)
	}
	manager.scheduleRecoveries()
	if stats := manager.OrphanStats(); stats.Pending != 1 {
		t.Fatalf("exceeded orphan safety ceiling: %#v", stats)
	}
	deadline := time.Now().Add(3 * time.Second)
	for {
		a, _ := manager.Get(t.Context(), owner, first.ID)
		b, _ := manager.Get(t.Context(), owner, second.ID)
		if (a.RecoveryState == RecoveryNone && a.AttemptGeneration == 2) ||
			(b.RecoveryState == RecoveryNone && b.AttemptGeneration == 2) {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("first replacement stalled: %#v %#v", a, b)
		}
		time.Sleep(time.Millisecond)
	}
	close(gate)
	waitOrphanCleanup(t, manager)
	manager.scheduleRecoveries()
	waitRecoveryState(t, manager, owner, first.ID, func(s Snapshot) bool { return s.AttemptGeneration == 2 && s.RecoveryState == RecoveryNone })
	waitRecoveryState(t, manager, owner, second.ID, func(s Snapshot) bool { return s.AttemptGeneration == 2 && s.RecoveryState == RecoveryNone })
	if stats := manager.OrphanStats(); stats.Pending > 1 {
		t.Fatalf("orphan ceiling exceeded: %#v", stats)
	}
}

func TestFailedOrphanCleanupIsReapedWithoutBlockingAgent(t *testing.T) {
	manager, backend, clock, owner, spawned := newRecoveryFixture(t, ManagerOptions{
		MaxOrphans: 1, OrphanRetryInterval: time.Second,
	})
	backend.mu.Lock()
	backend.closeGeneration = 1
	backend.closeFailures = 1
	backend.mu.Unlock()
	clock.Advance(11 * time.Minute)
	if manager.SweepStalled() != 1 {
		t.Fatal("missing fencing")
	}
	manager.scheduleRecoveries()
	waitRecoveryState(t, manager, owner, spawned.ID, func(s Snapshot) bool { return s.AttemptGeneration == 2 && s.RecoveryState == RecoveryNone })
	deadline := time.Now().Add(3 * time.Second)
	for {
		stats := manager.OrphanStats()
		if stats.Pending == 1 && stats.CleanupFailures == 1 && stats.Cleaning == 0 {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("expected retriable orphan failure: %#v", stats)
		}
		time.Sleep(time.Millisecond)
	}
	clock.Advance(2 * time.Second)
	manager.reapOrphans()
	waitOrphanCleanup(t, manager)
	if current, err := manager.Get(t.Context(), owner, spawned.ID); err != nil || current.State != StateWorking || current.AttemptGeneration != 2 {
		t.Fatalf("orphan retry corrupted replacement: %#v err=%v", current, err)
	}
}

func TestShutdownBoundsOrphanCleanupAndRevokesRecoveryAuthority(t *testing.T) {
	manager, backend, clock, owner, spawned := newRecoveryFixture(t, ManagerOptions{
		MaxOrphans: 1, OrphanCleanupTimeout: 25 * time.Millisecond,
	})
	gate := make(chan struct{})
	backend.mu.Lock()
	backend.closeGate = gate
	backend.closeGeneration = 1
	backend.mu.Unlock()
	clock.Advance(11 * time.Minute)
	if manager.SweepStalled() != 1 {
		t.Fatal("old attempt not fenced")
	}
	manager.scheduleRecoveries()
	waitRecoveryState(t, manager, owner, spawned.ID, func(s Snapshot) bool { return s.AttemptGeneration == 2 && s.RecoveryState == RecoveryNone })
	if stats := manager.OrphanStats(); stats.Pending != 1 {
		t.Fatalf("orphan not tracked: %#v", stats)
	}
	started := time.Now()
	err := manager.Shutdown(context.Background())
	if !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("physical cleanup refusal was not reported: %v", err)
	}
	if elapsed := time.Since(started); elapsed > time.Second {
		t.Fatalf("runtime shutdown blocked behind orphan provider: %v", elapsed)
	}
	snapshot, getErr := manager.Get(t.Context(), owner, spawned.ID)
	if getErr != nil || snapshot.State != StateCancelled {
		t.Fatalf("shutdown retained active agent: %#v err=%v", snapshot, getErr)
	}
	if session, exists := manager.SessionBinding("child-generation-1"); exists && session.Active {
		t.Fatal("shutdown retained previous-generation claim authority")
	}
	close(gate)
	if err := manager.drainOrphans(context.Background()); err != nil {
		t.Fatalf("released orphan was not drainable: %v", err)
	}
	if stats := manager.OrphanStats(); stats.Pending != 0 {
		t.Fatalf("shutdown orphan still tracked: %#v", stats)
	}
}
