package tools

import (
	"bytes"
	"context"
	"encoding/base64"
	"errors"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"testing"
)

func atomicTestPath(t *testing.T, root, relative string) *rootedPath {
	t.Helper()
	opened, err := os.OpenRoot(root)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = opened.Close() })
	return &rootedPath{root: opened, relative: relative, absolute: filepath.Join(root, relative)}
}

func assertNoAtomicTempFiles(t *testing.T, root string) {
	t.Helper()
	err := filepath.WalkDir(root, func(path string, entry os.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if strings.HasPrefix(entry.Name(), ".codemcp-write-") {
			t.Errorf("staged atomic file was not cleaned up: %s", path)
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
}

func TestRootedAtomicWritePreservesModeAndOriginalInode(t *testing.T) {
	root := t.TempDir()
	file := filepath.Join(root, "existing.txt")
	if err := os.WriteFile(file, []byte("before"), 0o600); err != nil {
		t.Fatal(err)
	}
	original, err := os.Open(file)
	if err != nil {
		t.Fatal(err)
	}
	defer original.Close()
	path := atomicTestPath(t, root, "existing.txt")
	if err := path.WriteFile([]byte("after"), 0o644); err != nil {
		t.Fatal(err)
	}
	data, err := os.ReadFile(file)
	if err != nil || string(data) != "after" {
		t.Fatalf("new published file = %q err=%v", data, err)
	}
	stat, err := os.Stat(file)
	if err != nil || stat.Mode().Perm() != 0o600 {
		t.Fatalf("original permissions were not preserved: stat=%v err=%v", stat, err)
	}
	if runtime.GOOS != "windows" {
		oldBytes, readErr := io.ReadAll(original)
		if readErr != nil || string(oldBytes) != "before" {
			t.Fatalf("original inode was truncated: data=%q err=%v", oldBytes, readErr)
		}
	}
	assertNoAtomicTempFiles(t, root)
}

func TestRootedAtomicWriteNewFileAndNestedDirectory(t *testing.T) {
	root := t.TempDir()
	path := atomicTestPath(t, root, filepath.Join("new", "nested", "script.sh"))
	if err := path.WriteFile([]byte("#!/bin/sh\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	data, err := os.ReadFile(path.absolute)
	if err != nil || string(data) != "#!/bin/sh\n" {
		t.Fatalf("new file=%q err=%v", data, err)
	}
	if runtime.GOOS != "windows" {
		info, err := os.Stat(path.absolute)
		if err != nil || info.Mode().Perm()&0o111 != 0o111 {
			t.Fatalf("new executable permissions=%v err=%v", info, err)
		}
	}
	assertNoAtomicTempFiles(t, root)
}

func TestRootedAtomicWriteStagesContentsWithOwnerOnlyPermissions(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("Windows file mode bits do not express Unix owner-only permissions")
	}
	for _, existing := range []bool{false, true} {
		root := t.TempDir()
		file := filepath.Join(root, "target.txt")
		if existing {
			if err := os.WriteFile(file, []byte("old"), 0o644); err != nil {
				t.Fatal(err)
			}
		}
		path := atomicTestPath(t, root, "target.txt")
		err := path.writeFileAtomic([]byte("private while staged"), 0o644, rootedWriteHooks{
			write: func(f *os.File, data []byte) (int, error) {
				info, err := f.Stat()
				if err != nil {
					return 0, err
				}
				if info.Mode().Perm() != 0o600 {
					return 0, errors.New("staged file exposes contents before publication")
				}
				return f.Write(data)
			},
		})
		if err != nil {
			t.Fatalf("existing=%t: %v", existing, err)
		}
		assertNoAtomicTempFiles(t, root)
	}
}

func TestRootedAtomicWriteFailuresLeaveOriginalUntouched(t *testing.T) {
	sentinel := errors.New("injected stage failure")
	for _, tc := range []struct {
		name  string
		hooks rootedWriteHooks
		want  error
	}{
		{"short write", rootedWriteHooks{write: func(file *os.File, data []byte) (int, error) {
			return file.Write(data[:2])
		}}, io.ErrShortWrite},
		{"sync failed", rootedWriteHooks{sync: func(*os.File) error { return sentinel }}, sentinel},
		{"publication blocked", rootedWriteHooks{beforePublish: func(*os.Root, string, string) error {
			return sentinel
		}}, sentinel},
		{"interrupted before publish", rootedWriteHooks{beforePublish: func(*os.Root, string, string) error {
			return context.Canceled
		}}, context.Canceled},
	} {
		t.Run(tc.name, func(t *testing.T) {
			root := t.TempDir()
			file := filepath.Join(root, "important.txt")
			if err := os.WriteFile(file, []byte("old-state"), 0o600); err != nil {
				t.Fatal(err)
			}
			path := atomicTestPath(t, root, "important.txt")
			err := path.writeFileAtomic([]byte("new-state"), 0o644, tc.hooks)
			if !errors.Is(err, tc.want) {
				t.Fatalf("error = %v, want %v", err, tc.want)
			}
			current, err := os.ReadFile(file)
			if err != nil || string(current) != "old-state" {
				t.Fatalf("prior file lost after stage failure: %q err=%v", current, err)
			}
			assertNoAtomicTempFiles(t, root)
		})
	}
}

func TestRootedAtomicWriteDirectorySyncFailureReportsPublishedState(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("directory fsync is not supported by all Windows handles")
	}
	root := t.TempDir()
	file := filepath.Join(root, "important.txt")
	if err := os.WriteFile(file, []byte("old-state"), 0o600); err != nil {
		t.Fatal(err)
	}
	path := atomicTestPath(t, root, "important.txt")
	sentinel := errors.New("simulated directory fsync error")
	err := path.writeFileAtomic([]byte("new-state"), 0o644, rootedWriteHooks{syncParent: func(*os.File) error {
		return sentinel
	}})
	if !errors.Is(err, sentinel) || !strings.Contains(err.Error(), "file published") {
		t.Fatalf("must distinguish post-publish durability failure: %v", err)
	}
	data, err := os.ReadFile(file)
	if err != nil || string(data) != "new-state" {
		t.Fatalf("atomic name replacement was not published: %q err=%v", data, err)
	}
	assertNoAtomicTempFiles(t, root)
}

func TestRootedAtomicWriteKilledBeforePublishPreservesOriginal(t *testing.T) {
	if os.Getenv("CODEMCP_ATOMIC_CRASH_HELPER") == "1" {
		root := os.Getenv("CODEMCP_ATOMIC_CRASH_ROOT")
		path := atomicTestPath(t, root, "important.txt")
		_ = path.writeFileAtomic([]byte("new-state"), 0o600, rootedWriteHooks{
			beforePublish: func(*os.Root, string, string) error {
				// Model an abrupt process termination *after* the temp file was
				// fully written, synced and closed, but before its rename.
				os.Exit(73)
				return nil
			},
		})
		t.Fatal("the crash helper unexpectedly returned")
	}
	root := t.TempDir()
	file := filepath.Join(root, "important.txt")
	if err := os.WriteFile(file, []byte("old-state"), 0o600); err != nil {
		t.Fatal(err)
	}
	command := exec.Command(os.Args[0], "-test.run=^TestRootedAtomicWriteKilledBeforePublishPreservesOriginal$")
	command.Env = append(os.Environ(), "CODEMCP_ATOMIC_CRASH_HELPER=1", "CODEMCP_ATOMIC_CRASH_ROOT="+root)
	err := command.Run()
	var exit *exec.ExitError
	if !errors.As(err, &exit) || exit.ExitCode() != 73 {
		t.Fatalf("crash subprocess did not terminate at expected stage: %v", err)
	}
	data, err := os.ReadFile(file)
	if err != nil || string(data) != "old-state" {
		t.Fatalf("aborted write replaced the old file: %q err=%v", data, err)
	}
	stale, err := filepath.Glob(filepath.Join(root, ".codemcp-write-*"))
	if err != nil || len(stale) != 1 {
		t.Fatalf("expected one recoverable temp file after process crash: %v err=%v", stale, err)
	}
	if err := os.Remove(stale[0]); err != nil {
		t.Fatal(err)
	}
	assertNoAtomicTempFiles(t, root)
}

func TestRootedAtomicWriteRejectsReadOnlyExistingFile(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("Windows read-only attributes have different permission semantics")
	}
	root := t.TempDir()
	file := filepath.Join(root, "read-only.txt")
	if err := os.WriteFile(file, []byte("keep"), 0o444); err != nil {
		t.Fatal(err)
	}
	path := atomicTestPath(t, root, "read-only.txt")
	if err := path.WriteFile([]byte("overwrite"), 0o644); !errors.Is(err, os.ErrPermission) {
		t.Fatalf("read-only file changed permissions unexpectedly: %v", err)
	}
	data, err := os.ReadFile(file)
	if err != nil || string(data) != "keep" {
		t.Fatalf("read-only file overwritten: %q err=%v", data, err)
	}
	assertNoAtomicTempFiles(t, root)
}

func TestRootedAtomicWriteRejectsPrivilegedModeOnExistingFile(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("Unix privileged file mode bits are not represented on Windows")
	}
	root := t.TempDir()
	file := filepath.Join(root, "setuid-script")
	if err := os.WriteFile(file, []byte("old"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(file, 0o755|os.ModeSetuid); err != nil {
		t.Skipf("cannot set a privileged bit on test filesystem: %v", err)
	}
	info, err := os.Stat(file)
	if err != nil {
		t.Fatal(err)
	}
	if info.Mode()&os.ModeSetuid == 0 {
		t.Skip("test filesystem does not retain setuid mode bits")
	}
	path := atomicTestPath(t, root, "setuid-script")
	if err := path.WriteFile([]byte("new"), 0o755); err == nil || !strings.Contains(err.Error(), "privileged mode bits") {
		t.Fatalf("privileged mode bit should prevent replacement: %v", err)
	}
	data, err := os.ReadFile(file)
	if err != nil || string(data) != "old" {
		t.Fatalf("privileged file was overwritten: %q err=%v", data, err)
	}
	assertNoAtomicTempFiles(t, root)
}

func TestRootedAtomicWriteRejectsSymlinkDestination(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("symlink creation may require Windows Developer Mode or elevation")
	}
	root := t.TempDir()
	outside := t.TempDir()
	secret := filepath.Join(outside, "secret.txt")
	if err := os.WriteFile(secret, []byte("protected"), 0o600); err != nil {
		t.Fatal(err)
	}
	alias := filepath.Join(root, "alias.txt")
	if err := os.Symlink(secret, alias); err != nil {
		t.Fatal(err)
	}
	path := atomicTestPath(t, root, "alias.txt")
	if err := path.WriteFile([]byte("attacker"), 0o644); err == nil {
		t.Fatal("symlink was not rejected")
	}
	current, err := os.ReadFile(secret)
	if err != nil || string(current) != "protected" {
		t.Fatalf("symlink destination was written: %q err=%v", current, err)
	}
	assertNoAtomicTempFiles(t, root)
}

func TestRootedAtomicWriteSymlinkSwapBeforePublishStaysInRoot(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("symlink creation may require Windows Developer Mode or elevation")
	}
	root, outside := t.TempDir(), t.TempDir()
	file := filepath.Join(root, "target.txt")
	if err := os.WriteFile(file, []byte("old"), 0o600); err != nil {
		t.Fatal(err)
	}
	secret := filepath.Join(outside, "outside.txt")
	if err := os.WriteFile(secret, []byte("outside"), 0o600); err != nil {
		t.Fatal(err)
	}
	path := atomicTestPath(t, root, "target.txt")
	err := path.writeFileAtomic([]byte("new"), 0o644, rootedWriteHooks{beforePublish: func(dir *os.Root, _, name string) error {
		if err := dir.Rename(name, "old.txt"); err != nil {
			return err
		}
		return os.Symlink(secret, file)
	}})
	if err != nil {
		t.Fatal(err)
	}
	current, err := os.ReadFile(file)
	if err != nil || string(current) != "new" {
		t.Fatalf("new name was not published: %q err=%v", current, err)
	}
	current, err = os.ReadFile(secret)
	if err != nil || string(current) != "outside" {
		t.Fatalf("out-of-root symlink target was modified: %q err=%v", current, err)
	}
	old, err := os.ReadFile(filepath.Join(root, "old.txt"))
	if err != nil || string(old) != "old" {
		t.Fatalf("pre-race file lost: %q err=%v", old, err)
	}
	assertNoAtomicTempFiles(t, root)
}

func TestRootedAtomicWriteConcurrentReadersSeeWholeVersions(t *testing.T) {
	root := t.TempDir()
	file := filepath.Join(root, "current.dat")
	first := bytes.Repeat([]byte("A"), 1024*128)
	second := bytes.Repeat([]byte("B"), 1024*128)
	if err := os.WriteFile(file, first, 0o644); err != nil {
		t.Fatal(err)
	}
	path := atomicTestPath(t, root, "current.dat")
	var wg sync.WaitGroup
	errorsFound := make(chan error, 1)
	wg.Add(1)
	go func() {
		defer wg.Done()
		for i := 0; i < 100; i++ {
			data, err := os.ReadFile(file)
			if err != nil {
				select {
				case errorsFound <- err:
				default:
				}
				return
			}
			if !bytes.Equal(data, first) && !bytes.Equal(data, second) {
				select {
				case errorsFound <- errors.New("partial version observed"):
				default:
				}
				return
			}
		}
	}()
	for i := 0; i < 10; i++ {
		data := second
		if i%2 != 0 {
			data = first
		}
		if err := path.WriteFile(data, 0o644); err != nil {
			t.Fatal(err)
		}
	}
	wg.Wait()
	select {
	case err := <-errorsFound:
		t.Fatal(err)
	default:
	}
	assertNoAtomicTempFiles(t, root)
}

func TestRootedAtomicWriteExistingToolMutationsAndCheckpoint(t *testing.T) {
	runtime, workspaceID, root := newToolTestRuntime(t)
	var patchCheckpoint string
	steps := []struct {
		name string
		args map[string]any
		want string
	}{
		{"write_file", map[string]any{"workspace_id": workspaceID, "path": "edit.txt", "content": "first second"}, "first second"},
		{"edit_file", map[string]any{"workspace_id": workspaceID, "path": "edit.txt", "old_text": "first", "new_text": "third"}, "third second"},
		{"multi_edit", map[string]any{"workspace_id": workspaceID, "path": "edit.txt", "edits": []any{map[string]any{"old_text": "third", "new_text": "fourth"}, map[string]any{"old_text": "second", "new_text": "fifth"}}}, "fourth fifth"},
		{"replace_regex", map[string]any{"workspace_id": workspaceID, "path": "edit.txt", "pattern": "fourth", "replacement": "sixth"}, "sixth fifth"},
		{"apply_patch", map[string]any{"workspace_id": workspaceID, "path": "edit.txt", "patch": "@@\n-sixth fifth\n+seventh eighth"}, "seventh eighth"},
	}
	for _, step := range steps {
		result := callTool(t, runtime, step.name, step.args)
		if result.IsError {
			t.Fatalf("%s failed: %#v", step.name, result)
		}
		var checkpointID *string
		switch detail := result.StructuredContent.(type) {
		case WriteFileResult:
			checkpointID = detail.CheckpointID
		case EditFileResult:
			checkpointID = detail.CheckpointID
		case MultiEditResult:
			checkpointID = detail.CheckpointID
		case ApplyPatchResult:
			checkpointID = detail.CheckpointID
		}
		if checkpointID == nil || *checkpointID == "" {
			t.Fatalf("%s lost pre-mutation checkpoint: %#v", step.name, result)
		}
		if step.name == "apply_patch" {
			patchCheckpoint = *checkpointID
		}
		data, err := os.ReadFile(filepath.Join(root, "edit.txt"))
		if err != nil || string(data) != step.want {
			t.Fatalf("%s content=%q err=%v", step.name, data, err)
		}
	}
	if patchCheckpoint == "" {
		t.Fatal("apply_patch checkpoint missing")
	}
	restore := callTool(t, runtime, "rewind", map[string]any{"workspace_id": workspaceID, "action": "restore", "checkpoint_id": patchCheckpoint})
	if restore.IsError {
		t.Fatalf("rewind failed after atomic patch: %#v", restore)
	}
	restored, err := os.ReadFile(filepath.Join(root, "edit.txt"))
	if err != nil || string(restored) != "sixth fifth" {
		t.Fatalf("rewind did not restore pre-patch state: %q err=%v", restored, err)
	}
	encoded := base64.StdEncoding.EncodeToString([]byte{0, 1, 2, 255})
	result := callTool(t, runtime, "write_file_base64", map[string]any{"workspace_id": workspaceID, "path": "data.bin", "content": encoded})
	if result.IsError {
		t.Fatalf("base64 write failed: %#v", result)
	}
	data, err := os.ReadFile(filepath.Join(root, "data.bin"))
	if err != nil || !bytes.Equal(data, []byte{0, 1, 2, 255}) {
		t.Fatalf("base64 content=%v err=%v", data, err)
	}
	assertNoAtomicTempFiles(t, root)
}
