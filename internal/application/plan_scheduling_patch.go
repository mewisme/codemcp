package application

import (
	"context"
	"fmt"
	"path/filepath"

	"go.mewis.me/codemcp/internal/instructioncontext"
	plandoc "go.mewis.me/codemcp/internal/plan"
	"go.mewis.me/codemcp/internal/projectcontext"
)

type PlanSchedulingPatch struct {
	Priority       *plandoc.PlanPriority     `json:"priority,omitempty"`
	PriorityReason *string                   `json:"priority_reason,omitempty"`
	Availability   *plandoc.PlanAvailability `json:"availability,omitempty"`
	HoldReason     *string                   `json:"hold_reason,omitempty"`
	DependsOn      *[]string                 `json:"depends_on,omitempty"`
	Preemption     *plandoc.PlanPreemption   `json:"preemption,omitempty"`
}

func (patch PlanSchedulingPatch) Apply(current plandoc.PlanScheduling) (plandoc.PlanScheduling, bool) {
	changed := false
	if patch.Priority != nil {
		current.Priority = *patch.Priority
		changed = true
	}
	if patch.PriorityReason != nil {
		current.PriorityReason = *patch.PriorityReason
		changed = true
	}
	if patch.Availability != nil {
		current.Availability = *patch.Availability
		changed = true
	}
	if patch.HoldReason != nil {
		current.HoldReason = *patch.HoldReason
		changed = true
	}
	if patch.DependsOn != nil {
		current.DependsOn = append([]string(nil), (*patch.DependsOn)...)
		changed = true
	}
	if patch.Preemption != nil {
		current.Preemption = *patch.Preemption
		changed = true
	}
	return current, changed
}

type PlanSchedulingRequest struct {
	WorkspaceID       string              `json:"workspace_id"`
	Name              string              `json:"name"`
	ExpectedContentID string              `json:"expected_content_id"`
	DryRun            bool                `json:"dry_run,omitempty"`
	Patch             PlanSchedulingPatch `json:"patch"`
}

type PlanSchedulingResult struct {
	PlanAuthoringResult
	Previous  plandoc.PlanScheduling `json:"previous"`
	Updated   plandoc.PlanScheduling `json:"updated"`
	QueueSafe bool                   `json:"queue_safe"`
}

func (s *PlanAuthoringService) PatchScheduling(ctx context.Context, request PlanSchedulingRequest) (PlanSchedulingResult, error) {
	planAuthoringMutationMu.Lock()
	defer planAuthoringMutationMu.Unlock()
	return s.patchSchedulingLocked(ctx, request)
}

