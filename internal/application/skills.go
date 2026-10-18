package application

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"

	"go.mewis.me/codemcp/internal/configformat"
	gitpkg "go.mewis.me/codemcp/internal/git"
	"go.mewis.me/codemcp/internal/instructionpolicy"
	"go.mewis.me/codemcp/internal/instructionsource"
	"go.mewis.me/codemcp/internal/skills"
	tracepkg "go.mewis.me/codemcp/internal/trace"
	"go.mewis.me/codemcp/internal/workspace"
	workspacestate "go.mewis.me/codemcp/internal/workspace/state"
)

type SkillManagementScope string

const (
	SkillScopeWorkspace SkillManagementScope = "workspace"
	SkillScopeGlobal    SkillManagementScope = "global"
)

type SkillScopeRequest struct {
	WorkspaceID string `json:"workspace_id,omitempty"`
	Workspace   bool   `json:"workspace,omitempty"`
	Global      bool   `json:"global,omitempty"`
}

type SkillScopeResolution struct {
	Scope       SkillManagementScope `json:"scope"`
	WorkspaceID string               `json:"workspace_id,omitempty"`
	Root        string               `json:"root"`
}

type SkillAddRequest struct {
	Scope      SkillScopeRequest                     `json:"scope"`
	Source     string                                `json:"source"`
	Skill      string                                `json:"skill,omitempty"`
	All        bool                                  `json:"all,omitempty"`
	FullDepth  bool                                  `json:"full_depth,omitempty"`
	ReviewRisk func(skills.SecurityAssessment) error `json:"-"`
	Progress   func(SkillMutationEvent)              `json:"-"`
}

type SkillAddResult struct {
	Scope       SkillManagementScope `json:"scope"`
	WorkspaceID string               `json:"workspace_id,omitempty"`
	Root        string               `json:"root"`
	Source      skills.GitHubSource  `json:"source"`
	Revision    string               `json:"revision"`
	Skills      []skills.Skill       `json:"skills"`
}

type SkillListRequest struct {
	Scope SkillScopeRequest `json:"scope"`
}

type SkillView struct {
	Name        string                `json:"name"`
	Description string                `json:"description"`
	Scope       SkillManagementScope  `json:"scope,omitempty"`
	Source      string                `json:"source"`
	Path        string                `json:"path"`
	Managed     bool                  `json:"managed"`
	ReadOnly    bool                  `json:"read_only"`
	GitHub      *skills.ManagedSource `json:"github,omitempty"`
}

type SkillListResult struct {
	Effective bool        `json:"effective"`
	Skills    []SkillView `json:"skills"`
}

type SkillInfoRequest struct {
	Scope SkillScopeRequest `json:"scope"`
	Name  string            `json:"name"`
}

type SkillUpdateRequest struct {
	Scope      SkillScopeRequest                     `json:"scope"`
	Name       string                                `json:"name,omitempty"`
	All        bool                                  `json:"all,omitempty"`
	ReviewRisk func(skills.SecurityAssessment) error `json:"-"`
	Progress   func(SkillMutationEvent)              `json:"-"`
}

type SkillMutationEvent struct {
	Phase  string
	Count  int
	Skills []SkillMutationSelection
}

type SkillMutationSelection struct {
	Name        string
	Description string
}

const (
	SkillMutationPhaseRepositoryAcquiring = "repository_acquiring"
	SkillMutationPhaseRepositoryAcquired  = "repository_acquired"
	SkillMutationPhaseDiscovering         = "discovering"
	SkillMutationPhaseDiscovered          = "discovered"
	SkillMutationPhaseSelected            = "selected"
	SkillMutationPhaseSecurityReviewing   = "security_reviewing"
	SkillMutationPhaseSecurityReviewed    = "security_reviewed"
	SkillMutationPhaseAcquiring           = "acquiring"
	SkillMutationPhaseAcquired            = "acquired"
	SkillMutationPhaseInstalling          = "installing"
	SkillMutationPhaseInstalled           = "installed"
	SkillMutationPhaseRemoving            = "removing"
	SkillMutationPhaseRemoved             = "removed"
)

type SkillUpdateItem struct {
	Name             string `json:"name"`
	PreviousRevision string `json:"previous_revision"`
	Revision         string `json:"revision"`
	PreviousPath     string `json:"previous_path"`
	Path             string `json:"path"`
	ContentHash      string `json:"content_hash"`
	Changed          bool   `json:"changed"`
	Relocated        bool   `json:"relocated"`
}

