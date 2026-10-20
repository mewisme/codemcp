package application

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"sync"

	"go.mewis.me/codemcp/internal/instructioncontext"
	plandoc "go.mewis.me/codemcp/internal/plan"
	"go.mewis.me/codemcp/internal/workspace"
	workspacestate "go.mewis.me/codemcp/internal/workspace/state"
)

var (
	ErrPlanInvalid     = errors.New("invalid plan authoring request")
	ErrPlanNotFound    = errors.New("plan artifact or workspace not found")
	ErrPlanConflict    = errors.New("plan authoring conflict")
	ErrPlanStale       = errors.New("plan authoring target is stale")
	ErrPlanUnavailable = errors.New("plan authoring is unavailable")

	planAuthoringMutationMu sync.Mutex
)

type PlanAuthoringMode string

const (
	PlanCreate PlanAuthoringMode = "create"
	PlanUpdate PlanAuthoringMode = "update"
)

type PlanAuthoringRequest struct {
	WorkspaceID         string            `json:"workspace_id"`
	Mode                PlanAuthoringMode `json:"mode"`
	Name                string            `json:"name"`
	PlanContent         string            `json:"plan_content"`
	ImplementationOrder string            `json:"implementation_order"`
	ExpectedContentID   string            `json:"expected_content_id,omitempty"`
	DryRun              bool              `json:"dry_run,omitempty"`
	SchemaVersion       int               `json:"schema_version,omitempty"`
	PlanTree            *plandoc.PlanTree `json:"plan_tree,omitempty"`
	Details             string            `json:"details,omitempty"`
}

type PlanPhaseSummary struct {
	ID    string `json:"id"`
	Title string `json:"title"`
}

type PlanAuthoringResult struct {
	Path                string                  `json:"path"`
	WorktreeID          string                  `json:"worktree_id"`
	Archived            bool                    `json:"archived"`
	Name                string                  `json:"name"`
	ContentID           string                  `json:"content_id"`
	Status              plandoc.Status          `json:"status"`
	PhaseCount          int                     `json:"phase_count"`
	CompletedPhaseCount int                     `json:"completed_phase_count"`
	NextPhase           *PlanPhaseSummary       `json:"next_phase,omitempty"`
	NextAction          *plandoc.V2NextAction   `json:"next_action,omitempty"`
	Scheduling          *plandoc.PlanScheduling `json:"scheduling,omitempty"`
	DryRun              bool                    `json:"dry_run"`
}

type PlanAuthoringService struct {
	Workspaces            *workspace.Manager
	Changes               *instructioncontext.ChangeStream
	SchedulingLeaseActive func(workspaceID, worktreeID, name string) bool

	activationHook func(point string) error
}

type planAuthoringTarget struct {
	workspaceID   string
	workspaceRoot string
	basePath      string
	worktreeID    string
	scopeRel      string
	targetRel     string
	doneRel       string
	abandonRel    string
}

func NewPlanAuthoringService(workspaces *workspace.Manager, streams ...*instructioncontext.ChangeStream) *PlanAuthoringService {
	var changes *instructioncontext.ChangeStream
	if len(streams) > 0 {
		changes = streams[0]
	}
	return &PlanAuthoringService{Workspaces: workspaces, Changes: changes}
}

func (s *PlanAuthoringService) Write(ctx context.Context, request PlanAuthoringRequest) (PlanAuthoringResult, error) {
	planAuthoringMutationMu.Lock()
	defer planAuthoringMutationMu.Unlock()
	return s.writeLocked(ctx, request)
}

