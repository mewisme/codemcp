package agent

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"strings"
	"sync"
	"testing"
	"time"
)

func TestClaimCredentialIs256BitSingleUseAndNotSerializable(t *testing.T) {
	backend := newManagerTestBackend("test", 5)
	manager := newTestManager(t, ManagerOptions{GlobalCapacity: Capacity{MaxParallel: 5}}, backend)
	owner, _ := NewMCPController("parent-session")
	spawned := spawnTestAgent(t, manager, owner, "")

	credential, err := manager.IssueClaim(spawned.ID)
	if err != nil {
		t.Fatal(err)
	}
	if credential.Token() == "" || len(credential.Token()) != 43 {
		t.Fatalf("unexpected claim token length=%d", len(credential.Token()))
	}
	if credential.String() == credential.Token() || credential.GoString() == credential.Token() {
		t.Fatal("claim credential string representation exposed token")
	}
	data, err := json.Marshal(credential)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(data), credential.Token()) {
		t.Fatalf("claim token serialized: %s", data)
	}
	if _, err := manager.IssueClaim(spawned.ID); !errors.Is(err, ErrClaimOutstanding) {
		t.Fatalf("second outstanding claim error=%v", err)
	}

	binding, err := manager.ConsumeClaim(spawned.ID, credential.Token(), "child-session")
	if err != nil {
		t.Fatal(err)
	}
	if binding.AgentID != spawned.ID || binding.WorkspaceID != "ws_test" || !binding.Active {
		t.Fatalf("binding=%#v", binding)
	}
	if _, err := manager.ConsumeClaim(spawned.ID, credential.Token(), "child-session"); !errors.Is(err, ErrClaimRejected) {
		t.Fatalf("claim replay error=%v", err)
	}
	if _, err := manager.IssueClaim(spawned.ID); !errors.Is(err, ErrClaimRejected) {
		t.Fatalf("claimed agent received second credential: %v", err)
	}
}

func TestClaimRejectsWrongAgentTokenAndSessionReuse(t *testing.T) {
	backend := newManagerTestBackend("test", 5)
	manager := newTestManager(t, ManagerOptions{GlobalCapacity: Capacity{MaxParallel: 5}}, backend)
	owner, _ := NewMCPController("parent-session")
	first := spawnTestAgent(t, manager, owner, "")
	second := spawnTestAgent(t, manager, owner, "")
	firstClaim, err := manager.IssueClaim(first.ID)
	if err != nil {
		t.Fatal(err)
	}
	secondClaim, err := manager.IssueClaim(second.ID)
	if err != nil {
		t.Fatal(err)
	}

	if _, err := manager.ConsumeClaim(second.ID, firstClaim.Token(), "session-a"); !errors.Is(err, ErrClaimRejected) {
		t.Fatalf("wrong-agent token error=%v", err)
	}
	if _, ok := manager.SessionBinding("session-a"); ok {
		t.Fatal("wrong-agent token created a session binding")
	}
	if _, err := manager.ConsumeClaim(first.ID, firstClaim.Token(), "parent-session"); !errors.Is(err, ErrSessionBound) {
		t.Fatalf("child claimed owner session: %v", err)
	}
	if _, err := manager.ConsumeClaim(first.ID, firstClaim.Token(), "session-a"); err != nil {
		t.Fatal(err)
	}
	if _, err := manager.ConsumeClaim(second.ID, secondClaim.Token(), "session-a"); !errors.Is(err, ErrSessionBound) {
		t.Fatalf("same session claimed second agent: %v", err)
	}
	if _, err := manager.ConsumeClaim(second.ID, secondClaim.Token(), "session-b"); err != nil {
		t.Fatalf("independent session could not claim second agent: %v", err)
	}
}

