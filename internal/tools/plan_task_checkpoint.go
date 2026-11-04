package tools

import (
	"context"
	"encoding/json"
	"errors"

	plandoc "go.mewis.me/codemcp/internal/plan"
)

const UpdatePlanTasksToolName = "update_plan_tasks"

type PlanTaskCheckpointProvider interface {
	CheckpointPlanTasks(context.Context, map[string]any) (any, error)
}

func RegisterPlanTaskCheckpointTool(registry *Registry, runtime *Runtime) {
	if registry == nil {
		return
	}
	registry.MustRegister(UpdatePlanTasksToolName, Schema{
		Name:         UpdatePlanTasksToolName,
		Title:        "Checkpoint Plan Tasks",
		Description:  "Checkpoint task progress within the trusted currently bound phase of a V2 plan, preserving Markdown details and unchanged task identities. Requires expected_content_id CAS, rejects other phases/worktrees and completed task mutation. Dry-run validates without mutation. Successful partial checkpoint refreshes the bound revision; phase closure still requires a separate terminal agent_complete. Interrupted sessions resume from first incomplete persisted task.",
		InputSchema:  json.RawMessage(`{"type":"object","properties":{"workspace_id":{"type":"string","minLength":1},"name":{"type":"string","minLength":1,"maxLength":64},"phase_id":{"type":"string","minLength":1,"maxLength":16},"expected_content_id":{"type":"string","pattern":"^sha256:[0-9a-f]{64}$"},"tasks":{"type":"array","minItems":1,"maxItems":64,"items":{"type":"object","properties":{"task_id":{"type":"string","minLength":1,"maxLength":40},"status":{"type":"string","enum":["pending","in_progress","blocked","completed"]},"blocked_reason":{"type":"string","maxLength":2048},"evidence":{"type":"string","maxLength":2048}},"required":["task_id","status"],"additionalProperties":false}},"dry_run":{"type":"boolean","default":false}},"required":["workspace_id","name","phase_id","expected_content_id","tasks"],"additionalProperties":false}`),
		OutputSchema: json.RawMessage(`{"type":"object","properties":{"path":{"type":"string"},"worktree_id":{"type":"string"},"archived":{"type":"boolean"},"name":{"type":"string"},"content_id":{"type":"string"},"status":{"type":"string"},"phase_count":{"type":"integer"},"completed_phase_count":{"type":"integer"},"next_phase":{"type":"object","properties":{"id":{"type":"string"},"title":{"type":"string"}},"required":["id","title"],"additionalProperties":false},"next_phase_id":{"type":"string"},"next_task_id":{"type":"string"},"dry_run":{"type":"boolean"},"changed":{"type":"boolean"},"next_action":{"type":"object","additionalProperties":false,"properties":{"kind":{"type":"string","enum":["task","phase_acceptance","terminal_acceptance"]},"phase_id":{"type":"string"},"task_id":{"type":"string"},"acceptance_id":{"type":"string"}},"required":["kind"]}},"required":["path","worktree_id","archived","name","content_id","status","phase_count","completed_phase_count","dry_run","changed"],"additionalProperties":false}`),
		Annotations:  ToolAnnotations(RiskEdit),
		Capability:   toolCapability(CapabilityDomainPlans),
	}, func(ctx context.Context, args map[string]any) (Result, error) {
		if runtime == nil || runtime.PlanExecutions == nil {
			return boundedPlanAuthoringError(errors.New("trusted plan checkpointing is unavailable")), nil
		}
		workspaceID, err := requiredString(args, "workspace_id")
		if err != nil {
			return boundedPlanAuthoringError(err), nil
		}
		sessionKey := planExecutionSessionKey(ctx)
		worktreeID, err := planWorktreeIDForCall(ctx, runtime, sessionKey, workspaceID)
		if err != nil {
			return boundedPlanAuthoringError(err), nil
		}
		finish, mutationErr := runtime.PlanExecutions.BeginMutation(sessionKey, workspaceID, worktreeID)
		if mutationErr != nil {
			return boundedPlanAuthoringError(mutationErr), nil
		}
		defer finish()
		if err := runtime.PlanExecutions.AssertWorktreeLease(sessionKey, workspaceID, worktreeID); err != nil {
			return boundedPlanAuthoringError(err), nil
		}
		binding, ok := runtime.PlanExecutions.LookupWorktree(sessionKey, workspaceID, worktreeID)
		if !ok || binding.Closed || binding.TerminalAcceptance {
			return boundedPlanAuthoringError(errors.New("an active trusted task-phase binding is required; final acceptance is updated through create_plan")), nil
		}
		if binding.PlanName != stringArgument(args, "name") || binding.Phase.ID != stringArgument(args, "phase_id") {
			return boundedPlanAuthoringError(errors.New("checkpoint must target the bound plan and phase")), nil
		}
		expected := stringArgument(args, "expected_content_id")
		if binding.BaselineContentID != expected {
			return boundedPlanAuthoringError(errors.New("checkpoint revision does not match bound baseline")), nil
		}
		provider, ok := runtime.planAuthoringProvider().(PlanTaskCheckpointProvider)
		if !ok {
			return boundedPlanAuthoringError(errors.New("plan task checkpoint provider is unavailable")), nil
		}
		value, err := provider.CheckpointPlanTasks(plandoc.WithWorktreeID(ctx, worktreeID), cloneMap(args))
		if err != nil {
			return boundedPlanAuthoringError(err), nil
		}
		var projection struct {
			ContentID           string `json:"content_id"`
			CompletedPhaseCount int    `json:"completed_phase_count"`
			Changed             bool   `json:"changed"`
		}
		encoded, err := json.Marshal(value)
		if err != nil || json.Unmarshal(encoded, &projection) != nil {
			return boundedPlanAuthoringError(errors.New("invalid canonical checkpoint response")), nil
		}
		dryRun, _ := args["dry_run"].(bool)
		if !dryRun && projection.Changed {
			if err := runtime.PlanExecutions.CommitTaskCheckpointWorktree(sessionKey, workspaceID, worktreeID, binding.PlanName, expected, projection.ContentID, projection.CompletedPhaseCount); err != nil {
				return boundedPlanAuthoringError(err), nil
			}
		}
		if !dryRun && projection.Changed {
			runtime.observePreemptionRefresh(workspaceID, worktreeID)
		}
		return JSONResult(value), nil
	})
}
