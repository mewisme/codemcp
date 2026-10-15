package memory

import (
	"bytes"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"testing"

	"go.mewis.me/codemcp/internal/workspace"
)

func TestConcurrentDisjointUpsertsAcrossIndependentStores(t *testing.T) {
	root := filepath.Join(t.TempDir(), "state")
	const workers, count = 12, 14
	var wg sync.WaitGroup
	failures := make(chan error, workers)
	for i := 0; i < workers; i++ {
		wg.Add(1)
		go func(worker int) {
			defer wg.Done()
			store := NewStore(root)
			for item := 0; item < count; item++ {
				key := fmt.Sprintf("worker-%02d-entry-%02d", worker, item)
				if _, err := store.Upsert("ws_concurrent", "concurrent", key, "saved"); err != nil {
					failures <- err
					return
				}
			}
		}(i)
	}
	wg.Wait()
	close(failures)
	for err := range failures {
		t.Error(err)
	}
	if t.Failed() {
		return
	}
	document, err := NewStore(root).LoadDocument("ws_concurrent")
	if err != nil {
		t.Fatal(err)
	}
	if len(document.Entries) != workers*count {
		t.Fatalf("lost concurrent notes: got=%d want=%d", len(document.Entries), workers*count)
	}
	for i := 0; i < workers; i++ {
		for j := 0; j < count; j++ {
			key := fmt.Sprintf("worker-%02d-entry-%02d", i, j)
			found := false
			for _, entry := range document.Entries {
				if entry.Key == key {
					found = true
					break
				}
			}
			if !found {
				t.Fatalf("missing %s", key)
			}
		}
	}
}

func TestConcurrentRemoveAndUpsertKeepDisjointEntries(t *testing.T) {
	root := filepath.Join(t.TempDir(), "state")
	store := NewStore(root)
	for i := 0; i < 24; i++ {
		if _, err := store.Upsert("ws_updates", "old", fmt.Sprintf("item-%02d", i), "remove"); err != nil {
			t.Fatal(err)
		}
	}
	const workers = 8
	var wg sync.WaitGroup
	errs := make(chan error, workers*2)
	for i := 0; i < workers; i++ {
		wg.Add(2)
		go func(i int) {
			defer wg.Done()
			for j := 0; j < 12; j++ {
				if _, err := NewStore(root).Upsert("ws_updates", "new", fmt.Sprintf("worker-%d-%d", i, j), "keep"); err != nil {
					errs <- err
					return
				}
			}
		}(i)
		go func() {
			defer wg.Done()
			if _, _, err := NewStore(root).Remove("ws_updates", "old", ""); err != nil {
				errs <- err
			}
		}()
	}
	wg.Wait()
	close(errs)
	for err := range errs {
		t.Error(err)
	}
	if t.Failed() {
		return
	}
	entries, err := store.Get("ws_updates", "", "")
	if err != nil || len(entries) != workers*12 {
		t.Fatalf("remove/upsert lost independent entries: count=%d err=%v", len(entries), err)
	}
	for _, e := range entries {
		if e.Scope != "new" {
			t.Fatalf("removed scope unexpectedly remains: %#v", e)
		}
	}
}

func TestWorkspaceMemoryConcurrentProcesses(t *testing.T) {
	if os.Getenv("CODEMCP_MEMORY_WORKER") != "" {
		root := os.Getenv("CODEMCP_MEMORY_ROOT")
		id := os.Getenv("CODEMCP_MEMORY_WORKER")
		store := NewStore(root)
		for index := 0; index < 24; index++ {
			if _, err := store.Upsert("ws_multiprocess", "process", fmt.Sprintf("%s-%02d", id, index), "present"); err != nil {
				t.Fatal(err)
			}
		}
		return
	}
	root := filepath.Join(t.TempDir(), "state")
	const processes = 4
	commands := make([]*exec.Cmd, 0, processes)
	outputs := make([]*bytes.Buffer, 0, processes)
	for i := 0; i < processes; i++ {
		cmd := exec.Command(os.Args[0], "-test.run=^TestWorkspaceMemoryConcurrentProcesses$")
		cmd.Env = append(os.Environ(), "CODEMCP_MEMORY_WORKER="+fmt.Sprintf("worker-%d", i), "CODEMCP_MEMORY_ROOT="+root)
		output := &bytes.Buffer{}
		cmd.Stdout = output
		cmd.Stderr = output
		outputs = append(outputs, output)
		commands = append(commands, cmd)
	}
	for _, cmd := range commands {
		if err := cmd.Start(); err != nil {
			t.Fatal(err)
		}
	}
	for i, cmd := range commands {
		err := cmd.Wait()
		if err != nil {
			t.Fatalf("memory subprocess failed: %v output=%s", err, outputs[i].String())
		}
	}
	doc, err := NewStore(root).LoadDocument("ws_multiprocess")
	if err != nil {
		t.Fatal(err)
	}
	if len(doc.Entries) != processes*24 {
		t.Fatalf("lost cross-process notes: %d / %d", len(doc.Entries), processes*24)
	}
}