type SkillUpdateResult struct {
	Scope       SkillManagementScope `json:"scope"`
	WorkspaceID string               `json:"workspace_id,omitempty"`
	Root        string               `json:"root"`
	Skills      []SkillUpdateItem    `json:"skills"`
}

type SkillRemoveRequest struct {
	Scope    SkillScopeRequest        `json:"scope"`
	Name     string                   `json:"name"`
	Progress func(SkillMutationEvent) `json:"-"`
}

type SkillRemoveResult struct {
	Scope       SkillManagementScope `json:"scope"`
	WorkspaceID string               `json:"workspace_id,omitempty"`
	Root        string               `json:"root"`
	Name        string               `json:"name"`
	Managed     bool                 `json:"managed"`
}

type acquiredSkillRepository struct {
	Root     string
	Revision string
	Cleanup  func()
}

type SkillManagementService struct {
	Workspaces           *workspace.Manager
	AcquireRepository    func(context.Context, skills.GitHubSource) (acquiredSkillRepository, error)
	AuditSecurity        func(context.Context, skills.GitHubSource, []string) (skills.SecurityAssessment, error)
	BeforeMetadataCommit func() error
}

func NewSkillManagementService(workspaces *workspace.Manager) *SkillManagementService {
	return &SkillManagementService{
		Workspaces: workspaces, AcquireRepository: acquireGitHubSkillRepository, AuditSecurity: skills.AuditPublicGitHubSkills,
	}
}

func (s *SkillManagementService) resolveScope(request SkillScopeRequest) (SkillScopeResolution, error) {
	if request.Workspace && request.Global {
		return SkillScopeResolution{}, errors.New("workspace and global skill scopes are mutually exclusive")
	}
	if request.Global {
		return SkillScopeResolution{
			Scope: SkillScopeGlobal,
			Root:  filepath.Join(configformat.RootPath(), "skills"),
		}, nil
	}
	if s == nil || s.Workspaces == nil {
		return SkillScopeResolution{}, errors.New("workspace manager is unavailable")
	}
	workspaceID := strings.TrimSpace(request.WorkspaceID)
	if workspaceID == "" {
		return SkillScopeResolution{}, errors.New("workspace skill scope requires workspace id")
	}
	item, err := s.Workspaces.Get(workspaceID)
	if err != nil {
		return SkillScopeResolution{}, err
	}
	return SkillScopeResolution{
		Scope:       SkillScopeWorkspace,
		WorkspaceID: item.ID,
		Root:        workspacestate.New(item.Path).SkillsRoot(),
	}, nil
}

func (s *SkillManagementService) ResolveWorkspaceForDirectory(directory string) (workspace.Workspace, error) {
	if s == nil || s.Workspaces == nil {
		return workspace.Workspace{}, errors.New("workspace manager is unavailable")
	}
	directory, err := filepath.Abs(strings.TrimSpace(directory))
	if err != nil {
		return workspace.Workspace{}, err
	}
	directory, err = filepath.EvalSymlinks(directory)
	if err != nil {
		return workspace.Workspace{}, err
	}
	items, err := s.Workspaces.List()
	if err != nil {
		return workspace.Workspace{}, err
	}
	var matched workspace.Workspace
	matchedLength := -1
	for _, item := range items {
		root, err := filepath.EvalSymlinks(item.Path)
		if err != nil {
			continue
		}
		relative, err := filepath.Rel(root, directory)
		if err != nil || relative == ".." || filepath.IsAbs(relative) || strings.HasPrefix(relative, ".."+string(filepath.Separator)) {
			continue
		}
		if len(root) > matchedLength {
			matched = item
			matchedLength = len(root)
		}
	}
	if matched.ID == "" {
		return workspace.Workspace{}, errors.New("current directory is not inside a registered workspace")
	}
	return matched, nil
}