func (s *PlanAuthoringService) writeLocked(ctx context.Context, request PlanAuthoringRequest) (PlanAuthoringResult, error) {
	if s == nil || s.Workspaces == nil {
		return PlanAuthoringResult{}, ErrPlanUnavailable
	}
	if request.Mode != PlanCreate && request.Mode != PlanUpdate {
		return PlanAuthoringResult{}, fmt.Errorf("%w: unsupported mode %q", ErrPlanInvalid, request.Mode)
	}
	if err := plandoc.ValidateName(request.Name); err != nil {
		return PlanAuthoringResult{}, fmt.Errorf("%w: %v", ErrPlanInvalid, err)
	}
	if request.Mode == PlanCreate && strings.TrimSpace(request.ExpectedContentID) != "" {
		return PlanAuthoringResult{}, fmt.Errorf("%w: expected_content_id is only valid for update", ErrPlanInvalid)
	}
	if request.Mode == PlanUpdate && strings.TrimSpace(request.ExpectedContentID) == "" {
		return PlanAuthoringResult{}, fmt.Errorf("%w: expected_content_id is required for update", ErrPlanInvalid)
	}
	worktreeID := plandoc.WorktreeIDFromContext(ctx)
	if worktreeID == "" {
		worktreeID = plandoc.MainWorktreeID
	}
	document, err := buildPlanAuthoringDocument(request, worktreeID)
	if err != nil {
		return PlanAuthoringResult{}, fmt.Errorf("%w: %v", ErrPlanInvalid, err)
	}
	target, err := s.resolveTarget(strings.TrimSpace(request.WorkspaceID), request.Name, worktreeID)
	if err != nil {
		return PlanAuthoringResult{}, err
	}

	if err := s.revalidateTarget(target); err != nil {
		return PlanAuthoringResult{}, err
	}
	validateState := plandoc.ValidateScopedWorkspaceState
	if request.Mode == PlanUpdate {
		validateState = func(root string, mainWorktree bool) error {
			return plandoc.ValidateScopedWorkspaceStateForUpdate(root, mainWorktree, request.Name)
		}
	}
	if err := validateState(filepath.Join(target.basePath, target.scopeRel), target.worktreeID == plandoc.MainWorktreeID); err != nil {
		return PlanAuthoringResult{}, fmt.Errorf("%w: invalid workspace plan state: %v", ErrPlanInvalid, err)
	}
	root, err := openStableDirectory(target.basePath, false)
	if err != nil {
		return PlanAuthoringResult{}, err
	}
	defer root.Close()

	scopeExists, err := stableSubdirectoryExists(root, target.scopeRel)
	if err != nil {
		return PlanAuthoringResult{}, err
	}
	currentID := ""
	var currentDocument plandoc.VersionedDocument
	currentValid := false
	exists := false
	archivedExists := false
	archivedID := ""
	abandonedExists := false
	if scopeExists {
		currentDocument, currentID, currentValid, exists, err = snapshotRootPlanForUpdate(root, target.targetRel)
		if err != nil {
			return PlanAuthoringResult{}, err
		}
		if doneExists, doneErr := stableSubdirectoryExists(root, filepath.Dir(target.doneRel)); doneErr != nil {
			return PlanAuthoringResult{}, doneErr
		} else if doneExists {
			archivedDocument, found, archiveErr := snapshotRootPlan(root, target.doneRel)
			archivedExists, err = found, archiveErr
			if err != nil {
				return PlanAuthoringResult{}, err
			}
			if archivedExists {
				archivedID = archivedDocument.ContentID()
			}
		}
		if abandonedDirExists, dirErr := stableSubdirectoryExists(root, filepath.Dir(target.abandonRel)); dirErr != nil {
			return PlanAuthoringResult{}, dirErr
		} else if abandonedDirExists {
			if _, err := root.Lstat(target.abandonRel); err == nil {
				abandonedExists = true
			} else if !errors.Is(err, os.ErrNotExist) {
				return PlanAuthoringResult{}, err
			}
		}
	}
	if abandonedExists {
		return PlanAuthoringResult{}, fmt.Errorf("%w: abandoned plan is archived and immutable", ErrPlanConflict)
	}
	if err := validatePlanMode(request.Mode, exists, archivedExists, strings.TrimSpace(request.ExpectedContentID), archivedID); err != nil {
		return PlanAuthoringResult{}, fmt.Errorf("%s %q: %w", request.Mode, request.Name, err)
	}
	if request.Mode == PlanUpdate && document.SchemaVersion() == plandoc.V2SchemaVersion && !currentValid {
		return PlanAuthoringResult{}, fmt.Errorf("%w: V2 update requires an existing valid versioned plan", ErrPlanConflict)
	}
	if request.Mode == PlanUpdate && currentID != strings.TrimSpace(request.ExpectedContentID) {
		return PlanAuthoringResult{}, fmt.Errorf("%w: expected content %q, found %q", ErrPlanStale, strings.TrimSpace(request.ExpectedContentID), currentID)
	}
	if request.Mode == PlanUpdate && currentValid && currentDocument.SchemaVersion() != document.SchemaVersion() {
		return PlanAuthoringResult{}, fmt.Errorf("%w: plan schema version cannot change during update", ErrPlanConflict)
	}
	if request.Mode == PlanUpdate && currentValid {
		document, err = plandoc.PreserveLegacyPhaseContext(currentDocument, document)
		if err != nil {
			return PlanAuthoringResult{}, fmt.Errorf("%w: cannot preserve existing phase context: %v", ErrPlanInvalid, err)
		}
	}
	rendered := document.Render()
	result := planAuthoringResult(target, request.Name, document, request.DryRun)
	if request.Mode == PlanUpdate && currentValid && document.SchemaVersion() == plandoc.V2SchemaVersion &&
		s.SchedulingLeaseActive != nil && s.SchedulingLeaseActive(target.workspaceID, target.worktreeID, request.Name) {
		if currentDocument.Scheduling().Fingerprint() != document.Scheduling().Fingerprint() {
			return PlanAuthoringResult{}, fmt.Errorf("%w: authored scheduling cannot change during an active plan execution lease", ErrPlanConflict)
		}
		if currentDocument.ExecutionMode() != document.ExecutionMode() {
			return PlanAuthoringResult{}, fmt.Errorf("%w: execution mode cannot change during an active plan execution lease", ErrPlanConflict)
		}
	}
	if request.Mode == PlanUpdate && currentValid {
		if err := plandoc.ValidateVersionedUpdate(currentDocument, document); err != nil {
			return PlanAuthoringResult{}, fmt.Errorf("%w: %v", ErrPlanInvalid, err)
		}
	}
	if tree, ok := document.V2Tree(); ok {
		if err := validateAuthoredPlanGraph(root, target, tree, request.Mode, scopeExists); err != nil {
			return PlanAuthoringResult{}, err
		}
	}
	if request.DryRun {
		return result, nil
	}

	if err := ensureStablePlanScope(root, target.scopeRel); err != nil {
		return PlanAuthoringResult{}, err
	}
	stageRel, err := stageRootFile(root, target.scopeRel, request.Name+".md", rendered, fs.FileMode(0o600))
	if err != nil {
		return PlanAuthoringResult{}, err
	}
	defer root.Remove(stageRel)
	if err := s.callActivationHook("before-activate"); err != nil {
		return PlanAuthoringResult{}, err
	}
	if err := s.revalidateTarget(target); err != nil {
		return PlanAuthoringResult{}, err
	}
	if err := ensureStablePlanScope(root, target.scopeRel); err != nil {
		return PlanAuthoringResult{}, err
	}

	if request.Mode == PlanCreate {
		activationRel := target.targetRel
		if document.Status() == plandoc.StatusCompleted {
			if err := ensureStablePlanScope(root, filepath.Dir(target.doneRel)); err != nil {
				return PlanAuthoringResult{}, err
			}
			activationRel = target.doneRel
		}
		if _, err := root.Lstat(activationRel); err == nil {
			return PlanAuthoringResult{}, fmt.Errorf("%w: create %q target already exists", ErrPlanConflict, request.Name)
		} else if !errors.Is(err, os.ErrNotExist) {
			return PlanAuthoringResult{}, err
		}
		if err := root.Link(stageRel, activationRel); err != nil {
			if errors.Is(err, fs.ErrExist) {
				return PlanAuthoringResult{}, fmt.Errorf("%w: create %q target already exists", ErrPlanConflict, request.Name)
			}
			return PlanAuthoringResult{}, fmt.Errorf("create plan %q: %w", request.Name, err)
		}
		if err := root.Remove(stageRel); err != nil {
			return PlanAuthoringResult{}, fmt.Errorf("remove staged plan %q: %w", request.Name, err)
		}
	} else if err := s.activateUpdate(root, target, strings.TrimSpace(request.ExpectedContentID), stageRel, document.Status() == plandoc.StatusCompleted); err != nil {
		return PlanAuthoringResult{}, err
	}

	if s.Changes != nil {
		s.Changes.Publish(instructioncontext.Change{
			Kind: "plan", Scope: "workspace", WorkspaceID: target.workspaceID,
			Name: request.Name, Operation: string(request.Mode),
		})
	}
	return result, nil
}

