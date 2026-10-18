package application

import (
	"context"
	"fmt"
	"path/filepath"
	"strings"

	plandoc "go.mewis.me/codemcp/internal/plan"
)

func (p *AgentPlanAuthoringProvider) VerifyInterruptionCheckpoint(ctx context.Context, binding plandoc.ExecutionBinding) (plandoc.InterruptionCheckpoint, error) {
	if p == nil || p.service == nil {
		return plandoc.InterruptionCheckpoint{}, ErrPlanUnavailable
	}
	return p.service.VerifyInterruptionCheckpoint(ctx, binding)
}

func (s *PlanAuthoringService) VerifyInterruptionCheckpoint(ctx context.Context, binding plandoc.ExecutionBinding) (plandoc.InterruptionCheckpoint, error) {
	if s == nil || s.Workspaces == nil || binding.SchemaVersion != plandoc.V2SchemaVersion || binding.Closed {
		return plandoc.InterruptionCheckpoint{}, fmt.Errorf("%w: active V2 phase required", ErrPlanConflict)
	}
	planAuthoringMutationMu.Lock()
	defer planAuthoringMutationMu.Unlock()
	target, err := s.resolveTarget(binding.WorkspaceID, binding.PlanName, binding.WorktreeID)
	if err != nil {
		return plandoc.InterruptionCheckpoint{}, err
	}
	if err := s.revalidateTarget(target); err != nil {
		return plandoc.InterruptionCheckpoint{}, err
	}
	if err := plandoc.ValidateScopedWorkspaceState(filepath.Join(target.basePath, target.scopeRel), binding.WorktreeID == plandoc.MainWorktreeID); err != nil {
		return plandoc.InterruptionCheckpoint{}, err
	}
	root, err := openStableDirectory(target.basePath, false)
	if err != nil {
		return plandoc.InterruptionCheckpoint{}, err
	}
	defer root.Close()
	document, found, err := snapshotRootPlan(root, target.targetRel)
	if err != nil {
		return plandoc.InterruptionCheckpoint{}, err
	}
	if !found || document.SchemaVersion() != plandoc.V2SchemaVersion || document.ContentID() != binding.BaselineContentID ||
		document.CompletedPhaseCount() != binding.CompletedPhases {
		return plandoc.InterruptionCheckpoint{}, fmt.Errorf("%w: canonical interruption checkpoint is stale", ErrPlanStale)
	}
	if _, err := document.WithArtifactMetadata(binding.PlanName, binding.WorktreeID); err != nil {
		return plandoc.InterruptionCheckpoint{}, err
	}
	parsed, err := plandoc.ParseV2Frontmatter(document.Render(), binding.PlanName, binding.WorktreeID)
	if err != nil {
		return plandoc.InterruptionCheckpoint{}, err
	}
	if binding.CompletedPhases >= len(parsed.Tree.Phases) {
		return plandoc.InterruptionCheckpoint{}, ErrPlanConflict
	}
	phase := parsed.Tree.Phases[binding.CompletedPhases]
	if phase.ID != binding.Phase.ID || phase.Title != binding.Phase.Title || phase.DerivedV2Status() == plandoc.V2PhaseCompleted {
		return plandoc.InterruptionCheckpoint{}, fmt.Errorf("%w: interrupt cannot fabricate a completed phase", ErrPlanConflict)
	}
	result := plandoc.InterruptionCheckpoint{ContentID: document.ContentID(), PhaseID: phase.ID}
	seenIncomplete := false
	for _, task := range phase.Tasks {
		if task.Status == plandoc.TaskCompleted {
			if seenIncomplete || strings.TrimSpace(task.Evidence) == "" {
				return plandoc.InterruptionCheckpoint{}, fmt.Errorf("%w: completed task order or checkpoint evidence is invalid", ErrPlanConflict)
			}
			result.CompletedTasks++
		} else {
			seenIncomplete = true
			if result.NextTaskID == "" {
				result.NextTaskID = task.ID
			}
		}
	}
	if result.NextTaskID == "" {
		return plandoc.InterruptionCheckpoint{}, fmt.Errorf("%w: unfinished task is required for cooperative interruption", ErrPlanConflict)
	}
	if result.CompletedTasks == 0 {
		return plandoc.InterruptionCheckpoint{}, fmt.Errorf("%w: checkpoint at least one verified task before interruption", ErrPlanConflict)
	}
	return result, nil
}