func (s *SkillManagementService) Add(ctx context.Context, request SkillAddRequest) (SkillAddResult, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	target, err := s.resolveScope(request.Scope)
	if err != nil {
		return SkillAddResult{}, err
	}
	if request.All && strings.TrimSpace(request.Skill) != "" {
		return SkillAddResult{}, errors.New("--skill and --all are mutually exclusive")
	}
	if err := ctx.Err(); err != nil {
		return SkillAddResult{}, err
	}
	source, err := skills.ParseGitHubSource(request.Source)
	if err != nil {
		return SkillAddResult{}, err
	}
	selector := strings.TrimSpace(request.Skill)
	if selector != "" {
		if _, err := skills.ValidateNativeSkillName(selector); err != nil {
			return SkillAddResult{}, fmt.Errorf("invalid skill selector: %w", err)
		}
	}
	if s == nil || s.AcquireRepository == nil {
		return SkillAddResult{}, errors.New("github skill repository acquisition is unavailable")
	}
	emitSkillMutationEvent(ctx, request.Progress, "add", SkillMutationEvent{Phase: SkillMutationPhaseRepositoryAcquiring})
	acquired, err := s.AcquireRepository(ctx, source)
	if err != nil {
		return SkillAddResult{}, err
	}
	if acquired.Cleanup != nil {
		defer acquired.Cleanup()
	}
	emitSkillMutationEvent(ctx, request.Progress, "add", SkillMutationEvent{Phase: SkillMutationPhaseRepositoryAcquired})
	emitSkillMutationEvent(ctx, request.Progress, "add", SkillMutationEvent{Phase: SkillMutationPhaseDiscovering})
	candidates, err := skills.DiscoverRepositorySkillsWithOptions(acquired.Root, skills.RepositoryDiscoveryOptions{FullDepth: request.FullDepth})
	if err != nil {
		return SkillAddResult{}, err
	}
	emitSkillMutationEvent(ctx, request.Progress, "add", SkillMutationEvent{Phase: SkillMutationPhaseDiscovered, Count: len(candidates)})
	selected, err := selectSkillCandidates(candidates, selector, request.All)
	if err != nil {
		return SkillAddResult{}, err
	}
	metadata, err := skills.ReadManagedSources(target.Root)
	if err != nil {
		return SkillAddResult{}, err
	}
	if err := rejectSkillInstallConflicts(target.Root, metadata, selected); err != nil {
		return SkillAddResult{}, err
	}
	selections := make([]SkillMutationSelection, 0, len(selected))
	selectedNames := make([]string, 0, len(selected))
	for _, candidate := range selected {
		selectedNames = append(selectedNames, candidate.Skill.Name)
		selections = append(selections, SkillMutationSelection{
			Name: candidate.Skill.Name, Description: candidate.Skill.Description,
		})
	}
	emitSkillMutationEvent(ctx, request.Progress, "add", SkillMutationEvent{Phase: SkillMutationPhaseSelected, Skills: selections})
	emitSkillMutationEvent(ctx, request.Progress, "add", SkillMutationEvent{Phase: SkillMutationPhaseSecurityReviewing, Count: len(selectedNames)})
	if err := s.reviewSkillSecurity(ctx, source, selectedNames, request.ReviewRisk); err != nil {
		return SkillAddResult{}, err
	}
	if err := ctx.Err(); err != nil {
		return SkillAddResult{}, err
	}
	emitSkillMutationEvent(ctx, request.Progress, "add", SkillMutationEvent{Phase: SkillMutationPhaseSecurityReviewed, Count: len(selectedNames)})
	emitSkillMutationEvent(ctx, request.Progress, "add", SkillMutationEvent{Phase: SkillMutationPhaseInstalling, Count: len(selected)})

	staged, err := skills.StageManagedSkills(target.Root, selected)
	if err != nil {
		return SkillAddResult{}, err
	}
	defer skills.CleanupStagedManagedSkills(target.Root, staged)

	nextMetadata := skills.CloneManagedSources(metadata)
	for index, candidate := range selected {
		nextMetadata.Skills[candidate.Skill.Name] = skills.ManagedSource{
			Source: source.Identity, Revision: acquired.Revision, Path: candidate.RelativePath,
			ContentHash: staged[index].ContentHash,
		}
	}
	if err := skills.CommitStagedManagedSkills(target.Root, staged, nextMetadata, s.BeforeMetadataCommit); err != nil {
		return SkillAddResult{}, err
	}
	emitSkillMutationEvent(ctx, request.Progress, "add", SkillMutationEvent{Phase: SkillMutationPhaseInstalled, Count: len(selected)})

	installed := make([]skills.Skill, 0, len(selected))
	for _, candidate := range selected {
		installed = append(installed, skills.Skill{
			Name: candidate.Skill.Name, Description: candidate.Skill.Description,
			Path: filepath.Join(target.Root, candidate.Skill.Name, "SKILL.md"), Source: ".cm",
		})
	}
	sort.Slice(installed, func(i, j int) bool { return installed[i].Name < installed[j].Name })
	return SkillAddResult{
		Scope: target.Scope, WorkspaceID: target.WorkspaceID, Root: target.Root,
		Source: source, Revision: acquired.Revision, Skills: installed,
	}, nil
}

