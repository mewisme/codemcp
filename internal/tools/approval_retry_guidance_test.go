package tools

import (
	"strings"
	"testing"

	"go.mewis.me/codemcp/internal/approval"
)

func TestApprovalTimeoutGuidanceForAgents(t *testing.T) {
	challenge := approval.Challenge{ID: "chg_1", TargetTool: "run_command"}
	initial := approvalRequiredResult(challenge)
	if !initial.IsError || len(initial.Content) == 0 || !strings.Contains(initial.Content[0].Text, "initial request plus 2 retries") {
		t.Fatalf("initial approval guidance did not explain timeout retries: %+v", initial)
	}

	expired := approvalResolutionResult(approval.Request{
		ID: "req_1", Status: approval.StatusExpired, Reason: "approval request expired", TargetTool: "run_command",
	})
	if !expired.IsError || !strings.Contains(expired.Content[0].Text, "3 total approval attempts") {
		t.Fatalf("expired approval did not explain retry budget: %+v", expired)
	}

	denied := approvalResolutionResult(approval.Request{ID: "req_2", Status: approval.StatusDenied, TargetTool: "run_command"})
	if !denied.IsError || !strings.Contains(denied.Content[0].Text, "Do not retry") {
		t.Fatalf("denial incorrectly allowed retry: %+v", denied)
	}
}