func TestWorkspaceMemoryManagedPathErrorsFailClosed(t *testing.T) {
	legacyRoot := t.TempDir()
	registeredRoot := t.TempDir()
	manager := workspace.NewManager(filepath.Join(t.TempDir(), "workspaces.json"))
	item, err := manager.Register(registeredRoot)
	if err != nil {
		t.Fatal(err)
	}
	store := NewWorkspaceStore(legacyRoot, manager)
	otherID := "ws_missing"
	for _, operation := range []struct {
		name string
		run  func() error
	}{
		{"load", func() error { _, err := store.Load(otherID); return err }},
		{"document", func() error { _, err := store.LoadDocument(otherID); return err }},
		{"save", func() error {
			_, err := store.SaveDocument(otherID, Document{Entries: []Entry{{Scope: "safe", Note: "no fallback"}}})
			return err
		}},
		{"upsert", func() error { _, err := store.Upsert(otherID, "safe", "", "no fallback"); return err }},
		{"get", func() error { _, err := store.Get(otherID, "", ""); return err }},
		{"remove", func() error { _, _, err := store.Remove(otherID, "safe", ""); return err }},
		{"analyze", func() error { _, err := store.Analyze(otherID, ""); return err }},
		{"fingerprint", func() error { _, err := NewIndexLifecycle(store, NewMemoryIndex()).fingerprint(otherID); return err }},
	} {
		if err := operation.run(); err == nil {
			t.Errorf("%s silently fell back on missing workspace", operation.name)
		}
	}
	if path := store.WorkspacePath(otherID); path != "" {
		t.Errorf("legacy path exposed on managed lookup failure: %q", path)
	}
	if _, err := os.Stat(filepath.Join(legacyRoot, "workspaces", otherID, "MEMORY.md")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("unexpected fallback memory file: %v", err)
	}
	// Corrupting the ownership marker must not trigger a second workspace
	// memory store or silently initialize a new identity.
	marker := filepath.Join(registeredRoot, ".cm", "workspace.json")
	if err := os.WriteFile(marker, []byte("{broken"), 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := store.Upsert(item.ID, "safe", "", "reject corrupt marker"); err == nil {
		t.Fatal("corrupted canonical workspace identity was accepted")
	}
	if _, err := os.Stat(filepath.Join(registeredRoot, ".cm", "memory", "MEMORY.md")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("corrupt identity unexpectedly wrote memory: %v", err)
	}
}

func TestWorkspaceMemoryRejectsRedirectedMemoryRootAndFile(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("symlink privileges may require Windows Developer Mode")
	}
	root, outside := t.TempDir(), t.TempDir()
	manager := workspace.NewManager(filepath.Join(t.TempDir(), "workspaces.json"))
	item, err := manager.Register(root)
	if err != nil {
		t.Fatal(err)
	}
	store := NewWorkspaceStore(t.TempDir(), manager)
	memoryRoot := filepath.Join(root, ".cm", "memory")
	if err := os.Symlink(outside, memoryRoot); err != nil {
		t.Fatal(err)
	}
	if _, err := store.Upsert(item.ID, "project", "", "outside"); err == nil {
		t.Fatal("memory root symlink was accepted")
	}
	if err := os.Remove(memoryRoot); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(memoryRoot, 0700); err != nil {
		t.Fatal(err)
	}
	target := filepath.Join(outside, "target.txt")
	if err := os.WriteFile(target, []byte("private"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(target, filepath.Join(memoryRoot, "MEMORY.md")); err != nil {
		t.Fatal(err)
	}
	if _, err := store.LoadDocument(item.ID); err == nil {
		t.Fatal("memory file symlink was accepted for reads")
	}
	if _, err := store.Upsert(item.ID, "project", "", "outside"); err == nil {
		t.Fatal("memory file symlink was accepted for writes")
	}
	data, err := os.ReadFile(target)
	if err != nil || string(data) != "private" {
		t.Fatalf("outside target was modified: %q err=%v", data, err)
	}
}

func TestWorkspaceMemoryUnavailableWorkspaceDoesNotWriteLegacyFallback(t *testing.T) {
	root := t.TempDir()
	legacyRoot := t.TempDir()
	manager := workspace.NewManager(filepath.Join(t.TempDir(), "workspaces.json"))
	item, err := manager.Register(root)
	if err != nil {
		t.Fatal(err)
	}
	store := NewWorkspaceStore(legacyRoot, manager)
	if err := os.RemoveAll(root); err != nil {
		t.Fatal(err)
	}
	if _, err := store.Upsert(item.ID, "project", "", "should fail"); err == nil {
		t.Fatal("unavailable workspace used legacy memory fallback")
	}
	if _, err := os.Stat(filepath.Join(legacyRoot, "workspaces", item.ID)); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("unavailable workspace fallback directory was created: %v", err)
	}
}

func TestWorkspaceMemoryUnmanagedLegacyRequiresValidIdentity(t *testing.T) {
	root := t.TempDir()
	store := NewStore(root)
	if _, err := store.Upsert("../escape", "project", "", "reject"); err == nil {
		t.Fatal("legacy unmanaged store accepted path traversal identity")
	}
	if path := store.WorkspacePath("../escape"); path != "" {
		t.Fatalf("invalid id produced path %q", path)
	}
	if _, err := store.Upsert("ws_legacy", "project", "", "explicit unmanaged state"); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(root, "workspaces", "ws_legacy", "MEMORY.md")); err != nil {
		t.Fatalf("explicit legacy store was not usable: %v", err)
	}
	if runtime.GOOS != "windows" {
		info, err := os.Stat(filepath.Join(root, "workspaces", "ws_legacy", "MEMORY.md"))
		if err != nil || info.Mode().Perm() != 0600 {
			t.Fatalf("memory mode=%v err=%v", info, err)
		}
	}
}