func (s *SkillManagementService) Update(ctx context.Context, request SkillUpdateRequest) (SkillUpdateResult, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	target, err := s.resolveScope(request.Scope)
	if err != nil {
		return SkillUpdateResult{}, err
	}
	name := strings.TrimSpace(request.Name)
	if request.All && name != "" {
		return SkillUpdateResult{}, errors.New("skill name and --all are mutually exclusive")
	}
	if !request.All && name == "" {
		return SkillUpdateResult{}, errors.New("skill name or --all is required")
	}
	if err := ctx.Err(); err != nil {
		return SkillUpdateResult{}, err
	}
	if name != "" {
		if _, err := skills.ValidateNativeSkillName(name); err != nil {
			return SkillUpdateResult{}, err
		}
	}
	metadata, err := skills.ReadManagedSources(target.Root)
	if err != nil {
		return SkillUpdateResult{}, err
	}
	names := []string{name}
	if request.All {
		names = skills.ManagedNames(metadata)
	}
	if len(names) == 0 {
		return SkillUpdateResult{Scope: target.Scope, WorkspaceID: target.WorkspaceID, Root: target.Root}, nil
	}
	for _, item := range names {
		if _, ok := metadata.Skills[item]; !ok {
			return SkillUpdateResult{}, fmt.Errorf("skill %q is not a managed native skill", item)
		}
	}
	if s == nil || s.AcquireRepository == nil {
		return SkillUpdateResult{}, errors.New("github skill repository acquisition is unavailable")
	}

	groups := map[string][]string{}
	groupSources := map[string]skills.GitHubSource{}
	for _, item := range names {
		entry := metadata.Skills[item]
		if entry.Ref != "" {
			return SkillUpdateResult{}, fmt.Errorf("managed skill %q uses unsupported ref %q", item, entry.Ref)
		}
		source, err := skills.ParseGitHubIdentity(entry.Source)
		if err != nil {
			return SkillUpdateResult{}, err
		}
		key := entry.Source + "\x00" + entry.Ref
		groups[key] = append(groups[key], item)
		groupSources[key] = source
	}
	keys := make([]string, 0, len(groups))
	for key := range groups {
		keys = append(keys, key)
	}
	sort.Strings(keys)
	type acquiredUpdateGroup struct {
		repository acquiredSkillRepository
		candidates []skills.RepositorySkillCandidate
	}
	acquiredGroups := make(map[string]acquiredUpdateGroup, len(keys))
	defer func() {
		for _, group := range acquiredGroups {
			if group.repository.Cleanup != nil {
				group.repository.Cleanup()
			}
		}
	}()
	emitSkillMutationEvent(ctx, request.Progress, "update", SkillMutationEvent{Phase: SkillMutationPhaseAcquiring, Count: len(keys)})
	for _, key := range keys {
		acquired, err := s.AcquireRepository(ctx, groupSources[key])
		if err != nil {
			return SkillUpdateResult{}, err
		}
		candidates, err := skills.DiscoverRepositorySkillsWithOptions(acquired.Root, skills.RepositoryDiscoveryOptions{FullDepth: true})
		if err != nil {
			if acquired.Cleanup != nil {
				acquired.Cleanup()
			}
			return SkillUpdateResult{}, err
		}
		acquiredGroups[key] = acquiredUpdateGroup{repository: acquired, candidates: candidates}
	}
	emitSkillMutationEvent(ctx, request.Progress, "update", SkillMutationEvent{Phase: SkillMutationPhaseAcquired, Count: len(keys)})
	emitSkillMutationEvent(ctx, request.Progress, "update", SkillMutationEvent{Phase: SkillMutationPhaseSecurityReviewing, Count: len(names)})
	for _, key := range keys {
		if err := ctx.Err(); err != nil {
			return SkillUpdateResult{}, err
		}
		groupNames := append([]string(nil), groups[key]...)
		sort.Strings(groupNames)
		if err := s.reviewSkillSecurity(ctx, groupSources[key], groupNames, request.ReviewRisk); err != nil {
			return SkillUpdateResult{}, err
		}
	}
	if err := ctx.Err(); err != nil {
		return SkillUpdateResult{}, err
	}
	emitSkillMutationEvent(ctx, request.Progress, "update", SkillMutationEvent{Phase: SkillMutationPhaseSecurityReviewed, Count: len(names)})
	emitSkillMutationEvent(ctx, request.Progress, "update", SkillMutationEvent{Phase: SkillMutationPhaseInstalling, Count: len(names)})
	result := SkillUpdateResult{Scope: target.Scope, WorkspaceID: target.WorkspaceID, Root: target.Root}
	currentMetadata := skills.CloneManagedSources(metadata)
	for _, key := range keys {
		groupNames := groups[key]
		sort.Strings(groupNames)
		group := acquiredGroups[key]
		acquired := group.repository
		candidates := group.candidates
		for _, item := range groupNames {
			entry := currentMetadata.Skills[item]
			installedRoot := filepath.Join(target.Root, item)
			currentHash, err := skills.HashNativeSkillRoot(installedRoot)
			if err != nil {
				return SkillUpdateResult{}, fmt.Errorf("hash installed skill %q: %w", item, err)
			}
			if entry.ContentHash != "" && currentHash != entry.ContentHash {
				return SkillUpdateResult{}, fmt.Errorf("managed skill %q has local changes; refusing update", item)
			}
			candidate, relocated, err := resolveManagedUpdateCandidate(candidates, item, entry.Path)
			if err != nil {
				return SkillUpdateResult{}, err
			}
			staged, err := skills.StageManagedSkills(target.Root, []skills.RepositorySkillCandidate{candidate})
			if err != nil {
				return SkillUpdateResult{}, err
			}
			stagedItem := staged[0]
			nextMetadata := skills.CloneManagedSources(currentMetadata)
			nextEntry := entry
			nextEntry.Revision = acquired.Revision
			nextEntry.Path = candidate.RelativePath
			nextEntry.ContentHash = stagedItem.ContentHash
			nextMetadata.Skills[item] = nextEntry
			changed := stagedItem.ContentHash != currentHash
			if changed {
				err = skills.ReplaceStagedManagedSkill(target.Root, stagedItem, nextMetadata, s.BeforeMetadataCommit)
			} else {
				err = skills.WriteManagedSources(target.Root, nextMetadata, s.BeforeMetadataCommit)
			}
			skills.CleanupStagedManagedSkills(target.Root, staged)
			if err != nil {
				return SkillUpdateResult{}, err
			}
			currentMetadata = nextMetadata
			result.Skills = append(result.Skills, SkillUpdateItem{
				Name: item, PreviousRevision: entry.Revision, Revision: acquired.Revision,
				PreviousPath: entry.Path, Path: candidate.RelativePath, ContentHash: stagedItem.ContentHash,
				Changed: changed, Relocated: relocated,
			})
		}
	}
	emitSkillMutationEvent(ctx, request.Progress, "update", SkillMutationEvent{Phase: SkillMutationPhaseInstalled, Count: len(result.Skills)})
	return result, nil
}

