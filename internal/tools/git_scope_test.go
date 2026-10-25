package tools

import (
	"bytes"
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	"go.mewis.me/codemcp/internal/controlguard"
	"go.mewis.me/codemcp/internal/workspace"
)

func gitIndexSnapshot(t *testing.T, root string) []byte {
	t.Helper()
	index := filepath.Join(root, ".git", "index")
	data, err := os.ReadFile(index)
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		t.Fatal(err)
	}
	return data
}

func gitFixtureRun(t *testing.T, root string, args ...string) string {
	t.Helper()
	cmd := exec.Command("git", args...)
	cmd.Dir = root
	// Test setup must not itself inherit hostile environment overrides.
	cmd.Env = append(os.Environ(), "GIT_CONFIG_NOSYSTEM=1")
	data, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("git %v: %v: %s", args, err, data)
	}
	return string(data)
}

func TestGitBoundedStageRespectsSelectedDirectory(t *testing.T) {
	app, id, root := newGitToolTestRuntime(t)
	child := filepath.Join(root, "child")
	if err := os.MkdirAll(child, 0755); err != nil {
		t.Fatal(err)
	}
	for name, content := range map[string]string{"child/inside.txt": "inside", "outside.txt": "outside"} {
		if err := os.WriteFile(filepath.Join(root, name), []byte(content), 0644); err != nil {
			t.Fatal(err)
		}
	}
	result := gitToolCall(t, app, "git_add", map[string]any{"workspace_id": id, "path": "child", "all": true})
	if result.IsError {
		t.Fatalf("git add failed: %#v", result)
	}
	staged := gitFixtureRun(t, root, "diff", "--cached", "--name-only")
	if strings.Contains(staged, "outside.txt") || !strings.Contains(staged, "child/inside.txt") {
		t.Fatalf("unexpected staged files: %q", staged)
	}
	// A parent-directory add uses concrete candidates, not pathspec recursion.
	result = gitToolCall(t, app, "git_add", map[string]any{"workspace_id": id, "files": []any{"child"}, "all": false})
	if result.IsError {
		t.Fatalf("recursive explicit add failed: %#v", result)
	}
	staged = gitFixtureRun(t, root, "diff", "--cached", "--name-only")
	if strings.Contains(staged, "outside.txt") {
		t.Fatalf("recursive staging crossed selected directory: %q", staged)
	}
}

func TestGitStageAndFailedCommitRestoreUnrelatedIndex(t *testing.T) {
	app, id, root := newGitToolTestRuntime(t)
	for _, name := range []string{"selected.txt", "unrelated.txt"} {
		if err := os.WriteFile(filepath.Join(root, name), []byte(name), 0644); err != nil {
			t.Fatal(err)
		}
	}
	pre := gitToolCall(t, app, "git_add", map[string]any{"workspace_id": id, "files": []any{"unrelated.txt"}, "all": false})
	if pre.IsError {
		t.Fatalf("initial stage failed: %#v", pre)
	}
	before := gitIndexSnapshot(t, root)
	// An identity failure occurs *after* implicit stage_all; restore only our
	// own staging on failure without losing unrelated staged entries.
	gitFixtureRun(t, root, "config", "--unset", "user.email")
	gitFixtureRun(t, root, "config", "--unset", "user.name")
	gitFixtureRun(t, root, "config", "user.useConfigOnly", "true")
	result := gitToolCall(t, app, "git_commit", map[string]any{"workspace_id": id, "message": "cannot commit", "stage_all": true})
	if !result.IsError {
		t.Fatalf("commit should fail without valid identity: %#v", result)
	}
	after := gitIndexSnapshot(t, root)
	if !bytes.Equal(before, after) {
		t.Fatalf("commit failure changed existing Git index: %v (before %d bytes, after %d bytes) result=%#v", bytes.Equal(before, after), len(before), len(after), result)
	}
	names := gitFixtureRun(t, root, "diff", "--cached", "--name-only")
	if strings.Contains(names, "selected.txt") || !strings.Contains(names, "unrelated.txt") {
		t.Fatalf("failure retained unintended staging: %s", names)
	}
}

