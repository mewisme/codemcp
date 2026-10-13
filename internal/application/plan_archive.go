package application

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"

	"go.mewis.me/codemcp/internal/instructioncontext"
	plandoc "go.mewis.me/codemcp/internal/plan"
)

type PlanArchiveRequest struct {
	WorkspaceID       string `json:"workspace_id"`
	Name              string `json:"name"`
	ExpectedContentID string `json:"expected_content_id"`
	DryRun            bool   `json:"dry_run,omitempty"`
}

type PlanArchiveResult struct {
	Path       string `json:"path"`
	Name       string `json:"name"`
	WorktreeID string `json:"worktree_id"`
	ContentID  string `json:"content_id"`
	Archived   bool   `json:"archived"`
	DryRun     bool   `json:"dry_run"`
}

// Archive removes an unfinished plan from active instruction discovery without
// presenting it as a completed implementation. The file contents are preserved.
func (s *PlanAuthoringService) Archive(ctx context.Context, request PlanArchiveRequest) (PlanArchiveResult, error) {
	if s == nil || s.Workspaces == nil {
		return PlanArchiveResult{}, ErrPlanUnavailable
	}
	if err := plandoc.ValidateName(request.Name); err != nil {
		return PlanArchiveResult{}, fmt.Errorf("%w: %v", ErrPlanInvalid, err)
	}
	if !strings.HasPrefix(request.ExpectedContentID, "sha256:") || len(request.ExpectedContentID) != len("sha256:")+64 {
		return PlanArchiveResult{}, fmt.Errorf("%w: expected_content_id is required", ErrPlanInvalid)
	}
	worktreeID := plandoc.WorktreeIDFromContext(ctx)
	if worktreeID == "" {
		worktreeID = plandoc.MainWorktreeID
	}
	target, err := s.resolveTarget(strings.TrimSpace(request.WorkspaceID), request.Name, worktreeID)
	if err != nil {
		return PlanArchiveResult{}, err
	}
	archiveDir, err := plandoc.ArchiveDirectory(worktreeID)
	if err != nil {
		return PlanArchiveResult{}, fmt.Errorf("%w: %v", ErrPlanInvalid, err)
	}
	archiveRel := filepath.Join(archiveDir, request.Name+".md")
	result := PlanArchiveResult{Path: filepath.Join(target.basePath, archiveRel), Name: request.Name, WorktreeID: worktreeID, ContentID: request.ExpectedContentID, Archived: true, DryRun: request.DryRun}
	planAuthoringMutationMu.Lock()
	defer planAuthoringMutationMu.Unlock()
	if err := s.revalidateTarget(target); err != nil {
		return PlanArchiveResult{}, err
	}
	if err := plandoc.ValidateScopedWorkspaceState(filepath.Join(target.basePath, target.scopeRel), worktreeID == plandoc.MainWorktreeID); err != nil {
		return PlanArchiveResult{}, fmt.Errorf("%w: invalid workspace plan state: %v", ErrPlanInvalid, err)
	}
	root, err := openStableDirectory(target.basePath, false)
	if err != nil {
		return PlanArchiveResult{}, err
	}
	defer root.Close()
	_, currentID, valid, exists, err := snapshotRootPlanForUpdate(root, target.targetRel)
	if err != nil {
		return PlanArchiveResult{}, err
	}
	if !exists {
		return PlanArchiveResult{}, fmt.Errorf("%w: active plan %q does not exist", ErrPlanNotFound, request.Name)
	}
	if !valid {
		return PlanArchiveResult{}, fmt.Errorf("%w: active plan %q is malformed", ErrPlanInvalid, request.Name)
	}
	if currentID != request.ExpectedContentID {
		return PlanArchiveResult{}, fmt.Errorf("%w: expected content %q, found %q", ErrPlanStale, request.ExpectedContentID, currentID)
	}
	if exists, err := stableSubdirectoryExists(root, archiveDir); err != nil {
		return PlanArchiveResult{}, err
	} else if exists {
		if _, err := root.Lstat(archiveRel); err == nil {
			return PlanArchiveResult{}, fmt.Errorf("%w: abandoned plan archive already exists", ErrPlanConflict)
		} else if !errors.Is(err, os.ErrNotExist) {
			return PlanArchiveResult{}, err
		}
	}
	if request.DryRun {
		return result, nil
	}
	if err := ensureStablePlanScope(root, archiveDir); err != nil {
		return PlanArchiveResult{}, err
	}
	if err := s.revalidateTarget(target); err != nil {
		return PlanArchiveResult{}, err
	}
	// Link first so that the source remains intact if activation fails.
	if err := root.Link(target.targetRel, archiveRel); err != nil {
		if errors.Is(err, os.ErrExist) {
			return PlanArchiveResult{}, fmt.Errorf("%w: abandoned plan archive already exists", ErrPlanConflict)
		}
		return PlanArchiveResult{}, err
	}
	_, linkedID, _, linkedExists, err := snapshotRootPlanForUpdate(root, archiveRel)
	if err != nil || !linkedExists || linkedID != request.ExpectedContentID {
		_ = root.Remove(archiveRel)
		return PlanArchiveResult{}, fmt.Errorf("%w: plan changed during archive activation: %v", ErrPlanStale, err)
	}
	if err := root.Remove(target.targetRel); err != nil {
		_ = root.Remove(archiveRel)
		return PlanArchiveResult{}, fmt.Errorf("archive plan: %w", err)
	}
	if s.Changes != nil {
		s.Changes.Publish(instructioncontext.Change{Kind: "plan", Scope: "workspace", WorkspaceID: target.workspaceID, Name: request.Name, Operation: "archive"})
	}
	return result, nil
}
