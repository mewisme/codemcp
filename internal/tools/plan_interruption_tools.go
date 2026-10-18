package tools

import (
	"context"
	"encoding/json"
	"errors"
	"time"
)

const RequestPlanInterruptToolName = "request_plan_interrupt"
const AcknowledgePlanInterruptToolName = "acknowledge_plan_interrupt"
const InspectPlanInterruptToolName = "inspect_plan_interrupt"
const CancelPlanInterruptToolName = "cancel_plan_interrupt"

func RegisterPlanInterruptionTools(registry *Registry, runtime *Runtime) {
	registry.MustRegister(RequestPlanInterruptToolName, Schema{
		Name: RequestPlanInterruptToolName, Title: "Request Cooperative Plan Interruption",
		Description:  "Opt-in host-authorized bounded request for a ready p0 plan. Does not kill, fence or transfer incumbent execution; operator must choose a deadline and agent must explicitly acknowledge a verified checkpoint. Expired or missing acknowledgments require operator handling; never infer process termination from elapsed time.",
		InputSchema:  json.RawMessage(`{"type":"object","additionalProperties":false,"properties":{"workspace_id":{"type":"string","minLength":1},"rationale":{"type":"string","minLength":12,"maxLength":240},"deadline":{"type":"string","format":"date-time"}},"required":["workspace_id","rationale","deadline"]}`),
		OutputSchema: json.RawMessage(`{"type":"object","additionalProperties":true}`),
		Annotations:  ToolAnnotations(RiskEdit), Capability: toolCapability(CapabilityDomainPlans),
	}, func(ctx context.Context, args map[string]any) (Result, error) {
		if runtime == nil || runtime.Workspaces == nil {
			return ErrorResult(errors.New("workspace unavailable")), nil
		}
		for k := range args {
			if k != "workspace_id" && k != "rationale" && k != "deadline" {
				return ErrorResult(errors.New("unsupported interrupt request field")), nil
			}
		}
		workspace, err := requiredString(args, "workspace_id")
		if err != nil {
			return ErrorResult(err), nil
		}
		reason, err := requiredString(args, "rationale")
		if err != nil {
			return ErrorResult(err), nil
		}
		when, err := requiredString(args, "deadline")
		if err != nil {
			return ErrorResult(err), nil
		}
		deadline, err := time.Parse(time.RFC3339, when)
		if err != nil {
			return ErrorResult(errors.New("deadline must be RFC3339")), nil
		}
		worktree, err := planWorktreeIDForCall(ctx, runtime, planExecutionSessionKey(ctx), workspace)
		if err != nil {
			return ErrorResult(err), nil
		}
		result, err := runtime.requestInterrupt(ctx, workspace, worktree, reason, deadline)
		if err != nil {
			return ErrorResult(err), nil
		}
		return JSONResult(result), nil
	})
	registry.MustRegister(AcknowledgePlanInterruptToolName, Schema{
		Name: AcknowledgePlanInterruptToolName, Title: "Acknowledge Safe Cooperative Checkpoint",
		Description:  "Only the bound agent owning the worktree lease may acknowledge a host-approved interrupt. Requires persisted V2 partial checkpoint with verified task evidence, no non-idempotent host operations and a clean Git worktree. Seals epoch against further writes until terminal partial/blocked/cancelled agent_complete releases it. Does not automatically release the lease.",
		InputSchema:  json.RawMessage(`{"type":"object","additionalProperties":false,"properties":{"workspace_id":{"type":"string","minLength":1},"request_id":{"type":"string","pattern":"^[0-9a-f]{32}$"}},"required":["workspace_id","request_id"]}`),
		OutputSchema: json.RawMessage(`{"type":"object","additionalProperties":true}`),
		Annotations:  ToolAnnotations(RiskEdit), Capability: toolCapability(CapabilityDomainPlans),
	}, func(ctx context.Context, args map[string]any) (Result, error) {
		if runtime == nil || runtime.Workspaces == nil {
			return ErrorResult(errors.New("workspace unavailable")), nil
		}
		for k := range args {
			if k != "workspace_id" && k != "request_id" {
				return ErrorResult(errors.New("unsupported interrupt acknowledgment field")), nil
			}
		}
		workspace, err := requiredString(args, "workspace_id")
		if err != nil {
			return ErrorResult(err), nil
		}
		id, err := requiredString(args, "request_id")
		if err != nil {
			return ErrorResult(err), nil
		}
		if len(id) != 32 {
			return ErrorResult(errors.New("invalid interrupt request id")), nil
		}
		worktree, err := planWorktreeIDForCall(ctx, runtime, planExecutionSessionKey(ctx), workspace)
		if err != nil {
			return ErrorResult(err), nil
		}
		result, err := runtime.acknowledgeInterrupt(ctx, workspace, worktree, id)
		if err != nil {
			return ErrorResult(err), nil
		}
		return JSONResult(result), nil
	})
	registry.MustRegister(InspectPlanInterruptToolName, Schema{
		Name: InspectPlanInterruptToolName, Title: "Inspect Pending Cooperative Interrupt",
		Description:  "Read-only pending interrupt scoped to the current owning V2 execution session. An expired request is informational; it cannot release a lease without cooperative acknowledgment or explicitly approved manual recovery.",
		InputSchema:  json.RawMessage(`{"type":"object","additionalProperties":false,"properties":{"workspace_id":{"type":"string","minLength":1}},"required":["workspace_id"]}`),
		OutputSchema: json.RawMessage(`{"type":"object","additionalProperties":true}`),
		Annotations:  ToolAnnotations(RiskRead), Capability: toolCapability(CapabilityDomainPlans),
	}, func(ctx context.Context, args map[string]any) (Result, error) {
		if runtime == nil || runtime.PlanExecutions == nil {
			return ErrorResult(errors.New("interrupt runtime unavailable")), nil
		}
		if len(args) != 1 {
			return ErrorResult(errors.New("unexpected interrupt inspection arguments")), nil
		}
		workspace, err := requiredString(args, "workspace_id")
		if err != nil {
			return ErrorResult(err), nil
		}
		session := planExecutionSessionKey(ctx)
		worktree, err := planWorktreeIDForCall(ctx, runtime, session, workspace)
		if err != nil {
			return ErrorResult(err), nil
		}
		binding, ok := runtime.PlanExecutions.LookupWorktree(session, workspace, worktree)
		if !ok {
			return ErrorResult(errors.New("interrupt inspection requires owning agent session")), nil
		}
		receipt := runtime.inspectedInterrupt(workspace, worktree, binding.PlanName)
		if receipt == nil {
			return JSONResult(map[string]any{"pending": false}), nil
		}
		return JSONResult(map[string]any{"pending": true, "interrupt": receipt}), nil
	})
	registry.MustRegister(CancelPlanInterruptToolName, Schema{
		Name: CancelPlanInterruptToolName, Title: "Cancel Unacknowledged Cooperative Interrupt",
		Description:  "Trusted operator cancels a requested/expired interrupt that was never acknowledged; does not release, seize or reset an agent lease. An acknowledged and sealed interruption cannot be cancelled. Nonresponsive agent ownership still requires explicit terminated-runtime recovery.",
		InputSchema:  json.RawMessage(`{"type":"object","additionalProperties":false,"properties":{"workspace_id":{"type":"string","minLength":1},"request_id":{"type":"string","pattern":"^[0-9a-f]{32}$"},"rationale":{"type":"string","minLength":12,"maxLength":240}},"required":["workspace_id","request_id","rationale"]}`),
		OutputSchema: json.RawMessage(`{"type":"object","additionalProperties":true}`),
		Annotations:  ToolAnnotations(RiskEdit), Capability: toolCapability(CapabilityDomainPlans),
	}, func(ctx context.Context, args map[string]any) (Result, error) {
		if runtime == nil || runtime.Workspaces == nil {
			return ErrorResult(errors.New("workspace unavailable")), nil
		}
		if len(args) != 3 {
			return ErrorResult(errors.New("invalid cancel request fields")), nil
		}
		workspace, err := requiredString(args, "workspace_id")
		if err != nil {
			return ErrorResult(err), nil
		}
		id, err := requiredString(args, "request_id")
		if err != nil {
			return ErrorResult(err), nil
		}
		reason, err := requiredString(args, "rationale")
		if err != nil {
			return ErrorResult(err), nil
		}
		if len(id) != 32 {
			return ErrorResult(errors.New("invalid interrupt request ID")), nil
		}
		worktree, err := planWorktreeIDForCall(ctx, runtime, planExecutionSessionKey(ctx), workspace)
		if err != nil {
			return ErrorResult(err), nil
		}
		record, err := runtime.cancelInterrupt(ctx, workspace, worktree, id, reason)
		if err != nil {
			return ErrorResult(err), nil
		}
		return JSONResult(record), nil
	})
}
