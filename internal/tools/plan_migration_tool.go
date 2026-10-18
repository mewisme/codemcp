package tools

import (
	"context"
	"encoding/json"
	"errors"

	plandoc "go.mewis.me/codemcp/internal/plan"
	workspacestate "go.mewis.me/codemcp/internal/workspace/state"
)

const MigratePlanToolName = "migrate_plan"

type PlanMigrationProvider interface {
	MigratePlan(context.Context, map[string]any) (any, error)
}

func RegisterPlanMigrationTool(registry *Registry, runtime *Runtime) {
	registry.MustRegister(MigratePlanToolName, Schema{
		Name: MigratePlanToolName, Title: "Migrate Legacy Plan",
		Description:  "Preview or explicitly acknowledge an exact V1-to-V2 plan conversion. Dry-run preserves the source and reports parity or ambiguity. Actual migration requires acknowledgement and expected_content_id, refuses bound or archived plans, preserves completed state and priority assumptions, and uses the canonical atomic writer. Never migrates plans implicitly.",
		InputSchema:  json.RawMessage(`{"type":"object","additionalProperties":false,"properties":{"workspace_id":{"type":"string","minLength":1},"name":{"type":"string","minLength":1,"maxLength":64,"pattern":"^[a-z0-9][a-z0-9-]{0,63}$"},"expected_content_id":{"type":"string","pattern":"^sha256:[0-9a-f]{64}$"},"preview_content_id":{"type":"string","pattern":"^sha256:[0-9a-f]{64}$"},"dry_run":{"type":"boolean","default":true},"acknowledge_migration":{"type":"boolean","default":false}},"required":["workspace_id","name","expected_content_id"]}`),
		OutputSchema: json.RawMessage(`{"type":"object","additionalProperties":true}`),
		Annotations:  ToolAnnotations(RiskEdit), Capability: toolCapability(CapabilityDomainPlans),
	}, func(ctx context.Context, args map[string]any) (Result, error) {
		if runtime == nil {
			return boundedPlanAuthoringError(errors.New("plan migration is unavailable")), nil
		}
		workspaceID, err := requiredString(args, "workspace_id")
		if err != nil {
			return boundedPlanAuthoringError(err), nil
		}
		worktree, err := planWorktreeIDForCall(ctx, runtime, planExecutionSessionKey(ctx), workspaceID)
		if err != nil {
			return boundedPlanAuthoringError(err), nil
		}
		ctx = plandoc.WithWorktreeID(ctx, worktree)
		dryRun, exists := args["dry_run"]
		if !exists {
			args = cloneMap(args)
			args["dry_run"] = true
		} else if _, ok := dryRun.(bool); !ok {
			return boundedPlanAuthoringError(errors.New("dry_run must be a boolean")), nil
		}
		if runtime.PlanExecutions != nil {
			if len(runtime.PlanExecutions.WorktreeBindings(workspaceID, worktree)) > 0 {
				return boundedPlanAuthoringError(errors.New("active worktree execution binding prevents migration")), nil
			}
			item, lookupErr := runtime.Workspaces.Get(workspaceID)
			if lookupErr != nil {
				return boundedPlanAuthoringError(lookupErr), nil
			}
			finish, mutationErr := runtime.PlanExecutions.BeginScopedMutation(planExecutionSessionKey(ctx), workspaceID, worktree, workspacestate.New(item.Path).Root())
			if mutationErr != nil {
				return boundedPlanAuthoringError(mutationErr), nil
			}
			defer finish()
		}
		provider, ok := runtime.planAuthoringProvider().(PlanMigrationProvider)
		if !ok || provider == nil {
			return boundedPlanAuthoringError(errors.New("canonical plan migration provider is unavailable")), nil
		}
		result, err := provider.MigratePlan(ctx, args)
		if err != nil {
			return boundedPlanAuthoringError(err), nil
		}
		if args["dry_run"] != true {
			runtime.observePreemptionRefresh(workspaceID, worktree)
		}
		return JSONResult(result), nil
	})
}