func buildPlanAuthoringDocument(request PlanAuthoringRequest, worktreeID string) (plandoc.VersionedDocument, error) {
	switch request.SchemaVersion {
	case 0, 1:
		if request.PlanTree != nil || request.Details != "" {
			return plandoc.VersionedDocument{}, errors.New("V1 request cannot include V2 plan_tree or details")
		}
		legacy, err := plandoc.ParseParts(request.PlanContent, request.ImplementationOrder)
		if err != nil {
			return plandoc.VersionedDocument{}, err
		}
		legacy, err = legacy.WithArtifactMetadata(request.Name, worktreeID)
		if err != nil {
			return plandoc.VersionedDocument{}, err
		}
		return plandoc.ParseVersioned(legacy.Render())
	case plandoc.V2SchemaVersion:
		if request.PlanTree == nil || request.PlanContent != "" || request.ImplementationOrder != "" {
			return plandoc.VersionedDocument{}, errors.New("V2 requires plan_tree and details without legacy plan_content or implementation_order")
		}
		tree := *request.PlanTree
		if tree.Name != "" && tree.Name != request.Name {
			return plandoc.VersionedDocument{}, errors.New("V2 plan_tree.name must match requested plan")
		}
		if tree.Worktree != "" && tree.Worktree != worktreeID {
			return plandoc.VersionedDocument{}, errors.New("V2 plan_tree.worktree differs from trusted worktree")
		}
		tree.Name = request.Name
		tree.Worktree = worktreeID
		return plandoc.NewVersionedV2(tree, request.Details)
	default:
		return plandoc.VersionedDocument{}, errors.New("unsupported plan schema version")
	}
}