func TestClaimFailureReasonsAreTypedAndNeverExposeCredentials(t *testing.T) {
	now := time.Date(2026, 10, 10, 1, 0, 0, 0, time.UTC)
	manager := newTestManager(t, ManagerOptions{
		ClaimTTL: time.Minute, UnclaimedTimeout: 10 * time.Minute,
		Now: func() time.Time { return now },
	}, newManagerTestBackend("test", 5))
	owner, _ := NewMCPController("parent-session")
	spawned := spawnTestAgent(t, manager, owner, "")
	credential, err := manager.IssueClaim(spawned.ID)
	if err != nil {
		t.Fatal(err)
	}
	assertReason := func(err error, want ClaimFailureCode, generation uint64) {
		t.Helper()
		code, attempt, ok := ClaimFailureDetails(err)
		if !ok || code != want || attempt != generation || !errors.Is(err, ErrClaimRejected) {
			t.Fatalf("claim diagnostic code=%s attempt=%d ok=%t err=%v want=%s/%d", code, attempt, ok, err, want, generation)
		}
		if strings.Contains(err.Error(), credential.Token()) || strings.Contains(err.Error(), string(want)) {
			t.Fatalf("claim rejection leaked sensitive diagnostic to untrusted caller: %v", err)
		}
	}
	_, err = manager.ConsumeClaim(spawned.ID, strings.Repeat("x", len(credential.Token())), "bad-token-session")
	assertReason(err, ClaimFailureInvalidToken, 1)
	_, err = manager.ConsumeClaim(ID("agent_0123456789abcdef"), credential.Token(), "unknown-session")
	assertReason(err, ClaimFailureAgentUnavailable, 0)

	manager.mu.Lock()
	item := manager.entries[spawned.ID]
	item.claim.generation = 2
	manager.mu.Unlock()
	_, err = manager.ConsumeClaim(spawned.ID, credential.Token(), "generation-mismatch-session")
	assertReason(err, ClaimFailureGeneration, 1)
	manager.mu.Lock()
	item.claim.generation = 1
	manager.mu.Unlock()

	now = now.Add(time.Minute + time.Nanosecond)
	_, err = manager.ConsumeClaim(spawned.ID, credential.Token(), "expired-session")
	assertReason(err, ClaimFailureExpiredToken, 1)
	_, err = manager.ConsumeClaim(spawned.ID, credential.Token(), "no-claim-session")
	assertReason(err, ClaimFailureNoPendingClaim, 1)
	newCredential, err := manager.IssueClaim(spawned.ID)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := manager.ConsumeClaim(spawned.ID, newCredential.Token(), "bound-session"); err != nil {
		t.Fatal(err)
	}
	_, err = manager.ConsumeClaim(spawned.ID, newCredential.Token(), "bound-session")
	assertReason(err, ClaimFailureSessionReused, 1)
	_, err = manager.IssueClaim(spawned.ID)
	assertReason(err, ClaimFailureAlreadyClaimed, 1)
}

func TestClaimRecoveryRejectsOldTokenWithoutConsumingReplacement(t *testing.T) {
	manager := newTestManager(t, ManagerOptions{}, newManagerTestBackend("test", 5))
	owner, _ := NewMCPController("parent-session")
	spawned := spawnTestAgent(t, manager, owner, "")
	first, err := manager.IssueClaim(spawned.ID)
	if err != nil {
		t.Fatal(err)
	}
	manager.mu.Lock()
	item := manager.entries[spawned.ID]
	generation, err := manager.advanceAttemptGenerationLocked(item, 1, "unclaimed session stalled")
	if err == nil {
		item.record.RecoveryState = RecoverySpawning
	}
	manager.mu.Unlock()
	if err != nil || generation != 2 {
		t.Fatalf("generation=%d err=%v", generation, err)
	}
	second, err := manager.IssueClaim(spawned.ID)
	if err != nil || second.Token() == first.Token() {
		t.Fatalf("replacement claim not unique: %v", err)
	}
	_, err = manager.ConsumeClaim(spawned.ID, first.Token(), "stale-child")
	code, attempt, ok := ClaimFailureDetails(err)
	if !ok || code != ClaimFailureInvalidToken || attempt != 2 {
		t.Fatalf("stale bootstrap diagnostic code=%s generation=%d err=%v", code, attempt, err)
	}
	current, err := manager.ConsumeClaim(spawned.ID, second.Token(), "new-child")
	if err != nil || current.AttemptGeneration != 2 {
		t.Fatalf("valid replacement was consumed by stale attempt: %#v %v", current, err)
	}
}

