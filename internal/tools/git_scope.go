package tools

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"

	gitexec "go.mewis.me/codemcp/internal/git"
	"go.mewis.me/codemcp/internal/workspace"
)

// gitPaths decodes Git's NUL-delimited path output without rewriting spaces.
// A truncated listing must fail closed rather than authorize a partial set.
func gitPaths(raw string) ([]string, error) {
	if raw == "" {
		return nil, nil
	}
	if strings.HasPrefix(raw, "[output truncated") || !strings.HasSuffix(raw, "\x00") {
		return nil, errors.New("git pathname listing is incomplete")
	}
	paths := strings.Split(strings.TrimSuffix(raw, "\x00"), "\x00")
	for _, p := range paths {
		clean := filepath.Clean(filepath.FromSlash(p))
		if p == "" || filepath.IsAbs(clean) || clean == ".." || strings.HasPrefix(clean, ".."+string(filepath.Separator)) {
			return nil, fmt.Errorf("unsafe Git pathname %q", p)
		}
	}
	return paths, nil
}

func isWithinGitDir(base, path string) bool {
	rel, err := filepath.Rel(base, path)
	return err == nil && rel != ".." && !filepath.IsAbs(rel) && !strings.HasPrefix(rel, ".."+string(filepath.Separator))
}

// gitMutationPaths expands recursive directory arguments into validated
// literal index paths. Tracked deletions are included in ls-files --cached.
func gitMutationPaths(ctx context.Context, workspaces *workspace.Manager, loc gitLocation, inputs []string, all bool, source string) ([]string, error) {
	listingArgs := []string{"ls-files", "--cached", "--full-name", "-z"}
	if source == "" {
		listingArgs = []string{"ls-files", "--cached", "--others", "--exclude-standard", "--full-name", "-z"}
	}
	list, err := runGit(ctx, loc.RepoRoot, listingArgs...)
	if err != nil {
		return nil, err
	}
	candidates, err := gitPaths(list.Stdout)
	if err != nil {
		return nil, err
	}
	if source != "" {
		tree, err := runGit(ctx, loc.RepoRoot, "ls-tree", "-r", "--name-only", "-z", source)
		if err != nil {
			return nil, err
		}
		more, err := gitPaths(tree.Stdout)
		if err != nil {
			return nil, err
		}
		candidates = append(candidates, more...)
	}
	parents := []string{loc.CWD}
	if !all {
		parents = nil
		for i, input := range inputs {
			if strings.TrimSpace(input) == "" || strings.HasPrefix(input, ":") || strings.ContainsRune(input, 0) {
				return nil, fmt.Errorf("files[%d]: invalid Git path", i)
			}
			resolved, err := workspaces.ResolvePath(loc.Workspace.ID, loc.CWD, input, false)
			if err != nil {
				return nil, fmt.Errorf("files[%d]: %w", i, err)
			}
			if !isWithinGitDir(loc.RepoRoot, resolved) {
				return nil, fmt.Errorf("files[%d]: path is outside repository", i)
			}
			parents = append(parents, resolved)
		}
	}
	matched := make([]bool, len(parents))
	seen := map[string]bool{}
	var paths []string
	for _, candidate := range candidates {
		absolute := filepath.Join(loc.RepoRoot, filepath.FromSlash(candidate))
		if !isWithinGitDir(loc.RepoRoot, absolute) {
			return nil, fmt.Errorf("git pathname escapes repository: %s", candidate)
		}
		selected := false
		for i, parent := range parents {
			if isWithinGitDir(parent, absolute) {
				matched[i] = true
				selected = true
			}
		}
		if !selected || seen[candidate] {
			continue
		}
		// A recursive parent alone does not authorize a symlink to another root.
		if _, err := workspaces.ResolvePath(loc.Workspace.ID, loc.RepoRoot, absolute, false); err != nil {
			return nil, fmt.Errorf("git target %q: %w", candidate, err)
		}
		seen[candidate] = true
		paths = append(paths, candidate)
	}
	if !all {
		for i, yes := range matched {
			if !yes {
				return nil, fmt.Errorf("files[%d]: no tracked or untracked paths matched %q", i, inputs[i])
			}
		}
	}
	return paths, nil
}

func gitLiteralPathspecInput(paths []string) []byte {
	var data []byte
	for _, p := range paths {
		data = append(data, ":(literal)"...)
		data = append(data, p...)
		data = append(data, 0)
	}
	return data
}