func TestGitCommitRejectsPreStagedFilesOutsideSelectedDirectory(t *testing.T) {
	app, id, root := newGitToolTestRuntime(t)
	folder := filepath.Join(root, "sub")
	if err := os.MkdirAll(folder, 0755); err != nil {
		t.Fatal(err)
	}
	for name := range map[string]bool{"sub/inside.txt": true, "other.txt": true} {
		if err := os.WriteFile(filepath.Join(root, name), []byte("data"), 0644); err != nil {
			t.Fatal(err)
		}
	}
	staged := gitToolCall(t, app, "git_add", map[string]any{"workspace_id": id, "files": []any{"other.txt"}, "all": false})
	if staged.IsError {
		t.Fatalf("stage failed: %#v", staged)
	}
	before := gitIndexSnapshot(t, root)
	for _, all := range []bool{false, true} {
		result := gitToolCall(t, app, "git_commit", map[string]any{"workspace_id": id, "path": "sub", "message": "should not commit outside", "stage_all": all})
		if !result.IsError {
			t.Fatalf("commit stage_all=%t unexpectedly consumed outside staged file", all)
		}
		if !bytes.Equal(before, gitIndexSnapshot(t, root)) {
			t.Fatalf("commit stage_all=%t changed index", all)
		}
	}
}

func TestGitRecursiveAddRejectsSymlinkOutsideRoot(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("symlink privileges may be unavailable")
	}
	app, id, root := newGitToolTestRuntime(t)
	dir := filepath.Join(root, "directory")
	if err := os.Mkdir(dir, 0755); err != nil {
		t.Fatal(err)
	}
	secret := filepath.Join(t.TempDir(), "external.txt")
	if err := os.WriteFile(secret, []byte("private"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(secret, filepath.Join(dir, "linked.txt")); err != nil {
		t.Fatal(err)
	}
	before := gitIndexSnapshot(t, root)
	result := gitToolCall(t, app, "git_add", map[string]any{"workspace_id": id, "files": []any{"directory"}, "all": false})
	if !result.IsError {
		t.Fatalf("recursive symlink escaped workspace: %#v", result)
	}
	if !bytes.Equal(before, gitIndexSnapshot(t, root)) {
		t.Fatal("rejected symlink changed index")
	}
	data, err := os.ReadFile(secret)
	if err != nil || string(data) != "private" {
		t.Fatalf("external file changed: %q %v", data, err)
	}
}

func TestGitRestoreUsesValidatedLiteralPaths(t *testing.T) {
	app, id, root := newGitToolTestRuntime(t)
	dir := filepath.Join(root, "nested")
	if err := os.Mkdir(dir, 0755); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"nested/file.txt", "other.txt"} {
		if err := os.WriteFile(filepath.Join(root, name), []byte("initial"), 0644); err != nil {
			t.Fatal(err)
		}
	}
	if r := gitToolCall(t, app, "git_add", map[string]any{"workspace_id": id, "all": true}); r.IsError {
		t.Fatal(r)
	}
	if r := gitToolCall(t, app, "git_commit", map[string]any{"workspace_id": id, "stage_all": false, "message": "base"}); r.IsError {
		t.Fatal(r)
	}
	for _, name := range []string{"nested/file.txt", "other.txt"} {
		if err := os.WriteFile(filepath.Join(root, name), []byte("changed"), 0644); err != nil {
			t.Fatal(err)
		}
	}
	ctx := controlguard.WithGrant(context.Background(), controlguard.Grant{RequestID: "phase5-test", Code: controlguard.CodeDestructiveMutation})
	result, err := app.Call(ctx, "git_restore", map[string]any{"workspace_id": id, "files": []any{"nested"}, "source": "HEAD"})
	if err != nil || result.IsError {
		t.Fatalf("restore failed: %v %#v", err, result)
	}
	first, _ := os.ReadFile(filepath.Join(dir, "file.txt"))
	second, _ := os.ReadFile(filepath.Join(root, "other.txt"))
	if string(first) != "initial" || string(second) != "changed" {
		t.Fatalf("restore changed wrong scope: inside=%q outside=%q", first, second)
	}
}

func TestGitNestedRepositoryRequiresExplicitDirectory(t *testing.T) {
	app, id, root := newGitToolTestRuntime(t)
	nested := filepath.Join(root, "nested")
	if err := os.Mkdir(nested, 0755); err != nil {
		t.Fatal(err)
	}
	initGitRepo(t, nested)
	if err := os.WriteFile(filepath.Join(nested, "inner.txt"), []byte("nested"), 0644); err != nil {
		t.Fatal(err)
	}
	r := gitToolCall(t, app, "git_add", map[string]any{"workspace_id": id, "path": "nested", "all": true})
	if r.IsError {
		t.Fatalf("explicit nested repository rejected: %#v", r)
	}
	nestedIndex := gitFixtureRun(t, nested, "ls-files", "--cached")
	if !strings.Contains(nestedIndex, "inner.txt") {
		t.Fatalf("nested file not staged: %q", nestedIndex)
	}
	if _, err := os.Stat(filepath.Join(root, ".git", "index")); err == nil {
		// Git must not have staged inner.txt in parent by accident.
		names := gitFixtureRun(t, root, "ls-files", "--cached")
		if strings.Contains(names, "inner.txt") {
			t.Fatalf("nested Git file staged in parent: %s", names)
		}
	}
}

