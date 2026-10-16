package agent

import (
	"context"
	"errors"
	"strings"
	"sync"
	"testing"
	"time"
)

func TestUnclaimedAttemptFencesAndRetriesAtConfiguredDeadline(t *testing.T) {
	clock := newRecoveryTestClock()
	backend := newManagerTestBackend("test", 5)
	manager := newTestManager(t, ManagerOptions{
		Now: clock.Now, ClaimTTL: 20 * time.Second,
		UnclaimedTimeout: 20 * time.Second, RetryBackoff: time.Millisecond,
		MaxRetryBackoff: 5 * time.Millisecond,
	}, backend)
	owner, _ := NewMCPController("parent")
	spawned := spawnTestAgent(t, manager, owner, "")
	credential, err := manager.IssueClaim(spawned.ID)
	if err != nil {
		t.Fatal(err)
	}
	initial, err := manager.Get(t.Context(), owner, spawned.ID)
	if err != nil || initial.AttemptStartedAt == nil || initial.ClaimedAt != nil {
		t.Fatalf("initial unclaimed attempt=%#v err=%v", initial, err)
	}
	clock.Advance(20*time.Second - time.Nanosecond)
	if got := manager.SweepStalled(); got != 0 {
		t.Fatalf("premature unclaimed timeout=%d", got)
	}
	clock.Advance(time.Nanosecond)
	if got := manager.SweepStalled(); got != 1 {
		t.Fatalf("unclaimed timeout=%d", got)
	}
	if got := manager.SweepStalled(); got != 0 {
		t.Fatalf("duplicate fencing=%d", got)
	}
	fenced, err := manager.Get(t.Context(), owner, spawned.ID)
	if err != nil || fenced.ID != spawned.ID || fenced.AttemptGeneration != 2 ||
		fenced.RecoveryState != RecoveryFencing || fenced.AttemptStartedAt != nil ||
		!strings.Contains(fenced.RecoveryReason, "did not complete its claim") {
		t.Fatalf("fenced unclaimed agent=%#v err=%v", fenced, err)
	}
	if _, err := manager.ConsumeClaim(spawned.ID, credential.Token(), "expired-old-child"); !errors.Is(err, ErrClaimRejected) {
		t.Fatalf("stale claim accepted: %v", err)
	}
	manager.scheduleRecoveries()
	waitRecoveryState(t, manager, owner, spawned.ID, func(s Snapshot) bool {
		return s.AttemptGeneration == 2 && s.RecoveryState == RecoveryNone
	})
	newCredential, err := manager.IssueClaim(spawned.ID)
	if err != nil {
		t.Fatal(err)
	}
	if _, err = manager.ConsumeClaim(spawned.ID, newCredential.Token(), "replacement-child"); err != nil {
		t.Fatalf("replacement could not claim: %v", err)
	}
	manager.FinishClaimActivity("replacement-child")
	current, err := manager.Get(t.Context(), owner, spawned.ID)
	if err != nil || current.ID != spawned.ID || current.AttemptGeneration != 2 ||
		current.ClaimedAt == nil || current.LastActivityAt == nil {
		t.Fatalf("replacement claim=%#v err=%v", current, err)
	}
}