func emitSkillMutationEvent(ctx context.Context, observer func(SkillMutationEvent), operation string, event SkillMutationEvent) {
	if observer != nil {
		observer(event)
	}
	name, phase := skillMutationTracePhase(operation, event.Phase)
	if name == "" {
		return
	}
	fields := []tracepkg.Field{
		tracepkg.String("operation", operation),
		tracepkg.String("milestone", event.Phase),
	}
	if event.Count > 0 {
		fields = append(fields, tracepkg.Int("count", event.Count))
	}
	if len(event.Skills) > 0 {
		names := make([]string, 0, min(len(event.Skills), 16))
		for _, selected := range event.Skills {
			if len(names) == 16 {
				break
			}
			names = append(names, selected.Name)
		}
		fields = append(fields, tracepkg.Any("skills", names), tracepkg.Int("skill_count", len(event.Skills)))
	}
	tracepkg.EmitPhase(ctx, phase, "SKILLS", name, skillMutationTraceMessage(operation, event), fields...)
}

func skillMutationTracePhase(operation, milestone string) (string, tracepkg.Phase) {
	base := "skills." + strings.TrimSpace(operation)
	switch milestone {
	case SkillMutationPhaseRepositoryAcquiring:
		return base + ".repository.acquire", tracepkg.PhaseStart
	case SkillMutationPhaseRepositoryAcquired:
		return base + ".repository.acquire", tracepkg.PhaseEnd
	case SkillMutationPhaseDiscovering:
		return base + ".discover", tracepkg.PhaseStart
	case SkillMutationPhaseDiscovered:
		return base + ".discover", tracepkg.PhaseEnd
	case SkillMutationPhaseSelected:
		return base + ".selected", tracepkg.PhaseInfo
	case SkillMutationPhaseSecurityReviewing:
		return base + ".security.review", tracepkg.PhaseStart
	case SkillMutationPhaseSecurityReviewed:
		return base + ".security.review", tracepkg.PhaseEnd
	case SkillMutationPhaseAcquiring:
		return base + ".acquire", tracepkg.PhaseStart
	case SkillMutationPhaseAcquired:
		return base + ".acquire", tracepkg.PhaseEnd
	case SkillMutationPhaseInstalling:
		return base + ".install", tracepkg.PhaseStart
	case SkillMutationPhaseInstalled:
		return base + ".install", tracepkg.PhaseEnd
	case SkillMutationPhaseRemoving:
		return base, tracepkg.PhaseStart
	case SkillMutationPhaseRemoved:
		return base, tracepkg.PhaseEnd
	default:
		return "", tracepkg.PhaseInfo
	}
}

