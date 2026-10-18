package application

import (
	"context"
	"fmt"
	"path/filepath"

	plandoc "go.mewis.me/codemcp/internal/plan"
)

func (p *AgentPlanAuthoringProvider) VerifyBoundPhaseCompletion(ctx context.Context, binding plandoc.ExecutionBinding) error {
	if p == nil || p.service == nil {
		return ErrPlanUnavailable
	}
	return p.service.VerifyBoundPhaseCompletion(ctx, binding)
}

func (s *PlanAuthoringService) VerifyBoundPhaseCompletion(ctx context.Context, binding plandoc.ExecutionBinding) error {
	if binding.SchemaVersion != plandoc.V2SchemaVersion {
		return nil
	}
	if s == nil || s.Workspaces == nil {
		return ErrPlanUnavailable
	}
	if !binding.Closed || binding.CompletedPhases < 1 {
		return fmt.Errorf("%w: bound phase has not been durably closed", ErrPlanConflict)
	}
	planAuthoringMutationMu.Lock()
	defer planAuthoringMutationMu.Unlock()

	target, err := s.resolveTarget(binding.WorkspaceID, binding.PlanName, binding.WorktreeID)
	if err != nil {
		return err
	}
	if err := s.revalidateTarget(target); err != nil {
		return err
	}
	if err := plandoc.ValidateScopedWorkspaceState(filepath.Join(target.basePath, target.scopeRel), binding.WorktreeID == plandoc.MainWorktreeID); err != nil {
		return fmt.Errorf("%w: invalid canonical workspace: %v", ErrPlanInvalid, err)
	}
	root, err := openStableDirectory(target.basePath, false)
	if err != nil {
		return err
	}
	defer root.Close()
	relative := target.targetRel
	document, found, err := snapshotRootPlan(root, relative)
	if err == nil && !found {
		relative = target.doneRel
		document, found, err = snapshotRootPlan(root, relative)
	}
	if err != nil {
		return err
	}
	if !found || document.SchemaVersion() != plandoc.V2SchemaVersion {
		return fmt.Errorf("%w: canonical bound V2 plan not found", ErrPlanStale)
	}
	if _, err := document.WithArtifactMetadata(binding.PlanName, binding.WorktreeID); err != nil {
		return fmt.Errorf("%w: current canonical plan belongs to another scope", ErrPlanConflict)
	}
	if document.ContentID() != binding.BaselineContentID || document.CompletedPhaseCount() != binding.CompletedPhases {
		return fmt.Errorf("%w: canonical plan changed after phase closure", ErrPlanStale)
	}
	parsed, err := plandoc.ParseV2Frontmatter(document.Render(), binding.PlanName, binding.WorktreeID)
	if err != nil {
		return err
	}
	index := binding.CompletedPhases - 1
	if index >= len(parsed.Tree.Phases) {
		return fmt.Errorf("%w: closed phase missing from canonical tree", ErrPlanStale)
	}
	phase := parsed.Tree.Phases[index]
	if phase.ID != binding.Phase.ID || phase.Title != binding.Phase.Title || phase.DerivedV2Status() != plandoc.V2PhaseCompleted {
		return fmt.Errorf("%w: bound phase closure cannot be verified from canonical tasks and acceptance", ErrPlanConflict)
	}
	return nil
}