func TestGitStageFailurePreservesExistingIndex(t *testing.T) {
	app, id, root := newGitToolTestRuntime(t)
	if err := os.WriteFile(filepath.Join(root, "existing.txt"), []byte("before"), 0644); err != nil {
		t.Fatal(err)
	}
	if r := gitToolCall(t, app, "git_add", map[string]any{"workspace_id": id, "files": []any{"existing.txt"}, "all": false}); r.IsError {
		t.Fatal(r)
	}
	before := gitIndexSnapshot(t, root)
	location, err := resolveGitLocation(context.Background(), app.Workspaces, map[string]any{"workspace_id": id})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := gitStageValidated(context.Background(), app.Workspaces, location, []string{"missing.txt"}); err == nil {
		t.Fatal("invalid staging unexpectedly succeeded")
	}
	if !bytes.Equal(before, gitIndexSnapshot(t, root)) {
		t.Fatal("failed alternate-index stage modified actual index")
	}
	if matches, err := filepath.Glob(filepath.Join(root, ".git", ".codemcp-stage-*")); err != nil || len(matches) != 0 {
		t.Fatalf("failed stage leaked temp files: %v %v", matches, err)
	}
}

func TestGitRollbackRefusesConcurrentIndexMutation(t *testing.T) {
	app, id, root := newGitToolTestRuntime(t)
	for _, name := range []string{"first.txt", "second.txt"} {
		if err := os.WriteFile(filepath.Join(root, name), []byte(name), 0644); err != nil {
			t.Fatal(err)
		}
	}
	location, err := resolveGitLocation(context.Background(), app.Workspaces, map[string]any{"workspace_id": id})
	if err != nil {
		t.Fatal(err)
	}
	staged, err := gitStageValidated(context.Background(), app.Workspaces, location, []string{"first.txt"})
	if err != nil {
		t.Fatal(err)
	}
	gitFixtureRun(t, root, "add", "--", "second.txt")
	if err := staged.rollback(); err == nil {
		t.Fatal("rollback erased a concurrent index mutation")
	}
	contents := gitFixtureRun(t, root, "ls-files", "--cached")
	if !strings.Contains(contents, "first.txt") || !strings.Contains(contents, "second.txt") {
		t.Fatalf("concurrent staged entry lost: %q", contents)
	}
}

func TestGitRestoreInvalidRevisionIsFailClosed(t *testing.T) {
	app, id, root := newGitToolTestRuntime(t)
	file := filepath.Join(root, "file.txt")
	if err := os.WriteFile(file, []byte("old"), 0644); err != nil {
		t.Fatal(err)
	}
	if result := gitToolCall(t, app, "git_add", map[string]any{"workspace_id": id, "all": true}); result.IsError {
		t.Fatal(result)
	}
	if result := gitToolCall(t, app, "git_commit", map[string]any{"workspace_id": id, "message": "base", "stage_all": false}); result.IsError {
		t.Fatal(result)
	}
	if err := os.WriteFile(file, []byte("current"), 0644); err != nil {
		t.Fatal(err)
	}
	ctx := controlguard.WithGrant(context.Background(), controlguard.Grant{RequestID: "restore-negative", Code: controlguard.CodeDestructiveMutation})
	result, err := app.Call(ctx, "git_restore", map[string]any{"workspace_id": id, "files": []any{"file.txt"}, "source": "invalid-ref-for-restore"})
	if err != nil || !result.IsError {
		t.Fatalf("invalid source should fail: %v %#v", err, result)
	}
	contents, err := os.ReadFile(file)
	if err != nil || string(contents) != "current" {
		t.Fatalf("failed restore modified file: %q err=%v", contents, err)
	}
}