func TestProviderFinalWithoutClaimFencesAfterGraceAndRejectsStaleClaim(t *testing.T) {
	clock := newRecoveryTestClock()
	backend := newManagerTestBackend("test", 5)
	manager := newTestManager(t, ManagerOptions{Now: clock.Now, RetryBackoff: time.Millisecond}, backend)
	owner, _ := NewMCPController("parent")
	spawned := spawnTestAgent(t, manager, owner, "")
	credential, err := manager.IssueClaim(spawned.ID)
	if err != nil {
		t.Fatal(err)
	}
	manager.ObserveUnclaimedBackendFinal(spawned.ID, 1)
	if fenced := manager.SweepStalled(); fenced != 0 {
		t.Fatalf("provider final fenced before claim grace: %d", fenced)
	}
	clock.Advance(UnclaimedFinalGrace)
	if fenced := manager.SweepStalled(); fenced != 1 {
		t.Fatalf("final evidence did not fence after grace: %d", fenced)
	}
	fenced, err := manager.Get(t.Context(), owner, spawned.ID)
	if err != nil || fenced.AttemptGeneration != 2 ||
		!strings.Contains(fenced.RecoveryReason, "without a successful claim") {
		t.Fatalf("provider final did not fence unclaimed attempt: %#v err=%v", fenced, err)
	}
	if _, err := manager.ConsumeClaim(spawned.ID, credential.Token(), "stale-session"); !errors.Is(err, ErrClaimRejected) {
		t.Fatalf("old token remained valid: %v", err)
	}
	manager.ObserveUnclaimedBackendFinal(spawned.ID, 1)
	current, err := manager.Get(t.Context(), owner, spawned.ID)
	if err != nil || current.AttemptGeneration != 2 {
		t.Fatalf("stale final changed generation: %#v err=%v", current, err)
	}
}

func TestProviderFinalWithoutClaimExhaustsWithoutWaitingForTimeout(t *testing.T) {
	clock := newRecoveryTestClock()
	backend := newManagerTestBackend("test", 5)
	manager := newTestManager(t, ManagerOptions{Now: clock.Now, MaxAttempts: 1}, backend)
	owner, _ := NewMCPController("parent")
	spawned := spawnTestAgent(t, manager, owner, "")
	manager.ObserveUnclaimedBackendFinal(spawned.ID, 1)
	clock.Advance(UnclaimedFinalGrace)
	if fenced := manager.SweepStalled(); fenced != 1 {
		t.Fatalf("unclaimed final did not exhaust after grace: %d", fenced)
	}
	failed, err := manager.Get(t.Context(), owner, spawned.ID)
	if err != nil || failed.State != StateFailed || failed.AttemptGeneration != 1 ||
		!strings.Contains(failed.Error, "without a successful claim") {
		t.Fatalf("unclaimed final was not terminal: %#v err=%v", failed, err)
	}
	waitOrphanCleanup(t, manager)
	_, _, cancels, closes := backend.counts()
	if cancels != 1 || closes != 1 {
		t.Fatalf("backend handle not reclaimed: cancel=%d close=%d", cancels, closes)
	}
}

func TestProviderFinalDoesNotFenceSuccessfullyClaimedSession(t *testing.T) {
	manager := newTestManager(t, ManagerOptions{}, newManagerTestBackend("test", 5))
	owner, _ := NewMCPController("parent")
	spawned := claimedRecoveryAgent(t, manager, owner, "claimed-child")
	manager.ObserveUnclaimedBackendFinal(spawned.ID, 1)
	state, err := manager.Get(t.Context(), owner, spawned.ID)
	if err != nil || state.AttemptGeneration != 1 || state.RecoveryState != RecoveryNone || state.State != StateWorking {
		t.Fatalf("claimed session incorrectly fenced: %#v err=%v", state, err)
	}
}

func TestUnclaimedAgentCannotKeepCapacityByDisplayingProviderActivity(t *testing.T) {
	clock := newRecoveryTestClock()
	manager := newTestManager(t, ManagerOptions{Now: clock.Now}, newManagerTestBackend("test", 5))
	owner, _ := NewMCPController("parent")
	spawned := spawnTestAgent(t, manager, owner, "")
	clock.Advance(time.Minute)
	manager.ObserveBackendLiveness(spawned.ID, 1, true, true)
	clock.Advance(manager.unclaimedTimeout - time.Minute)
	manager.ObserveBackendLiveness(spawned.ID, 1, true, true)
	if fenced := manager.SweepStalled(); fenced != 1 {
		t.Fatalf("unclaimed provider escaped claim deadline: %d", fenced)
	}
	state, err := manager.Get(t.Context(), owner, spawned.ID)
	if err != nil || state.AttemptGeneration != 2 || state.ProviderActive ||
		state.ProviderObservedAt != nil || state.ProviderProgressAt != nil {
		t.Fatalf("unclaimed provider survived fence: %#v err=%v", state, err)
	}
}

