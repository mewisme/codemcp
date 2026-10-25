package tools

import (
	"errors"
	"testing"

	gitexec "go.mewis.me/codemcp/internal/git"
)

func TestGitProcessFailurePreservesExitDetails(t *testing.T) {
	res, ok := gitProcessErrorResult(&gitexec.ProcessError{Result: gitexec.Result{
		ExitCode: 128, Stderr: "fatal: failed", Stdout: "output",
	}})
	if !ok || !res.IsError || len(res.Content) != 1 || res.Content[0].Text != "fatal: failed" {
		t.Fatalf("invalid Git diagnostic: %#v, %t", res, ok)
	}
	value, valid := res.StructuredContent.(map[string]any)
	if !valid {
		t.Fatalf("missing structured diagnostic: %#v", res.StructuredContent)
	}
	detail, valid := value["error"].(gitFailureDetail)
	if !valid || detail.Code != "git_command_failed" || detail.ExitCode != 128 || detail.Stderr != "fatal: failed" || detail.Stdout != "output" {
		t.Fatalf("Git process details lost: %#v", value)
	}
	if _, ok := gitProcessErrorResult(errors.New("ordinary error")); ok {
		t.Fatal("non-Git error must retain default error handling")
	}
}

func TestGitProcessFailureIdentifiesCommonRecovery(t *testing.T) {
	for _, test := range []struct {
		output, code string
	}{
		{"fatal: unable to auto-detect email address", "git_identity_missing"},
		{"nothing to commit, working tree clean", "git_nothing_to_commit"},
		{"rejected (non-fast-forward)", "git_non_fast_forward"},
		{"Authentication failed for origin", "git_remote_authentication_failed"},
	} {
		res, ok := gitProcessErrorResult(&gitexec.ProcessError{Result: gitexec.Result{ExitCode: 1, Stderr: test.output}})
		if !ok {
			t.Fatalf("Git diagnostic missing for %q", test.output)
		}
		detail := res.StructuredContent.(map[string]any)["error"].(gitFailureDetail)
		if detail.Code != test.code || detail.Action == "" {
			t.Fatalf("wrong classification for %q: %#v", test.output, detail)
		}
	}
}
