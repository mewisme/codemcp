package tools

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"sync"

	managedagent "go.mewis.me/codemcp/internal/agent"
	"go.mewis.me/codemcp/internal/idgen"
	"go.mewis.me/codemcp/internal/workspace"
	workspacestate "go.mewis.me/codemcp/internal/workspace/state"
)

const tempDirectoryCreateAttempts = 8

var tempDirectoryNamePattern = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$`)

type TempDirectoryResult struct {
	Name         string `json:"name"`
	Path         string `json:"path"`
	RelativePath string `json:"relative_path"`
}

type ReleaseTempDirectoryResult struct {
	Path     string `json:"path"`
	Released bool   `json:"released"`
}

type tempDirectoryLease struct {
	AgentID     string
	WorkspaceID string
	Path        string
}

type TempDirectoryManager struct {
	workspaces  *workspace.Manager
	mu          sync.Mutex
	leases      map[string]tempDirectoryLease
	initialized map[string]string
}

func NewTempDirectoryManager(workspaces *workspace.Manager) *TempDirectoryManager {
	return &TempDirectoryManager{
		workspaces:  workspaces,
		leases:      map[string]tempDirectoryLease{},
		initialized: map[string]string{},
	}
}

func RegisterTempDirectoryTools(registry *Registry, manager *TempDirectoryManager) {
	if registry == nil {
		return
	}
	registry.MustRegister("create_temp_directory", Schema{
		Name:         "create_temp_directory",
		Title:        "Create Project Temp Directory",
		Description:  "Create a unique agent-owned project-local temporary directory under .cm/tmp. Use this when temporary project-local storage is needed and the user did not name a destination. The directory is removed by release_temp_directory, by successful agent completion, or by runtime cleanup after interruption/restart.",
		InputSchema:  json.RawMessage(`{"type":"object","properties":{"workspace_id":{"type":"string"},"name":{"type":"string","minLength":1,"maxLength":64,"pattern":"^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$"}},"required":["workspace_id","name"],"additionalProperties":false}`),
		OutputSchema: json.RawMessage(`{"type":"object","properties":{"name":{"type":"string"},"path":{"type":"string"},"relative_path":{"type":"string"}},"required":["name","path","relative_path"],"additionalProperties":false}`),
		Annotations:  ToolAnnotations(RiskEdit),
		Capability:   toolCapability(CapabilityDomainWorkspace),
	}, handleCreateTempDirectory(manager))
	registry.MustRegister("release_temp_directory", Schema{
		Name:         "release_temp_directory",
		Title:        "Release Project Temp Directory",
		Description:  "Remove one temporary directory previously created by create_temp_directory for the current agent. Release it as soon as the temporary work is finished; this cleanup is intentionally not retained in rewind checkpoints.",
		InputSchema:  json.RawMessage(`{"type":"object","properties":{"workspace_id":{"type":"string"},"path":{"type":"string","minLength":1}},"required":["workspace_id","path"],"additionalProperties":false}`),
		OutputSchema: json.RawMessage(`{"type":"object","properties":{"path":{"type":"string"},"released":{"type":"boolean"}},"required":["path","released"],"additionalProperties":false}`),
		Annotations:  ToolAnnotations(RiskEdit),
		Capability:   toolCapability(CapabilityDomainWorkspace),
	}, handleReleaseTempDirectory(manager))
}

func handleCreateTempDirectory(manager *TempDirectoryManager) Handler {
	return func(ctx context.Context, args map[string]any) (Result, error) {
		if manager == nil {
			return Result{}, errors.New("temporary directory manager is unavailable")
		}
		workspaceID, err := requiredString(args, "workspace_id")
		if err != nil {
			return Result{}, err
		}
		name, err := requiredString(args, "name")
		if err != nil {
			return Result{}, err
		}
		correlation := AgentCompletionCorrelationFromContext(ctx)
		if correlation.AgentID == "" {
			return Result{}, errors.New("temporary directory creation requires trusted agent correlation")
		}
		created, err := manager.Create(workspaceID, correlation.AgentID, name)
		if err != nil {
			return Result{}, err
		}
		return JSONResult(created), nil
	}
}

func handleReleaseTempDirectory(manager *TempDirectoryManager) Handler {
	return func(ctx context.Context, args map[string]any) (Result, error) {
		if manager == nil {
			return Result{}, errors.New("temporary directory manager is unavailable")
		}
		workspaceID, err := requiredString(args, "workspace_id")
		if err != nil {
			return Result{}, err
		}
		path, err := requiredString(args, "path")
		if err != nil {
			return Result{}, err
		}
		correlation := AgentCompletionCorrelationFromContext(ctx)
		if correlation.AgentID == "" {
			return Result{}, errors.New("temporary directory release requires trusted agent correlation")
		}
		released, err := manager.Release(workspaceID, correlation.AgentID, path)
		if err != nil {
			return Result{}, err
		}
		return JSONResult(ReleaseTempDirectoryResult{Path: filepath.Clean(path), Released: released}), nil
	}
}

func (m *TempDirectoryManager) Create(workspaceID, agentID, name string) (TempDirectoryResult, error) {
	if m == nil || m.workspaces == nil {
		return TempDirectoryResult{}, errors.New("temporary directory manager is unavailable")
	}
	workspaceID = strings.TrimSpace(workspaceID)
	agentID = strings.TrimSpace(agentID)
	name = strings.TrimSpace(name)
	if workspaceID == "" || agentID == "" {
		return TempDirectoryResult{}, errors.New("workspace and agent identity are required")
	}
	if !tempDirectoryNamePattern.MatchString(name) {
		return TempDirectoryResult{}, errors.New("temporary directory name must be a single safe path segment using letters, numbers, dot, underscore, or hyphen")
	}

	m.mu.Lock()
	defer m.mu.Unlock()
	root, err := m.prepareWorkspaceLocked(workspaceID)
	if err != nil {
		return TempDirectoryResult{}, err
	}
	for range tempDirectoryCreateAttempts {
		suffix, err := idgen.New("", 4)
		if err != nil {
			return TempDirectoryResult{}, err
		}
		folderName := name + "-" + suffix
		path := filepath.Join(root, folderName)
		rooted, err := openRootedPath(m.workspaces, workspaceID, path)
		if err != nil {
			return TempDirectoryResult{}, err
		}
		_, statErr := rooted.Stat()
		if statErr == nil {
			_ = rooted.Close()
			continue
		}
		if !errors.Is(statErr, os.ErrNotExist) {
			_ = rooted.Close()
			return TempDirectoryResult{}, statErr
		}
		if err := rooted.MkdirAll(0700); err != nil {
			_ = rooted.Close()
			return TempDirectoryResult{}, err
		}
		if err := rooted.Close(); err != nil {
			return TempDirectoryResult{}, err
		}
		m.leases[path] = tempDirectoryLease{AgentID: agentID, WorkspaceID: workspaceID, Path: path}
		return TempDirectoryResult{Name: folderName, Path: path, RelativePath: filepath.Join(workspacestate.DirectoryName, "tmp", folderName)}, nil
	}
	return TempDirectoryResult{}, errors.New("could not allocate a unique temporary directory")
}

func (m *TempDirectoryManager) Release(workspaceID, agentID, path string) (bool, error) {
	if m == nil || m.workspaces == nil {
		return false, errors.New("temporary directory manager is unavailable")
	}
	workspaceID = strings.TrimSpace(workspaceID)
	agentID = strings.TrimSpace(agentID)
	path, err := m.normalizeLeasePath(workspaceID, path)
	if err != nil {
		return false, err
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	lease, ok := m.leases[path]
	if !ok || lease.WorkspaceID != workspaceID || lease.AgentID != agentID {
		return false, errors.New("temporary directory is not owned by the current agent")
	}
	if err := m.removeLeaseLocked(lease); err != nil {
		return false, err
	}
	delete(m.leases, path)
	return true, nil
}

func (m *TempDirectoryManager) normalizeLeasePath(workspaceID, path string) (string, error) {
	path = strings.TrimSpace(path)
	if path == "" {
		return "", errors.New("temporary directory path is required")
	}
	ctx, err := m.workspaces.ResolveContext(workspaceID)
	if err != nil {
		return "", err
	}
	if !filepath.IsAbs(path) {
		path = filepath.Join(ctx.Root, path)
	}
	path = filepath.Clean(path)
	tempRoot := workspacestate.New(ctx.Root).TempRoot()
	relative, err := filepath.Rel(tempRoot, path)
	if err != nil || relative == "." || relative == ".." || strings.HasPrefix(relative, ".."+string(filepath.Separator)) {
		return "", errors.New("temporary directory path must identify a child of .cm/tmp")
	}
	return path, nil
}

func (m *TempDirectoryManager) CleanupAgent(workspaceID, agentID string) error {
	if m == nil || m.workspaces == nil {
		return nil
	}
	workspaceID = strings.TrimSpace(workspaceID)
	agentID = strings.TrimSpace(agentID)
	m.mu.Lock()
	defer m.mu.Unlock()
	var result error
	for path, lease := range m.leases {
		if lease.WorkspaceID != workspaceID || lease.AgentID != agentID {
			continue
		}
		if err := m.removeLeaseLocked(lease); err != nil {
			result = errors.Join(result, err)
			continue
		}
		delete(m.leases, path)
	}
	return result
}

// CleanupInactiveManaged removes only leases belonging to sessions which
// the managed-agent authority knows have been revoked or terminalized.
// Unknown/unmanaged identities are left alone. Failures retain their leases
// so the next watchdog tick can retry without deleting unrelated workspace
// temporary data.
func (m *TempDirectoryManager) CleanupInactiveManaged(agents *managedagent.Manager) error {
	if m == nil || agents == nil {
		return nil
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	var result error
	for path, lease := range m.leases {
		binding, known := agents.SessionBinding(lease.AgentID)
		if !known || binding.Active || binding.WorkspaceID != lease.WorkspaceID {
			continue
		}
		if err := m.removeLeaseLocked(lease); err != nil {
			result = errors.Join(result, fmt.Errorf("remove revoked managed-agent temp %s: %w", path, err))
			continue
		}
		delete(m.leases, path)
	}
	return result
}

func (m *TempDirectoryManager) CleanupAll() error {
	if m == nil || m.workspaces == nil {
		return nil
	}
	items, err := m.workspaces.List()
	if err != nil {
		return err
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	var result error
	for _, item := range items {
		if !item.Available() {
			continue
		}
		if err := m.removeWorkspaceTempRootLocked(item.ID, item.Path); err != nil {
			result = errors.Join(result, fmt.Errorf("workspace %s: %w", item.ID, err))
			continue
		}
		m.initialized[item.ID] = filepath.Clean(item.Path)
		for path, lease := range m.leases {
			if lease.WorkspaceID == item.ID {
				delete(m.leases, path)
			}
		}
	}
	return result
}

func (m *TempDirectoryManager) prepareWorkspaceLocked(workspaceID string) (string, error) {
	ctx, err := m.workspaces.ResolveContext(workspaceID)
	if err != nil {
		return "", err
	}
	root := workspacestate.New(ctx.Root).TempRoot()
	workspaceRoot := filepath.Clean(ctx.Root)
	if m.initialized[workspaceID] != workspaceRoot {
		if err := m.removeWorkspaceTempRootLocked(workspaceID, ctx.Root); err != nil {
			return "", err
		}
		m.initialized[workspaceID] = workspaceRoot
	}
	rooted, err := openRootedPath(m.workspaces, workspaceID, root)
	if err != nil {
		return "", err
	}
	defer rooted.Close()
	if err := rooted.MkdirAll(0700); err != nil {
		return "", err
	}
	return root, nil
}

func (m *TempDirectoryManager) removeLeaseLocked(lease tempDirectoryLease) error {
	rooted, err := openRootedPath(m.workspaces, lease.WorkspaceID, lease.Path)
	if err != nil {
		return err
	}
	defer rooted.Close()
	return rooted.RemoveAll()
}

func (m *TempDirectoryManager) removeWorkspaceTempRootLocked(workspaceID, workspaceRoot string) error {
	path := workspacestate.New(workspaceRoot).TempRoot()
	rooted, err := openRootedPath(m.workspaces, workspaceID, path)
	if err != nil {
		return err
	}
	defer rooted.Close()
	return rooted.RemoveAll()
}