func TestUnclaimedDeadlineRejectsStillCryptographicallyValidToken(t *testing.T) {
	clock := newRecoveryTestClock()
	manager := newTestManager(t, ManagerOptions{
		Now: clock.Now, ClaimTTL: 30 * time.Second, UnclaimedTimeout: 20 * time.Second,
	}, newManagerTestBackend("test", 5))
	owner, _ := NewMCPController("parent")
	spawned := spawnTestAgent(t, manager, owner, "")
	token, err := manager.IssueClaim(spawned.ID)
	if err != nil {
		t.Fatal(err)
	}
	clock.Advance(20 * time.Second)
	if _, err = manager.ConsumeClaim(spawned.ID, token.Token(), "late-claim"); !errors.Is(err, ErrClaimRejected) {
		t.Fatalf("claim past generation deadline accepted: %v", err)
	}
	if _, err = manager.IssueClaim(spawned.ID); !errors.Is(err, ErrClaimRejected) {
		t.Fatalf("fresh token bypassed generation deadline: %v", err)
	}
	if count := manager.SweepStalled(); count != 1 {
		t.Fatalf("expired unclaimed generation was not fenced: %d", count)
	}
}

func TestUnclaimedBrowserTurnEndingIdleCannotEvadeWatchdog(t *testing.T) {
	clock := newRecoveryTestClock()
	backend := newManagerTestBackend("test", 5)
	manager := newTestManager(t, ManagerOptions{Now: clock.Now}, backend)
	owner, _ := NewMCPController("parent")
	spawned := spawnTestAgent(t, manager, owner, "")
	backend.setSnapshot(spawned.ID, BackendSnapshot{Phase: BackendPhaseIdle, Result: "not a canonical completion"})
	status, err := manager.Get(t.Context(), owner, spawned.ID)
	if err != nil || status.State != StateIdle || status.ClaimedAt != nil {
		t.Fatalf("unclaimed backend idle masked liveness: %#v err=%v", status, err)
	}
	clock.Advance(manager.unclaimedTimeout)
	if count := manager.SweepStalled(); count != 1 {
		t.Fatalf("provider final without claim could not recover: %d", count)
	}
	status, err = manager.Get(t.Context(), owner, spawned.ID)
	if err != nil || status.AttemptGeneration != 2 || status.RecoveryState != RecoveryFencing {
		t.Fatalf("unclaimed turn was not fenced: %#v err=%v", status, err)
	}
}

func TestUnclaimedIdleAttemptExhaustionTransitionsTerminally(t *testing.T) {
	clock := newRecoveryTestClock()
	backend := newManagerTestBackend("test", 5)
	manager := newTestManager(t, ManagerOptions{Now: clock.Now, MaxAttempts: 1}, backend)
	owner, _ := NewMCPController("parent")
	spawned := spawnTestAgent(t, manager, owner, "")
	backend.setSnapshot(spawned.ID, BackendSnapshot{Phase: BackendPhaseIdle})
	state, err := manager.Get(t.Context(), owner, spawned.ID)
	if err != nil || state.State != StateIdle {
		t.Fatalf("preclaim idle=%#v err=%v", state, err)
	}
	clock.Advance(manager.unclaimedTimeout)
	if count := manager.SweepStalled(); count != 1 {
		t.Fatalf("exhausted unclaimed sweep=%d", count)
	}
	failed, err := manager.Get(t.Context(), owner, spawned.ID)
	if err != nil || failed.State != StateFailed || failed.AttemptGeneration != 1 ||
		!strings.Contains(failed.Error, "did not complete its claim") {
		t.Fatalf("unclaimed exhaustion=%#v err=%v", failed, err)
	}
	if count := manager.SweepStalled(); count != 0 {
		t.Fatalf("terminal retry=%d", count)
	}
}

