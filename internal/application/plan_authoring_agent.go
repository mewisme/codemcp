package application

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"

	"go.mewis.me/codemcp/internal/capability"
	"go.mewis.me/codemcp/internal/instructioncontext"
	plandoc "go.mewis.me/codemcp/internal/plan"
	"go.mewis.me/codemcp/internal/workspace"
)

type AgentPlanAuthoringProvider struct {
	service *PlanAuthoringService
}

func NewAgentPlanAuthoringProvider(workspaces *workspace.Manager, streams ...*instructioncontext.ChangeStream) *AgentPlanAuthoringProvider {
	return &AgentPlanAuthoringProvider{service: NewPlanAuthoringService(workspaces, streams...)}
}

func (p *AgentPlanAuthoringProvider) AuthorPlan(ctx context.Context, args map[string]any) (any, error) {
	const operation = capability.PlanCreate
	if p == nil || p.service == nil {
		return nil, retryableOperationError(operation, ErrorUnavailable, errors.New("plan authoring is unavailable"))
	}
	workspaceID, err := authoringProviderString(args, "workspace_id")
	if err != nil {
		return nil, operationError(operation, ErrorInvalidArgument, err)
	}
	mode, err := authoringProviderString(args, "mode")
	if err != nil {
		return nil, operationError(operation, ErrorInvalidArgument, err)
	}
	name, err := authoringProviderString(args, "name")
	if err != nil {
		return nil, operationError(operation, ErrorInvalidArgument, err)
	}
	version := 1
	if raw, exists := args["schema_version"]; exists {
		switch number := raw.(type) {
		case float64:
			if number != 1 && number != 2 {
				return nil, operationError(operation, ErrorInvalidArgument, errors.New("unsupported schema_version"))
			}
			version = int(number)
		case json.Number:
			parsed, err := number.Int64()
			if err != nil {
				return nil, operationError(operation, ErrorInvalidArgument, errors.New("schema_version must be an integer"))
			}
			version = int(parsed)
		case int:
			version = number
		default:
			return nil, operationError(operation, ErrorInvalidArgument, errors.New("schema_version must be an integer"))
		}
	}
	if version != 1 && version != plandoc.V2SchemaVersion {
		return nil, operationError(operation, ErrorInvalidArgument, errors.New("unsupported schema_version"))
	}
	planContent, err := planAuthoringOptionalString(args, "plan_content")
	if err != nil {
		return nil, operationError(operation, ErrorInvalidArgument, err)
	}
	implementationOrder, err := planAuthoringOptionalString(args, "implementation_order")
	if err != nil {
		return nil, operationError(operation, ErrorInvalidArgument, err)
	}
	details, err := planAuthoringOptionalString(args, "details")
	if err != nil {
		return nil, operationError(operation, ErrorInvalidArgument, err)
	}
	var tree *plandoc.PlanTree
	if raw, exists := args["plan_tree"]; exists {
		encoded, err := json.Marshal(raw)
		if err != nil {
			return nil, operationError(operation, ErrorInvalidArgument, errors.New("invalid plan_tree"))
		}
		var parsed plandoc.PlanTree
		decoder := json.NewDecoder(bytes.NewReader(encoded))
		decoder.DisallowUnknownFields()
		if err := decoder.Decode(&parsed); err != nil {
			return nil, operationError(operation, ErrorInvalidArgument, errors.New("invalid plan_tree structure"))
		}
		tree = &parsed
	}
	expectedContentID, err := planAuthoringOptionalString(args, "expected_content_id")
	if err != nil {
		return nil, operationError(operation, ErrorInvalidArgument, err)
	}
	dryRun, err := authoringProviderBool(args, "dry_run", false)
	if err != nil {
		return nil, operationError(operation, ErrorInvalidArgument, err)
	}
	result, err := p.service.Write(ctx, PlanAuthoringRequest{
		WorkspaceID: workspaceID, Mode: PlanAuthoringMode(mode), Name: name,
		PlanContent: planContent, ImplementationOrder: implementationOrder,
		SchemaVersion: version, PlanTree: tree, Details: details,
		ExpectedContentID: expectedContentID, DryRun: dryRun,
	})
	return result, classifyAgentPlanAuthoringError(operation, err)
}

func (p *AgentPlanAuthoringProvider) CheckpointPlanTasks(ctx context.Context, args map[string]any) (any, error) {
	const operation = capability.PlanCreate
	if p == nil || p.service == nil {
		return nil, retryableOperationError(operation, ErrorUnavailable, errors.New("plan authoring is unavailable"))
	}
	encoded, err := json.Marshal(args)
	if err != nil {
		return nil, operationError(operation, ErrorInvalidArgument, errors.New("invalid checkpoint request"))
	}
	var request PlanTaskCheckpointRequest
	decoder := json.NewDecoder(bytes.NewReader(encoded))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&request); err != nil {
		return nil, operationError(operation, ErrorInvalidArgument, errors.New("invalid checkpoint request fields"))
	}
	result, err := p.service.CheckpointTasks(ctx, request)
	return result, classifyAgentPlanAuthoringError(operation, err)
}

