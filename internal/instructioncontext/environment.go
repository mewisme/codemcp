package instructioncontext

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strings"
)

type EnvironmentOptions struct {
	WorkspaceID    string
	WorkspaceRoot  string
	CWD            string
	EffectiveRoots []string
}

func LoadEnvironmentSnapshot(opts EnvironmentOptions) (EnvironmentSnapshot, error) {
	workspaceID := strings.TrimSpace(opts.WorkspaceID)
	if workspaceID == "" {
		return EnvironmentSnapshot{}, errors.New("workspace id is required")
	}
	workspaceRoot, err := canonicalEnvironmentPath(opts.WorkspaceRoot)
	if err != nil {
		return EnvironmentSnapshot{}, fmt.Errorf("workspace root: %w", err)
	}
	cwdValue := strings.TrimSpace(opts.CWD)
	if cwdValue == "" {
		cwdValue = workspaceRoot
	}
	cwd, err := canonicalEnvironmentPath(cwdValue)
	if err != nil {
		return EnvironmentSnapshot{}, fmt.Errorf("cwd: %w", err)
	}
	roots := normalizeEnvironmentRoots(opts.EffectiveRoots)
	if len(roots) == 0 {
		roots = []string{workspaceRoot}
	}
	if !withinAnyRoot(roots, workspaceRoot) {
		return EnvironmentSnapshot{}, errors.New("workspace root is outside effective roots")
	}
	if !withinAnyRoot(roots, cwd) {
		return EnvironmentSnapshot{}, errors.New("cwd is outside effective roots")
	}
	return EnvironmentSnapshot{
		Platform: runtime.GOOS, OS: runtime.GOOS, Arch: runtime.GOARCH, Go: runtime.Version(), PID: os.Getpid(),
		WorkspaceID: workspaceID, WorkspaceRoot: workspaceRoot, CWD: cwd, EffectiveRoots: roots,
	}, nil
}

func canonicalEnvironmentPath(value string) (string, error) {
	value = strings.TrimSpace(value)
	if value == "" {
		return "", errors.New("path is required")
	}
	absolute, err := filepath.Abs(value)
	if err != nil {
		return "", err
	}
	resolved := filepath.Clean(absolute)
	if canonical, err := filepath.EvalSymlinks(resolved); err == nil {
		resolved = filepath.Clean(canonical)
	}
	return resolved, nil
}

func normalizeEnvironmentRoots(values []string) []string {
	seen := map[string]bool{}
	roots := make([]string, 0, len(values))
	for _, value := range values {
		root, err := canonicalEnvironmentPath(value)
		if err != nil || seen[root] {
			continue
		}
		seen[root] = true
		roots = append(roots, root)
	}
	return roots
}