func (s *PlanAuthoringService) resolveTarget(workspaceID, name, worktreeID string) (planAuthoringTarget, error) {
	if workspaceID == "" {
		return planAuthoringTarget{}, fmt.Errorf("%w: workspace id is required", ErrPlanInvalid)
	}
	item, err := s.Workspaces.Get(workspaceID)
	if err != nil {
		if errors.Is(err, workspace.ErrNotFound) {
			return planAuthoringTarget{}, fmt.Errorf("%w: %v", ErrPlanNotFound, err)
		}
		return planAuthoringTarget{}, err
	}
	store, err := s.Workspaces.LocalState(item.ID)
	if err != nil {
		return planAuthoringTarget{}, err
	}
	identity, err := store.LoadIdentity()
	if err != nil {
		return planAuthoringTarget{}, fmt.Errorf("verify workspace local state: %w", err)
	}
	if identity.ID != item.ID {
		return planAuthoringTarget{}, fmt.Errorf("%w: workspace local state identity mismatch", ErrPlanStale)
	}
	scopeRel, err := plandoc.ScopeDirectory(worktreeID)
	if err != nil {
		return planAuthoringTarget{}, fmt.Errorf("%w: %v", ErrPlanInvalid, err)
	}
	doneDir, err := plandoc.DoneDirectory(worktreeID)
	if err != nil {
		return planAuthoringTarget{}, fmt.Errorf("%w: %v", ErrPlanInvalid, err)
	}
	abandonDir, err := plandoc.ArchiveDirectory(worktreeID)
	if err != nil {
		return planAuthoringTarget{}, fmt.Errorf("%w: %v", ErrPlanInvalid, err)
	}
	return planAuthoringTarget{
		workspaceID: item.ID, workspaceRoot: item.Path, basePath: store.Root(),
		worktreeID: worktreeID, scopeRel: scopeRel, targetRel: filepath.Join(scopeRel, name+".md"), doneRel: filepath.Join(doneDir, name+".md"), abandonRel: filepath.Join(abandonDir, name+".md"),
	}, nil
}

