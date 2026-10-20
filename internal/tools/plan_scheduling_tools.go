package tools

import (
	"context"
	"encoding/json"
	"errors"
	"time"

	plandoc "go.mewis.me/codemcp/internal/plan"
	"go.mewis.me/codemcp/internal/projectcontext"
	workspacestate "go.mewis.me/codemcp/internal/workspace/state"
)

const (
	SetPlanSchedulingToolName          = "set_plan_scheduling"
	AuthorizePlanQueueOverrideToolName = "authorize_plan_queue_override"
)

func RegisterPlanSchedulingTools(registry *Registry, runtime *Runtime) {
	registry.MustRegister(SetPlanSchedulingToolName, Schema{
		Name: SetPlanSchedulingToolName, Title: "Set Plan Scheduling",
		Description:  "Apply a typed V2 scheduling metadata patch using the exact canonical expected_content_id. Reuses the atomic plan writer, validates the complete scoped dependency DAG before activation, preserves all tasks, acceptance gates and Markdown details, and rejects active plan execution bindings. No automatic queue admission or agent binding.",
		InputSchema:  json.RawMessage(`{"type":"object","additionalProperties":false,"properties":{"workspace_id":{"type":"string","minLength":1},"name":{"type":"string","minLength":1,"maxLength":64,"pattern":"^[a-z0-9][a-z0-9-]{0,63}$"},"expected_content_id":{"type":"string","pattern":"^sha256:[0-9a-f]{64}$"},"dry_run":{"type":"boolean","default":false},"patch":{"type":"object","additionalProperties":false,"minProperties":1,"properties":{"priority":{"type":"string","enum":["p0","p1","p2","p3"]},"priority_reason":{"type":"string","maxLength":240},"availability":{"type":"string","enum":["enabled","on_hold"]},"hold_reason":{"type":"string","maxLength":240},"depends_on":{"type":"array","maxItems":32,"uniqueItems":true,"items":{"type":"string","pattern":"^[a-z0-9][a-z0-9-]{0,63}$"}},"preemption":{"type":"string","enum":["after_phase","manual_only"]}}}},"required":["workspace_id","name","expected_content_id","patch"]}`),
		OutputSchema: json.RawMessage(`{"type":"object","additionalProperties":true}`),
		Annotations:  ToolAnnotations(RiskEdit), Capability: toolCapability(CapabilityDomainPlans),
	}, func(ctx context.Context, args map[string]any) (Result, error) {
		if runtime == nil {
			return ErrorResult(errors.New("plan scheduling is unavailable")), nil
		}
		workspaceID, err := requiredString(args, "workspace_id")
		if err != nil {
			return ErrorResult(err), nil
		}
		worktree, err := planWorktreeIDForCall(ctx, runtime, planExecutionSessionKey(ctx), workspaceID)
		if err != nil {
			return ErrorResult(err), nil
		}
		ctx = plandoc.WithWorktreeID(ctx, worktree)
		if runtime.PlanExecutions != nil {
			if len(runtime.PlanExecutions.WorktreeBindings(workspaceID, worktree)) > 0 {
				return boundedPlanAuthoringError(errors.New("active worktree execution binding prevents scheduling updates")), nil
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
		provider, ok := runtime.planAuthoringProvider().(interface {
			SchedulePlan(context.Context, map[string]any) (any, error)
		})
		if !ok {
			return ErrorResult(errors.New("canonical scheduling authoring provider is unavailable")), nil
		}
		result, err := provider.SchedulePlan(ctx, args)
		if err != nil {
			return boundedPlanAuthoringError(err), nil
		}
		if args["dry_run"] != true {
			runtime.observePreemptionRefresh(workspaceID, worktree)
		}
		return JSONResult(result), nil
	})
	registry.MustRegister(AuthorizePlanQueueOverrideToolName, Schema{
		Name: AuthorizePlanQueueOverrideToolName, Title: "Authorize Queue Override",
		Description:  "Request trusted operator authorization for a bounded, expiring, audited out-of-priority queue choice. Requires the exact eligible plan content identity and a current complete conflict-free queue. This tool creates only an advisory receipt, never starts agents, bypasses hard dependencies, overrides permissions or grants scheduler admission.",
		InputSchema:  json.RawMessage(`{"type":"object","additionalProperties":false,"properties":{"workspace_id":{"type":"string","minLength":1},"name":{"type":"string","minLength":1,"maxLength":64,"pattern":"^[a-z0-9][a-z0-9-]{0,63}$"},"expected_content_id":{"type":"string","pattern":"^sha256:[0-9a-f]{64}$"},"rationale":{"type":"string","minLength":12,"maxLength":240},"expires_at":{"type":"string","format":"date-time"}},"required":["workspace_id","name","expected_content_id","rationale","expires_at"]}`),
		OutputSchema: json.RawMessage(`{"type":"object","additionalProperties":true}`),
		Annotations:  ToolAnnotations(RiskEdit), Capability: toolCapability(CapabilityDomainPlans),
	}, func(ctx context.Context, args map[string]any) (Result, error) {
		if runtime == nil || runtime.Workspaces == nil {
			return ErrorResult(errors.New("plan override is unavailable")), nil
		}
		for field := range args {
			switch field {
			case "workspace_id", "name", "expected_content_id", "rationale", "expires_at":
			default:
				return ErrorResult(errors.New("untrusted plan override input rejected")), nil
			}
		}
		workspaceID, err := requiredString(args, "workspace_id")
		if err != nil {
			return ErrorResult(err), nil
		}
		name, err := requiredString(args, "name")
		if err != nil {
			return ErrorResult(err), nil
		}
		if err = plandoc.ValidateName(name); err != nil {
			return ErrorResult(err), nil
		}
		expected, err := requiredString(args, "expected_content_id")
		if err != nil {
			return ErrorResult(err), nil
		}
		rationale, err := requiredString(args, "rationale")
		if err != nil {
			return ErrorResult(err), nil
		}
		expiresText, err := requiredString(args, "expires_at")
		if err != nil {
			return ErrorResult(err), nil
		}
		expires, err := time.Parse(time.RFC3339, expiresText)
		if err != nil {
			return ErrorResult(errors.New("override expires_at must use RFC3339")), nil
		}
		session := planExecutionSessionKey(ctx)
		worktree, err := planWorktreeIDForCall(ctx, runtime, session, workspaceID)
		if err != nil {
			return ErrorResult(err), nil
		}
		item, err := workspaceFromArgs(runtime.Workspaces, args)
		if err != nil {
			return ErrorResult(err), nil
		}
		leases := []projectcontext.PlanQueueLease{}
		if runtime.PlanExecutions != nil {
			for _, binding := range runtime.PlanExecutions.WorktreeBindings(workspaceID, worktree) {
				leases = append(leases, projectcontext.PlanQueueLease{PlanName: binding.PlanName, PhaseID: binding.PhaseID, Closed: binding.Closed})
			}
		}
		preview, err := projectcontext.PreviewPlanQueue(item.Path, worktree, name, leases)
		if err != nil {
			return ErrorResult(err), nil
		}
		receipt, err := runtime.createQueueOverride(ctx, workspaceID, worktree, name, expected, rationale, expires, preview)
		if err != nil {
			return ErrorResult(err), nil
		}
		return JSONResult(receipt), nil
	})
}
