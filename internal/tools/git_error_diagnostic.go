package tools

import (
	"errors"
	"strings"

	gitexec "go.mewis.me/codemcp/internal/git"
)

type gitFailureDetail struct {
	Code     string `json:"code"`
	ExitCode int    `json:"exit_code"`
	Stdout   string `json:"stdout"`
	Stderr   string `json:"stderr"`
	Action   string `json:"suggested_action"`
}

func gitProcessErrorResult(err error) (Result, bool) {
	var processErr *gitexec.ProcessError
	if !errors.As(err, &processErr) {
		return Result{}, false
	}
	value := processErr.Result
	code, action := "git_command_failed", "Inspect stderr and the Git repository state before retrying."
	details := strings.ToLower(value.Stderr + "\n" + value.Stdout)
	switch {
	case strings.Contains(details, "unable to auto-detect email address"), strings.Contains(details, "author identity unknown"), strings.Contains(details, "committer identity unknown"):
		code, action = "git_identity_missing", "Configure the repository author and committer identity before retrying."
	case strings.Contains(details, "nothing to commit"), strings.Contains(details, "no changes added to commit"):
		code, action = "git_nothing_to_commit", "Check git_status and git_diff to inspect the selected changes."
	case strings.Contains(details, "non-fast-forward"), strings.Contains(details, "fetch first"):
		code, action = "git_non_fast_forward", "Inspect remote changes and reconcile local history before pushing."
	case strings.Contains(details, "could not read from remote repository"), strings.Contains(details, "authentication failed"):
		code, action = "git_remote_authentication_failed", "Verify remote access and authentication through an authorized workflow."
	}
	detail := gitFailureDetail{
		Code: code, ExitCode: value.ExitCode,
		Stdout: value.Stdout, Stderr: value.Stderr,
		Action: action,
	}
	return Result{
		Content:           []Content{{Type: "text", Text: err.Error()}},
		StructuredContent: map[string]any{"error": detail},
		IsError:           true,
		ResultType:        "complete",
	}, true
}