func TestClaimExpiryAndPurge(t *testing.T) {
	now := time.Date(2026, 10, 3, 12, 0, 0, 0, time.UTC)
	backend := newManagerTestBackend("test", 5)
	manager := newTestManager(t, ManagerOptions{
		GlobalCapacity: Capacity{MaxParallel: 5},
		ClaimTTL:       2 * time.Minute,
		// This test isolates credential expiry/reissue independently of the
		// shorter default generation deadline enforced by the watchdog.
		UnclaimedTimeout: 10 * time.Minute,
		Now:              func() time.Time { return now },
	}, backend)
	owner, _ := NewMCPController("parent-session")
	spawned := spawnTestAgent(t, manager, owner, "")
	credential, err := manager.IssueClaim(spawned.ID)
	if err != nil {
		t.Fatal(err)
	}
	now = now.Add(2*time.Minute + time.Nanosecond)
	if _, err := manager.ConsumeClaim(spawned.ID, credential.Token(), "late-session"); !errors.Is(err, ErrClaimRejected) {
		t.Fatalf("expired claim error=%v", err)
	}
	if _, ok := manager.SessionBinding("late-session"); ok {
		t.Fatal("expired claim created a binding")
	}

	credential, err = manager.IssueClaim(spawned.ID)
	if err != nil {
		t.Fatal(err)
	}
	now = now.Add(3 * time.Minute)
	if removed := manager.PurgeExpiredClaims(); removed != 1 {
		t.Fatalf("purged claims=%d want=1", removed)
	}
	if _, err := manager.ConsumeClaim(spawned.ID, credential.Token(), "late-session"); !errors.Is(err, ErrClaimRejected) {
		t.Fatalf("purged claim error=%v", err)
	}
}

func TestClaimBindingBecomesInactiveOnTerminalState(t *testing.T) {
	backend := newManagerTestBackend("test", 5)
	manager := newTestManager(t, ManagerOptions{GlobalCapacity: Capacity{MaxParallel: 5}}, backend)
	owner, _ := NewMCPController("parent-session")
	spawned := spawnTestAgent(t, manager, owner, "")
	credential, err := manager.IssueClaim(spawned.ID)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := manager.ConsumeClaim(spawned.ID, credential.Token(), "child-session"); err != nil {
		t.Fatal(err)
	}
	if _, err := manager.Cancel(context.Background(), owner, spawned.ID); err != nil {
		t.Fatal(err)
	}
	binding, ok := manager.SessionBinding("child-session")
	if !ok || binding.Active {
		t.Fatalf("terminal binding=%#v ok=%t", binding, ok)
	}
	manager.RevokeAllClaimsAndBindings()
	if _, ok := manager.SessionBinding("child-session"); ok {
		t.Fatal("runtime-wide revocation retained child binding")
	}
}

func TestInactiveClaimBindingIsRemovedWithTerminalRetention(t *testing.T) {
	backend := newManagerTestBackend("test", 5)
	manager := newTestManager(t, ManagerOptions{GlobalCapacity: Capacity{MaxParallel: 5}, MaxTerminal: 1}, backend)
	owner, _ := NewMCPController("parent-session")

	spawnClaimCancel := func(session string) ID {
		spawned := spawnTestAgent(t, manager, owner, "")
		credential, err := manager.IssueClaim(spawned.ID)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := manager.ConsumeClaim(spawned.ID, credential.Token(), session); err != nil {
			t.Fatal(err)
		}
		if _, err := manager.Cancel(context.Background(), owner, spawned.ID); err != nil {
			t.Fatal(err)
		}
		return spawned.ID
	}

	spawnClaimCancel("child-one")
	if binding, ok := manager.SessionBinding("child-one"); !ok || binding.Active {
		t.Fatalf("first terminal binding=%#v ok=%t", binding, ok)
	}
	spawnClaimCancel("child-two")
	if _, ok := manager.SessionBinding("child-one"); ok {
		t.Fatal("terminal retention pruned agent but retained inactive claim tombstone")
	}
	if binding, ok := manager.SessionBinding("child-two"); !ok || binding.Active {
		t.Fatalf("newest terminal binding=%#v ok=%t", binding, ok)
	}
}

func TestConcurrentClaimRaceHasExactlyOneWinner(t *testing.T) {
	backend := newManagerTestBackend("test", 5)
	manager := newTestManager(t, ManagerOptions{GlobalCapacity: Capacity{MaxParallel: 5}}, backend)
	owner, _ := NewMCPController("parent-session")
	spawned := spawnTestAgent(t, manager, owner, "")
	credential, err := manager.IssueClaim(spawned.ID)
	if err != nil {
		t.Fatal(err)
	}

	const contenders = 32
	var wg sync.WaitGroup
	winners := make(chan string, contenders)
	for i := range contenders {
		wg.Add(1)
		go func(index int) {
			defer wg.Done()
			session := "child-" + string(rune('a'+index))
			if _, err := manager.ConsumeClaim(spawned.ID, credential.Token(), session); err == nil {
				winners <- session
			}
		}(i)
	}
	wg.Wait()
	close(winners)
	var winner string
	count := 0
	for session := range winners {
		winner = session
		count++
	}
	if count != 1 {
		t.Fatalf("claim winners=%d want=1", count)
	}
	if binding, ok := manager.SessionBinding(winner); !ok || binding.AgentID != spawned.ID || !binding.Active {
		t.Fatalf("winner binding=%#v ok=%t", binding, ok)
	}
}