func TestWorkspaceMemoryLockFailureLeavesExistingDocument(t *testing.T) {
	root := t.TempDir()
	store := NewStore(root)
	if _, err := store.Upsert("ws_fault", "project", "", "preserve"); err != nil {
		t.Fatal(err)
	}
	path := store.WorkspacePath("ws_fault")
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	// The sibling lock pathname is occupied by a directory, so Acquire
	// must reject the mutation without reading or replacing the document.
	if err := os.Remove(path + ".lock"); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(path+".lock", 0700); err != nil {
		t.Fatal(err)
	}
	if _, err := store.Upsert("ws_fault", "project", "extra", "fail"); err == nil {
		t.Fatal("lock failure was ignored")
	}
	current, err := os.ReadFile(path)
	if err != nil || string(current) != string(data) {
		t.Fatalf("failed write corrupted prior document: %q %v", current, err)
	}
	if err := os.Remove(path + ".lock"); err != nil {
		t.Fatal(err)
	}
	if _, err := store.Upsert("ws_fault", "project", "extra", "success"); err != nil {
		t.Fatalf("store did not recover after lock error: %v", err)
	}
}

func TestWorkspaceMemoryLegacyContentMigratesOnlyWhenSaved(t *testing.T) {
	root := t.TempDir()
	store := NewStore(root)
	path := store.WorkspacePath("ws_migrating")
	if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
		t.Fatal(err)
	}
	legacy := "- 2025-01-02: legacy note\n"
	if err := os.WriteFile(path, []byte(legacy), 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := store.LoadDocument("ws_migrating"); err != nil {
		t.Fatal(err)
	}
	data, err := os.ReadFile(path)
	if err != nil || string(data) != legacy {
		t.Fatalf("load modified legacy bytes: %q err=%v", data, err)
	}
	if _, err := store.Upsert("ws_migrating", "project", "", "new"); err != nil {
		t.Fatal(err)
	}
	doc, err := store.LoadDocument("ws_migrating")
	if err != nil || len(doc.Entries) != 2 {
		t.Fatalf("migrated store lost entries: %#v err=%v", doc, err)
	}
	if _, err := os.Stat(path); err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(data), "## general") {
		t.Fatal("initial legacy format was already canonicalized")
	}
}
