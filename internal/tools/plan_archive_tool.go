package tools

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"regexp"

	"go.mewis.me/codemcp/internal/controlguard"
	plandoc "go.mewis.me/codemcp/internal/plan"
	workspacestate "go.mewis.me/codemcp/internal/workspace/state"
)

const ArchivePlanToolName = "archive_plan"

var planArchiveContentIDPattern = regexp.MustCompile(`^sha256:[0-9a-f]{64}$`)

// PlanArchivingProvider is an optional capability of the canonical plan
// authoring provider. Archival is not a filesystem operation owned by tools.
type PlanArchivingProvider interface {
	ArchivePlan(context.Context, map[string]any) (any, error)
}

func RegisterPlanArchiveTool(registry *Registry, runtime *Runtime) {
	if registry == nil {
		return
	}
	registry.MustRegister(ArchivePlanToolName, Schema{
		Name:         ArchivePlanToolName,
		Title:        "Archive Plan",
		Description:  "Stop pursuing an unfinished implementation plan by moving the exact active plan into the separate abandoned-plan archive for its Git worktree. Archiving does not mark the plan completed. Requires the current content identity to prevent stale archival, and actual archival always requires local approval. Set dry_run=true to validate and preview without moving the plan or requesting approval.",
		InputSchema:  json.RawMessage(`{"type":"object","properties":{"workspace_id":{"type":"string"},"name":{"type":"string","minLength":1,"maxLength":64,"pattern":"^[a-z0-9][a-z0-9-]{0,63}$"},"expected_content_id":{"type":"string","pattern":"^sha256:[0-9a-f]{64}$"},"dry_run":{"type":"boolean","default":false}},"required":["workspace_id","name","expected_content_id"],"additionalProperties":false}`),
		OutputSchema: json.RawMessage(`{"type":"object","properties":{"path":{"type":"string"},"name":{"type":"string"},"worktree_id":{"type":"string"},"content_id":{"type":"string","pattern":"^sha256:[0-9a-f]{64}$"},"archived":{"type":"boolean"},"dry_run":{"type":"boolean"}},"required":["path","name","worktree_id","content_id","archived","dry_run"],"additionalProperties":false}`),
		Annotations:  ToolAnnotations(RiskDestructive),
		Capability:   toolCapability(CapabilityDomainPlans),
		Approval:     inlineApprovalMetadata(),
	}, func(ctx context.Context, args map[string]any) (Result, error) {
		for name := range args {
			switch name {
			case "workspace_id", "name", "expected_content_id", "dry_run":
			default:
				return boundedPlanAuthoringError(fmt.Errorf("unexpected archive_plan argument %q", name)), nil
			}
		}
		if _, err := requiredString(args, "workspace_id"); err != nil {
			return boundedPlanAuthoringError(err), nil
		}
		name, err := requiredString(args, "name")
		if err != nil {
			return boundedPlanAuthoringError(err), nil
		}
		if err := plandoc.ValidateName(name); err != nil {
			return boundedPlanAuthoringError(err), nil
		}
		contentID, err := requiredString(args, "expected_content_id")
		if err != nil {
			return boundedPlanAuthoringError(err), nil
		}
		if !planArchiveContentIDPattern.MatchString(contentID) {
			return boundedPlanAuthoringError(errors.New("expected_content_id must be a sha256 content identity")), nil
		}
		dryRun := false
		if value, exists := args["dry_run"]; exists {
			var ok bool
			dryRun, ok = value.(bool)
			if !ok {
				return boundedPlanAuthoringError(errors.New("dry_run must be a boolean")), nil
			}
		}
		if runtime == nil {
			return boundedPlanAuthoringError(errors.New("plan archiving is unavailable")), nil
		}
		provider, ok := runtime.planAuthoringProvider().(PlanArchivingProvider)
		if !ok || provider == nil {
			return boundedPlanAuthoringError(errors.New("plan archiving is unavailable")), nil
		}
		workspaceID := stringArgument(args, "workspace_id")
		worktreeID, err := planWorktreeIDForCall(ctx, runtime, planExecutionSessionKey(ctx), workspaceID)
		if err != nil {
			return boundedPlanAuthoringError(err), nil
		}
		ctx = plandoc.WithWorktreeID(ctx, worktreeID)
		if !dryRun && runtime.PlanExecutions != nil && runtime.PlanExecutions.HasActivePlanBinding(workspaceID, worktreeID, name) {
			return boundedPlanAuthoringError(fmt.Errorf("%w: bound plan cannot be abandoned while its worktree execution lease is active", plandoc.ErrExecutionBindingConflict)), nil
		}
		if !dryRun {
			grant, approved := controlguard.GrantFromContext(ctx)
			if !approved || grant.Code != controlguard.CodeDestructiveMutation {
				return Result{}, controlguard.New(controlguard.CodeDestructiveMutation, "archiving an unfinished plan requires local approval", true, nil)
			}
		}
		if !dryRun && runtime.PlanExecutions != nil {
			item, itemErr := runtime.Workspaces.Get(workspaceID)
			if itemErr != nil {
				return boundedPlanAuthoringError(itemErr), nil
			}
			finish, mutationErr := runtime.PlanExecutions.BeginScopedMutation(planExecutionSessionKey(ctx), workspaceID, worktreeID, workspacestate.New(item.Path).Root())
			if mutationErr != nil {
				return boundedPlanAuthoringError(mutationErr), nil
			}
			defer finish()
		}
		value, err := provider.ArchivePlan(ctx, cloneMap(args))
		if err != nil {
			return boundedPlanAuthoringError(err), nil
		}
		return JSONResult(value), nil
	})
}
