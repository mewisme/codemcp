package workspace

import (
	"errors"
	"os"
	"path/filepath"
	"testing"
)

func TestPruneStatErrorsRemovesOnlyStatFailuresAndPersistsOnce(t *testing.T) {
	store := filepath.Join(t.TempDir(), "workspaces.json")
	manager := NewManager(store)
	validRoot := t.TempDir()
	missingRoot := t.TempDir()
	stateErrorRoot := t.TempDir()

	valid, err := manager.Register(validRoot)
	if err != nil {
		t.Fatal(err)
	}
	missing, err := manager.Register(missingRoot)
	if err != nil {
		t.Fatal(err)
	}
	stateError, err := manager.Register(stateErrorRoot)
	if err != nil {
		t.Fatal(err)
	}
	container, err := manager.CreateContainer("cleanup")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := manager.AddWorkspacesToContainer(container.ID, []string{valid.ID, missing.ID, stateError.ID}); err != nil {
		t.Fatal(err)
	}
	manager.mu.Lock()
	manager.aliases["ws_legacy_missing"] = missing.ID
	if err := manager.saveLocked(); err != nil {
		manager.mu.Unlock()
		t.Fatal(err)
	}
	manager.mu.Unlock()

	if err := os.RemoveAll(missingRoot); err != nil {
		t.Fatal(err)
	}
	if err := os.RemoveAll(filepath.Join(stateErrorRoot, LocalDirName)); err != nil {
		t.Fatal(err)
	}

	removed, err := manager.PruneStatErrors()
	if err != nil {
		t.Fatal(err)
	}
	if len(removed) != 1 || removed[0].ID != missing.ID || removed[0].Error == "" {
		t.Fatalf("removed=%#v", removed)
	}
	if _, err := manager.Get(missing.ID); !errors.Is(err, ErrNotFound) {
		t.Fatalf("missing workspace remains registered: %v", err)
	}
	if _, err := manager.Get(valid.ID); err != nil {
		t.Fatalf("valid workspace removed: %v", err)
	}
	if _, err := manager.Get(stateError.ID); err != nil {
		t.Fatalf("existing root with state error removed: %v", err)
	}
	container, err = manager.GetContainer(container.ID)
	if err != nil {
		t.Fatal(err)
	}
	if containsString(container.WorkspaceIDs, missing.ID) {
		t.Fatalf("container still references removed workspace: %#v", container.WorkspaceIDs)
	}
	manager.mu.RLock()
	_, aliasExists := manager.aliases["ws_legacy_missing"]
	manager.mu.RUnlock()
	if aliasExists {
		t.Fatal("legacy alias still references removed workspace")
	}

	reloaded := NewManager(store)
	if _, err := reloaded.Get(missing.ID); !errors.Is(err, ErrNotFound) {
		t.Fatalf("removed workspace persisted after reload: %v", err)
	}
	if _, err := reloaded.Get(valid.ID); err != nil {
		t.Fatalf("valid workspace missing after reload: %v", err)
	}
}
