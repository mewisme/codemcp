package cli

import (
	"context"
	"encoding/json"
	"errors"
	"testing"

	"go.mewis.me/codemcp/internal/app"
	"go.mewis.me/codemcp/internal/application"
	"go.mewis.me/codemcp/internal/capability"
	"go.mewis.me/codemcp/internal/controlguard"
	"go.mewis.me/codemcp/internal/runtime/desktopprotocol"
	"go.mewis.me/codemcp/internal/runtime/desktoptransport"
	"go.mewis.me/codemcp/internal/runtime/statussync"
)

type fakeComponentActionOwner struct {
	eligibility []statussync.Eligibility
	readErr     error
	executed    []app.ComponentActionRequest
	approvals   []controlguard.Approval
	authErr     error
	receipt     app.ComponentOperation
	execErr     error
}

func (owner *fakeComponentActionOwner) ReadComponentStatuses(scope statussync.Scope, runID, _ string, requested []statussync.TargetID) ([]statussync.Target, error) {
	if owner.readErr != nil {
		return nil, owner.readErr
	}
	if err := scope.ValidateQuery(runID, "", requested); err != nil {
		return nil, err
	}
	return []statussync.Target{{ID: requested[0], Actions: owner.eligibility}}, nil
}

func (owner *fakeComponentActionOwner) ExecuteComponentAction(ctx context.Context, _ statussync.Scope, input app.ComponentActionRequest, authorize app.ComponentActionAuthorizer) (app.ComponentOperation, error) {
	if approval, ok := controlguard.ApprovalFromContext(ctx); ok {
		owner.approvals = append(owner.approvals, approval)
	}
	if err := authorize(ctx, capability.RuntimeServiceRestart, input.Target); err != nil {
		owner.authErr = err
		return app.ComponentOperation{}, errors.New("component action authorization denied")
	}
	owner.executed = append(owner.executed, input)
	return owner.receipt, owner.execErr
}

func desktopComponentActionFixture(t *testing.T, kind statussync.SubjectKind) (statussync.Scope, desktopprotocol.SessionBinding, desktoptransport.DesktopComponentActionInput) {
	t.Helper()
	grant := statussync.Grant{SubjectKind: kind, PrincipalID: "desktop_operator", RunID: "run_desktop_action", IncludeGlobal: true, AllTargets: true}
	if kind == statussync.SubjectManagedAgent {
		grant.IncludeGlobal, grant.AllTargets = false, false
		grant.TargetIDs = []statussync.TargetID{"service:tunnel"}
		grant.WorkspaceIDs = []string{"ws_agent"}
		grant.AgentID, grant.ClaimGeneration, grant.ClaimActive = "agent_a", 1, true
		grant.ClaimStillValid = func(string, uint64) bool { return true }
	}
	scope, err := statussync.NewScope(grant)
	if err != nil {
		t.Fatal(err)
	}
	return scope, desktopprotocol.SessionBinding{RunID: "run_desktop_action"}, desktoptransport.DesktopComponentActionInput{
		Target: "service:tunnel", Action: statussync.ActionRestart, ExpectedRunGeneration: 2, ExpectedTargetGeneration: 5,
		IdempotencyKey: "restart_key_1", ConfirmDisruption: true,
	}
}

const desktopActionRequestID desktopprotocol.RequestID = "req_0123456789abcdef"