func (s *PlanAuthoringService) revalidateTarget(target planAuthoringTarget) error {
	item, err := s.Workspaces.Get(target.workspaceID)
	if err != nil {
		if errors.Is(err, workspace.ErrNotFound) {
			return fmt.Errorf("%w: workspace disappeared during plan authoring", ErrPlanStale)
		}
		return err
	}
	if filepath.Clean(item.Path) != filepath.Clean(target.workspaceRoot) {
		return fmt.Errorf("%w: workspace root changed during plan authoring", ErrPlanStale)
	}
	store := workspacestate.New(item.Path)
	identity, err := store.LoadIdentity()
	if err != nil {
		return fmt.Errorf("%w: revalidate workspace local state: %v", ErrPlanStale, err)
	}
	if identity.ID != target.workspaceID || filepath.Clean(store.Root()) != filepath.Clean(target.basePath) {
		return fmt.Errorf("%w: workspace local state changed during plan authoring", ErrPlanStale)
	}
	return nil
}

func (s *PlanAuthoringService) activateUpdate(root *os.Root, target planAuthoringTarget, expectedID, stageRel string, archive bool) error {
	backupRel, err := uniqueArtifactPath(target.scopeRel, filepath.Base(target.targetRel), "backup")
	if err != nil {
		return err
	}
	if err := root.Rename(target.targetRel, backupRel); err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return fmt.Errorf("%w: plan artifact changed before update activation", ErrPlanStale)
		}
		return fmt.Errorf("capture current plan artifact: %w", err)
	}
	restore := func(cause error) error {
		if restoreErr := root.Rename(backupRel, target.targetRel); restoreErr != nil {
			return errors.Join(cause, fmt.Errorf("restore previous plan artifact: %w", restoreErr))
		}
		return cause
	}
	_, capturedID, _, exists, err := snapshotRootPlanForUpdate(root, backupRel)
	if err != nil {
		return restore(err)
	}
	if !exists || capturedID != expectedID {
		return restore(fmt.Errorf("%w: plan artifact changed before update activation", ErrPlanStale))
	}
	if err := s.callActivationHook("after-backup"); err != nil {
		return restore(err)
	}
	if err := s.revalidateTarget(target); err != nil {
		return restore(err)
	}
	if archive {
		if err := ensureStablePlanScope(root, filepath.Dir(target.doneRel)); err != nil {
			return restore(err)
		}
	}
	activationRel := target.targetRel
	if archive {
		activationRel = target.doneRel
		if _, err := root.Lstat(activationRel); err == nil {
			return restore(fmt.Errorf("%w: completed plan archive already exists", ErrPlanConflict))
		} else if !errors.Is(err, os.ErrNotExist) {
			return restore(err)
		}
		if err := root.Link(stageRel, activationRel); err != nil {
			if errors.Is(err, fs.ErrExist) {
				return restore(fmt.Errorf("%w: completed plan archive already exists", ErrPlanConflict))
			}
			return restore(fmt.Errorf("activate completed plan archive: %w", err))
		}
		if err := root.Remove(backupRel); err != nil {
			removeErr := root.Remove(activationRel)
			restoreErr := root.Rename(backupRel, target.targetRel)
			return errors.Join(
				fmt.Errorf("remove previous plan artifact backup: %w", err),
				wrapOptionalError("remove completed plan archive during rollback", removeErr),
				wrapOptionalError("restore previous plan artifact", restoreErr),
			)
		}
		return nil
	}
	if err := root.Rename(stageRel, activationRel); err != nil {
		return restore(fmt.Errorf("activate plan update: %w", err))
	}
	if err := root.Remove(backupRel); err != nil {
		rollbackErr := root.Rename(activationRel, stageRel)
		if rollbackErr == nil {
			rollbackErr = root.Rename(backupRel, target.targetRel)
		}
		if rollbackErr != nil {
			return errors.Join(fmt.Errorf("remove previous plan artifact backup: %w", err), fmt.Errorf("restore previous plan artifact: %w", rollbackErr))
		}
		return fmt.Errorf("remove previous plan artifact backup: %w", err)
	}
	return nil
}