func TestGitToolsRefuseConfiguredExternalFilters(t *testing.T) {
	app, id, root := newGitToolTestRuntime(t)
	file := filepath.Join(root, "data.txt")
	if err := os.WriteFile(file, []byte("data"), 0644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, ".gitattributes"), []byte("*.txt filter=untrusted\n"), 0644); err != nil {
		t.Fatal(err)
	}
	marker := filepath.Join(root, "filter-executed")
	gitFixtureRun(t, root, "config", "filter.untrusted.clean", "sh -c 'echo unexpected > "+marker+"'")
	gitFixtureRun(t, root, "config", "filter.untrusted.smudge", "sh -c 'echo unexpected > "+marker+"'")
	before := gitIndexSnapshot(t, root)
	result := gitToolCall(t, app, "git_add", map[string]any{"workspace_id": id, "files": []any{"data.txt"}, "all": false})
	if !result.IsError {
		t.Fatalf("external clean filter was permitted: %#v", result)
	}
	if !bytes.Equal(before, gitIndexSnapshot(t, root)) {
		t.Fatal("rejected filter modified index")
	}
	if _, err := os.Stat(marker); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("external filter ran: %v", err)
	}
}

func TestGitToolsIgnoreConfiguredFiltersForUnrelatedPaths(t *testing.T) {
	app, id, root := newGitToolTestRuntime(t)
	marker := filepath.Join(root, "filter-executed")
	gitFixtureRun(t, root, "config", "filter.untrusted.clean", "sh -c 'echo unexpected > "+marker+"'")
	if err := os.WriteFile(filepath.Join(root, ".gitattributes"), []byte("*.bin filter=untrusted\n"), 0644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "safe.txt"), []byte("safe"), 0644); err != nil {
		t.Fatal(err)
	}
	result := gitToolCall(t, app, "git_add", map[string]any{"workspace_id": id, "files": []any{"safe.txt"}, "all": false})
	if result.IsError {
		t.Fatalf("unrelated filter blocked safe staging: %#v", result)
	}
	if _, err := os.Stat(marker); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("external filter unexpectedly executed: %v", err)
	}
	staged := gitFixtureRun(t, root, "diff", "--cached", "--name-only")
	if !strings.Contains(staged, "safe.txt") {
		t.Fatalf("selected file was not staged: %q", staged)
	}
}

func TestGitBroadMutationsRequireRepositoryRoot(t *testing.T) {
	app, id, root := newGitToolTestRuntime(t)
	child := filepath.Join(root, "child")
	if err := os.Mkdir(child, 0755); err != nil {
		t.Fatal(err)
	}
	for _, action := range []struct {
		tool string
		args map[string]any
	}{
		{"git_branch", map[string]any{"action": "create-and-switch", "name": "new-branch"}},
		{"git_checkout", map[string]any{"branch": "main"}},
		{"git_stash", map[string]any{"action": "push"}},
		{"git_pull", map[string]any{"remote": "origin"}},
	} {
		args := map[string]any{"workspace_id": id, "path": "child"}
		for key, value := range action.args {
			args[key] = value
		}
		result := gitToolCall(t, app, action.tool, args)
		if !result.IsError {
			t.Fatalf("%s from subdirectory broadened scope: %#v", action.tool, result)
		}
	}
}

func TestGitNULListingRejectsTruncationAndUnsafePaths(t *testing.T) {
	for _, input := range []string{"partial", "[output truncated to last 400000 bytes]\nfile\x00", "../escape\x00", "/absolute\x00"} {
		if paths, err := gitPaths(input); err == nil {
			t.Fatalf("unsafe Git path listing accepted: %q => %v", input, paths)
		}
	}
	paths, err := gitPaths(" space \x00normal\x00")
	if err != nil || len(paths) != 2 || paths[0] != " space " {
		t.Fatalf("valid NUL pathnames lost spaces: %v err=%v", paths, err)
	}
}

func TestGitRejectsWorkspaceWithExternalMetadataDirectory(t *testing.T) {
	outer := t.TempDir()
	initGitRepo(t, outer)
	root := t.TempDir()
	metadata := []byte("gitdir: " + filepath.Join(outer, ".git") + "\n")
	if err := os.WriteFile(filepath.Join(root, ".git"), metadata, 0644); err != nil {
		t.Fatal(err)
	}
	manager := workspace.NewManager(filepath.Join(t.TempDir(), "workspaces.json"))
	item, err := manager.Register(root)
	if err != nil {
		t.Fatal(err)
	}
	registry := NewRegistry()
	RegisterGitTools(registry, manager)
	app := &Runtime{Registry: registry, Workspaces: manager}
	result := gitToolCall(t, app, "git_status", map[string]any{"workspace_id": item.ID})
	if !result.IsError {
		t.Fatalf("Git metadata directory outside authorized root was accepted: %#v", result)
	}
}
