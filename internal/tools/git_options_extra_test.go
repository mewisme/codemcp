package tools

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestGitAddDryRunPreservesIndex(t *testing.T) {
	app, id, root := newGitToolTestRuntime(t)
	if err := os.WriteFile(filepath.Join(root, "preview.txt"), []byte("content\n"), 0600); err != nil {
		t.Fatal(err)
	}
	before := gitIndexSnapshot(t, root)
	result := gitToolCall(t, app, "git_add", map[string]any{
		"workspace_id": id, "all": false, "files": []any{"preview.txt"}, "dry_run": true,
	})
	if result.IsError {
		t.Fatalf("dry run failed: %#v", result)
	}
	if !strings.Contains(result.StructuredContent.(GitAddResult).Output, "Would stage 1") {
		t.Fatalf("missing preview result: %#v", result)
	}
	after := gitIndexSnapshot(t, root)
	if string(before) != string(after) {
		t.Fatal("dry run mutated the Git index")
	}
}

func TestGitDiffAndLogTypedOptions(t *testing.T) {
	app, id, root := newGitToolTestRuntime(t)
	file := filepath.Join(root, "file.txt")
	if err := os.WriteFile(file, []byte("original\n"), 0600); err != nil {
		t.Fatal(err)
	}
	if result := gitToolCall(t, app, "git_add", map[string]any{"workspace_id": id, "all": false, "files": []any{"file.txt"}}); result.IsError {
		t.Fatalf("setup add: %#v", result)
	}
	if result := gitToolCall(t, app, "git_commit", map[string]any{"workspace_id": id, "stage_all": false, "message": "first commit"}); result.IsError {
		t.Fatalf("setup commit: %#v", result)
	}
	if err := os.WriteFile(file, []byte("updated\n"), 0600); err != nil {
		t.Fatal(err)
	}
	names := gitToolCall(t, app, "git_diff", map[string]any{"workspace_id": id, "name_only": true, "context_lines": 0})
	if names.IsError || !strings.Contains(names.StructuredContent.(GitDiffResult).Output, "file.txt") {
		t.Fatalf("name_only diff: %#v", names)
	}
	stats := gitToolCall(t, app, "git_diff", map[string]any{"workspace_id": id, "stat": true})
	if stats.IsError || !strings.Contains(stats.StructuredContent.(GitDiffResult).Output, "file.txt") {
		t.Fatalf("stat diff: %#v", stats)
	}
	for _, args := range []map[string]any{
		{"workspace_id": id, "stat": true, "name_only": true},
		{"workspace_id": id, "context_lines": 1001},
	} {
		if result := gitToolCall(t, app, "git_diff", args); !result.IsError {
			t.Fatalf("invalid diff options accepted: %#v", args)
		}
	}
	log := gitToolCall(t, app, "git_log", map[string]any{"workspace_id": id, "ref": "HEAD", "file": "file.txt", "since": "2000-01-01"})
	if log.IsError || len(log.StructuredContent.(GitLogResult).Commits) != 1 {
		t.Fatalf("filtered git log: %#v", log)
	}
	badRef := gitToolCall(t, app, "git_log", map[string]any{"workspace_id": id, "ref": "missing-commit-ref"})
	if !badRef.IsError {
		t.Fatalf("invalid ref succeeded: %#v", badRef)
	}
	if _, ok := badRef.StructuredContent.(map[string]any); !ok {
		t.Fatalf("Git process failure did not return structured diagnostic: %#v", badRef)
	}
}

func TestGitPushAndStashOptionsAreValidated(t *testing.T) {
	app, id, root := newGitToolTestRuntime(t)
	result := gitToolCall(t, app, "git_push", map[string]any{
		"workspace_id": id, "force": true, "force_with_lease": true,
	})
	if !result.IsError {
		t.Fatalf("conflicting push flags accepted: %#v", result)
	}
	if result := gitToolCall(t, app, "git_stash", map[string]any{"workspace_id": id, "include_untracked": true, "action": "list"}); !result.IsError {
		t.Fatalf("unsupported stash flag accepted: %#v", result)
	}
	if result := gitToolCall(t, app, "git_stash", map[string]any{"workspace_id": id, "action": "pop", "stash_ref": "--invalid"}); !result.IsError {
		t.Fatalf("stash option injection accepted: %#v", result)
	}
	if err := os.WriteFile(filepath.Join(root, "baseline.txt"), []byte("base"), 0600); err != nil {
		t.Fatal(err)
	}
	if result := gitToolCall(t, app, "git_add", map[string]any{"workspace_id": id, "all": false, "files": []any{"baseline.txt"}}); result.IsError {
		t.Fatalf("setup staging failed: %#v", result)
	}
	if result := gitToolCall(t, app, "git_commit", map[string]any{"workspace_id": id, "stage_all": false, "message": "baseline"}); result.IsError {
		t.Fatalf("setup commit failed: %#v", result)
	}
	untracked := filepath.Join(root, "extra.txt")
	if err := os.WriteFile(untracked, []byte("extra"), 0600); err != nil {
		t.Fatal(err)
	}
	stashed := gitToolCall(t, app, "git_stash", map[string]any{"workspace_id": id, "action": "push", "include_untracked": true})
	if stashed.IsError {
		t.Fatalf("stash untracked failed: %#v", stashed)
	}
	if _, err := os.Stat(untracked); !os.IsNotExist(err) {
		t.Fatalf("stash left untracked file: %v", err)
	}
	restored := gitToolCall(t, app, "git_stash", map[string]any{"workspace_id": id, "action": "apply", "stash_ref": "stash@{0}"})
	if restored.IsError {
		t.Fatalf("stash apply failed: %#v", restored)
	}
	if _, err := os.Stat(untracked); err != nil {
		t.Fatalf("stash apply did not restore untracked file: %v", err)
	}
}

func TestGitStatusAndBranchOptions(t *testing.T) {
	app, id, root := newGitToolTestRuntime(t)
	if err := os.WriteFile(filepath.Join(root, ".gitignore"), []byte("ignored.txt\n"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "ignored.txt"), []byte("ignore"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "tracked.txt"), []byte("tracked"), 0600); err != nil {
		t.Fatal(err)
	}
	status := gitToolCall(t, app, "git_status", map[string]any{"workspace_id": id, "include_ignored": true})
	if status.IsError || !strings.Contains(status.StructuredContent.(GitStatusResult).Output, "ignored.txt") {
		t.Fatalf("ignored status selection: %#v", status)
	}
	if result := gitToolCall(t, app, "git_status", map[string]any{"workspace_id": id, "include_ignored": true, "include_untracked": false}); !result.IsError {
		t.Fatalf("incompatible status options accepted: %#v", result)
	}
	if result := gitToolCall(t, app, "git_add", map[string]any{"workspace_id": id, "all": false, "files": []any{"tracked.txt"}}); result.IsError {
		t.Fatalf("add initial file: %#v", result)
	}
	if result := gitToolCall(t, app, "git_commit", map[string]any{"workspace_id": id, "stage_all": false, "message": "initial"}); result.IsError {
		t.Fatalf("initial commit: %#v", result)
	}
	create := gitToolCall(t, app, "git_branch", map[string]any{"workspace_id": id, "action": "create", "name": "example", "start_point": "HEAD"})
	if create.IsError {
		t.Fatalf("create branch at HEAD: %#v", create)
	}
	if result := gitToolCall(t, app, "git_branch", map[string]any{"workspace_id": id, "action": "switch", "name": "example", "start_point": "HEAD"}); !result.IsError {
		t.Fatalf("start_point allowed during switch: %#v", result)
	}
}
