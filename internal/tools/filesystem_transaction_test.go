package tools

import (
	"bytes"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"

	patcher "go.mewis.me/codemcp/internal/patch"
)

func assertNoTransactionArtifacts(t *testing.T, roots ...string) {
	t.Helper()
	for _, root := range roots {
		err := filepath.WalkDir(root, func(path string, entry os.DirEntry, err error) error {
			if err != nil {
				return err
			}
			if strings.HasPrefix(entry.Name(), ".codemcp-txn-") {
				t.Errorf("temporary transaction entry left behind: %s", path)
			}
			return nil
		})
		if err != nil {
			t.Fatal(err)
		}
	}
}

func TestTransactionalMultiPatchPreflightRejectsInvalidSecondHunk(t *testing.T) {
	runtime, workspaceID, root := newToolTestRuntime(t)
	first := filepath.Join(root, "first.txt")
	second := filepath.Join(root, "second.txt")
	for _, file := range []string{first, second} {
		if err := os.WriteFile(file, []byte("original\n"), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	result := callTool(t, runtime, "apply_patch", map[string]any{
		"workspace_id": workspaceID,
		"patch":        "*** Begin Patch\n*** Update File: first.txt\n@@\n-original\n+first changed\n*** Update File: second.txt\n@@\n-missing\n+second changed\n*** End Patch",
	})
	if !result.IsError {
		t.Fatalf("invalid second hunk was accepted: %#v", result)
	}
	for _, file := range []string{first, second} {
		data, err := os.ReadFile(file)
		if err != nil || string(data) != "original\n" {
			t.Fatalf("partial patch modified %s: %q err=%v", file, data, err)
		}
	}
	assertNoTransactionArtifacts(t, root)
}

func TestTransactionalMultiPatchRejectsDuplicateAndExistingCreate(t *testing.T) {
	runtime, workspaceID, root := newToolTestRuntime(t)
	file := filepath.Join(root, "same.txt")
	if err := os.WriteFile(file, []byte("old\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	for _, patch := range []string{
		"*** Begin Patch\n*** Update File: same.txt\n@@\n-old\n+new\n*** Delete File: same.txt\n*** End Patch",
		"*** Begin Patch\n*** Update File: same.txt\n@@\n-old\n+new\n*** Update File: ./same.txt\n@@\n-old\n+another\n*** End Patch",
		"*** Begin Patch\n*** Add File: same.txt\n+unexpected\n*** End Patch",
	} {
		result := callTool(t, runtime, "apply_patch", map[string]any{"workspace_id": workspaceID, "patch": patch})
		if !result.IsError {
			t.Fatalf("invalid patch was accepted: %#v", result)
		}
		data, err := os.ReadFile(file)
		if err != nil || string(data) != "old\n" {
			t.Fatalf("invalid patch changed file: %q err=%v", data, err)
		}
	}
	assertNoTransactionArtifacts(t, root)
}

func TestTransactionalMultiPatchDryRunLeavesNestedParentsAbsent(t *testing.T) {
	runtime, workspaceID, root := newToolTestRuntime(t)
	patch := "*** Begin Patch\n*** Add File: new/nested/file.txt\n+hello\n*** End Patch"
	result := callTool(t, runtime, "apply_patch", map[string]any{"workspace_id": workspaceID, "patch": patch, "dry_run": true})
	if result.IsError || result.StructuredContent.(ApplyPatchResult).CheckpointID != nil {
		t.Fatalf("dry-run failed or made a checkpoint: %#v", result)
	}
	if _, err := os.Stat(filepath.Join(root, "new")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("dry-run created nested directories: %v", err)
	}
	assertNoTransactionArtifacts(t, root)
}

func TestTransactionalMultiPatchPreflightFailureCleansNestedParents(t *testing.T) {
	runtime, workspaceID, root := newToolTestRuntime(t)
	file := filepath.Join(root, "existing.txt")
	if err := os.WriteFile(file, []byte("old\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	patch := "*** Begin Patch\n*** Add File: new/nested/file.txt\n+hello\n*** Update File: existing.txt\n@@\n-missing\n+changed\n*** End Patch"
	result := callTool(t, runtime, "apply_patch", map[string]any{"workspace_id": workspaceID, "patch": patch})
	if !result.IsError {
		t.Fatalf("failed preflight should reject entire batch: %#v", result)
	}
	if _, err := os.Stat(filepath.Join(root, "new")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("failed preflight left behind empty directories: %v", err)
	}
	data, err := os.ReadFile(file)
	if err != nil || string(data) != "old\n" {
		t.Fatalf("failed preflight mutated original: %q err=%v", data, err)
	}
	assertNoTransactionArtifacts(t, root)
}

func TestTransactionalMultiPatchRejectsParentChildConflicts(t *testing.T) {
	runtime, workspaceID, root := newToolTestRuntime(t)
	patch := "*** Begin Patch\n*** Add File: conflict\n+first\n*** Add File: conflict/child.txt\n+second\n*** End Patch"
	result := callTool(t, runtime, "apply_patch", map[string]any{"workspace_id": workspaceID, "patch": patch})
	if !result.IsError {
		t.Fatalf("nested conflict accepted: %#v", result)
	}
	if _, err := os.Stat(filepath.Join(root, "conflict")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("nested conflict mutated workspace: %v", err)
	}
	assertNoTransactionArtifacts(t, root)
}

func TestTransactionalMultiPatchRollbackRestoresInodesAndModes(t *testing.T) {
	runtime, workspaceID, root := newToolTestRuntime(t)
	first, second := filepath.Join(root, "first.txt"), filepath.Join(root, "second.txt")
	if err := os.WriteFile(first, []byte("old-first\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(second, []byte("old-second\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	originalInfo, err := os.Stat(first)
	if err != nil {
		t.Fatal(err)
	}
	ops := []patcher.MultiFileOp{
		{Path: first, Operation: "update", Patch: "@@\n-old-first\n+changed-first"},
		{Path: filepath.Join(root, "created.txt"), Operation: "create", Content: "brand-new"},
		{Path: second, Operation: "delete"},
	}
	tx, err := preflightMultiPatch(runtime.Workspaces, workspaceID, ops, false)
	if err != nil {
		t.Fatal(err)
	}
	defer tx.close()
	sentinel := errors.New("injected failure in third commit")
	err = tx.commit(transactionHooks{beforeCommit: func(index int) error {
		if index == 2 {
			return sentinel
		}
		return nil
	}})
	if !errors.Is(err, sentinel) {
		t.Fatalf("expected fault, got %v", err)
	}
	for _, expectation := range []struct{ path, want string }{{first, "old-first\n"}, {second, "old-second\n"}} {
		data, err := os.ReadFile(expectation.path)
		if err != nil || string(data) != expectation.want {
			t.Fatalf("rollback failed on %s: %q err=%v", expectation.path, data, err)
		}
	}
	if _, err := os.Stat(filepath.Join(root, "created.txt")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("rollback kept created file: %v", err)
	}
	info, err := os.Stat(first)
	if err != nil || !os.SameFile(info, originalInfo) || info.Mode().Perm() != 0o600 {
		t.Fatalf("rollback did not restore old inode and permissions: info=%v err=%v", info, err)
	}
	tx.close()
	assertNoTransactionArtifacts(t, root)
}

func TestTransactionalMultiPatchSuccessAndRewind(t *testing.T) {
	runtime, workspaceID, root := newToolTestRuntime(t)
	if err := os.WriteFile(filepath.Join(root, "update.txt"), []byte("old\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "delete.txt"), []byte("deleted\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	patch := "*** Begin Patch\n*** Update File: update.txt\n@@\n-old\n+new\n*** Add File: nested/created.txt\n+created\n*** Delete File: delete.txt\n*** End Patch"
	dry := callTool(t, runtime, "apply_patch", map[string]any{"workspace_id": workspaceID, "patch": patch, "dry_run": true})
	if dry.IsError {
		t.Fatalf("valid dry-run was rejected: %#v", dry)
	}
	dryValue := dry.StructuredContent.(ApplyPatchResult)
	if dryValue.CheckpointID != nil || len(dryValue.Files) != 3 {
		t.Fatalf("dry-run result contract changed: %#v", dryValue)
	}
	if _, err := os.Stat(filepath.Join(root, "nested", "created.txt")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("dry-run created a file: %v", err)
	}
	result := callTool(t, runtime, "apply_patch", map[string]any{"workspace_id": workspaceID, "patch": patch})
	if result.IsError {
		t.Fatalf("patch failed: %#v", result)
	}
	value := result.StructuredContent.(ApplyPatchResult)
	if value.CheckpointID == nil || len(value.Files) != 3 {
		t.Fatalf("checkpoint or per-file response missing: %#v", value)
	}
	for _, want := range []struct{ path, content string }{
		{filepath.Join(root, "update.txt"), "new\n"}, {filepath.Join(root, "nested", "created.txt"), "created"},
	} {
		data, err := os.ReadFile(want.path)
		if err != nil || string(data) != want.content {
			t.Fatalf("unexpected result %s: %q err=%v", want.path, data, err)
		}
	}
	if _, err := os.Stat(filepath.Join(root, "delete.txt")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("deleted file remained: %v", err)
	}
	restored := callTool(t, runtime, "rewind", map[string]any{"workspace_id": workspaceID, "action": "restore", "checkpoint_id": *value.CheckpointID})
	if restored.IsError {
		t.Fatalf("rewind failed: %#v", restored)
	}
	for _, want := range []struct{ path, content string }{{filepath.Join(root, "update.txt"), "old\n"}, {filepath.Join(root, "delete.txt"), "deleted\n"}} {
		data, err := os.ReadFile(want.path)
		if err != nil || string(data) != want.content {
			t.Fatalf("rewind mismatch: %s data=%q err=%v", want.path, data, err)
		}
	}
	if _, err := os.Stat(filepath.Join(root, "nested", "created.txt")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("rewind retained created file: %v", err)
	}
	assertNoTransactionArtifacts(t, root)
}

func TestCrossRootMoveSourceDeleteFailureRestoresExistingDestination(t *testing.T) {
	runtime, workspaceID, root := newToolTestRuntime(t)
	other := t.TempDir()
	if _, err := runtime.Workspaces.AddAllowDir(workspaceID, other); err != nil {
		t.Fatal(err)
	}
	source := filepath.Join(root, "source.txt")
	dest := filepath.Join(other, "destination.txt")
	if err := os.WriteFile(source, []byte("source-payload"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(dest, []byte("previous-destination"), 0o644); err != nil {
		t.Fatal(err)
	}
	destBefore, err := os.Stat(dest)
	if err != nil {
		t.Fatal(err)
	}
	sourceRooted, err := openRootedPath(runtime.Workspaces, workspaceID, source)
	if err != nil {
		t.Fatal(err)
	}
	defer sourceRooted.Close()
	destRooted, err := openRootedPath(runtime.Workspaces, workspaceID, dest)
	if err != nil {
		t.Fatal(err)
	}
	defer destRooted.Close()
	sentinel := errors.New("injected source unlink failure")
	err = moveRootedFileCrossRoots(sourceRooted, destRooted, transactionHooks{beforeSourceRemove: func() error { return sentinel }})
	if !errors.Is(err, sentinel) {
		t.Fatalf("failure was not forwarded: %v", err)
	}
	for _, want := range []struct{ path, content string }{{source, "source-payload"}, {dest, "previous-destination"}} {
		data, err := os.ReadFile(want.path)
		if err != nil || string(data) != want.content {
			t.Fatalf("rollback corrupted %s: %q err=%v", want.path, data, err)
		}
	}
	info, err := os.Stat(dest)
	if err != nil || !os.SameFile(destBefore, info) {
		t.Fatalf("destination inode was not restored: %v", err)
	}
	assertNoTransactionArtifacts(t, root, other)
}

func TestCrossRootMoveCopyFailureDoesNotTruncateDestination(t *testing.T) {
	runtime, workspaceID, root := newToolTestRuntime(t)
	other := t.TempDir()
	if _, err := runtime.Workspaces.AddAllowDir(workspaceID, other); err != nil {
		t.Fatal(err)
	}
	source := filepath.Join(root, "source.txt")
	dest := filepath.Join(other, "destination.txt")
	if err := os.WriteFile(source, bytes.Repeat([]byte("x"), 1024), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(dest, []byte("must survive"), 0o600); err != nil {
		t.Fatal(err)
	}
	a, err := openRootedPath(runtime.Workspaces, workspaceID, source)
	if err != nil {
		t.Fatal(err)
	}
	defer a.Close()
	b, err := openRootedPath(runtime.Workspaces, workspaceID, dest)
	if err != nil {
		t.Fatal(err)
	}
	defer b.Close()
	sentinel := errors.New("injected short cross-root copy")
	err = moveRootedFileCrossRoots(a, b, transactionHooks{copyFn: func(writer io.Writer, reader io.Reader) (int64, error) {
		_, _ = io.CopyN(writer, reader, 10)
		return 10, sentinel
	}})
	if !errors.Is(err, sentinel) {
		t.Fatalf("copy fault not reported: %v", err)
	}
	current, err := os.ReadFile(dest)
	if err != nil || string(current) != "must survive" {
		t.Fatalf("destination lost after failed staging: %q err=%v", current, err)
	}
	if _, err := os.Stat(source); err != nil {
		t.Fatalf("source removed after failed staging: %v", err)
	}
	assertNoTransactionArtifacts(t, root, other)
}

func TestCrossRootMoveRejectsSilentlyShortCopy(t *testing.T) {
	runtime, workspaceID, root := newToolTestRuntime(t)
	other := t.TempDir()
	if _, err := runtime.Workspaces.AddAllowDir(workspaceID, other); err != nil {
		t.Fatal(err)
	}
	source, dest := filepath.Join(root, "source.txt"), filepath.Join(other, "dest.txt")
	if err := os.WriteFile(source, []byte("original long contents"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(dest, []byte("previous destination"), 0600); err != nil {
		t.Fatal(err)
	}
	a := atomicTestPath(t, root, "source.txt")
	b := atomicTestPath(t, other, "dest.txt")
	err := moveRootedFileCrossRoots(a, b, transactionHooks{copyFn: func(w io.Writer, r io.Reader) (int64, error) {
		return io.CopyN(w, r, 4)
	}})
	if err == nil || !strings.Contains(err.Error(), "incomplete rooted copy") {
		t.Fatalf("silently truncated copy was accepted: %v", err)
	}
	for _, want := range []struct{ path, contents string }{{source, "original long contents"}, {dest, "previous destination"}} {
		data, err := os.ReadFile(want.path)
		if err != nil || string(data) != want.contents {
			t.Fatalf("short copy corrupted %s: %q err=%v", want.path, data, err)
		}
	}
	assertNoTransactionArtifacts(t, root, other)
}

func TestCrossRootMoveDetectsSourceChangedDuringCopy(t *testing.T) {
	runtime, workspaceID, root := newToolTestRuntime(t)
	other := t.TempDir()
	if _, err := runtime.Workspaces.AddAllowDir(workspaceID, other); err != nil {
		t.Fatal(err)
	}
	source, dest := filepath.Join(root, "source.txt"), filepath.Join(other, "dest.txt")
	if err := os.WriteFile(source, []byte("old"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(dest, []byte("destination"), 0600); err != nil {
		t.Fatal(err)
	}
	a := atomicTestPath(t, root, "source.txt")
	b := atomicTestPath(t, other, "dest.txt")
	err := moveRootedFileCrossRoots(a, b, transactionHooks{copyFn: func(w io.Writer, r io.Reader) (int64, error) {
		count, err := io.Copy(w, r)
		if err != nil {
			return count, err
		}
		if err := os.WriteFile(source, []byte("changed after source was read"), 0600); err != nil {
			return count, err
		}
		return count, nil
	}})
	if err == nil || !strings.Contains(err.Error(), "source changed") {
		t.Fatalf("stale source move was accepted: %v", err)
	}
	data, err := os.ReadFile(source)
	if err != nil || string(data) != "changed after source was read" {
		t.Fatalf("source changed during copying was removed: %q err=%v", data, err)
	}
	data, err = os.ReadFile(dest)
	if err != nil || string(data) != "destination" {
		t.Fatalf("preexisting destination was modified: %q err=%v", data, err)
	}
	assertNoTransactionArtifacts(t, root, other)
}

func TestCrossRootMoveOverwriteAndCopyOverwrite(t *testing.T) {
	runtime, workspaceID, root := newToolTestRuntime(t)
	other := t.TempDir()
	if _, err := runtime.Workspaces.AddAllowDir(workspaceID, other); err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct{ tool, source, destination string }{
		{"copy_file", "copy.txt", "copied.txt"},
		{"move_file", "move.txt", "moved.txt"},
	} {
		source := filepath.Join(root, tc.source)
		dest := filepath.Join(other, tc.destination)
		if err := os.WriteFile(source, []byte("new-data"), 0o600); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(dest, []byte("old-data"), 0o640); err != nil {
			t.Fatal(err)
		}
		result := callTool(t, runtime, tc.tool, map[string]any{"workspace_id": workspaceID, "source": tc.source, "destination": dest})
		if result.IsError {
			t.Fatalf("%s failed: %#v", tc.tool, result)
		}
		value := result.StructuredContent.(CopyMoveResult)
		if value.CheckpointID == nil {
			t.Fatalf("%s lost checkpoint", tc.tool)
		}
		contents, err := os.ReadFile(dest)
		if err != nil || string(contents) != "new-data" {
			t.Fatalf("%s destination=%q err=%v", tc.tool, contents, err)
		}
		if tc.tool == "move_file" {
			if _, err := os.Stat(source); !errors.Is(err, os.ErrNotExist) {
				t.Fatalf("move retained source: %v", err)
			}
		}
		mode, err := os.Stat(dest)
		if err != nil || mode.Mode().Perm() != 0o640 {
			t.Fatalf("%s changed overwritten destination mode: %v err=%v", tc.tool, mode, err)
		}
	}
	assertNoTransactionArtifacts(t, root, other)
}

func TestPatchTransactionFailingSecondPublishRestoresFirst(t *testing.T) {
	runtime, workspaceID, root := newToolTestRuntime(t)
	var ops []patcher.MultiFileOp
	for i := 0; i < 3; i++ {
		path := filepath.Join(root, fmt.Sprintf("file-%d.txt", i))
		if err := os.WriteFile(path, []byte("original"), 0o600); err != nil {
			t.Fatal(err)
		}
		ops = append(ops, patcher.MultiFileOp{Path: path, Operation: "update", Patch: "@@\n-original\n+updated"})
	}
	tx, err := preflightMultiPatch(runtime.Workspaces, workspaceID, ops, false)
	if err != nil {
		t.Fatal(err)
	}
	defer tx.close()
	err = tx.commit(transactionHooks{beforeCommit: func(index int) error {
		if index == 1 {
			return errors.New("injected second file failure")
		}
		return nil
	}})
	if err == nil {
		t.Fatal("transaction should fail")
	}
	for _, op := range ops {
		data, err := os.ReadFile(op.Path)
		if err != nil || string(data) != "original" {
			t.Fatalf("rollback mismatch %s: %q err=%v", op.Path, data, err)
		}
	}
	tx.close()
	assertNoTransactionArtifacts(t, root)
}

func TestPatchTransactionRollbackDoesNotOverwriteConcurrentReplacement(t *testing.T) {
	runtime, workspaceID, root := newToolTestRuntime(t)
	first, second := filepath.Join(root, "first.txt"), filepath.Join(root, "second.txt")
	for _, path := range []string{first, second} {
		if err := os.WriteFile(path, []byte("original"), 0600); err != nil {
			t.Fatal(err)
		}
	}
	tx, err := preflightMultiPatch(runtime.Workspaces, workspaceID, []patcher.MultiFileOp{
		{Path: first, Operation: "update", Patch: "@@\n-original\n+changed"},
		{Path: second, Operation: "update", Patch: "@@\n-original\n+changed"},
	}, false)
	if err != nil {
		t.Fatal(err)
	}
	defer tx.close()
	err = tx.commit(transactionHooks{beforeCommit: func(index int) error {
		if index != 1 {
			return nil
		}
		if err := os.Rename(first, filepath.Join(root, "moved-by-other-writer.txt")); err != nil {
			return err
		}
		if err := os.WriteFile(first, []byte("other writer's entry"), 0600); err != nil {
			return err
		}
		return errors.New("abort after another writer replaced first target")
	}})
	if err == nil || !strings.Contains(err.Error(), "changed externally") {
		t.Fatalf("rollback did not report an external conflict: %v", err)
	}
	actual, err := os.ReadFile(first)
	if err != nil || string(actual) != "other writer's entry" {
		t.Fatalf("concurrent writer was overwritten by rollback: %q err=%v", actual, err)
	}
	// Since recovery cannot safely overwrite the other writer, preserve the
	// prior inode under a unique, recovery-capable transaction backup name.
	backups, err := filepath.Glob(filepath.Join(root, ".codemcp-txn-*"))
	if err != nil || len(backups) == 0 {
		t.Fatalf("original backup was lost on rollback conflict: %v, err=%v", backups, err)
	}
	foundOriginal := false
	for _, backup := range backups {
		data, readErr := os.ReadFile(backup)
		if readErr == nil && string(data) == "original" {
			foundOriginal = true
		}
	}
	if !foundOriginal {
		t.Fatal("transaction discarded the original inode on recovery conflict")
	}
}

func TestPatchTransactionDetectsOriginalContentChangedAfterPreflight(t *testing.T) {
	runtime, workspaceID, root := newToolTestRuntime(t)
	file := filepath.Join(root, "shared.txt")
	if err := os.WriteFile(file, []byte("original"), 0600); err != nil {
		t.Fatal(err)
	}
	tx, err := preflightMultiPatch(runtime.Workspaces, workspaceID, []patcher.MultiFileOp{
		{Path: file, Operation: "update", Patch: "@@\n-original\n+patched"},
	}, false)
	if err != nil {
		t.Fatal(err)
	}
	defer tx.close()
	if err := os.WriteFile(file, []byte("other writer updated this file"), 0600); err != nil {
		t.Fatal(err)
	}
	err = tx.commit(transactionHooks{})
	if err == nil || !strings.Contains(err.Error(), "changed since preflight") {
		t.Fatalf("stale update was accepted: %v", err)
	}
	data, err := os.ReadFile(file)
	if err != nil || string(data) != "other writer updated this file" {
		t.Fatalf("stale update overwrote concurrent writer: %q err=%v", data, err)
	}
	tx.close()
	assertNoTransactionArtifacts(t, root)
}
