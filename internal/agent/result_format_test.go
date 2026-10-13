package agent

import (
	"encoding/json"
	"fmt"
	"strings"
	"sync"
	"testing"
	"time"
)

func TestManagedResultFormatSnapshotCompatibilityAndBounds(t *testing.T) {
	for _, tc := range []struct {
		name       string
		format     ResultFormat
		content    string
		wantFormat ResultFormat
		invalid    bool
	}{
		{"legacy", "", "plain", "", false},
		{"explicit_plaintext", ResultFormatPlaintext, "plain", ResultFormatPlaintext, false},
		{"markdown", ResultFormatMarkdown, "# heading", ResultFormatMarkdown, false},
		{"invalid_format", "html", "rich", "", true},
		{"oversized_markdown", ResultFormatMarkdown, strings.Repeat("a", MaxResultBytes+1), "", false},
		{"malformed_markdown", ResultFormatMarkdown, "\xffsource", "", false},
		{"empty_markdown", ResultFormatMarkdown, "", "", false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			result, err := NormalizeBackendSnapshot(BackendSnapshot{
				Phase: BackendPhaseIdle, Result: tc.content, ResultFormat: tc.format,
			})
			if tc.invalid {
				if err == nil {
					t.Fatal("invalid result_format accepted")
				}
				return
			}
			if err != nil {
				t.Fatal(err)
			}
			if result.ResultFormat != tc.wantFormat {
				t.Fatalf("format=%q expected=%q", result.ResultFormat, tc.wantFormat)
			}
			if len(result.Result) > MaxResultBytes {
				t.Fatalf("result length=%d", len(result.Result))
			}
		})
	}
	legacy := Record{Result: "plain"}.Snapshot()
	data, err := json.Marshal(legacy)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(data), "result_format") {
		t.Fatalf("legacy snapshot unexpectedly includes a format: %s", data)
	}
	var oldSnapshot Snapshot
	if err := json.Unmarshal([]byte(`{"result":"existing plaintext"}`), &oldSnapshot); err != nil {
		t.Fatal(err)
	}
	if oldSnapshot.ResultFormat != "" || oldSnapshot.Result != "existing plaintext" {
		t.Fatalf("legacy JSON compatibility=%#v", oldSnapshot)
	}
}

func TestManagerMarkdownResultFormatThroughIdleFollowUpAndTerminal(t *testing.T) {
	backend := newManagerTestBackend("test", 3)
	manager := newTestManager(t, ManagerOptions{PollInterval: time.Millisecond}, backend)
	controller := OperatorController()
	spawned := spawnTestAgent(t, manager, controller, "")
	backend.setSnapshot(spawned.ID, BackendSnapshot{
		Phase: BackendPhaseIdle, Result: "# First", ResultFormat: ResultFormatMarkdown,
	})
	idle, err := manager.Get(t.Context(), controller, spawned.ID)
	if err != nil || idle.State != StateIdle || idle.ResultFormat != ResultFormatMarkdown || idle.Result != "# First" {
		t.Fatalf("idle=%#v err=%v", idle, err)
	}
	rev := idle.Revision
	// A format-only change must publish a new revision for observers.
	backend.setSnapshot(spawned.ID, BackendSnapshot{
		Phase: BackendPhaseIdle, Result: "# First", ResultFormat: ResultFormatPlaintext,
	})
	plain, err := manager.Get(t.Context(), controller, spawned.ID)
	if err != nil || plain.ResultFormat != ResultFormatPlaintext || plain.Revision <= rev {
		t.Fatalf("format-only update=%#v err=%v", plain, err)
	}
	sent, err := manager.Send(t.Context(), controller, spawned.ID, Message{Content: "continue"})
	if err != nil || sent.State != StateWorking {
		t.Fatalf("send=%#v err=%v", sent, err)
	}
	if sent.ResultFormat != ResultFormatPlaintext {
		t.Fatalf("send discarded prior result format: %#v", sent)
	}
	if err := manager.ObserveAcceptedCompletion(CompletionEvent{
		AgentID: spawned.ID, WorkspaceID: "ws_test", Status: StateCompleted,
	}); err != nil {
		t.Fatal(err)
	}
	pending, err := manager.Get(t.Context(), controller, spawned.ID)
	if err != nil || pending.State != StateCompletionPending {
		t.Fatalf("pending=%#v err=%v", pending, err)
	}
	backend.setSnapshot(spawned.ID, BackendSnapshot{
		Phase: BackendPhaseIdle, Result: "# Final\n\n*done*", ResultFormat: ResultFormatMarkdown,
	})
	final, err := manager.Wait(t.Context(), controller, spawned.ID, pending.Revision, time.Second)
	if err != nil || final.State != StateCompleted || final.ResultFormat != ResultFormatMarkdown || final.Result != "# Final\n\n*done*" {
		t.Fatalf("terminal=%#v err=%v", final, err)
	}
	again, err := manager.Get(t.Context(), controller, spawned.ID)
	if err != nil || again.ResultFormat != ResultFormatMarkdown || again.Result != final.Result {
		t.Fatalf("get terminal=%#v err=%v", again, err)
	}
	wire, err := json.Marshal(again)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(wire), `"result_format":"markdown"`) {
		t.Fatalf("typed result not serialized: %s", wire)
	}
}