func TestDesktopComponentActionBindsReviewToRealRequestAndReturnsReceipt(t *testing.T) {
	scope, binding, input := desktopComponentActionFixture(t, statussync.SubjectDesktopOperator)
	owner := &fakeComponentActionOwner{
		eligibility: []statussync.Eligibility{{Action: statussync.ActionRestart, Supported: true, Allowed: true}},
		receipt:     app.ComponentOperation{ID: "op_aaaaaaaaaaaaaaaaaaaaaaaa", RunID: "run_desktop_action", Target: input.Target, Action: input.Action, Step: app.OperationReady},
	}
	raw, err := desktopComponentAction(owner)(t.Context(), binding, desktopActionRequestID, scope, input)
	if err != nil {
		t.Fatal(err)
	}
	var receipt app.ComponentOperation
	if err := json.Unmarshal(raw, &receipt); err != nil || receipt.ID != owner.receipt.ID || receipt.Step != app.OperationReady {
		t.Fatalf("receipt not returned: %s %v", raw, err)
	}
	if len(owner.executed) != 1 || owner.executed[0].RunID != "run_desktop_action" || owner.executed[0].IdempotencyKey != "restart_key_1" ||
		owner.executed[0].ExpectedRunGeneration != 2 || owner.executed[0].ExpectedTargetGeneration != 5 || !owner.executed[0].ConfirmDisruption {
		t.Fatalf("owner input not mapped from authenticated binding: %+v", owner.executed)
	}
	if len(owner.approvals) != 1 || owner.approvals[0].RequestID != string(desktopActionRequestID) ||
		owner.approvals[0].Capability != string(capability.RuntimeServiceRestart) ||
		!controlguard.SameInvocation(owner.approvals[0].Invocation, controlguard.Invocation{Program: "codemcp", Args: []string{"component", "restart", "service:tunnel"}}) {
		t.Fatalf("review context is not bound to the envelope request: %+v", owner.approvals)
	}
}

func TestDesktopComponentActionDeniesBeforeOwnerWhenNotAllowedOrNotOperator(t *testing.T) {
	for name, test := range map[string]struct {
		kind        statussync.SubjectKind
		eligibility []statussync.Eligibility
		requestID   desktopprotocol.RequestID
	}{
		"projection not allowed": {statussync.SubjectDesktopOperator, []statussync.Eligibility{{Action: statussync.ActionRestart, Supported: true}}, desktopActionRequestID},
		"action absent":          {statussync.SubjectDesktopOperator, []statussync.Eligibility{{Action: statussync.ActionRefresh, Supported: true, Allowed: true}}, desktopActionRequestID},
		"managed agent scope":    {statussync.SubjectManagedAgent, []statussync.Eligibility{{Action: statussync.ActionRestart, Supported: true, Allowed: true}}, desktopActionRequestID},
		"invalid request id":     {statussync.SubjectDesktopOperator, []statussync.Eligibility{{Action: statussync.ActionRestart, Supported: true, Allowed: true}}, "not-a-request"},
	} {
		t.Run(name, func(t *testing.T) {
			scope, binding, input := desktopComponentActionFixture(t, test.kind)
			owner := &fakeComponentActionOwner{eligibility: test.eligibility, receipt: app.ComponentOperation{ID: "op_aaaaaaaaaaaaaaaaaaaaaaaa"}}
			raw, err := desktopComponentAction(owner)(t.Context(), binding, test.requestID, scope, input)
			if err == nil || len(raw) != 0 || len(owner.executed) != 0 {
				t.Fatalf("unauthorized action reached the owner: raw=%s err=%v executed=%v", raw, err, owner.executed)
			}
		})
	}
}

func TestDesktopComponentActionReportsTerminalReceiptWhenOwnerFailsAfterReservation(t *testing.T) {
	scope, binding, input := desktopComponentActionFixture(t, statussync.SubjectDesktopOperator)
	owner := &fakeComponentActionOwner{
		eligibility: []statussync.Eligibility{{Action: statussync.ActionRestart, Supported: true, Allowed: true}},
		receipt:     app.ComponentOperation{ID: "op_aaaaaaaaaaaaaaaaaaaaaaaa", Step: app.OperationDegraded, ReasonCode: "unavailable"},
		execErr:     context.DeadlineExceeded,
	}
	raw, err := desktopComponentAction(owner)(t.Context(), binding, desktopActionRequestID, scope, input)
	var receipt app.ComponentOperation
	if err != nil || json.Unmarshal(raw, &receipt) != nil || receipt.Step != app.OperationDegraded {
		t.Fatalf("post-disruption failure must surface as a terminal receipt: %s %v", raw, err)
	}
	owner.receipt, owner.execErr = app.ComponentOperation{}, errors.New("target generation changed")
	if _, err := desktopComponentAction(owner)(t.Context(), binding, desktopActionRequestID, scope, input); application.ErrorCodeOf(err) != application.ErrorConflict {
		t.Fatalf("pre-mutation owner rejection must be a conflict: %v", err)
	}
}