func wrapOptionalError(message string, err error) error {
	if err == nil {
		return nil
	}
	return fmt.Errorf("%s: %w", message, err)
}

func ensureStablePlanScope(root *os.Root, scopeRel string) error {
	clean := filepath.Clean(scopeRel)
	if clean == "." || clean == "" || filepath.IsAbs(clean) {
		return errors.New("invalid plan scope")
	}
	current := ""
	for _, part := range strings.Split(filepath.ToSlash(clean), "/") {
		if part == "" || part == "." || part == ".." {
			return errors.New("invalid plan scope")
		}
		current = filepath.Join(current, part)
		if err := ensureStableSubdirectory(root, current); err != nil {
			return err
		}
	}
	return nil
}

func (s *PlanAuthoringService) callActivationHook(point string) error {
	if s.activationHook == nil {
		return nil
	}
	return s.activationHook(point)
}

func stableSubdirectoryExists(root *os.Root, relative string) (bool, error) {
	info, err := root.Lstat(relative)
	if errors.Is(err, os.ErrNotExist) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	if !info.IsDir() || info.Mode()&os.ModeSymlink != 0 {
		return false, fmt.Errorf("managed %s root must be a real directory", relative)
	}
	opened, err := root.OpenRoot(relative)
	if err != nil {
		return false, err
	}
	defer opened.Close()
	current, err := opened.Stat(".")
	if err != nil || !current.IsDir() || !os.SameFile(info, current) {
		if err != nil {
			return false, err
		}
		return false, fmt.Errorf("managed %s root changed while opening", relative)
	}
	return true, nil
}

func snapshotRootPlan(root *os.Root, relative string) (plandoc.VersionedDocument, bool, error) {
	document, _, valid, exists, err := snapshotRootPlanForUpdate(root, relative)
	if err != nil {
		return plandoc.VersionedDocument{}, false, err
	}
	if exists && !valid {
		return plandoc.VersionedDocument{}, false, fmt.Errorf("%w: malformed existing plan", ErrPlanInvalid)
	}
	return document, exists, nil
}

