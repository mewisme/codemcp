package tools

import (
	"context"
	"encoding/json"
	"errors"
	"strings"

	"go.mewis.me/codemcp/internal/controlguard"
	"go.mewis.me/codemcp/internal/instructioncontext"
	workspacestate "go.mewis.me/codemcp/internal/workspace/state"
)

const RecoverPlanExecutionLeaseToolName = "recover_plan_execution_lease"

func RegisterPlanLeaseRecoveryTool(registry *Registry, runtime *Runtime) {
	registry.MustRegister(RecoverPlanExecutionLeaseToolName, Schema{
		Name:         RecoverPlanExecutionLeaseToolName,
		Title:        "Recover Uncertain Plan Execution Lease",
		Description:  "Dangerous operator-only recovery of a stale worktree execution lease after the previous owning runtime is confirmed terminated. Requires local destructive-mutation approval and a trusted host recovery authorizer. Refuses recovery of a live in-memory session, never accepts arbitrary worktree paths or tokens, and records an audit event. Recovery never binds a new phase or bypasses queue admission.",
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
		err = runtime.PlanExecutions.RecoverUncertainLease(workspacestate.New(item.Path).Root(), workspaceID, worktree, func() error {
			name, approvalErr := runtime.PlanLeaseRecoveryAuthorization(ctx, workspaceID, worktree)
			if approvalErr != nil {
				return approvalErr
			}
			if strings.TrimSpace(name) == "" || len(name) > 128 {
				return errors.New("operator identity is unavailable")
			}
			actor = name
			return nil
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
