package agent

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"testing"
	"time"
)

func reasoningTestAgent(t *testing.T) (*Manager, Controller, ID) {
	t.Helper()
	manager := newTestManager(t, ManagerOptions{}, newManagerTestBackend(BackendID(ReasoningSourceBackend), 5))
	owner, err := NewMCPController("reasoning-owner")
	if err != nil {
		t.Fatal(err)
	}
	spawned, err := manager.Spawn(t.Context(), owner, ManagedSpawnRequest{Input: SpawnInput{
		WorkspaceID: "ws_5ad2e1f68cd35a46", Prompt: "reasoning test",
	}})
	if err != nil {
		t.Fatal(err)
	}
	return manager, owner, spawned.ID
}

func TestReasoningPrivateFromEventAndSnapshot(t *testing.T) {
	manager, owner, id := reasoningTestAgent(t)
	before, err := manager.Get(t.Context(), owner, id)
	if err != nil {
		t.Fatal(err)
	}
	beforeEvents := manager.LatestEventSequence()
	secret := "PRIVATE-REASONING-MUST-NOT-LEAK"
	if !manager.ObserveBackendReasoning(id, before.AttemptGeneration, secret) {
		t.Fatal("backend reasoning rejected")
	}
	after, err := manager.Get(t.Context(), owner, id)
	if err != nil {
		t.Fatal(err)
	}
	if after.Revision != before.Revision || manager.LatestEventSequence() != beforeEvents {
		t.Fatalf("reasoning mutated broad stream: before=%d after=%d events=%d/%d", before.Revision, after.Revision, beforeEvents, manager.LatestEventSequence())
	}
	_, stream := manager.SubscribeEventsSnapshot("", 32)
	encoded, err := json.Marshal(struct {
		Snapshot Snapshot
		Stream   EventSnapshot
	}{after, stream})
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(encoded), secret) {
		t.Fatal("private reasoning exposed in snapshot/event data")
	}
	values, err := manager.ReasoningHistory(t.Context(), owner, id, 0)
	if err != nil || len(values) != 1 || values[0].Content != secret ||
		values[0].Source != ReasoningSourceBackend || values[0].Sequence != 1 ||
		values[0].AgentID != id || values[0].AttemptGeneration != before.AttemptGeneration ||
		values[0].Turn != before.Turn || values[0].Time.IsZero() || values[0].Time.Location() != time.UTC {
		t.Fatalf("reasoning=%+v error=%v", values, err)
	}
	if operatorValues, err := manager.ReasoningHistory(t.Context(), OperatorController(), id, 0); err != nil || len(operatorValues) != 1 || operatorValues[0].Content != secret {
		t.Fatalf("local operator explicit read denied: %v, values=%v", err, operatorValues)
	}
	other, _ := NewMCPController("unrelated-controller")
	if _, err := manager.ReasoningHistory(t.Context(), other, id, 0); !errors.Is(err, ErrAgentNotFound) {
		t.Fatalf("non-owner read must be denied: %v", err)
	}
	if values, err := manager.ReasoningHistory(t.Context(), owner, id, 1); err != nil || len(values) != 0 {
		t.Fatalf("cursor read values=%v err=%v", values, err)
	}
}

func TestReasoningClaimGenerationFencingAndRetainedHistory(t *testing.T) {
	manager, owner, id := reasoningTestAgent(t)
	credential, err := manager.IssueClaim(id)
	if err != nil {
		t.Fatal(err)
	}
	const runtimeIdentity = "claimed-reasoning-session"
	binding, err := manager.ConsumeClaim(id, credential.Token(), runtimeIdentity)
	if err != nil {
		t.Fatal(err)
	}
	value, err := manager.PublishClaimedReasoning(runtimeIdentity, "private claim content")
	if err != nil || value.AgentID != id || value.AttemptGeneration != binding.AttemptGeneration || value.Source != ReasoningSourceClaimed {
		t.Fatalf("claimed reasoning=%+v error=%v", value, err)
	}
	manager.mu.Lock()
	generation, err := manager.advanceAttemptGenerationLocked(manager.entries[id], binding.AttemptGeneration, "recovery")
	manager.mu.Unlock()
	if err != nil {
		t.Fatal(err)
	}
	if _, err := manager.PublishClaimedReasoning(runtimeIdentity, "stale"); !errors.Is(err, ErrClaimRejected) {
		t.Fatalf("stale session accepted: %v", err)
	}
	if manager.ObserveBackendReasoning(id, binding.AttemptGeneration, "stale backend") {
		t.Fatal("old generation backend accepted")
	}
	if manager.ObserveBackendReasoning(id, generation, "recovery pending") {
		t.Fatal("reasoning accepted during recovery fence")
	}
	manager.mu.Lock()
	manager.entries[id].record.RecoveryState = RecoveryNone
	manager.mu.Unlock()
	if !manager.ObserveBackendReasoning(id, generation, "new attempt") {
		t.Fatal("new generation backend rejected")
	}
	values, err := manager.ReasoningHistory(context.Background(), owner, id, value.Sequence)
	if err != nil || len(values) != 1 || values[0].Sequence != value.Sequence+1 || values[0].AttemptGeneration != generation {
		t.Fatalf("post recovery=%+v error=%v", values, err)
	}
	if _, err := manager.Cancel(t.Context(), owner, id); err != nil {
		t.Fatal(err)
	}
	if manager.ObserveBackendReasoning(id, generation, "terminal") {
		t.Fatal("terminal backend accepted")
	}
	if _, err := manager.PublishClaimedReasoning(runtimeIdentity, "terminal"); !errors.Is(err, ErrClaimRejected) {
		t.Fatalf("terminal claimed accepted: %v", err)
	}
	if values, err := manager.ReasoningHistory(t.Context(), owner, id, 0); err != nil || len(values) != 2 {
		t.Fatalf("terminal retained reasoning values=%+v error=%v", values, err)
	}
}