func snapshotRootPlanForUpdate(root *os.Root, relative string) (plandoc.VersionedDocument, string, bool, bool, error) {
	info, err := root.Lstat(relative)
	if errors.Is(err, os.ErrNotExist) {
		return plandoc.VersionedDocument{}, "", false, false, nil
	}
	if err != nil {
		return plandoc.VersionedDocument{}, "", false, false, err
	}
	if !info.Mode().IsRegular() || info.Mode()&os.ModeSymlink != 0 {
		return plandoc.VersionedDocument{}, "", false, false, fmt.Errorf("%w: plan target must be a regular non-symlink file", ErrPlanInvalid)
	}
	if info.Size() > int64(plandoc.MaxDocumentBytes) {
		return plandoc.VersionedDocument{}, "", false, false, fmt.Errorf("%w: plan target exceeds size limit", ErrPlanInvalid)
	}
	file, err := root.Open(relative)
	if err != nil {
		return plandoc.VersionedDocument{}, "", false, false, err
	}
	opened, statErr := file.Stat()
	if statErr != nil || !opened.Mode().IsRegular() || !os.SameFile(info, opened) {
		_ = file.Close()
		if statErr != nil {
			return plandoc.VersionedDocument{}, "", false, false, statErr
		}
		return plandoc.VersionedDocument{}, "", false, false, fmt.Errorf("%w: plan target changed while opening", ErrPlanStale)
	}
	data, readErr := io.ReadAll(io.LimitReader(file, int64(plandoc.MaxDocumentBytes)+1))
	closeErr := file.Close()
	if readErr != nil {
		return plandoc.VersionedDocument{}, "", false, false, readErr
	}
	if closeErr != nil {
		return plandoc.VersionedDocument{}, "", false, false, closeErr
	}
	if len(data) > plandoc.MaxDocumentBytes {
		return plandoc.VersionedDocument{}, "", false, false, fmt.Errorf("%w: plan target exceeds size limit", ErrPlanInvalid)
	}
	document, err := plandoc.ParseVersioned(data)
	if err != nil && hasVersionedPlanHeader(data) {
		return plandoc.VersionedDocument{}, "", false, false, fmt.Errorf("%w: invalid versioned plan cannot be overwritten", ErrPlanConflict)
	}
	if err != nil {
		sum := sha256.Sum256(data)
		return plandoc.VersionedDocument{}, "sha256:" + hex.EncodeToString(sum[:]), false, true, nil
	}
	return document, document.ContentID(), true, true, nil
}

func hasVersionedPlanHeader(data []byte) bool {
	normalized := strings.ReplaceAll(string(data), "\r\n", "\n")
	if !strings.HasPrefix(normalized, "---\n") {
		return false
	}
	for _, line := range strings.Split(strings.TrimPrefix(normalized, "---\n"), "\n") {
		line = strings.TrimSpace(line)
		if line == "---" {
			break
		}
		field, _, found := strings.Cut(line, ":")
		if found && strings.Trim(strings.TrimSpace(field), `"'`) == "schema_version" {
			return true
		}
	}
	return false
}

func validatePlanMode(mode PlanAuthoringMode, exists, archivedExists bool, expectedID, archivedID string) error {
	switch {
	case mode == PlanCreate && (exists || archivedExists):
		return fmt.Errorf("%w: target already exists", ErrPlanConflict)
	case mode == PlanUpdate && archivedExists && exists:
		return fmt.Errorf("%w: active and archived plan identities collide", ErrPlanConflict)
	case mode == PlanUpdate && archivedExists && !exists:
		if strings.TrimSpace(expectedID) != strings.TrimSpace(archivedID) {
			return fmt.Errorf("%w: plan was completed and archived by another writer", ErrPlanStale)
		}
		return fmt.Errorf("%w: completed plan is archived and immutable", ErrPlanConflict)
	case mode == PlanUpdate && !exists:
		return fmt.Errorf("%w: target does not exist", ErrPlanNotFound)
	default:
		return nil
	}
}

func planAuthoringResult(target planAuthoringTarget, name string, document plandoc.VersionedDocument, dryRun bool) PlanAuthoringResult {
	path := target.targetRel
	archived := document.Status() == plandoc.StatusCompleted
	if archived {
		path = target.doneRel
	}
	result := PlanAuthoringResult{
		Path: filepath.Join(target.basePath, path), WorktreeID: target.worktreeID, Archived: archived, Name: name, ContentID: document.ContentID(),
		Status: document.Status(), PhaseCount: document.PhaseCount(), CompletedPhaseCount: document.CompletedPhaseCount(), DryRun: dryRun,
	}
	if next, ok := document.NextPhase(); ok {
		result.NextPhase = &PlanPhaseSummary{ID: next.ID, Title: next.Title}
	}
	if action, ok := document.NextAction(); ok {
		result.NextAction = &action
	}
	if document.SchemaVersion() == plandoc.V2SchemaVersion {
		policy := document.Scheduling()
		result.Scheduling = &policy
	}
	return result
}