func TestManagerPreservesFormatOnCancellationAndRejectsStaleGeneration(t *testing.T) {
	backend := newManagerTestBackend("test", 3)
	manager := newTestManager(t, ManagerOptions{}, backend)
	operator := OperatorController()
	spawned := spawnTestAgent(t, manager, operator, "")
	backend.setSnapshot(spawned.ID, BackendSnapshot{
		Phase: BackendPhaseIdle, Result: "# Previous", ResultFormat: ResultFormatMarkdown,
	})
	idle, err := manager.Get(t.Context(), operator, spawned.ID)
	if err != nil || idle.ResultFormat != ResultFormatMarkdown {
		t.Fatalf("idle=%#v err=%v", idle, err)
	}
	manager.mu.Lock()
	item := manager.entries[spawned.ID]
	generation := item.record.AttemptGeneration
	// Simulate a newer attempt winning the generation fence.
	item.record.AttemptGeneration++
	manager.mu.Unlock()
	err = manager.applyBackendSnapshot(spawned.ID, item, generation, BackendSnapshot{
		Phase: BackendPhaseIdle, Result: "stale plaintext", ResultFormat: ResultFormatPlaintext,
	})
	if err != nil {
		t.Fatal(err)
	}
	after, err := manager.Get(t.Context(), operator, spawned.ID)
	if err != nil || after.Result != idle.Result || after.ResultFormat != ResultFormatMarkdown {
		t.Fatalf("stale attempt overwrote typed result: %#v err=%v", after, err)
	}
	cancelled, err := manager.Cancel(t.Context(), operator, spawned.ID)
	if err != nil || cancelled.State != StateCancelled || cancelled.ResultFormat != ResultFormatMarkdown ||
		cancelled.Result != idle.Result {
		t.Fatalf("cancelled result=%#v err=%v", cancelled, err)
	}
}

func TestManagerFailureRetainsOnlyVerifiedResultFormat(t *testing.T) {
	for _, format := range []ResultFormat{ResultFormatMarkdown, ""} {
		backend := newManagerTestBackend("test", 2)
		manager := newTestManager(t, ManagerOptions{}, backend)
		operator := OperatorController()
		spawned := spawnTestAgent(t, manager, operator, "")
		backend.setSnapshot(spawned.ID, BackendSnapshot{
			Phase: BackendPhaseFailed, Result: "# Partial",
			ResultFormat: format, Error: "provider failed",
		})
		final, err := manager.Get(t.Context(), operator, spawned.ID)
		if err != nil || final.State != StateFailed || final.Result != "# Partial" ||
			final.ResultFormat != format || final.Error != "provider failed" {
			t.Fatalf("failed snapshot format=%q final=%#v err=%v", format, final, err)
		}
	}
}

func TestConcurrentAcceptedCompletionAndTypedResultPublication(t *testing.T) {
	for _, state := range []State{StateCompleted, StatePartial} {
		t.Run(string(state), func(t *testing.T) {
			backend := newManagerTestBackend("typed-completion", 3)
			manager := newTestManager(t, ManagerOptions{}, backend)
			owner := OperatorController()
			spawned := spawnTestAgent(t, manager, owner, "")
			const payload = "# Final\n\n**original** | untouched"
			backend.setSnapshot(spawned.ID, BackendSnapshot{
				Phase: BackendPhaseIdle, Result: payload,
				ResultFormat: ResultFormatMarkdown,
			})
			event := CompletionEvent{
				AgentID: spawned.ID, WorkspaceID: "ws_test",
				Status: state, AttemptGeneration: spawned.AttemptGeneration,
			}
			if err := manager.ObserveAcceptedCompletion(event); err != nil {
				t.Fatal(err)
			}
			const readers = 12
			var wg sync.WaitGroup
			errCh := make(chan error, readers)
			for i := 0; i < readers; i++ {
				wg.Add(1)
				go func() {
					defer wg.Done()
					current, err := manager.Get(t.Context(), owner, spawned.ID)
					if err != nil {
						errCh <- err
						return
					}
					if current.State != state || current.ResultFormat != ResultFormatMarkdown ||
						current.Result != payload {
						errCh <- fmt.Errorf("inconsistent typed terminal snapshot: %#v", current)
					}
				}()
			}
			wg.Wait()
			close(errCh)
			for err := range errCh {
				t.Error(err)
			}
			if err := manager.ObserveAcceptedCompletion(event); err != nil {
				t.Fatalf("idempotent completion rejected: %v", err)
			}
			stale := event
			stale.AttemptGeneration++
			if err := manager.ObserveAcceptedCompletion(stale); err == nil {
				t.Fatal("stale generation completion accepted")
			}
			_, _, _, closes := backend.counts()
			if closes != 1 {
				t.Fatalf("backend resource closed %d times, want exactly once", closes)
			}
			final, err := manager.Get(t.Context(), owner, spawned.ID)
			if err != nil || final.State != state || final.ResultFormat != ResultFormatMarkdown ||
				final.Result != payload {
				t.Fatalf("terminal result altered by duplicate/stale completion: %#v err=%v", final, err)
			}
		})
	}
}