func (s *PlanAuthoringService) patchSchedulingLocked(ctx context.Context, req PlanSchedulingRequest) (PlanSchedulingResult, error) {
	if s == nil || s.Workspaces == nil {
		return PlanSchedulingResult{}, ErrPlanUnavailable
	}
	if err := plandoc.ValidateName(req.Name); err != nil {
		return PlanSchedulingResult{}, fmt.Errorf("%w: %v", ErrPlanInvalid, err)
	}
	if req.ExpectedContentID == "" {
		return PlanSchedulingResult{}, fmt.Errorf("%w: expected_content_id required", ErrPlanInvalid)
	}
	worktree := plandoc.WorktreeIDFromContext(ctx)
	if worktree == "" {
		worktree = plandoc.MainWorktreeID
	}
	target, err := s.resolveTarget(req.WorkspaceID, req.Name, worktree)
	if err != nil {
		return PlanSchedulingResult{}, err
	}
	if err = s.revalidateTarget(target); err != nil {
		return PlanSchedulingResult{}, err
	}
	if err = plandoc.ValidateScopedWorkspaceStateForUpdate(filepath.Join(target.basePath, target.scopeRel), target.worktreeID == plandoc.MainWorktreeID, req.Name); err != nil {
		return PlanSchedulingResult{}, fmt.Errorf("%w: %v", ErrPlanInvalid, err)
	}
	root, err := openStableDirectory(target.basePath, false)
	if err != nil {
		return PlanSchedulingResult{}, err
	}
	defer root.Close()
	document, found, err := snapshotRootPlan(root, target.targetRel)
	if err != nil {
		return PlanSchedulingResult{}, err
	}
	if !found {
		return PlanSchedulingResult{}, ErrPlanNotFound
	}
	if document.ContentID() != req.ExpectedContentID {
		return PlanSchedulingResult{}, ErrPlanStale
	}
	if _, err = document.WithArtifactMetadata(req.Name, worktree); err != nil {
		return PlanSchedulingResult{}, fmt.Errorf("%w: %v", ErrPlanConflict, err)
	}
	if document.SchemaVersion() != plandoc.V2SchemaVersion {
		return PlanSchedulingResult{}, fmt.Errorf("%w: scheduling patch requires an active V2 plan", ErrPlanInvalid)
	}
	tree, _ := document.V2Tree()
	previous := tree.Scheduling.Effective()
	updated, changed := req.Patch.Apply(tree.Scheduling)
	if !changed {
		return PlanSchedulingResult{}, fmt.Errorf("%w: at least one scheduling field required", ErrPlanInvalid)
	}
	if err = updated.Validate(req.Name); err != nil {
		return PlanSchedulingResult{}, fmt.Errorf("%w: %v", ErrPlanInvalid, err)
	}
	if updated.Fingerprint() == tree.Scheduling.Fingerprint() {
		result := planAuthoringResult(target, req.Name, document, req.DryRun)
		return PlanSchedulingResult{PlanAuthoringResult: result, Previous: previous, Updated: previous, QueueSafe: true}, nil
	}
	if s.SchedulingLeaseActive != nil && s.SchedulingLeaseActive(req.WorkspaceID, worktree, req.Name) &&
		updated.Fingerprint() != tree.Scheduling.Fingerprint() {
		return PlanSchedulingResult{}, fmt.Errorf("%w: active execution binding forbids scheduling updates", ErrPlanConflict)
	}
	tree.Scheduling = updated
	if err = plandoc.ValidateSchedulingUpdate(documentTree(document), tree); err != nil {
		return PlanSchedulingResult{}, fmt.Errorf("%w: %v", ErrPlanInvalid, err)
	}
	if err = validateAuthoredPlanDependencies(root, target, tree, true); err != nil {
		return PlanSchedulingResult{}, err
	}
	preview, err := projectcontext.PreviewPlanQueueWithScheduling(target.workspaceRoot, worktree, req.Name, updated, nil)
	if err != nil {
		return PlanSchedulingResult{}, err
	}
	if !preview.ScanComplete || preview.DiagnosticCount > 0 {
		return PlanSchedulingResult{}, fmt.Errorf("%w: scheduling graph is incomplete or invalid: %s", ErrPlanConflict, preview.RecommendationReason)
	}
	parsed, err := plandoc.ParseV2Frontmatter(document.Render(), req.Name, worktree)
	if err != nil {
		return PlanSchedulingResult{}, err
	}
	result, err := s.writeLocked(ctx, PlanAuthoringRequest{
		WorkspaceID: req.WorkspaceID, Name: req.Name, Mode: PlanUpdate,
		SchemaVersion: plandoc.V2SchemaVersion, PlanTree: &tree,
		Details: parsed.Details, ExpectedContentID: req.ExpectedContentID, DryRun: req.DryRun,
	})
	if err != nil {
		return PlanSchedulingResult{}, err
	}
	if !req.DryRun && s.Changes != nil {
		s.Changes.Publish(instructioncontext.Change{Kind: "plan", Scope: "workspace", WorkspaceID: req.WorkspaceID,
			Name: req.Name, Operation: "scheduling_update", WorktreeID: worktree,
			PreviousContentID: req.ExpectedContentID, NewContentID: result.ContentID,
			Rationale: updated.PriorityReason})
	}
	return PlanSchedulingResult{PlanAuthoringResult: result, Previous: previous, Updated: updated.Effective(), QueueSafe: true}, nil
}

func documentTree(document plandoc.VersionedDocument) plandoc.PlanTree {
	tree, _ := document.V2Tree()
	return tree
}
