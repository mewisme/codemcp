package tools

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"sync"
	"time"

	shellruntime "go.mewis.me/codemcp/internal/runtime/shell"
	"go.mewis.me/codemcp/internal/workspace"
)

type gitLocationContextKey struct{}

var globalGitMutationCoordinator = newGitMutationCoordinator()

func gitMutationOwner(ctx context.Context) string {
	if owner, ok := shellruntime.AgentIdentityFromContext(ctx); ok {
		if owner.Session != "" {
			return "session:" + owner.Session
		}
		return fmt.Sprintf("agent:%s:attempt:%d", owner.ID, owner.Generation)
	}
	if identity := RuntimeStateIdentity(ctx); identity != "" {
		return identity
	}
	return "legacy-session"
}

func gitHasStagedChanges(ctx context.Context, root string) (bool, error) {
	result, err := runGitRaw(ctx, root, "diff", "--cached", "--quiet", "--no-ext-diff")
	if err != nil {
		return false, err
	}
	if result.ExitCode == 0 {
		return false, nil
	}
	if result.ExitCode == 1 {
		return true, nil
	}
	return false, fmt.Errorf("inspect staged Git changes: %s", result.Stderr)
}

type gitMutationCoordinator struct {
	mu      sync.Mutex
	entries map[string]*gitMutationEntry
}

type gitMutationEntry struct {
	permit          chan struct{}
	users           int
	owner           string
	index           []byte
	owned           bool
	baseline        []byte
	baselinePresent bool
	indexPath       string
}

func (c *gitMutationCoordinator) staged(ctx context.Context, loc gitLocation, owner string, stage func() (*gitIndexChange, error)) error {
	if owner == "" {
		owner = "legacy-session"
	}
	index, err := gitIndexPath(ctx, loc)
	if err != nil {
		return err
	}
	prior, exists, err := gitIndexBytes(index)
	if err != nil {
		return err
	}
	stagedChanges, err := gitHasStagedChanges(ctx, loc.RepoRoot)
	if err != nil {
		return err
	}
	c.mu.Lock()
	entry := c.entries[loc.RepoRoot]
	if entry == nil {
		c.mu.Unlock()
		return errors.New("git mutation coordinator lease is unavailable")
	}
	if entry.owner != "" && entry.owner != owner {
		c.mu.Unlock()
		return errors.New("git index is owned by another session")
	}
	if entry.owner == "" && stagedChanges {
		c.mu.Unlock()
		return errors.New("git index contains staged changes without managed ownership")
	}
	if entry.owner != "" && (!entry.owned || !exists || !bytes.Equal(prior, entry.index)) {
		c.mu.Unlock()
		return errors.New("git index changed outside the owning session")
	}
	c.mu.Unlock()
	change, err := stage()
	if err != nil {
		return err
	}
	if change == nil {
		return nil
	}
	c.mu.Lock()
	if entry.owner == "" {
		entry.baseline = append([]byte(nil), change.before...)
		entry.baselinePresent = change.existed
		entry.indexPath = change.path
	}
	entry.owner, entry.index, entry.owned = owner, append([]byte(nil), change.after...), true
	c.mu.Unlock()
	return nil
}