func skillMutationTraceMessage(operation string, event SkillMutationEvent) string {
	switch event.Phase {
	case SkillMutationPhaseRepositoryAcquiring:
		return "Acquiring GitHub skill repository"
	case SkillMutationPhaseRepositoryAcquired:
		return "GitHub skill repository acquired"
	case SkillMutationPhaseDiscovering:
		return "Discovering repository skills"
	case SkillMutationPhaseDiscovered:
		return "Repository skills discovered"
	case SkillMutationPhaseSelected:
		return "Skills selected"
	case SkillMutationPhaseSecurityReviewing:
		return "Reviewing skill security"
	case SkillMutationPhaseSecurityReviewed:
		return "Skill security reviewed"
	case SkillMutationPhaseAcquiring:
		return "Acquiring managed skill sources"
	case SkillMutationPhaseAcquired:
		return "Managed skill sources acquired"
	case SkillMutationPhaseInstalling:
		return "Installing skills"
	case SkillMutationPhaseInstalled:
		return "Skills installed"
	case SkillMutationPhaseRemoving:
		return "Removing skill"
	case SkillMutationPhaseRemoved:
		return "Skill removed"
	default:
		return strings.TrimSpace(operation + " skill mutation")
	}
}

func (s *SkillManagementService) reviewSkillSecurity(
	ctx context.Context,
	source skills.GitHubSource,
	names []string,
	review func(skills.SecurityAssessment) error,
) error {
	if s == nil || s.AuditSecurity == nil {
		return nil
	}
	assessment, err := s.AuditSecurity(ctx, source, names)
	if err != nil || !assessment.HasData() {
		return nil
	}
	if review != nil {
		return review(assessment)
	}
	if assessment.RequiresConfirmation() {
		return errors.New("skill security risk review is required before mutation")
	}
	return nil
}

func resolveManagedUpdateCandidate(candidates []skills.RepositorySkillCandidate, name, recordedPath string) (skills.RepositorySkillCandidate, bool, error) {
	for _, candidate := range candidates {
		if candidate.RelativePath == recordedPath && candidate.Skill.Name == name {
			return candidate, false, nil
		}
	}
	matches := make([]skills.RepositorySkillCandidate, 0, 1)
	for _, candidate := range candidates {
		if candidate.Skill.Name == name {
			matches = append(matches, candidate)
		}
	}
	if len(matches) == 1 {
		return matches[0], matches[0].RelativePath != recordedPath, nil
	}
	if len(matches) == 0 {
		return skills.RepositorySkillCandidate{}, false, fmt.Errorf("managed skill %q no longer exists at %q and no relocation was found", name, recordedPath)
	}
	return skills.RepositorySkillCandidate{}, false, fmt.Errorf("managed skill %q relocation is ambiguous", name)
}

func (s *SkillManagementService) Remove(ctx context.Context, request SkillRemoveRequest) (SkillRemoveResult, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	target, err := s.resolveScope(request.Scope)
	if err != nil {
		return SkillRemoveResult{}, err
	}
	name, err := skills.ValidateNativeSkillName(strings.TrimSpace(request.Name))
	if err != nil {
		return SkillRemoveResult{}, err
	}
	destination := filepath.Join(target.Root, name)
	validated, err := skills.ValidateNativeSkillDirectory(destination)
	if err != nil {
		return SkillRemoveResult{}, fmt.Errorf("native skill %q is not removable in %s scope: %w", name, target.Scope, err)
	}
	if validated.Skill.Name != name {
		return SkillRemoveResult{}, fmt.Errorf("native skill %q identity mismatch", name)
	}
	metadata, err := skills.ReadManagedSources(target.Root)
	if err != nil {
		return SkillRemoveResult{}, err
	}
	managed := skills.IsManaged(metadata, name)
	emitSkillMutationEvent(ctx, request.Progress, "remove", SkillMutationEvent{Phase: SkillMutationPhaseRemoving, Count: 1})
	if managed {
		next := skills.CloneManagedSources(metadata)
		delete(next.Skills, name)
		if err := skills.CommitManagedSkillRemoval(target.Root, name, next, s.BeforeMetadataCommit); err != nil {
			return SkillRemoveResult{}, err
		}
	} else {
		if err := skills.RemoveUnmanagedNativeSkill(target.Root, name); err != nil {
			return SkillRemoveResult{}, err
		}
	}
	emitSkillMutationEvent(ctx, request.Progress, "remove", SkillMutationEvent{Phase: SkillMutationPhaseRemoved, Count: 1})
	return SkillRemoveResult{
		Scope: target.Scope, WorkspaceID: target.WorkspaceID, Root: target.Root, Name: name, Managed: managed,
	}, nil
}