func runGitOptions(ctx context.Context, cwd string, opts gitexec.Options, args ...string) (gitexec.Result, error) {
	if err := workspace.ValidateGitOperationContext(ctx, args); err != nil {
		return gitexec.Result{}, err
	}
	runCtx, cancel := context.WithTimeout(ctx, gitTimeout)
	defer cancel()
	result, err := gitexec.OrThrowWithOptions(runCtx, cwd, opts, args...)
	if errors.Is(runCtx.Err(), context.DeadlineExceeded) {
		return gitexec.Result{}, fmt.Errorf("git timed out after %s", gitTimeout)
	}
	return result, err
}

func gitIndexPath(ctx context.Context, loc gitLocation) (string, error) {
	r, err := runGit(ctx, loc.RepoRoot, "rev-parse", "--git-path", "index")
	if err != nil {
		return "", err
	}
	if r.Stdout == "" {
		return "", errors.New("git did not resolve index")
	}
	if filepath.IsAbs(r.Stdout) {
		return filepath.Clean(r.Stdout), nil
	}
	return filepath.Clean(filepath.Join(loc.RepoRoot, r.Stdout)), nil
}

func gitIndexBytes(path string) ([]byte, bool, error) {
	info, err := os.Lstat(path)
	if errors.Is(err, os.ErrNotExist) {
		return nil, false, nil
	}
	if err != nil {
		return nil, false, err
	}
	if !info.Mode().IsRegular() {
		return nil, false, errors.New("git index is not a regular file")
	}
	data, err := os.ReadFile(path)
	return data, true, err
}

func gitIndexEquals(path string, expected []byte, present bool) error {
	current, ok, err := gitIndexBytes(path)
	if err != nil {
		return err
	}
	if ok != present || !bytes.Equal(current, expected) {
		return errors.New("git index changed during operation")
	}
	return nil
}

func preserveGitIndexMode(path string, lock *os.File) error {
	info, err := os.Stat(path)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	if !info.Mode().IsRegular() {
		return errors.New("git index is not a regular file")
	}
	return lock.Chmod(info.Mode().Perm())
}

