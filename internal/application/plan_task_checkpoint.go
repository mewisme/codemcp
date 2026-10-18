package application

import (
	"bytes"
	"context"
	"fmt"
	"path/filepath"
	"strings"

	plandoc "go.mewis.me/codemcp/internal/plan"
)

const maxTaskCheckpointBatch = 64

type PlanTaskChange struct {
	TaskID        string            `json:"task_id"`
	Status        plandoc.TaskState `json:"status"`
	BlockedReason string            `json:"blocked_reason,omitempty"`
	Evidence      string            `json:"evidence,omitempty"`
}

type PlanTaskCheckpointRequest struct {
	WorkspaceID       string           `json:"workspace_id"`
	Name              string           `json:"name"`
	PhaseID           string           `json:"phase_id"`
	ExpectedContentID string           `json:"expected_content_id"`
	Tasks             []PlanTaskChange `json:"tasks"`
	DryRun            bool             `json:"dry_run,omitempty"`
}

type PlanTaskCheckpointResult struct {
	PlanAuthoringResult
	NextPhaseID string `json:"next_phase_id,omitempty"`
	NextTaskID  string `json:"next_task_id,omitempty"`
	Changed     bool   `json:"changed"`
}

func (s *PlanAuthoringService) CheckpointTasks(ctx context.Context, req PlanTaskCheckpointRequest) (PlanTaskCheckpointResult, error) {
	planAuthoringMutationMu.Lock()
	defer planAuthoringMutationMu.Unlock()
	if s == nil || s.Workspaces == nil {
		return PlanTaskCheckpointResult{}, ErrPlanUnavailable
	}
	if err := plandoc.ValidateName(req.Name); err != nil {
		return PlanTaskCheckpointResult{}, fmt.Errorf("%w: invalid plan name: %v", ErrPlanInvalid, err)
	}
	if len(req.Tasks) == 0 || len(req.Tasks) > maxTaskCheckpointBatch {
		return PlanTaskCheckpointResult{}, fmt.Errorf("%w: task patch batch must have between 1 and %d entries", ErrPlanInvalid, maxTaskCheckpointBatch)
	}
	if !strings.HasPrefix(req.ExpectedContentID, "sha256:") || len(req.ExpectedContentID) != 71 {
		return PlanTaskCheckpointResult{}, fmt.Errorf("%w: expected_content_id is required", ErrPlanInvalid)
	}
	worktreeID := plandoc.WorktreeIDFromContext(ctx)
	if worktreeID == "" {
		worktreeID = plandoc.MainWorktreeID
	}
	target, err := s.resolveTarget(strings.TrimSpace(req.WorkspaceID), req.Name, worktreeID)
	if err != nil {
		return PlanTaskCheckpointResult{}, err
	}
	if err := s.revalidateTarget(target); err != nil {
		return PlanTaskCheckpointResult{}, err
	}
	if err := plandoc.ValidateScopedWorkspaceStateForUpdate(filepath.Join(target.basePath, target.scopeRel), worktreeID == plandoc.MainWorktreeID, req.Name); err != nil {
		return PlanTaskCheckpointResult{}, fmt.Errorf("%w: invalid workspace plan state: %v", ErrPlanInvalid, err)
	}
	root, err := openStableDirectory(target.basePath, false)
	if err != nil {
		return PlanTaskCheckpointResult{}, err
	}
	defer root.Close()
	if _, err := stableSubdirectoryExists(root, target.scopeRel); err != nil {
		return PlanTaskCheckpointResult{}, err
	}
	document, currentID, valid, exists, err := snapshotRootPlanForUpdate(root, target.targetRel)
	if err != nil {
		return PlanTaskCheckpointResult{}, err
	}
	if !exists {
		return PlanTaskCheckpointResult{}, fmt.Errorf("%w: active plan does not exist", ErrPlanNotFound)
	}
	if !valid || document.SchemaVersion() != plandoc.V2SchemaVersion {
		return PlanTaskCheckpointResult{}, fmt.Errorf("%w: task checkpoints require a valid V2 plan", ErrPlanConflict)
	}
	if _, err := document.WithArtifactMetadata(req.Name, worktreeID); err != nil {
		return PlanTaskCheckpointResult{}, fmt.Errorf("%w: V2 scope mismatch", ErrPlanConflict)
	}
	if currentID != req.ExpectedContentID {
		return PlanTaskCheckpointResult{}, fmt.Errorf("%w: plan revision changed", ErrPlanStale)
	}
	parsed, err := plandoc.ParseV2Frontmatter(document.Render(), req.Name, worktreeID)
	if err != nil {
		return PlanTaskCheckpointResult{}, fmt.Errorf("%w: invalid current V2 document: %v", ErrPlanInvalid, err)
	}
	nextPhaseID, _, found := parsed.Tree.NextIncompleteTask()
	if !found || req.PhaseID != nextPhaseID {
		return PlanTaskCheckpointResult{}, fmt.Errorf("%w: task updates must target the first incomplete phase", ErrPlanConflict)
	}
	var phase *plandoc.TreePhase
	for index := range parsed.Tree.Phases {
		if parsed.Tree.Phases[index].ID == req.PhaseID {
			phase = &parsed.Tree.Phases[index]
			break
		}
	}
	if phase == nil {
		return PlanTaskCheckpointResult{}, fmt.Errorf("%w: requested phase does not exist", ErrPlanInvalid)
	}
	matched := make(map[string]int, len(phase.Tasks))
	for index, task := range phase.Tasks {
		matched[task.ID] = index
	}
	seen := make(map[string]bool, len(req.Tasks))
	for _, change := range req.Tasks {
		index, ok := matched[change.TaskID]
		if !ok || seen[change.TaskID] {
			return PlanTaskCheckpointResult{}, fmt.Errorf("%w: unknown or duplicate task identity", ErrPlanInvalid)
		}
		seen[change.TaskID] = true
		task := &phase.Tasks[index]
		if task.Status == plandoc.TaskCompleted && (change.Status != task.Status || change.BlockedReason != task.BlockedReason || change.Evidence != task.Evidence) {
			return PlanTaskCheckpointResult{}, fmt.Errorf("%w: completed task is immutable", ErrPlanConflict)
		}
		if task.Status != plandoc.TaskPending && change.Status == plandoc.TaskPending {
			return PlanTaskCheckpointResult{}, fmt.Errorf("%w: task status cannot regress to pending", ErrPlanConflict)
		}
		task.Status = change.Status
		task.BlockedReason = change.BlockedReason
		task.Evidence = change.Evidence
	}
	next, err := plandoc.NewVersionedV2(parsed.Tree, parsed.Details)
	if err != nil {
		return PlanTaskCheckpointResult{}, fmt.Errorf("%w: invalid task patch: %v", ErrPlanInvalid, err)
	}
	if err := plandoc.ValidateVersionedUpdate(document, next); err != nil {
		return PlanTaskCheckpointResult{}, fmt.Errorf("%w: %v", ErrPlanConflict, err)
	}
	unchanged := bytes.Equal(document.Render(), next.Render())
	result := planAuthoringResult(target, req.Name, next, req.DryRun)
	nextPhaseID, nextTaskID, _ := parsed.Tree.NextIncompleteTask()
	out := PlanTaskCheckpointResult{PlanAuthoringResult: result, NextPhaseID: nextPhaseID, NextTaskID: nextTaskID, Changed: !unchanged}
	if unchanged || req.DryRun {
		return out, nil
	}
	_, err = s.writeLocked(ctx, PlanAuthoringRequest{
		WorkspaceID: req.WorkspaceID, Name: req.Name, Mode: PlanUpdate,
		SchemaVersion: plandoc.V2SchemaVersion, PlanTree: &parsed.Tree, Details: parsed.Details,
		ExpectedContentID: req.ExpectedContentID,
	})
	if err != nil {
		return PlanTaskCheckpointResult{}, err
	}
	return out, nil
}