func TestClaimSecretsDoNotAppearInPublicSnapshot(t *testing.T) {
	backend := newManagerTestBackend("test", 5)
	manager := newTestManager(t, ManagerOptions{GlobalCapacity: Capacity{MaxParallel: 5}}, backend)
	owner, _ := NewMCPController("parent-session")
	spawned := spawnTestAgent(t, manager, owner, "")
	credential, err := manager.IssueClaim(spawned.ID)
	if err != nil {
		t.Fatal(err)
	}
	digest := sha256.Sum256([]byte(credential.Token()))
	snapshot, err := manager.Get(t.Context(), owner, spawned.ID)
	if err != nil {
		t.Fatal(err)
	}
	data, err := json.Marshal(snapshot)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(data), credential.Token()) || strings.Contains(string(data), fmtHex(digest[:])) {
		t.Fatalf("claim secret leaked in snapshot: %s", data)
	}
}

func fmtHex(data []byte) string {
	const alphabet = "0123456789abcdef"
	result := make([]byte, len(data)*2)
	for i, value := range data {
		result[i*2] = alphabet[value>>4]
		result[i*2+1] = alphabet[value&0x0f]
	}
	return string(result)
}

func TestRecoveryGenerationFencesOldSessionAndPreservesAgentIdentity(t *testing.T) {
	backend := newManagerTestBackend("test", 5)
	manager := newTestManager(t, ManagerOptions{}, backend)
	owner, _ := NewMCPController("parent-session")
	spawned := spawnTestAgent(t, manager, owner, "")
	first, err := manager.IssueClaim(spawned.ID)
	if err != nil {
		t.Fatal(err)
	}
	old, err := manager.ConsumeClaim(spawned.ID, first.Token(), "child-old")
	if err != nil || old.AttemptGeneration != 1 {
		t.Fatalf("initial claim=%#v err=%v", old, err)
	}
	manager.mu.Lock()
	item := manager.entries[spawned.ID]
	if item.originalSpawn.Prompt == "" || item.originalSpawn.WorkspaceID != "ws_test" {
		t.Fatal("original delegated objective was not retained privately")
	}
	generation, err := manager.advanceAttemptGenerationLocked(item, 1, "tool response silence")
	manager.mu.Unlock()
	if err != nil || generation != 2 {
		t.Fatalf("generation=%d err=%v", generation, err)
	}
	if stale, ok := manager.SessionBinding("child-old"); !ok || stale.Active || stale.AttemptGeneration != 1 {
		t.Fatalf("stale session=%#v ok=%t", stale, ok)
	}
	// The replacement orchestrator, introduced separately, is the only actor
	// that may move a fenced generation into its spawning stage.
	manager.mu.Lock()
	item.record.RecoveryState = RecoverySpawning
	manager.mu.Unlock()
	second, err := manager.IssueClaim(spawned.ID)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := manager.ConsumeClaim(spawned.ID, second.Token(), "child-old"); !errors.Is(err, ErrSessionBound) {
		t.Fatalf("stale session was reused: %v", err)
	}
	current, err := manager.ConsumeClaim(spawned.ID, second.Token(), "child-new")
	if err != nil || current.AttemptGeneration != 2 || !current.Active {
		t.Fatalf("replacement claim=%#v err=%v", current, err)
	}
	snapshot, err := manager.Get(context.Background(), owner, spawned.ID)
	if err != nil {
		t.Fatal(err)
	}
	if snapshot.ID != spawned.ID || snapshot.Turn != spawned.Turn || snapshot.AttemptGeneration != 2 || snapshot.RecoveryState != RecoverySpawning {
		t.Fatalf("recovery snapshot=%#v", snapshot)
	}
	// A late result from the fenced attempt cannot move the replacement into
	// idle/terminal or give the old backend another turn.
	backend.setSnapshot(spawned.ID, BackendSnapshot{Phase: BackendPhaseIdle, Result: "old attempt done"})
	if err := manager.applyBackendSnapshot(spawned.ID, item, 1, BackendSnapshot{Phase: BackendPhaseFailed, Error: "old failure"}); err != nil {
		t.Fatal(err)
	}
	manager.failBackend(spawned.ID, item, 1, errors.New("old backend error"))
	snapshot, err = manager.Get(context.Background(), owner, spawned.ID)
	if err != nil || snapshot.State != StateWorking || snapshot.Result != "" || snapshot.Error != "" {
		t.Fatalf("old backend mutated recovering attempt: %#v err=%v", snapshot, err)
	}
	public, err := json.Marshal(snapshot)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(public), item.originalSpawn.Prompt) || strings.Contains(string(public), first.Token()) || strings.Contains(string(public), second.Token()) {
		t.Fatalf("private recovery data leaked into snapshot: %s", public)
	}
	if _, err := manager.Cancel(context.Background(), owner, spawned.ID); err != nil {
		t.Fatal(err)
	}
	for _, session := range []string{"child-old", "child-new"} {
		if binding, ok := manager.SessionBinding(session); !ok || binding.Active {
			t.Fatalf("cancelled binding %s = %#v ok=%t", session, binding, ok)
		}
	}
	manager.mu.Lock()
	manager.forgetClaimBindingLocked(manager.entries[spawned.ID])
	manager.mu.Unlock()
	for _, session := range []string{"child-old", "child-new"} {
		if _, ok := manager.SessionBinding(session); ok {
			t.Fatalf("pruning leaked session tombstone %q", session)
		}
	}
}

