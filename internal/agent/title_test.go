package agent

import (
	"strings"
	"testing"
	"time"
	"unicode/utf8"
)

func TestObserveBackendTitlePublishesMetadataAndFencesAttempts(t *testing.T) {
	manager := newTestManager(t, ManagerOptions{}, newManagerTestBackend("chatgpt-web", 3))
	controller := OperatorController()
	spawned := spawnTestAgent(t, manager, controller, "")
	sub, initial := manager.SubscribeEventsSnapshot("", 8)
	defer sub.Close()
	if len(initial.Agents) != 1 {
		t.Fatalf("unexpected initial agent snapshot: %#v", initial)
	}

	manager.ObserveBackendTitle(spawned.ID, 0, "ignored")
	manager.ObserveBackendTitle(spawned.ID, 2, "wrong generation")
	manager.ObserveBackendTitle(spawned.ID, 1, "   ")
	unchanged, err := manager.Get(t.Context(), controller, spawned.ID)
	if err != nil || unchanged.Revision != spawned.Revision {
		t.Fatalf("invalid title changed agent metadata: %#v err=%v", unchanged, err)
	}

	manager.ObserveBackendTitle(spawned.ID, 1, "  Project\n Title\u200b  ")
	got, err := manager.Get(t.Context(), controller, spawned.ID)
	if err != nil || got.Title != "Project Title" || got.Revision != spawned.Revision+1 {
		t.Fatalf("normalized title not projected: %#v err=%v", got, err)
	}
	event := <-sub.Events
	if event.Agent.Title != got.Title || event.Agent.Revision != got.Revision {
		t.Fatalf("title update did not publish canonical event: %#v", event)
	}
	waited, err := manager.Wait(t.Context(), controller, spawned.ID, spawned.Revision, time.Second)
	if err != nil || waited.Title != got.Title {
		t.Fatalf("title update not observable by wait: %#v err=%v", waited, err)
	}
	listed, err := manager.List(t.Context(), controller)
	if err != nil || len(listed) != 1 || listed[0].Title != got.Title {
		t.Fatalf("title update not observable in list: %#v err=%v", listed, err)
	}

	manager.ObserveBackendTitle(spawned.ID, 1, "Project Title")
	manager.ObserveBackendTitle(spawned.ID, 1, "     ")
	current, _ := manager.Get(t.Context(), controller, spawned.ID)
	if current.Revision != got.Revision {
		t.Fatal("duplicate or blank title changed revision")
	}

	manager.mu.Lock()
	manager.entries[spawned.ID].record.AttemptGeneration = 2
	manager.mu.Unlock()
	manager.ObserveBackendTitle(spawned.ID, 1, "stale attempt")
	current, _ = manager.Get(t.Context(), controller, spawned.ID)
	if current.Title != got.Title || current.Revision != got.Revision {
		t.Fatalf("stale title overwrote new generation: %#v", current)
	}
}

func TestNormalizeTitleBoundsUntrustedText(t *testing.T) {
	text := NormalizeTitle(strings.Repeat("é", MaxTitleBytes) + "\nInjected\x00")
	if len([]byte(text)) > MaxTitleBytes || !utf8.ValidString(text) {
		t.Fatalf("title not UTF-8 bounded: %q", text)
	}
	if NormalizeTitle("\u202e Hello \u200b world\n") != "Hello world" {
		t.Fatal("control and format characters were not stripped")
	}
}