func TestVerifiedProviderBusyProtectsLongReasoningButCannotRunForever(t *testing.T) {
	clock := newRecoveryTestClock()
	manager := newTestManager(t, ManagerOptions{Now: clock.Now}, newManagerTestBackend("test", 5))
	owner, _ := NewMCPController("parent")
	spawned := claimedRecoveryAgent(t, manager, owner, "slow-reasoning-child")
	initial, err := manager.Get(t.Context(), owner, spawned.ID)
	if err != nil {
		t.Fatal(err)
	}
	clock.Advance(9 * time.Minute)
	manager.ObserveBackendLiveness(spawned.ID, 1, true, true)
	active, err := manager.Get(t.Context(), owner, spawned.ID)
	if err != nil || !active.ProviderActive || active.ProviderProgressAt == nil ||
		active.Revision != initial.Revision+1 {
		t.Fatalf("provider signal missing: %#v err=%v", active, err)
	}
	for _, minute := range []int{11, 15, 25, 29} {
		clock.Advance(time.Duration(minute)*time.Minute - clock.Now().Sub(*initial.LastActivityAt))
		manager.ObserveBackendLiveness(spawned.ID, 1, true, minute == 15)
		if count := manager.SweepStalled(); count != 0 {
			t.Fatalf("healthy long provider turn fenced at %d minutes: %d", minute, count)
		}
	}
	current, err := manager.Get(t.Context(), owner, spawned.ID)
	if err != nil || current.AttemptGeneration != 1 ||
		!current.LastActivityAt.Equal(*initial.LastActivityAt) ||
		current.Revision != active.Revision ||
		current.ProviderProgressAt == nil || current.ProviderObservedAt == nil {
		t.Fatalf("provider polling modified canonical MCP activity: %#v err=%v", current, err)
	}
	clock.Advance(time.Minute)
	manager.ObserveBackendLiveness(spawned.ID, 1, true, false)
	if count := manager.SweepStalled(); count != 1 {
		t.Fatalf("unchanging provider busy status bypassed hard ceiling: %d", count)
	}
	fenced, err := manager.Get(t.Context(), owner, spawned.ID)
	if err != nil || fenced.AttemptGeneration != 2 || fenced.RecoveryState != RecoveryFencing ||
		!strings.Contains(fenced.RecoveryReason, "bounded no-tool-response") {
		t.Fatalf("reasoning timeout=%#v err=%v", fenced, err)
	}
	manager.ObserveBackendLiveness(spawned.ID, 1, true, true)
	after, err := manager.Get(t.Context(), owner, spawned.ID)
	if err != nil || after.Revision != fenced.Revision || after.ProviderObservedAt != nil {
		t.Fatalf("late provider evidence resurrected fenced generation: %#v err=%v", after, err)
	}
}

func TestStaleOrInactiveProviderSignalsNeverExtendInactivity(t *testing.T) {
	for _, name := range []string{"no-evidence", "stale-evidence", "reported-idle", "wrong-generation"} {
		t.Run(name, func(t *testing.T) {
			clock := newRecoveryTestClock()
			manager := newTestManager(t, ManagerOptions{Now: clock.Now}, newManagerTestBackend("test", 5))
			owner, _ := NewMCPController("parent")
			spawned := claimedRecoveryAgent(t, manager, owner, "provider-"+name)
			clock.Advance(9 * time.Minute)
			switch name {
			case "stale-evidence":
				manager.ObserveBackendLiveness(spawned.ID, 1, true, true)
			case "reported-idle":
				manager.ObserveBackendLiveness(spawned.ID, 1, true, true)
				manager.ObserveBackendLiveness(spawned.ID, 1, false, false)
			case "wrong-generation":
				manager.ObserveBackendLiveness(spawned.ID, 2, true, true)
				manager.ObserveBackendLiveness(spawned.ID, 0, true, true)
			}
			clock.Advance(time.Minute + manager.providerEvidenceTTL + time.Second)
			if count := manager.SweepStalled(); count != 1 {
				t.Fatalf("stalled provider avoided fencing: %d", count)
			}
			state, err := manager.Get(t.Context(), owner, spawned.ID)
			if err != nil || state.AttemptGeneration != 2 || state.RecoveryState != RecoveryFencing {
				t.Fatalf("stale provider state=%#v err=%v", state, err)
			}
		})
	}
}

