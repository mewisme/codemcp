package tools

import (
	"context"
	"encoding/json"
	"errors"

	"go.mewis.me/codemcp/internal/projectcontext"
)

const PreviewPlanQueueToolName = "preview_plan_queue"

func RegisterPlanQueueTool(registry *Registry, runtime *Runtime) {
	if registry == nil {
		return
	}
	registry.MustRegister(PreviewPlanQueueToolName, Schema{
		Name: PreviewPlanQueueToolName, Title: "Preview Plan Queue",
		Description:  "Read-only dependency DAG and deterministic authored-priority preview for one trusted Git worktree. Hard prerequisites must be fully completed canonical plans. Show blockers, held plans, an existing bound agent and a reason for any recommendation. Unsafe, cyclic, ambiguous, malformed or incomplete plan scans refuse admission; exact focus_name remains read-only even when scans are incomplete. This tool never binds agents, modifies plans or runs scheduling.",
		InputSchema:  json.RawMessage(`{"type":"object","additionalProperties":false,"properties":{"workspace_id":{"type":"string","minLength":1},"focus_name":{"type":"string","minLength":1,"maxLength":64,"pattern":"^[a-z0-9][a-z0-9-]{0,63}$","description":"Optional exact canonical plan for read-only inspection even during incomplete queue discovery."}},"required":["workspace_id"]}`),
		OutputSchema: json.RawMessage(`{"type":"object","properties":{"worktree_id":{"type":"string"},"lease_state":{"type":"string"},"scan_complete":{"type":"boolean"},"admission_allowed":{"type":"boolean"},"total_entries":{"type":"integer"},"scanned_entries":{"type":"integer"},"diagnostic_count":{"type":"integer"},"diagnostics":{"type":"array","items":{"type":"object","additionalProperties":true}},"diagnostics_truncated":{"type":"boolean"},"candidates":{"type":"array","items":{"type":"object","additionalProperties":true}},"recommended":{"type":"string"},"recommendation_reason":{"type":"string"},"active_bindings":{"type":"array","items":{"type":"object","additionalProperties":true}},"focus":{"type":"object","additionalProperties":true},"preemption":{"type":"object","additionalProperties":true}},"required":["worktree_id","lease_state","scan_complete","admission_allowed","total_entries","scanned_entries","diagnostic_count","candidates","recommendation_reason","active_bindings"],"additionalProperties":false}`),
		Annotations:  ToolAnnotations(RiskRead),
		Capability:   toolCapability(CapabilityDomainPlans),
	}, func(ctx context.Context, args map[string]any) (Result, error) {
		if runtime == nil || runtime.Workspaces == nil {
			return Result{}, errors.New("workspace plan context is unavailable")
		}
		for field := range args {
			if field != "workspace_id" && field != "focus_name" {
				return Result{}, errors.New("preview_plan_queue does not accept untrusted scope or scheduling overrides")
			}
		}
		workspaceID, err := requiredString(args, "workspace_id")
		if err != nil {
			return Result{}, err
		}
		item, err := workspaceFromArgs(runtime.Workspaces, args)
		if err != nil {
			return Result{}, err
		}
		session := planExecutionSessionKey(ctx)
		worktreeID, err := planWorktreeIDForCall(ctx, runtime, session, workspaceID)
		if err != nil {
			return Result{}, err
		}
		focus, err := optionalString(args, "focus_name")
		if err != nil {
			return Result{}, err
		}
		leases := []projectcontext.PlanQueueLease{}
		if runtime.PlanExecutions != nil {
			for _, binding := range runtime.PlanExecutions.WorktreeBindings(workspaceID, worktreeID) {
				leases = append(leases, projectcontext.PlanQueueLease{
					PlanName: binding.PlanName, PhaseID: binding.PhaseID, Closed: binding.Closed,
				})
			}
		}
		preview, err := projectcontext.PreviewPlanQueue(item.Path, worktreeID, focus, leases)
		if err != nil {
			return Result{}, err
		}
		return JSONResult(preview), nil
	})
}
