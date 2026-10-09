package agent

import (
	"context"
	"fmt"
	"strings"
	"sync"
	"testing"
	"time"
)

func TestToolActivityAndBoundedContinuation(t *testing.T) {
	now := time.Date(2026, 10, 9, 0, 0, 0, 0, time.UTC)
	backend := newManagerTestBackend("test", 5)
	manager := newTestManager(t, ManagerOptions{Now: func() time.Time { return now }}, backend)
	owner, _ := NewMCPController("parent")
	spawned := spawnTestAgent(t, manager, owner, "")
	credential, err := manager.IssueClaim(spawned.ID)
	if err != nil {
		t.Fatal(err)
	}
	if _, err = manager.ConsumeClaim(spawned.ID, credential.Token(), "child"); err != nil {
		t.Fatal(err)
	}
	manager.FinishClaimActivity("child")
	initial, _ := manager.Get(context.Background(), owner, spawned.ID)
	if initial.ClaimedAt == nil || initial.LastActivityAt == nil || !initial.LastActivityAt.Equal(now) {
		t.Fatalf("initial=%#v", initial)
	}
	const parallel = 16
	var wg sync.WaitGroup
	bindings := make(chan ClaimBinding, parallel)
	for range parallel {
		wg.Add(1)
		go func() {
			defer wg.Done()
			b, ok := manager.BeginToolCall("child")
			if !ok {
				t.Error("begin failed")
				return
			}
			bindings <- b
		}()
	}
	wg.Wait()
	close(bindings)
	mid, _ := manager.Get(context.Background(), owner, spawned.ID)
	if mid.InflightToolCalls != parallel || !mid.LastActivityAt.Equal(now) {
		t.Fatalf("start refreshed activity or lost calls: %#v", mid)
	}
	now = now.Add(11 * time.Minute)
	for b := range bindings {
		manager.FinishToolCall(b)
	}
	end, _ := manager.Get(context.Background(), owner, spawned.ID)
	if end.InflightToolCalls != 0 || !end.LastActivityAt.Equal(now) {
		t.Fatalf("finished=%#v", end)
	}
	if err := manager.SaveCheckpoint("parent", "unauthorized"); err == nil {
		t.Fatal("unclaimed checkpoint accepted")
	}
	if err := manager.SaveCheckpoint("child", strings.Repeat("a", MaxCheckpointBytes+1)); err == nil {
		t.Fatal("oversized checkpoint accepted")
	}
	if err := manager.SaveCheckpoint("child", "completed implementation; validate tests"); err != nil {
		t.Fatal(err)
	}
	b, _ := manager.BeginToolCall("child")
	for i := 0; i < MaxContinuationFacts+12; i++ {
		manager.RecordToolFact(b, fmt.Sprintf("%03d", i)+strings.Repeat("x", MaxContinuationFactBytes+50))
	}
	manager.FinishToolCall(b)
	checkpoint, facts, err := manager.Continuation(spawned.ID)
	if err != nil || checkpoint == "" || len(facts) != MaxContinuationFacts {
		t.Fatalf("journal=%q facts=%d err=%v", checkpoint, len(facts), err)
	}
	for _, fact := range facts {
		if len(fact) > MaxContinuationFactBytes {
			t.Fatal("fact unbounded")
		}
	}
	if _, err := manager.Cancel(context.Background(), owner, spawned.ID); err != nil {
		t.Fatal(err)
	}
	if err := manager.SaveCheckpoint("child", "late"); err == nil {
		t.Fatal("terminal checkpoint accepted")
	}
}

func TestContinuationFactCompactionPreservesUsefulRecentMetadata(t *testing.T) {
	clock := newRecoveryTestClock()
	manager := newTestManager(t, ManagerOptions{Now: clock.Now}, newManagerTestBackend("test", 5))
	owner, _ := NewMCPController("parent")
	spawned := claimedRecoveryAgent(t, manager, owner, "compaction-child")
	call, ok := manager.BeginToolCall("compaction-child")
	if !ok {
		t.Fatal("claimed tool not authorized")
	}
	manager.RecordToolFact(call, "changed path: src/feature.go")
	for i := 0; i < MaxContinuationFacts*5; i++ {
		manager.RecordToolFact(call, "validation completed: exit_code=0")
	}
	_, facts, err := manager.Continuation(spawned.ID)
	if err != nil || len(facts) != 2 || facts[0] != "changed path: src/feature.go" ||
		facts[1] != "validation completed: exit_code=0" {
		t.Fatalf("repeated validation evicted path fact: %#v err=%v", facts, err)
	}
	for i := 0; i < MaxContinuationFacts+8; i++ {
		manager.RecordToolFact(call, fmt.Sprintf("changed path: src/file-%03d.go", i))
	}
	_, facts, err = manager.Continuation(spawned.ID)
	if err != nil || len(facts) != MaxContinuationFacts || facts[0] != "changed path: src/file-008.go" {
		t.Fatalf("journal failed to compact to bounded tail: %#v err=%v", facts, err)
	}
	manager.FinishToolCall(call)
	clock.Advance(11 * time.Minute)
	if manager.SweepStalled() != 1 {
		t.Fatal("missing fence after completed tool")
	}
	manager.mu.RLock()
	text := continuationContextLocked(manager.entries[spawned.ID])
	manager.mu.RUnlock()
	if len(text) > MaxContinuationContextBytes || strings.Contains(text, "src/feature.go") ||
		!strings.Contains(text, "src/file-039.go") {
		t.Fatalf("replacement context not safely compacted: bytes=%d text=%q", len(text), text)
	}
}