func TestRecoveryGenerationIsSingleWinnerAndRetryBounded(t *testing.T) {
	manager := newTestManager(t, ManagerOptions{MaxAttempts: 2}, newManagerTestBackend("test", 5))
	owner, _ := NewMCPController("parent-session")
	spawned := spawnTestAgent(t, manager, owner, "")
	credential, err := manager.IssueClaim(spawned.ID)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := manager.ConsumeClaim(spawned.ID, credential.Token(), "concurrent-child"); err != nil {
		t.Fatal(err)
	}
	const contenders = 24
	var wg sync.WaitGroup
	wins := make(chan uint64, contenders)
	for range contenders {
		wg.Add(1)
		go func() {
			defer wg.Done()
			manager.mu.Lock()
			gen, err := manager.advanceAttemptGenerationLocked(manager.entries[spawned.ID], 1, "concurrent timeout")
			manager.mu.Unlock()
			if err == nil {
				wins <- gen
			}
		}()
	}
	wg.Wait()
	close(wins)
	count := 0
	for gen := range wins {
		if gen != 2 {
			t.Fatalf("unexpected generation=%d", gen)
		}
		count++
	}
	if count != 1 {
		t.Fatalf("recovery winners=%d want 1", count)
	}
	manager.mu.Lock()
	item := manager.entries[spawned.ID]
	item.record.RecoveryState = RecoveryNone // simulate the new generation entering work
	item.hasClaimedSession = true            // simulate a successfully claimed replacement generation
	_, err = manager.advanceAttemptGenerationLocked(item, 2, "retry exhausted")
	manager.mu.Unlock()
	if err == nil || item.record.AttemptGeneration != 2 {
		t.Fatalf("retry budget was not enforced: generation=%d err=%v", item.record.AttemptGeneration, err)
	}
}

func TestRecoveryPolicyDefaultsAndValidation(t *testing.T) {
	manager, err := NewManager(ManagerOptions{})
	if err != nil {
		t.Fatal(err)
	}
	if manager.stallTimeout != 10*time.Minute || manager.maxAttempts != 3 ||
		manager.retryBackoff != 2*time.Second || manager.maxRetryBackoff != 30*time.Second {
		t.Fatalf("unexpected defaults: %#v", manager)
	}
	for _, options := range []ManagerOptions{
		{StallTimeout: -time.Second}, {MaxAttempts: -1}, {MaxAttempts: 17},
		{RetryBackoff: -time.Second}, {MaxRetryBackoff: -time.Second},
		{RetryBackoff: 45 * time.Second, MaxRetryBackoff: 10 * time.Second},
	} {
		if _, err := NewManager(options); err == nil {
			t.Fatalf("invalid policy accepted: %#v", options)
		}
	}
}
