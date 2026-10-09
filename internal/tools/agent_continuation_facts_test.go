package tools

import (
	"path/filepath"
	"strings"
	"testing"
)

func TestManagedToolFactsExtractOnlyAllowlistedMetadata(t *testing.T) {
	secret := "do-not-leak-secret-credential"
	tests := []struct {
		name   string
		args   map[string]any
		result Result
		want   []string
	}{
		{
			name: "write_file", args: map[string]any{"path": "src/state.go", "content": secret},
			result: JSONResult(WriteFileResult{Path: "src/state.go", Bytes: len(secret)}),
			want:   []string{"changed path: src/state.go"},
		},
		{
			name: "edit_file", args: map[string]any{"old_text": secret},
			result: JSONResult(EditFileResult{Path: "src/auth.go", Diff: "+" + secret}),
			want:   []string{"changed path: src/auth.go"},
		},
		{
			name: "apply_patch", args: map[string]any{"patch": secret},
			result: JSONResult(ApplyPatchResult{MultiFile: true, Files: []map[string]any{
				{"path": "src/retry.go", "ok": true, "diff": secret},
				{"path": "src/queue.go", "ok": true},
				{"path": "src/rejected.go", "ok": false},
			}}),
			want: []string{"changed path: src/retry.go", "changed path: src/queue.go"},
		},
		{
			name: "write_file", result: JSONResult(WriteFileResult{Path: filepath.Join(t.TempDir(), "src", "agent.go")}),
			want: []string{"changed path: agent.go"},
		},
		{
			name: "write_file", result: JSONResult(WriteFileResult{Path: "src/private-token.env"}),
		},
		{
			name: "write_file", result: JSONResult(WriteFileResult{Path: "../password.txt"}),
		},
		{
			name: "edit_file", result: JSONResult(EditFileResult{Path: "src/auth.go", DryRun: true}),
		},
		{
			name: "apply_patch", result: JSONResult(ApplyPatchResult{Path: "src/auth.go", DryRun: true}),
		},
		{
			name: "run_command", args: map[string]any{"command": "go test ./internal/agent"},
			result: JSONResult(map[string]any{"exit_code": 0, "stdout": secret, "command": secret}),
			want:   []string{"validation completed: exit_code=0"},
		},
		{
			name: "run_command", args: map[string]any{"command": "echo " + secret},
			result: JSONResult(map[string]any{"exit_code": 0, "stdout": secret}),
			want:   []string{"command finished: exit_code=0"},
		},
		{
			name: "run_command", args: map[string]any{"command": "go test ./internal/agent && echo " + secret},
			result: JSONResult(map[string]any{"exit_code": 0, "stdout": secret}),
			want:   []string{"command finished: exit_code=0"},
		},
		{
			name: "run_command", args: map[string]any{"command": "go test ./internal/agent"},
			result: JSONResult(map[string]any{"exit_code": 1, "stderr": secret}),
		},
		{
			name: "start_process", args: map[string]any{"command": secret},
			result: JSONResult(map[string]any{"id": "proc_abcd1234", "command": secret, "pid": 123}),
			want:   []string{"background process started: proc_abcd1234"},
		},
		{
			name: "process_status", result: JSONResult(map[string]any{"processes": []any{
				map[string]any{"id": "proc_abcd1234", "running": false, "exit_code": 0, "stdout": secret, "command": secret},
				map[string]any{"id": "proc_xyz", "running": true, "exit_code": nil},
			}}),
			want: []string{"background process proc_abcd1234 finished: exit_code=0"},
		},
		{
			name: "git_commit", args: map[string]any{"message": secret},
			result: JSONResult(map[string]any{"message": secret, "output": secret}),
			want:   []string{"Git commit completed; verify current HEAD before continuing"},
		},
		{name: "read_text_file", result: TextResult(secret)},
		{name: "agent_checkpoint", result: JSONResult(map[string]bool{"saved": true})},
	}
	for _, tc := range tests {
		t.Run(tc.name+"-"+strings.Join(tc.want, ""), func(t *testing.T) {
			facts := completedManagedToolFacts(tc.name, tc.args, tc.result)
			if strings.Join(facts, "|") != strings.Join(tc.want, "|") {
				t.Fatalf("facts=%q want=%q", facts, tc.want)
			}
			for _, fact := range facts {
				if strings.Contains(fact, secret) || len(fact) > 512 {
					t.Fatalf("untrusted content entered continuation: %q", fact)
				}
			}
		})
	}
}

func TestManagedToolFactErrorsAndApprovalNeverBecomeProgress(t *testing.T) {
	for _, state := range []Result{
		ErrorResult(nil),
		{IsError: true, StructuredContent: map[string]any{"path": "src/result.go"}},
		{ResultType: "input_required", StructuredContent: map[string]any{"path": "src/result.go"}},
	} {
		if facts := completedManagedToolFacts("write_file", nil, state); len(facts) != 0 {
			t.Fatalf("failed or pending tool produced fact: %q", facts)
		}
	}
}