func TestReasoningBoundedAndPerAgentSequence(t *testing.T) {
	manager, owner, id := reasoningTestAgent(t)
	if manager.ObserveBackendReasoning(id, 1, strings.Repeat("x", MaxReasoningContentBytes+1)) ||
		manager.ObserveBackendReasoning(id, 1, "\xff") ||
		manager.ObserveBackendReasoning(id, 1, "  ") ||
		manager.ObserveBackendReasoning(id, 0, "invalid generation") ||
		manager.ObserveBackendReasoning(ID("agent_aaaaaaaaaaaaaaaa"), 1, "unknown") {
		t.Fatal("invalid backend chunk accepted")
	}
	if _, err := manager.PublishClaimedReasoning("not-claimed", "valid"); !errors.Is(err, ErrClaimRejected) {
		t.Fatalf("unclaimed accepted: %v", err)
	}
	if _, err := manager.PublishClaimedReasoning("not-claimed", strings.Repeat("x", MaxReasoningContentBytes+1)); err == nil {
		t.Fatal("oversized claimed chunk accepted")
	}
	for i := 0; i < MaxReasoningEntries+5; i++ {
		if !manager.ObserveBackendReasoning(id, 1, fmt.Sprintf("chunk-%02d", i)) {
			t.Fatalf("chunk %d rejected", i)
		}
	}
	values, err := manager.ReasoningHistory(t.Context(), owner, id, 0)
	if err != nil {
		t.Fatal(err)
	}
	if len(values) != MaxReasoningEntries ||
		values[0].Sequence != 6 || values[0].Content != "chunk-05" ||
		values[len(values)-1].Sequence != uint64(MaxReasoningEntries+5) {
		t.Fatalf("ring retained unexpected entries: %+v", values)
	}
	values, err = manager.ReasoningHistory(t.Context(), owner, id, uint64(MaxReasoningEntries+3))
	if err != nil || len(values) != 2 {
		t.Fatalf("incremental history=%+v error=%v", values, err)
	}
}

func TestReasoningLongPollAndRetentionGap(t *testing.T) {
	manager, owner, id := reasoningTestAgent(t)
	type received struct {
		page ReasoningPage
		err  error
	}
	ready := make(chan received, 1)
	go func() {
		page, err := manager.ReasoningRead(context.Background(), owner, id, 0, time.Second)
		ready <- received{page, err}
	}()
	if !manager.ObserveBackendReasoning(id, 1, "reasoning during browser generation") {
		t.Fatal("reasoning rejected")
	}
	select {
	case got := <-ready:
		if got.err != nil || len(got.page.Entries) != 1 || got.page.LatestSequence != 1 || !got.page.HistoryComplete || got.page.Terminal {
			t.Fatalf("unexpected long poll result: %+v", got)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("reasoning long poll never woke")
	}
	for i := 0; i < MaxReasoningEntries+2; i++ {
		if !manager.ObserveBackendReasoning(id, 1, fmt.Sprintf("follow-up-%d", i)) {
			t.Fatalf("append %d failed", i)
		}
	}
	page, err := manager.ReasoningRead(t.Context(), owner, id, 0, 0)
	if err != nil || page.HistoryComplete || page.OldestSequence != 4 || page.LatestSequence != uint64(MaxReasoningEntries+3) {
		t.Fatalf("retention gap was not reported: page=%+v err=%v", page, err)
	}
	if _, err := manager.ReasoningRead(t.Context(), owner, id, 0, MaxWaitDuration+time.Millisecond); err == nil {
		t.Fatal("unbounded wait accepted")
	}
}
