package application

import (
	"context"
	"fmt"
	"path/filepath"

	"go.mewis.me/codemcp/internal/instructioncontext"
	plandoc "go.mewis.me/codemcp/internal/plan"
)

type PlanExecutionModeRequest struct {
	WorkspaceID       string                `json:"workspace_id"`
	Name              string                `json:"name"`
	ExpectedContentID string                `json:"expected_content_id"`
	Mode              plandoc.ExecutionMode `json:"mode"`
	DryRun            bool                  `json:"dry_run,omitempty"`
}

type PlanExecutionModeResult struct {
	PlanAuthoringResult
	Previous plandoc.ExecutionMode `json:"previous"`
	Updated  plandoc.ExecutionMode `json:"updated"`
}

func (s *PlanAuthoringService) SetExecutionMode(ctx context.Context, req PlanExecutionModeRequest) (PlanExecutionModeResult, error) {
	planAuthoringMutationMu.Lock()
	defer planAuthoringMutationMu.Unlock()
	if s == nil || s.Workspaces == nil {
		return PlanExecutionModeResult{}, ErrPlanUnavailable
	}
	if err := plandoc.ValidateName(req.Name); err != nil {
		return PlanExecutionModeResult{}, fmt.Errorf("%w: %v", ErrPlanInvalid, err)
	}
	if req.ExpectedContentID == "" {
		return PlanExecutionModeResult{}, fmt.Errorf("%w: expected_content_id is required", ErrPlanInvalid)
	}
	if err := (plandoc.ExecutionPolicy{Mode: req.Mode}).Validate(); err != nil || req.Mode == "" {
		return PlanExecutionModeResult{}, fmt.Errorf("%w: invalid execution mode", ErrPlanInvalid)
	}
	worktree := plandoc.WorktreeIDFromContext(ctx)
	if worktree == "" {
		worktree = plandoc.MainWorktreeID
	}
	target, err := s.resolveTarget(req.WorkspaceID, req.Name, worktree)
	if err != nil {
		return PlanExecutionModeResult{}, err
	}
	if err = s.revalidateTarget(target); err != nil {
		return PlanExecutionModeResult{}, err
	}
	if err = plandoc.ValidateScopedWorkspaceStateForUpdate(filepath.Join(target.basePath, target.scopeRel), target.worktreeID == plandoc.MainWorktreeID, req.Name); err != nil {
		return PlanExecutionModeResult{}, fmt.Errorf("%w: %v", ErrPlanInvalid, err)
	}
	root, err := openStableDirectory(target.basePath, false)
	if err != nil {
		return PlanExecutionModeResult{}, err
	}
	defer root.Close()
	document, found, err := snapshotRootPlan(root, target.targetRel)
	if err != nil {
		return PlanExecutionModeResult{}, err
	}
	if !found {
		return PlanExecutionModeResult{}, ErrPlanNotFound
	}
	if document.ContentID() != req.ExpectedContentID {
		return PlanExecutionModeResult{}, ErrPlanStale
	}
	if _, err := document.WithArtifactMetadata(req.Name, worktree); err != nil {
		return PlanExecutionModeResult{}, fmt.Errorf("%w: %v", ErrPlanConflict, err)
	}
	if document.SchemaVersion() != plandoc.V2SchemaVersion {
		return PlanExecutionModeResult{}, fmt.Errorf("%w: execution mode update requires an active V2 plan", ErrPlanInvalid)
	}
	tree, _ := document.V2Tree()
	previous := tree.Execution.EffectiveMode()
	if s.SchedulingLeaseActive != nil && s.SchedulingLeaseActive(req.WorkspaceID, worktree, req.Name) {
		return PlanExecutionModeResult{}, fmt.Errorf("%w: active execution binding forbids execution mode updates", ErrPlanConflict)
	}
	if previous == req.Mode {
		result := planAuthoringResult(target, req.Name, document, req.DryRun)
		return PlanExecutionModeResult{PlanAuthoringResult: result, Previous: previous, Updated: req.Mode}, nil
	}
	tree.Execution.Mode = req.Mode
	parsed, err := plandoc.ParseV2Frontmatter(document.Render(), req.Name, worktree)
	if err != nil {
		return PlanExecutionModeResult{}, err
	}
	result, err := s.writeLocked(ctx, PlanAuthoringRequest{
		WorkspaceID: req.WorkspaceID, Name: req.Name, Mode: PlanUpdate,
		SchemaVersion: plandoc.V2SchemaVersion, PlanTree: &tree,
		Details: parsed.Details, ExpectedContentID: req.ExpectedContentID, DryRun: req.DryRun,
	})
	if err != nil {
		return PlanExecutionModeResult{}, err
	}
	if !req.DryRun && s.Changes != nil && previous != req.Mode {
		s.Changes.Publish(instructioncontext.Change{
			Kind: "plan", Scope: "workspace", WorkspaceID: req.WorkspaceID,
			Name: req.Name, Operation: "execution_mode_update", WorktreeID: worktree,
			PreviousContentID: req.ExpectedContentID, NewContentID: result.ContentID,
		})
	}
	return PlanExecutionModeResult{PlanAuthoringResult: result, Previous: previous, Updated: req.Mode}, nil
}