func (p *AgentPlanAuthoringProvider) SchedulePlan(ctx context.Context, args map[string]any) (any, error) {
	if p == nil || p.service == nil {
		return nil, ErrPlanUnavailable
	}
	encoded, err := json.Marshal(args)
	if err != nil {
		return nil, fmt.Errorf("%w: invalid scheduling patch", ErrPlanInvalid)
	}
	var request PlanSchedulingRequest
	decoder := json.NewDecoder(bytes.NewReader(encoded))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&request); err != nil {
		return nil, fmt.Errorf("%w: invalid scheduling patch: %v", ErrPlanInvalid, err)
	}
	return p.service.PatchScheduling(ctx, request)
}

func (p *AgentPlanAuthoringProvider) UpdateExecutionMode(ctx context.Context, args map[string]any) (any, error) {
	if p == nil || p.service == nil {
		return nil, ErrPlanUnavailable
	}
	encoded, err := json.Marshal(args)
	if err != nil {
		return nil, fmt.Errorf("%w: invalid execution mode request", ErrPlanInvalid)
	}
	var request PlanExecutionModeRequest
	decoder := json.NewDecoder(bytes.NewReader(encoded))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&request); err != nil {
		return nil, fmt.Errorf("%w: invalid execution mode request: %v", ErrPlanInvalid, err)
	}
	return p.service.SetExecutionMode(ctx, request)
}

func (p *AgentPlanAuthoringProvider) MigratePlan(ctx context.Context, args map[string]any) (any, error) {
	if p == nil || p.service == nil {
		return nil, ErrPlanUnavailable
	}
	encoded, err := json.Marshal(args)
	if err != nil {
		return nil, fmt.Errorf("%w: invalid migration request", ErrPlanInvalid)
	}
	var request PlanMigrationRequest
	decoder := json.NewDecoder(bytes.NewReader(encoded))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&request); err != nil {
		return nil, fmt.Errorf("%w: invalid migration fields: %v", ErrPlanInvalid, err)
	}
	return p.service.MigrateV1(ctx, request)
}

func (p *AgentPlanAuthoringProvider) SetSchedulingLeaseGuard(guard func(workspaceID, worktreeID, name string) bool) {
	if p != nil && p.service != nil {
		p.service.SchedulingLeaseActive = guard
	}
}

func (p *AgentPlanAuthoringProvider) ArchivePlan(ctx context.Context, args map[string]any) (any, error) {
	const operation = capability.PlanCreate
	if p == nil || p.service == nil {
		return nil, retryableOperationError(operation, ErrorUnavailable, errors.New("plan authoring is unavailable"))
	}
	workspaceID, err := authoringProviderString(args, "workspace_id")
	if err != nil {
		return nil, operationError(operation, ErrorInvalidArgument, err)
	}
	name, err := authoringProviderString(args, "name")
	if err != nil {
		return nil, operationError(operation, ErrorInvalidArgument, err)
	}
	expectedContentID, err := authoringProviderString(args, "expected_content_id")
	if err != nil {
		return nil, operationError(operation, ErrorInvalidArgument, err)
	}
	dryRun, err := authoringProviderBool(args, "dry_run", false)
	if err != nil {
		return nil, operationError(operation, ErrorInvalidArgument, err)
	}
	result, err := p.service.Archive(ctx, PlanArchiveRequest{WorkspaceID: workspaceID, Name: name, ExpectedContentID: expectedContentID, DryRun: dryRun})
	return result, classifyAgentPlanAuthoringError(operation, err)
}

func classifyAgentPlanAuthoringError(operation capability.ID, err error) error {
	if err == nil {
		return nil
	}
	switch {
	case errors.Is(err, ErrPlanInvalid):
		return operationError(operation, ErrorInvalidArgument, err)
	case errors.Is(err, ErrPlanNotFound):
		return operationError(operation, ErrorNotFound, err)
	case errors.Is(err, ErrPlanConflict):
		return operationError(operation, ErrorConflict, err)
	case errors.Is(err, ErrPlanStale):
		return staleOperationError(operation, err)
	case errors.Is(err, ErrPlanUnavailable):
		return retryableOperationError(operation, ErrorUnavailable, err)
	default:
		return normalizeOperationError(operation, err)
	}
}

func planAuthoringOptionalString(args map[string]any, key string) (string, error) {
	value, exists := args[key]
	if !exists {
		return "", nil
	}
	text, ok := value.(string)
	if !ok {
		return "", fmt.Errorf("%s must be a string", key)
	}
	return text, nil
}
