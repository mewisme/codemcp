package upstream

import (
	"errors"
	"path/filepath"
	"sync"
	"testing"
)

func TestConditionalMutationSerializesCompetingWriters(t *testing.T) {
	manager := NewManager(NewStore(filepath.Join(t.TempDir(), "upstreams.json")))
	original := Server{ID: "atomic", Name: "original", Transport: "stdio", Command: "node"}
	if err := manager.Add(original); err != nil {
		t.Fatal(err)
	}
	entered := make(chan struct{})
	release := make(chan struct{})
	finished := make(chan error, 1)
	go func() {
		_, err := manager.UpdateConditional("atomic", func(current Server) (bool, error) {
			close(entered)
			<-release
			return current.Name == "original", nil
		}, func(current Server) (Server, error) {
			current.Name = "desktop"
			return current, nil
		})
		finished <- err
	}()
	<-entered
	var writer sync.WaitGroup
	writer.Add(1)
	go func() {
		defer writer.Done()
		other := original
		other.Name = "cli"
		if err := manager.Add(other); err != nil {
			t.Errorf("concurrent writer: %v", err)
		}
	}()
	close(release)
	if err := <-finished; err != nil {
		t.Fatal(err)
	}
	writer.Wait()
	current, _ := manager.Get("atomic")
	if current.Name != "cli" && current.Name != "desktop" {
		t.Fatalf("unexpected final state: %#v", current)
	}
	if _, err := manager.UpdateConditional("atomic", func(current Server) (bool, error) {
		return current.Name == "original", nil
	}, func(current Server) (Server, error) {
		current.Name = "stale"
		return current, nil
	}); !errors.Is(err, ErrMutationConflict) {
		t.Fatalf("stale writer error=%v", err)
	}
	current, _ = manager.Get("atomic")
	if current.Name == "stale" {
		t.Fatal("stale writer overwrote newer state")
	}
}

func TestConditionalMutationRejectsStaleAndMissingWithoutCleanup(t *testing.T) {
	client := &managerLifecycleClient{}
	manager := NewManagerWithClient(NewStore(filepath.Join(t.TempDir(), "upstreams.json")), client)
	original := Server{ID: "alpha", Name: "initial", Transport: "stdio", Command: "node"}
	if err := manager.Add(original); err != nil {
		t.Fatal(err)
	}
	reject := func(Server) (bool, error) { return false, nil }
	if err := manager.RemoveConditional("alpha", reject); !errors.Is(err, ErrMutationConflict) {
		t.Fatalf("stale remove: %v", err)
	}
	if _, _, err := manager.SetEnabledConditional("alpha", true, reject); !errors.Is(err, ErrMutationConflict) {
		t.Fatalf("stale enable: %v", err)
	}
	if err := manager.AddConditional(original, reject); !errors.Is(err, ErrMutationConflict) {
		t.Fatalf("stale add: %v", err)
	}
	if _, err := manager.UpdateConditional("missing", nil, func(s Server) (Server, error) { return s, nil }); !errors.Is(err, ErrMutationNotFound) {
		t.Fatalf("missing update: %v", err)
	}
	if len(client.closes) != 0 || len(client.clears) != 0 {
		t.Fatalf("rejected writers triggered cleanup: closes=%v clears=%v", client.closes, client.clears)
	}
	if current, ok := manager.Get("alpha"); !ok || current.Name != original.Name {
		t.Fatalf("rejected mutation modified state: %#v, %t", current, ok)
	}
}
