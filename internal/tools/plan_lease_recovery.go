package tools

import (
	"context"
	"encoding/json"
	"errors"
	"strings"

	"go.mewis.me/codemcp/internal/approval"
	"go.mewis.me/codemcp/internal/controlguard"
	"go.mewis.me/codemcp/internal/instructioncontext"
	plandoc "go.mewis.me/codemcp/internal/plan"
	workspacestate "go.mewis.me/codemcp/internal/workspace/state"
)

const RecoverPlanExecutionLeaseToolName = "recover_plan_execution_lease"

func (runtime *Runtime) authorizeApprovedLeaseRecovery(ctx context.Context, workspaceID, _ string) (string, error) {
	if runtime == nil || runtime.Approvals == nil {
		return "", errors.New("operator approval manager is unavailable")
	}
	grant, hasGrant := controlguard.GrantFromContext(ctx)
	if !hasGrant || grant.Code != controlguard.CodeDestructiveMutation {
		return "", errors.New("trusted destructive-mutation approval is required")
	}
	request, found := runtime.Approvals.Get(grant.RequestID)
	if !found || request.Status != approval.StatusConsumed || request.TargetTool != RecoverPlanExecutionLeaseToolName ||
		request.WorkspaceID != workspaceID || request.GuardCode != controlguard.CodeDestructiveMutation ||
		request.ConsumedAt.IsZero() || strings.TrimSpace(request.ResolvedBy) == "" {
		return "", errors.New("a consumed, scope-matched operator approval is required")
	}
	return request.ResolvedBy, nil
}

func RegisterPlanLeaseRecoveryTool(registry *Registry, runtime *Runtime) {
	registry.MustRegister(RecoverPlanExecutionLeaseToolName, Schema{
		Name:         RecoverPlanExecutionLeaseToolName,
		Title:        "Recover Uncertain Plan Execution Lease",
		Description:  "Dangerous operator-only recovery of a stale worktree execution lease after the old session or managed attempt is confirmed ended and its work has drained, or its owning runtime has stopped. Requires local destructive-mutation approval and a trusted host recovery authorizer. Supports legacy leases missing owner-lock metadata under that approval, rejects live locks and inconsistent provenance, and records an audit event. Recovery never binds a new phase or bypasses queue admission. Review pending requests in CodeMCP Desktop or with cm request list and cm request approve.",
		InputSchema:  json.RawMessage(`{"type":"object","additionalProperties":false,"properties":{"workspace_id":{"type":"string","minLength":1},"rationale":{"type":"string","minLength":12,"maxLength":240}},"required":["workspace_id","rationale"]}`),
		OutputSchema: json.RawMessage(`{"type":"object","additionalProperties":false,"properties":{"recovered":{"type":"boolean"},"worktree_id":{"type":"string"},"actor":{"type":"string"}},"required":["recovered","worktree_id","actor"]}`),
		Annotations:  ToolAnnotations(RiskDestructive),
		Capability:   toolCapability(CapabilityDomainPlans),
		Approval:     inlineApprovalMetadata(),
	}, func(ctx context.Context, args map[string]any) (Result, error) {
		if runtime == nil || runtime.Workspaces == nil || runtime.PlanExecutions == nil ||
			runtime.PlanLeaseRecoveryAuthorization == nil {
			return ErrorResult(errors.New("trusted lease recovery authorization is unavailable")), nil
		}
		for field := range args {
			if field != "workspace_id" && field != "rationale" {
				return ErrorResult(errors.New("unexpected lease recovery input")), nil
			}
		}
		workspaceID, err := requiredString(args, "workspace_id")
		if err != nil {
			return ErrorResult(err), nil
		}
		rationale, err := requiredString(args, "rationale")
		if err != nil {
			return ErrorResult(err), nil
		}
		if len([]rune(rationale)) < 12 || len([]rune(rationale)) > 240 || strings.TrimSpace(rationale) != rationale {
			return ErrorResult(errors.New("lease recovery rationale must be 12-240 trimmed characters")), nil
		}
		if planExecutionSessionKey(ctx) == "" {
			return ErrorResult(errors.New("trusted runtime session identity is required for lease recovery")), nil
		}
		worktree, err := planWorktreeIDForCall(ctx, runtime, planExecutionSessionKey(ctx), workspaceID)
		if err != nil {
			return ErrorResult(err), nil
		}
		grant, ok := controlguard.GrantFromContext(ctx)
		if !ok || grant.Code != controlguard.CodeDestructiveMutation {
			return Result{}, controlguard.New(controlguard.CodeDestructiveMutation, "recovering uncertain plan lease requires local approval", true, nil)
		}
		item, err := runtime.Workspaces.Get(workspaceID)
		if err != nil {
			return ErrorResult(err), nil
		}
		actor := ""
		err = runtime.PlanExecutions.RecoverUncertainLeaseWithAudit(workspacestate.New(item.Path).Root(), workspaceID, worktree, func() (plandoc.LeaseRecoveryAudit, error) {
			name, approvalErr := runtime.PlanLeaseRecoveryAuthorization(ctx, workspaceID, worktree)
			if approvalErr != nil {
				return plandoc.LeaseRecoveryAudit{}, approvalErr
			}
			if strings.TrimSpace(name) == "" || len(name) > 128 {
				return plandoc.LeaseRecoveryAudit{}, errors.New("operator identity is unavailable")
			}
			actor = name
			return plandoc.LeaseRecoveryAudit{Actor: name, ApprovalID: grant.RequestID, Rationale: rationale}, nil
		})
		if err != nil {
			return ErrorResult(err), nil
		}
		if runtime.InstructionChanges != nil {
			runtime.InstructionChanges.Publish(instructioncontext.Change{
				Kind: "plan", Scope: "workspace", WorkspaceID: workspaceID, WorktreeID: worktree,
				Name: "execution-lease", Operation: "execution_lease_recovered", Actor: actor, Rationale: rationale,
			})
		}
		return JSONResult(map[string]any{"recovered": true, "worktree_id": worktree, "actor": actor}), nil
	})
}