func TestProviderLivenessCannotAdvanceCompletionOrTerminalState(t *testing.T) {
	clock := newRecoveryTestClock()
	manager := newTestManager(t, ManagerOptions{Now: clock.Now}, newManagerTestBackend("test", 5))
	owner, _ := NewMCPController("parent")
	spawned := claimedRecoveryAgent(t, manager, owner, "completing-agent")
	if err := manager.ObserveAcceptedCompletion(CompletionEvent{
		AgentID: spawned.ID, WorkspaceID: "ws_test", Status: StateCompleted,
	}); err != nil {
		t.Fatal(err)
	}
	pending, err := manager.Get(t.Context(), owner, spawned.ID)
	if err != nil {
		t.Fatal(err)
	}
	manager.ObserveBackendLiveness(spawned.ID, 1, true, true)
	clock.Advance(time.Hour)
	if count := manager.SweepStalled(); count != 0 {
		t.Fatalf("pending completion incorrectly fenced: %d", count)
	}
	state, err := manager.Get(t.Context(), owner, spawned.ID)
	if err != nil || state.Revision != pending.Revision || state.State != StateCompletionPending {
		t.Fatalf("provider changed completion: %#v err=%v", state, err)
	}
	if _, err := manager.Cancel(context.Background(), owner, spawned.ID); err != nil {
		t.Fatal(err)
	}
	terminal, err := manager.Get(t.Context(), owner, spawned.ID)
	if err != nil {
		t.Fatal(err)
	}
	manager.ObserveBackendLiveness(spawned.ID, 1, true, true)
	after, err := manager.Get(t.Context(), owner, spawned.ID)
	if err != nil || after.Revision != terminal.Revision {
		t.Fatalf("late provider revived terminal: %#v", after)
	}
}

func TestProviderLivenessAndFencingSerializeUnderRaces(t *testing.T) {
	for i := 0; i < 32; i++ {
		clock := newRecoveryTestClock()
		manager := newTestManager(t, ManagerOptions{Now: clock.Now, ProviderGraceTimeout: 10 * time.Minute},
			newManagerTestBackend("test", 5))
		owner, _ := NewMCPController("parent")
		spawned := claimedRecoveryAgent(t, manager, owner, "racing-provider")
		clock.Advance(10 * time.Minute)
		var wg sync.WaitGroup
		wg.Add(2)
		go func() { defer wg.Done(); manager.ObserveBackendLiveness(spawned.ID, 1, true, true) }()
		go func() { defer wg.Done(); manager.SweepStalled() }()
		wg.Wait()
		state, err := manager.Get(t.Context(), owner, spawned.ID)
		if err != nil || state.AttemptGeneration != 2 ||
			state.RecoveryState != RecoveryFencing || state.ProviderActive {
			t.Fatalf("race resurrected stale generation: %#v err=%v", state, err)
		}
	}
}

func TestLivenessOptionValidation(t *testing.T) {
	for _, options := range []ManagerOptions{
		{UnclaimedTimeout: -time.Second},
		{ProviderGraceTimeout: -time.Second},
		{ProviderEvidenceTTL: -time.Second},
	} {
		if _, err := NewManager(options); err == nil {
			t.Fatalf("accepted invalid liveness options: %#v", options)
		}
	}
	manager, err := NewManager(ManagerOptions{})
	if err != nil {
		t.Fatal(err)
	}
	if manager.unclaimedTimeout != DefaultClaimTTL ||
		manager.providerGraceTimeout != DefaultProviderGraceTimeout ||
		manager.providerEvidenceTTL != DefaultProviderEvidenceTTL {
		t.Fatalf("liveness defaults unclaimed=%s grace=%s evidence=%s",
			manager.unclaimedTimeout, manager.providerGraceTimeout, manager.providerEvidenceTTL)
	}
}