func (s *SkillManagementService) List(request SkillListRequest) (SkillListResult, error) {
	if request.Scope.Workspace && request.Scope.Global {
		return SkillListResult{}, errors.New("workspace and global skill scopes are mutually exclusive")
	}
	if request.Scope.Workspace || request.Scope.Global {
		target, err := s.resolveScope(request.Scope)
		if err != nil {
			return SkillListResult{}, err
		}
		values, err := s.nativeSkillsForScope(target)
		if err != nil {
			return SkillListResult{}, err
		}
		views, err := skillViews(values, target.Root, target.Scope, false)
		if err != nil {
			return SkillListResult{}, err
		}
		return SkillListResult{Skills: views}, nil
	}

	if s == nil || s.Workspaces == nil {
		return SkillListResult{}, errors.New("workspace manager is unavailable")
	}
	workspaceID := strings.TrimSpace(request.Scope.WorkspaceID)
	if workspaceID == "" {
		return SkillListResult{}, errors.New("effective skill list requires workspace id")
	}
	item, err := s.Workspaces.Get(workspaceID)
	if err != nil {
		return SkillListResult{}, err
	}
	home, _ := os.UserHomeDir()
	values, err := skills.DiscoverWithUser(item.Path, home, instructionpolicy.DefaultConfig())
	if err != nil {
		return SkillListResult{}, err
	}
	workspaceRoot := workspacestate.New(item.Path).SkillsRoot()
	globalRoot := filepath.Join(configformat.RootPath(), "skills")
	workspaceMetadata, err := skills.ReadManagedSources(workspaceRoot)
	if err != nil {
		return SkillListResult{}, err
	}
	globalMetadata, err := skills.ReadManagedSources(globalRoot)
	if err != nil {
		return SkillListResult{}, err
	}
	views := make([]SkillView, 0, len(values))
	for _, value := range values {
		view := SkillView{Name: value.Name, Description: value.Description, Source: value.Source, Path: value.Path}
		switch {
		case skills.IsBuiltin(value):
			view.Source = "builtin"
			view.ReadOnly = true
		case value.Source == instructionsource.NativeSource && skillPathWithin(value.Path, workspaceRoot):
			view.Scope = SkillScopeWorkspace
			view.Source = "native"
			attachManagedSource(&view, workspaceMetadata)
		case value.Source == instructionsource.NativeSource && skillPathWithin(value.Path, globalRoot):
			view.Scope = SkillScopeGlobal
			view.Source = "native"
			attachManagedSource(&view, globalMetadata)
		default:
			view.Scope = "provider"
			view.ReadOnly = true
		}
		views = append(views, view)
	}
	return SkillListResult{Effective: true, Skills: views}, nil
}

func (s *SkillManagementService) Info(request SkillInfoRequest) (SkillView, error) {
	name := strings.TrimSpace(request.Name)
	if name == "" {
		return SkillView{}, errors.New("skill name is required")
	}
	list, err := s.List(SkillListRequest{Scope: request.Scope})
	if err != nil {
		return SkillView{}, err
	}
	for _, view := range list.Skills {
		if view.Name == name {
			return view, nil
		}
	}
	return SkillView{}, fmt.Errorf("skill %q not found", name)
}

func (s *SkillManagementService) nativeSkillsForScope(target SkillScopeResolution) ([]skills.Skill, error) {
	var values []skills.Skill
	var err error
	if target.Scope == SkillScopeGlobal {
		home, _ := os.UserHomeDir()
		values, err = skills.DiscoverUser(home, instructionpolicy.DefaultConfig())
	} else {
		item, getErr := s.Workspaces.Get(target.WorkspaceID)
		if getErr != nil {
			return nil, getErr
		}
		values, err = skills.Discover(item.Path)
	}
	if err != nil {
		return nil, err
	}
	result := make([]skills.Skill, 0, len(values))
	for _, value := range values {
		if value.Source == instructionsource.NativeSource && !skills.IsBuiltin(value) && skillPathWithin(value.Path, target.Root) {
			result = append(result, value)
		}
	}
	sort.Slice(result, func(i, j int) bool {
		if result[i].Name != result[j].Name {
			return result[i].Name < result[j].Name
		}
		return result[i].Path < result[j].Path
	})
	return result, nil
}

