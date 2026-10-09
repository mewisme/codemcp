package agent

import (
	"context"
	"errors"
	"testing"
	"time"
)

func TestHealthyDirectAgentListWaitFollowUpAndCancelCompatibility(t *testing.T) {
	manager, backend, clock, owner, spawned := newRecoveryFixture(t, ManagerOptions{})
	initial, err := manager.Get(t.Context(), owner, spawned.ID)
	if err != nil {
		t.Fatal(err)
	}
	backend.mu.Lock()
	backend.phase = BackendPhaseIdle
	backend.mu.Unlock()
	idle, err := manager.Wait(t.Context(), owner, spawned.ID, initial.Revision, time.Second)
	if err != nil || idle.State != StateIdle || idle.AttemptGeneration != 1 ||
		idle.RecoveryState != RecoveryNone {
		t.Fatalf("healthy idle wait=%#v err=%v", idle, err)
	}
	listed, err := manager.List(t.Context(), owner)
	if err != nil || len(listed) != 1 || listed[0].ID != spawned.ID ||
		listed[0].State != StateIdle {
		t.Fatalf("healthy list=%#v err=%v", listed, err)
	}
	first, err := manager.Send(t.Context(), owner, spawned.ID, Message{Content: "healthy same-conversation follow-up"})
	if err != nil || first.ID != spawned.ID || first.Turn != spawned.Turn+1 || first.AttemptGeneration != 1 {
		t.Fatalf("healthy send=%#v err=%v", first, err)
	}
	requests, _, events, sends := backend.state()
	if len(requests) != 1 || sends != 1 || len(events) != 1 || events[0] != "spawn-1" {
		t.Fatalf("healthy direct agent was respawned: requests=%d sends=%d events=%#v", len(requests), sends, events)
	}
	clock.Advance(9 * time.Minute)
	if count := manager.SweepStalled(); count != 0 {
		t.Fatalf("healthy agent prematurely fenced=%d", count)
	}
	cancelled, err := manager.Cancel(t.Context(), owner, spawned.ID)
	if err != nil || cancelled.State != StateCancelled || cancelled.AttemptGeneration != 1 {
		t.Fatalf("healthy cancel=%#v err=%v", cancelled, err)
	}
	if _, err := manager.Send(t.Context(), owner, spawned.ID, Message{Content: "late"}); !errors.Is(err, ErrAgentBusy) {
		t.Fatalf("terminal send remained authorized: %v", err)
	}
	latest, err := manager.Get(context.Background(), owner, spawned.ID)
	if err != nil || latest.State != StateCancelled || latest.RecoveryState != RecoveryNone {
		t.Fatalf("terminal lookup=%#v err=%v", latest, err)
	}
}
