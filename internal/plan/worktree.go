package plan

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"path/filepath"
	"strings"
	"sync"

	gitpkg "go.mewis.me/codemcp/internal/git"
)

const (
	MainWorktreeID    = "main"
	worktreeIDPrefix  = "wt_"
	worktreeHashBytes = 16
	worktreeNamespace = "worktrees"
	doneNamespace     = "done"
	archiveNamespace  = "archive"
)

type Worktree struct {
	ID   string
	Root string
}

func (w Worktree) IsMain() bool { return w.ID == MainWorktreeID }

func ResolveWorktree(ctx context.Context, workspaceRoot, path string) (Worktree, error) {
	workspaceRoot = filepath.Clean(strings.TrimSpace(workspaceRoot))
	path = filepath.Clean(strings.TrimSpace(path))
	if workspaceRoot == "." || workspaceRoot == "" {
		return Worktree{}, errors.New("workspace root is required")
	}
	if path == "." || path == "" {
		path = workspaceRoot
	}

	workspaceCommonResult, err := gitpkg.Run(ctx, workspaceRoot, "rev-parse", "--path-format=absolute", "--git-common-dir")
	if err != nil {
		return Worktree{}, err
	}
	if workspaceCommonResult.ExitCode != 0 || strings.TrimSpace(workspaceCommonResult.Stdout) == "" {
		return Worktree{ID: MainWorktreeID, Root: workspaceRoot}, nil
	}
	workspaceCommonDir := filepath.Clean(strings.TrimSpace(workspaceCommonResult.Stdout))

	topLevel, err := gitpkg.Run(ctx, path, "rev-parse", "--show-toplevel")
	if err != nil {
		return Worktree{}, err
	}
	if topLevel.ExitCode != 0 || strings.TrimSpace(topLevel.Stdout) == "" {
		return Worktree{ID: MainWorktreeID, Root: workspaceRoot}, nil
	}

	gitDirResult, err := gitpkg.OrThrow(ctx, path, "rev-parse", "--path-format=absolute", "--git-dir")
	if err != nil {
		return Worktree{}, fmt.Errorf("resolve git worktree directory: %w", err)
	}
	commonDirResult, err := gitpkg.OrThrow(ctx, path, "rev-parse", "--path-format=absolute", "--git-common-dir")
	if err != nil {
		return Worktree{}, fmt.Errorf("resolve git common directory: %w", err)
	}
	gitDir := filepath.Clean(strings.TrimSpace(gitDirResult.Stdout))
	commonDir := filepath.Clean(strings.TrimSpace(commonDirResult.Stdout))
	if commonDir != workspaceCommonDir {
		return Worktree{ID: MainWorktreeID, Root: workspaceRoot}, nil
	}
	relative, err := filepath.Rel(commonDir, gitDir)
	if err != nil {
		return Worktree{}, fmt.Errorf("relativize git worktree directory: %w", err)
	}
	if relative == "." {
		return Worktree{ID: MainWorktreeID, Root: filepath.Clean(strings.TrimSpace(topLevel.Stdout))}, nil
	}
	if filepath.IsAbs(relative) || relative == ".." || strings.HasPrefix(relative, ".."+string(filepath.Separator)) {
		return Worktree{}, errors.New("git worktree directory escapes the common git directory")
	}
	normalized := filepath.ToSlash(filepath.Clean(relative))
	hash := sha256.Sum256([]byte("codemcp-plan-worktree-v1\x00" + normalized))
	id := worktreeIDPrefix + hex.EncodeToString(hash[:worktreeHashBytes])
	return Worktree{ID: id, Root: filepath.Clean(strings.TrimSpace(topLevel.Stdout))}, nil
}

func ValidateWorktreeID(id string) error {
	id = strings.TrimSpace(id)
	if id == MainWorktreeID {
		return nil
	}
	if !strings.HasPrefix(id, worktreeIDPrefix) || len(id) != len(worktreeIDPrefix)+worktreeHashBytes*2 {
		return errors.New("invalid plan worktree id")
	}
	if _, err := hex.DecodeString(strings.TrimPrefix(id, worktreeIDPrefix)); err != nil {
		return errors.New("invalid plan worktree id")
	}
	return nil
}

func ScopeDirectory(id string) (string, error) {
	id = strings.TrimSpace(id)
	if id == "" {
		id = MainWorktreeID
	}
	if err := ValidateWorktreeID(id); err != nil {
		return "", err
	}
	if id == MainWorktreeID {
		return "plans", nil
	}
	return filepath.Join("plans", worktreeNamespace, id), nil
}

func DoneDirectory(id string) (string, error) {
	scope, err := ScopeDirectory(id)
	if err != nil {
		return "", err
	}
	return filepath.Join(scope, doneNamespace), nil
}

// ArchiveDirectory holds explicitly abandoned plans, distinct from completed plans.
func ArchiveDirectory(id string) (string, error) {
	scope, err := ScopeDirectory(id)
	if err != nil {
		return "", err
	}
	return filepath.Join(scope, archiveNamespace), nil
}

func WorktreeNamespace() string { return worktreeNamespace }
func DoneNamespace() string     { return doneNamespace }
func ArchiveNamespace() string  { return archiveNamespace }

type WorktreeBinding struct {
	WorkspaceID string
	WorktreeID  string
}

type WorktreeManager struct {
	mu       sync.Mutex
	bindings map[string]WorktreeBinding
}

func NewWorktreeManager() *WorktreeManager {
	return &WorktreeManager{bindings: map[string]WorktreeBinding{}}
}

func (m *WorktreeManager) Bind(sessionKey string, binding WorktreeBinding) error {
	if m == nil {
		return errors.New("plan worktree manager is unavailable")
	}
	sessionKey = strings.TrimSpace(sessionKey)
	binding.WorkspaceID = strings.TrimSpace(binding.WorkspaceID)
	binding.WorktreeID = strings.TrimSpace(binding.WorktreeID)
	if sessionKey == "" || binding.WorkspaceID == "" {
		return errors.New("plan worktree session and workspace are required")
	}
	if err := ValidateWorktreeID(binding.WorktreeID); err != nil {
		return err
	}
	key := executionBindingKey(sessionKey, binding.WorkspaceID)
	m.mu.Lock()
	m.bindings[key] = binding
	m.mu.Unlock()
	return nil
}

func (m *WorktreeManager) Lookup(sessionKey, workspaceID string) (WorktreeBinding, bool) {
	if m == nil {
		return WorktreeBinding{}, false
	}
	key := executionBindingKey(strings.TrimSpace(sessionKey), strings.TrimSpace(workspaceID))
	if key == "" {
		return WorktreeBinding{}, false
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	binding, ok := m.bindings[key]
	return binding, ok
}

type worktreeContextKey struct{}

func WithWorktreeID(ctx context.Context, id string) context.Context {
	return context.WithValue(ctx, worktreeContextKey{}, strings.TrimSpace(id))
}

func WorktreeIDFromContext(ctx context.Context) string {
	if ctx == nil {
		return ""
	}
	value, _ := ctx.Value(worktreeContextKey{}).(string)
	return strings.TrimSpace(value)
}
