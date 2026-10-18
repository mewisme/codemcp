package tools

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

func TestFilesystemPathLocksSerializeSameTarget(t *testing.T) {
	path := filepath.Join(t.TempDir(), "shared.txt")
	unlock := lockFilesystemPaths(path)
	entered := make(chan struct{})
	finished := make(chan struct{})
	go func() {
		defer close(finished)
		release := lockFilesystemPaths(path)
		close(entered)
		release()
	}()
	select {
	case <-entered:
		t.Fatal("same-path mutation overlapped")
	default:
	}
	unlock()
	<-finished
}

func TestFilesystemPathLocksIndependentTargets(t *testing.T) {
	root := t.TempDir()
	unlock := lockFilesystemPaths(filepath.Join(root, "a"))
	defer unlock()
	var wg sync.WaitGroup
	wg.Add(1)
	go func() {
		defer wg.Done()
		release := lockFilesystemPaths(filepath.Join(root, "b"))
		release()
	}()
	wg.Wait()
}

func TestFilesystemVersionRejectsExternalOverwrite(t *testing.T) {
	path := filepath.Join(t.TempDir(), "target")
	if err := os.WriteFile(path, []byte("before"), 0600); err != nil {
		t.Fatal(err)
	}
	version, err := captureFilesystemVersion(path)
	if err != nil {
		t.Fatal(err)
	}
	other := path + ".replacement"
	if err := os.WriteFile(other, []byte("after"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(other, path); err != nil {
		t.Fatal(err)
	}
	if err := verifyFilesystemVersion(path, version); err == nil {
		t.Fatal("expected conflict after external replacement")
	}
}

func TestFilesystemPathLocksDirectoryBlocksDescendant(t *testing.T) {
	root := t.TempDir()
	parent := filepath.Join(root, "subtree")
	child := filepath.Join(parent, "deep", "file.go")
	releaseParent := lockFilesystemPaths(parent)
	entered := make(chan struct{})
	finished := make(chan struct{})
	go func() {
		defer close(finished)
		release := readLockFilesystemPaths(child)
		close(entered)
		release()
	}()
	select {
	case <-entered:
		t.Fatal("descendant read overlapped directory mutation")
	case <-time.After(20 * time.Millisecond):
	}
	releaseParent()
	select {
	case <-entered:
	case <-time.After(time.Second):
		t.Fatal("descendant read remained blocked after directory mutation")
	}
	<-finished
}

func TestFilesystemPathLocksAncestorSharedForSiblings(t *testing.T) {
	root := t.TempDir()
	release := lockFilesystemPaths(filepath.Join(root, "left", "file.go"))
	defer release()
	done := make(chan struct{})
	go func() {
		defer close(done)
		releaseSibling := lockFilesystemPaths(filepath.Join(root, "right", "file.go"))
		releaseSibling()
	}()
	select {
	case <-done:
	case <-time.After(time.Second):
		t.Fatal("sibling operations unexpectedly serialized")
	}
}

func TestConcurrentEditFileRejectsStaleReplacement(t *testing.T) {
	runtime, workspaceID, root := newToolTestRuntime(t)
	path := filepath.Join(root, "concurrent.go")
	if err := os.WriteFile(path, []byte("original"), 0600); err != nil {
		t.Fatal(err)
	}
	const workers = 24
	var group sync.WaitGroup
	start := make(chan struct{})
	outcome := make(chan bool, workers)
	for i := 0; i < workers; i++ {
		group.Add(1)
		go func(i int) {
			defer group.Done()
			<-start
			result, err := runtime.Call(context.Background(), "edit_file", map[string]any{
				"workspace_id": workspaceID,
				"path":         "concurrent.go",
				"old_text":     "original",
				"new_text":     fmt.Sprintf("writer-%d", i),
			})
			outcome <- err == nil && !result.IsError
		}(i)
	}
	close(start)
	group.Wait()
	close(outcome)
	successes := 0
	for success := range outcome {
		if success {
			successes++
		}
	}
	if successes != 1 {
		t.Fatalf("concurrent replacement success count = %d, want exactly 1", successes)
	}
	content, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.HasPrefix(string(content), "writer-") {
		t.Fatalf("unexpected committed value: %q", content)
	}
}

func TestFilesystemRevisionDetectsSameSizeSameTimestampChange(t *testing.T) {
	path := filepath.Join(t.TempDir(), "target")
	if err := os.WriteFile(path, []byte("before"), 0600); err != nil {
		t.Fatal(err)
	}
	before, err := captureFilesystemVersion(path)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte("AFTER!"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.Chtimes(path, before.info.ModTime(), before.info.ModTime()); err != nil {
		t.Fatal(err)
	}
	if err := verifyFilesystemVersion(path, before); err == nil {
		t.Fatal("same-size same-time overwrite accepted")
	}
}
func TestFilesystemRevisionCASStaleEdit(t *testing.T) {
	runtime, workspaceID, root := newToolTestRuntime(t)
	path := filepath.Join(root, "shared.txt")
	if err := os.WriteFile(path, []byte("same prefix"), 0600); err != nil {
		t.Fatal(err)
	}
	original, err := captureFilesystemVersion(path)
	if err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"write_file", "edit_file", "write_file_base64"} {
		args := map[string]any{"workspace_id": workspaceID, "path": "shared.txt", "expected_revision": original.revision(), "content": "next", "old_text": "same", "new_text": "different"}
		if name == "write_file_base64" {
			args["content"] = "bmV4dA=="
		}
		if _, err := runtime.Call(context.Background(), name, args); err != nil {
			t.Fatalf("first %s: %v", name, err)
		}
		if result, err := runtime.Call(context.Background(), name, args); err == nil && !result.IsError {
			t.Fatalf("stale %s accepted", name)
		}
		if err := os.WriteFile(path, []byte("same prefix"), 0600); err != nil {
			t.Fatal(err)
		}
	}
}

func TestFilesystemReadRevisionAndStaleWrite(t *testing.T) {
	runtime, id, root := newToolTestRuntime(t)
	if err := os.WriteFile(filepath.Join(root, "shared.txt"), []byte("initial"), 0600); err != nil {
		t.Fatal(err)
	}
	read := callTool(t, runtime, "read_text_file", map[string]any{"workspace_id": id, "path": "shared.txt"})
	if read.IsError {
		t.Fatalf("read failure: %#v", read)
	}
	revision := read.StructuredContent.(ReadTextFileResult).Revision
	if !strings.HasPrefix(revision, "sha256:") {
		t.Fatalf("invalid file revision: %q", revision)
	}
	args := map[string]any{"workspace_id": id, "path": "shared.txt", "content": "first", "expected_revision": revision}
	if result := callTool(t, runtime, "write_file", args); result.IsError {
		t.Fatalf("first CAS: %#v", result)
	}
	args["content"] = "second"
	if result := callTool(t, runtime, "write_file", args); !result.IsError {
		t.Fatal("stale overwrite did not conflict")
	}
	content, err := os.ReadFile(filepath.Join(root, "shared.txt"))
	if err != nil || string(content) != "first" {
		t.Fatalf("file lost update: %q err=%v", content, err)
	}
}
