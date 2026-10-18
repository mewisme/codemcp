package application

import (
	"context"
	"fmt"
	"io/fs"
	"path/filepath"
	"strings"

	"go.mewis.me/codemcp/internal/instructioncontext"
	plandoc "go.mewis.me/codemcp/internal/plan"
)

type PlanMigrationRequest struct {
	WorkspaceID          string `json:"workspace_id"`
	Name                 string `json:"name"`
	ExpectedContentID    string `json:"expected_content_id"`
	PreviewContentID     string `json:"preview_content_id,omitempty"`
	DryRun               bool   `json:"dry_run,omitempty"`
	AcknowledgeMigration bool   `json:"acknowledge_migration,omitempty"`
}

type PlanMigrationResult struct {
	PlanAuthoringResult
	SourceContentID string                        `json:"source_content_id"`
	Report          plandoc.MigrationParityReport `json:"report"`
	Ready           bool                          `json:"ready"`
}

func (s *PlanAuthoringService) MigrateV1(ctx context.Context, request PlanMigrationRequest) (PlanMigrationResult, error) {
	planAuthoringMutationMu.Lock()
	defer planAuthoringMutationMu.Unlock()
	if s == nil || s.Workspaces == nil {
		return PlanMigrationResult{}, ErrPlanUnavailable
	}
	if err := plandoc.ValidateName(request.Name); err != nil {
		return PlanMigrationResult{}, fmt.Errorf("%w: %v", ErrPlanInvalid, err)
	}
	if len(request.ExpectedContentID) != 71 || !strings.HasPrefix(request.ExpectedContentID, "sha256:") {
		return PlanMigrationResult{}, fmt.Errorf("%w: expected_content_id is required", ErrPlanInvalid)
	}
	if !request.DryRun && (!request.AcknowledgeMigration || request.PreviewContentID == "") {
		return PlanMigrationResult{}, fmt.Errorf("%w: migration acknowledgement and preview_content_id are required", ErrPlanInvalid)
	}
	worktree := plandoc.WorktreeIDFromContext(ctx)
	if worktree == "" {
		worktree = plandoc.MainWorktreeID
	}
	target, err := s.resolveTarget(request.WorkspaceID, request.Name, worktree)
	if err != nil {
		return PlanMigrationResult{}, err
	}
	if err = s.revalidateTarget(target); err != nil {
		return PlanMigrationResult{}, err
	}
	if err = plandoc.ValidateScopedWorkspaceStateForUpdate(filepath.Join(target.basePath, target.scopeRel), worktree == plandoc.MainWorktreeID, request.Name); err != nil {
		return PlanMigrationResult{}, fmt.Errorf("%w: invalid scoped plan state: %v", ErrPlanInvalid, err)
	}
	root, err := openStableDirectory(target.basePath, false)
	if err != nil {
		return PlanMigrationResult{}, err
	}
	defer root.Close()
	current, currentID, valid, found, err := snapshotRootPlanForUpdate(root, target.targetRel)
	if err != nil {
		return PlanMigrationResult{}, err
	}
	if !found {
		return PlanMigrationResult{}, fmt.Errorf("%w: active V1 plan not found (completed and archived plans are immutable)", ErrPlanNotFound)
	}
	if !valid {
		return PlanMigrationResult{}, fmt.Errorf("%w: invalid source plan", ErrPlanInvalid)
	}
	if currentID != request.ExpectedContentID {
		return PlanMigrationResult{}, fmt.Errorf("%w: plan source content has changed", ErrPlanStale)
	}
	if current.SchemaVersion() != 1 {
		return PlanMigrationResult{}, fmt.Errorf("%w: only V1 plans may be migrated", ErrPlanConflict)
	}
	if _, err = current.WithArtifactMetadata(request.Name, worktree); err != nil {
		return PlanMigrationResult{}, fmt.Errorf("%w: %v", ErrPlanConflict, err)
	}
	if s.SchedulingLeaseActive != nil && s.SchedulingLeaseActive(request.WorkspaceID, worktree, "") {
		return PlanMigrationResult{}, fmt.Errorf("%w: active execution binding prevents migration", ErrPlanConflict)
	}
	legacy, err := plandoc.Parse(current.Render())
	if err != nil {
		return PlanMigrationResult{}, fmt.Errorf("%w: %v", ErrPlanInvalid, err)
	}
	tree, details, report, err := plandoc.ConvertLegacyPlan(legacy, request.Name, worktree)
	if err != nil {
		if request.DryRun {
			return PlanMigrationResult{SourceContentID: currentID, Report: report, PlanAuthoringResult: PlanAuthoringResult{Name: request.Name, Path: filepath.Join(target.basePath, target.targetRel), WorktreeID: worktree, ContentID: currentID, DryRun: true}}, nil
		}
		return PlanMigrationResult{SourceContentID: currentID, Report: report}, fmt.Errorf("%w: V1 migration requires manual review: %v", ErrPlanInvalid, err)
	}
	converted, err := plandoc.NewVersionedV2(tree, details)
	if err != nil {
		return PlanMigrationResult{}, fmt.Errorf("%w: invalid migrated V2 plan: %v", ErrPlanInvalid, err)
	}
	if err := validateAuthoredPlanDependencies(root, target, tree, true); err != nil {
		return PlanMigrationResult{}, err
	}
	if !request.DryRun && request.PreviewContentID != converted.ContentID() {
		return PlanMigrationResult{}, fmt.Errorf("%w: approved migration preview no longer matches target V2 content", ErrPlanStale)
	}
	if converted.Status() != current.Status() || converted.CompletedPhaseCount() != current.CompletedPhaseCount() || converted.PhaseCount() != current.PhaseCount() {
		return PlanMigrationResult{}, fmt.Errorf("%w: completed state parity differs from source", ErrPlanConflict)
	}
	previousNext, previousHasNext := current.NextPhase()
	convertedNext, convertedHasNext := converted.NextPhase()
	if previousHasNext != convertedHasNext || previousHasNext && (previousNext.ID != convertedNext.ID || previousNext.Title != convertedNext.Title) {
		return PlanMigrationResult{}, fmt.Errorf("%w: next phase parity differs from source", ErrPlanConflict)
	}
	result := PlanMigrationResult{
		PlanAuthoringResult: planAuthoringResult(target, request.Name, converted, request.DryRun),
		SourceContentID:     currentID,
		Report:              report,
		Ready:               true,
	}
	if request.DryRun {
		return result, nil
	}
	if err = ensureStablePlanScope(root, target.scopeRel); err != nil {
		return PlanMigrationResult{}, err
	}
	stageRel, err := stageRootFile(root, target.scopeRel, request.Name+".md", converted.Render(), fs.FileMode(0o600))
	if err != nil {
		return PlanMigrationResult{}, err
	}
	defer root.Remove(stageRel)
	if err = s.callActivationHook("before-activate"); err != nil {
		return PlanMigrationResult{}, err
	}
	if err = s.revalidateTarget(target); err != nil {
		return PlanMigrationResult{}, err
	}
	if s.SchedulingLeaseActive != nil && s.SchedulingLeaseActive(request.WorkspaceID, worktree, "") {
		return PlanMigrationResult{}, fmt.Errorf("%w: active execution binding prevents migration", ErrPlanConflict)
	}
	if err = s.activateUpdate(root, target, currentID, stageRel, converted.Status() == plandoc.StatusCompleted); err != nil {
		return PlanMigrationResult{}, err
	}
	if s.Changes != nil {
		s.Changes.Publish(instructioncontext.Change{Kind: "plan", Scope: "workspace", WorkspaceID: request.WorkspaceID, Name: request.Name, WorktreeID: worktree, Operation: "migration", PreviousContentID: currentID, NewContentID: converted.ContentID()})
	}
	return result, nil
}