func (c *gitMutationCoordinator) claimCommit(ctx context.Context, loc gitLocation, owner string) error {
	if owner == "" {
		owner = "legacy-session"
	}
	index, err := gitIndexPath(ctx, loc)
	if err != nil {
		return err
	}
	current, exists, err := gitIndexBytes(index)
	if err != nil {
		return err
	}
	stagedChanges, err := gitHasStagedChanges(ctx, loc.RepoRoot)
	if err != nil {
		return err
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	entry := c.entries[loc.RepoRoot]
	if entry == nil {
		if stagedChanges {
			return errors.New("unowned staged Git changes cannot be committed")
		}
		return nil
	}
	if entry.owner != "" && entry.owner != owner {
		return errors.New("git index is owned by another session")
	}
	if entry.owner != "" && (!entry.owned || !exists || !bytes.Equal(current, entry.index)) {
		return errors.New("git index changed outside the owning session")
	}
	if entry.owner == "" && stagedChanges {
		return errors.New("unowned staged Git changes cannot be committed; stage files within the owning session")
	}
	return nil
}

func (c *gitMutationCoordinator) releaseOwnership(root, owner string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if entry := c.entries[root]; entry != nil && entry.owner == owner {
		entry.owner, entry.index, entry.owned = "", nil, false
		entry.baseline, entry.baselinePresent, entry.indexPath = nil, false, ""
	}
}

func newGitMutationCoordinator() *gitMutationCoordinator {
	return &gitMutationCoordinator{entries: make(map[string]*gitMutationEntry)}
}

func (c *gitMutationCoordinator) acquire(ctx context.Context, root string) (func(), error) {
	c.mu.Lock()
	entry := c.entries[root]
	if entry == nil {
		entry = &gitMutationEntry{permit: make(chan struct{}, 1)}
		entry.permit <- struct{}{}
		c.entries[root] = entry
	}
	entry.users++
	c.mu.Unlock()

	releaseReference := func() {
		c.mu.Lock()
		entry.users--
		if entry.users == 0 {
			if entry.owner == "" {
				delete(c.entries, root)
			}
		}
		c.mu.Unlock()
	}
	select {
	case <-ctx.Done():
		releaseReference()
		return nil, ctx.Err()
	case <-entry.permit:
		if err := ctx.Err(); err != nil {
			entry.permit <- struct{}{}
			releaseReference()
			return nil, err
		}
		var once sync.Once
		return func() {
			once.Do(func() {
				entry.permit <- struct{}{}
				releaseReference()
			})
		}, nil
	}
}

func (c *gitMutationCoordinator) wrap(workspaces *workspace.Manager, name string, handler Handler) Handler {
	return func(ctx context.Context, args map[string]any) (Result, error) {
		location, err := resolveGitLocation(ctx, workspaces, args)
		if err != nil {
			return Result{}, err
		}
		release, err := c.acquire(ctx, location.RepoRoot)
		if err != nil {
			return Result{}, err
		}
		defer release()
		owner := gitMutationOwner(ctx)
		c.mu.Lock()
		entry := c.entries[location.RepoRoot]
		heldBy := entry.owner
		c.mu.Unlock()
		if heldBy != "" && name != "git_add" && name != "git_commit" &&
			!(name == "git_reset" && heldBy == owner) {
			return Result{}, errors.New("git index is reserved by a pending managed commit")
		}
		result, err := handler(context.WithValue(ctx, gitLocationContextKey{}, location), args)
		if err == nil && !result.IsError && name == "git_reset" {
			c.releaseOwnership(location.RepoRoot, owner)
		}
		return result, err
	}
}

func (c *gitMutationCoordinator) releaseAgent(identity shellruntime.AgentIdentity) error {
	owner := fmt.Sprintf("agent:%s:attempt:%d", identity.ID, identity.Generation)
	if identity.Session != "" {
		owner = "session:" + identity.Session
	}
	c.mu.Lock()
	var roots []string
	for root, entry := range c.entries {
		if entry.owner == owner {
			roots = append(roots, root)
		}
	}
	c.mu.Unlock()
	var result error
	for _, root := range roots {
		ctx, cancel := context.WithTimeout(context.Background(), 65*time.Second)
		release, err := c.acquire(ctx, root)
		cancel()
		if err != nil {
			result = errors.Join(result, fmt.Errorf("git cleanup %s: %w", root, err))
			continue
		}
		c.mu.Lock()
		entry := c.entries[root]
		var change *gitIndexChange
		if entry != nil && entry.owner == owner && entry.owned {
			change = &gitIndexChange{
				path: entry.indexPath, before: append([]byte(nil), entry.baseline...),
				after: append([]byte(nil), entry.index...), existed: entry.baselinePresent,
			}
		}
		c.mu.Unlock()
		if change != nil {
			if err := change.rollback(); err != nil {
				result = errors.Join(result, fmt.Errorf("git staged index cleanup %s: %w", root, err))
				release()
				continue
			}
		}
		c.releaseOwnership(root, owner)
		release()
	}
	return result
}

func (c *gitMutationCoordinator) rollbackOwnership(root, owner string, change *gitIndexChange) {
	if change == nil {
		return
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if entry := c.entries[root]; entry != nil && entry.owner == owner {
		entry.index = append([]byte(nil), change.before...)
		entry.owned = change.existed
	}
}
