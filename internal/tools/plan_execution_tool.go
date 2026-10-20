package tools

import (
	"context"
	"encoding/json"
	"errors"

	plandoc "go.mewis.me/codemcp/internal/plan"
	workspacestate "go.mewis.me/codemcp/internal/workspace/state"
)

const SetPlanExecutionToolName = "set_plan_execution"

func RegisterPlanExecutionTool(registry *Registry, runtime *Runtime) {
	if registry == nil {
		return
	}
	registry.MustRegister(SetPlanExecutionToolName, Schema{
		Name: SetPlanExecutionToolName, Title: "Set Plan Execution",
		Description:  "Change only the execution mode of an existing V2 plan by exact expected_content_id CAS. Preserves task progress, completed evidence, acceptance, authored scheduling and all Markdown, using the canonical plan writer. Rejects active execution leases, stale revisions, wrong worktrees and completed/archived plans. The change does not bind or start any agent.",
		InputSchema:  json.RawMessage(`{"type":"object","additionalProperties":false,"properties":{"workspace_id":{"type":"string","minLength":1},"name":{"type":"string","minLength":1,"maxLength":64,"pattern":"^[a-z0-9][a-z0-9-]{0,63}$"},"expected_content_id":{"type":"string","pattern":"^sha256:[0-9a-f]{64}$"},"mode":{"type":"string","enum":["phase_by_phase","until_timeout"]},"dry_run":{"type":"boolean","default":false}},"required":["workspace_id","name","expected_content_id","mode"]}`),
		OutputSchema: json.RawMessage(`{"type":"object","additionalProperties":true}`),
		Annotations:  ToolAnnotations(RiskEdit), Capability: toolCapability(CapabilityDomainPlans),
	}, func(ctx context.Context, args map[string]any) (Result, error) {
		if runtime == nil {
			return boundedPlanAuthoringError(errors.New("plan execution authoring is unavailable")), nil
		}
		workspaceID, err := requiredString(args, "workspace_id")
		if err != nil {
			return boundedPlanAuthoringError(err), nil
		}
		sessionKey := planExecutionSessionKey(ctx)
		worktree, err := planWorktreeIDForCall(ctx, runtime, sessionKey, workspaceID)
		if err != nil {
			return boundedPlanAuthoringError(err), nil
		}
		if runtime.PlanExecutions != nil {
			if len(runtime.PlanExecutions.WorktreeBindings(workspaceID, worktree)) > 0 {
				return boundedPlanAuthoringError(errors.New("active execution lease forbids execution mode updates")), nil
			}
			item, lookupErr := runtime.Workspaces.Get(workspaceID)
			if lookupErr != nil {
				return boundedPlanAuthoringError(lookupErr), nil
			}
			finish, mutationErr := runtime.PlanExecutions.BeginScopedMutation(sessionKey, workspaceID, worktree, workspacestate.New(item.Path).Root())
			if mutationErr != nil {
				return boundedPlanAuthoringError(mutationErr), nil
			}
			defer finish()
		}
		provider, ok := runtime.planAuthoringProvider().(interface {
			UpdateExecutionMode(context.Context, map[string]any) (any, error)
		})
		if !ok {
			return boundedPlanAuthoringError(errors.New("canonical execution authoring provider is unavailable")), nil
		}
		result, err := provider.UpdateExecutionMode(plandoc.WithWorktreeID(ctx, worktree), cloneMap(args))
		if err != nil {
			return boundedPlanAuthoringError(err), nil
		}
		if args["dry_run"] != true {
			runtime.observePreemptionRefresh(workspaceID, worktree)
		}
		return JSONResult(result), nil
	})
}