// Publish through Git's standard index.lock. The file is never truncated or
// reset in place, and a competing lock is rejected.
func gitPublishIndex(path string, next []byte, prior []byte, priorPresent bool) error {
	lock, err := os.OpenFile(path+".lock", os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
	if err != nil {
		return fmt.Errorf("git index is locked: %w", err)
	}
	defer os.Remove(path + ".lock")
	if err := gitIndexEquals(path, prior, priorPresent); err != nil {
		_ = lock.Close()
		return err
	}
	if err := preserveGitIndexMode(path, lock); err != nil {
		_ = lock.Close()
		return err
	}
	if _, err := lock.Write(next); err != nil {
		_ = lock.Close()
		return err
	}
	if err := lock.Sync(); err != nil {
		_ = lock.Close()
		return err
	}
	if err := lock.Close(); err != nil {
		return err
	}
	return os.Rename(path+".lock", path)
}

type gitIndexChange struct {
	path          string
	before, after []byte
	existed       bool
}

func (g *gitIndexChange) rollback() error {
	if g == nil {
		return nil
	}
	lock, err := os.OpenFile(g.path+".lock", os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
	if err != nil {
		return err
	}
	defer os.Remove(g.path + ".lock")
	// Fail closed even if only index metadata changed: extensions, sparse
	// state and resolve-undo cannot be compared safely via ls-files alone.
	if err := gitIndexEquals(g.path, g.after, true); err != nil {
		_ = lock.Close()
		return err
	}
	if err := preserveGitIndexMode(g.path, lock); err != nil {
		_ = lock.Close()
		return err
	}
	if !g.existed {
		_ = lock.Close()
		return os.Remove(g.path)
	}
	if _, err := lock.Write(g.before); err != nil {
		_ = lock.Close()
		return err
	}
	if err := lock.Sync(); err != nil {
		_ = lock.Close()
		return err
	}
	if err := lock.Close(); err != nil {
		return err
	}
	return os.Rename(g.path+".lock", g.path)
}

// gitStageValidated stages through an isolated alternate index. Failed
// staging leaves the actual index unchanged; publication uses index.lock.
func gitStageValidated(ctx context.Context, workspaces *workspace.Manager, loc gitLocation, paths []string) (*gitIndexChange, error) {
	if len(paths) == 0 {
		return nil, nil
	}
	if err := gitRejectExternalFilters(ctx, loc.RepoRoot, paths); err != nil {
		return nil, err
	}
	index, err := gitIndexPath(ctx, loc)
	if err != nil {
		return nil, err
	}
	if _, err := workspaces.ResolvePath(loc.Workspace.ID, loc.RepoRoot, index, false); err != nil {
		return nil, fmt.Errorf("git index escapes authorized roots: %w", err)
	}
	before, hadIndex, err := gitIndexBytes(index)
	if err != nil {
		return nil, err
	}
	temp, err := os.CreateTemp(filepath.Dir(index), ".codemcp-stage-*")
	if err != nil {
		return nil, err
	}
	name := temp.Name()
	defer os.Remove(name)
	if hadIndex {
		if _, err := temp.Write(before); err != nil {
			_ = temp.Close()
			return nil, err
		}
	}
	if err := temp.Close(); err != nil {
		return nil, err
	}
	if !hadIndex {
		if err := os.Remove(name); err != nil {
			return nil, err
		}
	}
	_, err = runGitOptions(ctx, loc.RepoRoot, gitexec.Options{IndexFile: name, Input: gitLiteralPathspecInput(paths)},
		"add", "-A", "--pathspec-from-file=-", "--pathspec-file-nul")
	if err != nil {
		return nil, fmt.Errorf("git staging failed without changing the active index: %w", err)
	}
	after, ok, err := gitIndexBytes(name)
	if err != nil {
		return nil, err
	}
	if !ok {
		return nil, errors.New("alternate Git index was not written")
	}
	if err := gitPublishIndex(index, after, before, hadIndex); err != nil {
		return nil, fmt.Errorf("cannot publish staged index: %w", err)
	}
	return &gitIndexChange{path: index, before: before, after: after, existed: hadIndex}, nil
}

func gitValidateStaged(ctx context.Context, workspaces *workspace.Manager, loc gitLocation) error {
	r, err := runGit(ctx, loc.RepoRoot, "diff", "--cached", "--name-only", "--no-ext-diff", "--no-textconv", "-z")
	if err != nil {
		return err
	}
	paths, err := gitPaths(r.Stdout)
	if err != nil {
		return err
	}
	for _, name := range paths {
		absolute := filepath.Join(loc.RepoRoot, filepath.FromSlash(name))
		if !isWithinGitDir(loc.CWD, absolute) {
			return fmt.Errorf("pre-staged Git path outside selected directory: %s", name)
		}
		if _, err := workspaces.ResolvePath(loc.Workspace.ID, loc.RepoRoot, absolute, false); err != nil {
			return fmt.Errorf("pre-staged Git path %s escapes authorized roots: %w", name, err)
		}
	}
	return nil
}

// A configured filter is executable only when a selected path activates it.
// Check the selected paths instead of rejecting unrelated system-wide Git LFS.
func gitRejectExternalFilters(ctx context.Context, repoRoot string, paths []string) error {
	if len(paths) == 0 {
		return nil
	}
	r, err := runGitRaw(ctx, repoRoot, "config", "--name-only", "--get-regexp", `^filter\..*\.(clean|smudge|process)$`)
	if err != nil {
		return err
	}
	if r.ExitCode == 1 {
		return nil
	}
	if r.ExitCode != 0 {
		return fmt.Errorf("inspect Git filter configuration: %s", r.Stderr)
	}
	if strings.TrimSpace(r.Stdout) == "" {
		return nil
	}
	var input []byte
	for _, path := range paths {
		input = append(input, path...)
		input = append(input, 0)
	}
	attributes, err := runGitOptions(ctx, repoRoot, gitexec.Options{Input: input}, "check-attr", "-z", "--stdin", "filter")
	if err != nil {
		return fmt.Errorf("inspect Git filter attributes: %w", err)
	}
	values := strings.Split(attributes.Stdout, "\x00")
	if len(values) == 0 || values[len(values)-1] != "" || (len(values)-1)%3 != 0 {
		return errors.New("Git filter attribute listing is incomplete")
	}
	if (len(values)-1)/3 != len(paths) {
		return errors.New("Git filter attribute listing does not match selected paths")
	}
	for index := 0; index < len(paths); index++ {
		if values[index*3] != paths[index] || values[index*3+1] != "filter" {
			return errors.New("Git filter attribute listing does not match selected paths")
		}
		filter := values[index*3+2]
		if filter != "" && filter != "unspecified" && filter != "unset" {
			return fmt.Errorf("managed Git add/restore refuses configured external filter for %q; use an explicitly approved shell workflow", paths[index])
		}
	}
	return nil
}

// Branch switches, reset, stash and pull mutate the repository as a whole,
// even when invoked from a subdirectory. Never imply their effect is scoped
// by the caller's path. Validate the present tree before the broad action.
func gitValidateRepositoryMutation(ctx context.Context, workspaces *workspace.Manager, loc gitLocation, revision string) error {
	if filepath.Clean(loc.CWD) != filepath.Clean(loc.RepoRoot) {
		return errors.New("repository-wide Git mutation requires selecting the repository root")
	}
	paths, err := gitMutationPaths(ctx, workspaces, loc, nil, true, revision)
	if err != nil {
		return err
	}
	return gitRejectExternalFilters(ctx, loc.RepoRoot, paths)
}