func skillViews(values []skills.Skill, root string, scope SkillManagementScope, readOnly bool) ([]SkillView, error) {
	metadata, err := skills.ReadManagedSources(root)
	if err != nil {
		return nil, err
	}
	views := make([]SkillView, 0, len(values))
	for _, value := range values {
		view := SkillView{
			Name: value.Name, Description: value.Description, Scope: scope,
			Source: "native", Path: value.Path, ReadOnly: readOnly,
		}
		attachManagedSource(&view, metadata)
		views = append(views, view)
	}
	return views, nil
}

func attachManagedSource(view *SkillView, metadata skills.ManagedSources) {
	if view == nil {
		return
	}
	source, ok := metadata.Skills[view.Name]
	if !ok {
		return
	}
	copy := source
	view.Managed = true
	view.GitHub = &copy
}

func skillPathWithin(path, root string) bool {
	path, err := filepath.Abs(path)
	if err != nil {
		return false
	}
	root, err = filepath.Abs(root)
	if err != nil {
		return false
	}
	relative, err := filepath.Rel(root, path)
	return err == nil && relative != ".." && !filepath.IsAbs(relative) && !strings.HasPrefix(relative, ".."+string(filepath.Separator))
}

func acquireGitHubSkillRepository(ctx context.Context, source skills.GitHubSource) (acquiredSkillRepository, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	temp, err := os.MkdirTemp("", "cm-github-skill-*")
	if err != nil {
		return acquiredSkillRepository{}, err
	}
	cleanup := func() { _ = os.RemoveAll(temp) }
	repo := filepath.Join(temp, "repo")
	if _, err := gitpkg.OrThrow(ctx, temp, "clone", "--quiet", "--depth=1", source.CloneURL, repo); err != nil {
		cleanup()
		return acquiredSkillRepository{}, fmt.Errorf("clone github skill repository: %w", err)
	}
	revisionResult, err := gitpkg.OrThrow(ctx, repo, "rev-parse", "--verify", "HEAD^{commit}")
	if err != nil {
		cleanup()
		return acquiredSkillRepository{}, fmt.Errorf("resolve github skill revision: %w", err)
	}
	revision := strings.ToLower(strings.TrimSpace(revisionResult.Stdout))
	if err := skills.ValidateGitRevision(revision); err != nil {
		cleanup()
		return acquiredSkillRepository{}, fmt.Errorf("validate github skill revision: %w", err)
	}
	return acquiredSkillRepository{Root: repo, Revision: revision, Cleanup: cleanup}, nil
}

func selectSkillCandidates(candidates []skills.RepositorySkillCandidate, selector string, all bool) ([]skills.RepositorySkillCandidate, error) {
	if len(candidates) == 0 {
		return nil, errors.New("github repository contains no valid SKILL.md candidates")
	}
	byName := map[string][]skills.RepositorySkillCandidate{}
	for _, candidate := range candidates {
		byName[candidate.Skill.Name] = append(byName[candidate.Skill.Name], candidate)
	}
	for name, values := range byName {
		if len(values) > 1 {
			return nil, fmt.Errorf("github repository contains duplicate skill name %q", name)
		}
	}
	if selector != "" {
		values := byName[selector]
		if len(values) != 1 {
			return nil, fmt.Errorf("github repository does not contain skill %q", selector)
		}
		return []skills.RepositorySkillCandidate{values[0]}, nil
	}
	if all {
		result := append([]skills.RepositorySkillCandidate(nil), candidates...)
		sort.Slice(result, func(i, j int) bool { return result[i].Skill.Name < result[j].Skill.Name })
		return result, nil
	}
	if len(candidates) == 1 {
		return []skills.RepositorySkillCandidate{candidates[0]}, nil
	}
	names := make([]string, 0, len(candidates))
	for _, candidate := range candidates {
		names = append(names, candidate.Skill.Name)
	}
	sort.Strings(names)
	return nil, fmt.Errorf("github repository contains multiple skills (%s); use --skill <name> or --all", strings.Join(names, ", "))
}

func rejectSkillInstallConflicts(root string, metadata skills.ManagedSources, candidates []skills.RepositorySkillCandidate) error {
	for _, candidate := range candidates {
		name := candidate.Skill.Name
		path := filepath.Join(root, name)
		if _, err := os.Lstat(path); err == nil {
			if skills.IsManaged(metadata, name) {
				return fmt.Errorf("managed skill %q already exists", name)
			}
			return fmt.Errorf("unmanaged skill %q already exists", name)
		} else if !errors.Is(err, os.ErrNotExist) {
			return err
		}
	}
	return nil
}
