package plan

import (
	"bytes"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"

	"go.mewis.me/codemcp/internal/oslock"
	statepkg "go.mewis.me/codemcp/internal/state"
)

func ReconcileWorkspacePlans(plansRoot string) error {
	plansRoot = filepath.Clean(strings.TrimSpace(plansRoot))
	if plansRoot == "." || plansRoot == "" {
		return errors.New("plans root is required")
	}
	stateRoot := filepath.Dir(plansRoot)
	if err := reconcilePlanScope(plansRoot, MainWorktreeID, stateRoot); err != nil {
		return err
	}
	worktreesRoot := filepath.Join(plansRoot, WorktreeNamespace())
	if _, err := existingRealPlanDirectory(worktreesRoot); err != nil {
		return err
	}
	entries, err := os.ReadDir(worktreesRoot)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	for _, entry := range entries {
		if !entry.IsDir() || entry.Type()&os.ModeSymlink != 0 || ValidateWorktreeID(entry.Name()) != nil || entry.Name() == MainWorktreeID {
			continue
		}
		if err := reconcilePlanScope(filepath.Join(worktreesRoot, entry.Name()), entry.Name(), stateRoot); err != nil {
			return err
		}
	}
	return nil
}

func ArchiveCompletedPlans(plansRoot string) error {
	return ReconcileWorkspacePlans(plansRoot)
}

func reconcilePlanScope(scopeRoot, worktreeID, stateRoot string) error {
	guard, err := tryCanonicalPlanUpgradeGuard(stateRoot, worktreeID)
	if err != nil {
		return err
	}
	if guard == nil {
		return nil
	}
	defer guard.Release()
	return reconcilePlanScopeLocked(scopeRoot, worktreeID)
}

// Coordinate canonicalization with the same cross-runtime owner lock used by
// execution binding. Never rewrite a plan while a live or uncertain epoch
// marker exists; the owner must finish or recover it first.
func tryCanonicalPlanUpgradeGuard(stateRoot, worktreeID string) (*oslock.Lock, error) {
	directory := filepath.Join(stateRoot, "plan-execution-leases")
	if err := os.Mkdir(directory, 0o700); err != nil && !errors.Is(err, os.ErrExist) {
		return nil, err
	}
	info, err := os.Lstat(directory)
	if err != nil || !info.IsDir() || info.Mode()&os.ModeSymlink != 0 {
		return nil, fmt.Errorf("unsafe plan execution lease directory: %w", ErrExecutionBindingConflict)
	}
	marker := filepath.Join(directory, worktreeID+".lease")
	if _, err := os.Lstat(marker); err == nil {
		return nil, nil
	} else if !errors.Is(err, os.ErrNotExist) {
		return nil, err
	}
	path := filepath.Join(directory, worktreeID+".owner.lock")
	lockInfo, err := os.Lstat(path)
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return nil, err
	}
	if lockInfo != nil && (!lockInfo.Mode().IsRegular() || lockInfo.Mode()&os.ModeSymlink != 0) {
		return nil, ErrExecutionBindingConflict
	}
	var guard *oslock.Lock
	var acquired bool
	if lockInfo == nil {
		guard, acquired, err = oslock.TryAcquire(path, oslock.Exclusive)
	} else {
		guard, acquired, err = oslock.TryAcquireExisting(path, oslock.Exclusive)
	}
	if err != nil {
		return nil, err
	}
	if !acquired {
		return nil, nil
	}
	same, err := guard.SameFile(path)
	if err != nil || !same {
		_ = guard.Release()
		return nil, ErrExecutionBindingConflict
	}
	if _, err := os.Lstat(marker); err == nil {
		_ = guard.Release()
		return nil, nil
	} else if !errors.Is(err, os.ErrNotExist) {
		_ = guard.Release()
		return nil, err
	}
	return guard, nil
}

func reconcilePlanScopeLocked(scopeRoot, worktreeID string) error {
	if _, err := existingRealPlanDirectory(scopeRoot); err != nil {
		return err
	}
	entries, err := os.ReadDir(scopeRoot)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	for _, entry := range entries {
		name := entry.Name()
		if entry.IsDir() || entry.Type()&os.ModeSymlink != 0 || !entry.Type().IsRegular() || filepath.Ext(name) != ".md" {
			continue
		}
		planName := strings.TrimSuffix(name, ".md")
		if ValidateName(planName) != nil {
			continue
		}
		source := filepath.Join(scopeRoot, name)
		data, err := os.ReadFile(source)
		if err != nil {
			return err
		}
		document, _, err := UpgradeToCanonical(data, planName, worktreeID)
		if err != nil {
			original, parseErr := ParseVersioned(data)
			if parseErr == nil && original.Status() == StatusCompleted {
				document, _, err = UpgradeHistoricalArchive(data, planName, worktreeID)
			}
		}
		if err != nil {
			continue
		}
		canonical, err := document.WithArtifactMetadata(planName, worktreeID)
		if err != nil {
			continue
		}
		canonicalData := canonical.Render()
		if canonical.Status() != StatusCompleted {
			if !bytes.Equal(data, canonicalData) {
				latest, err := os.ReadFile(source)
				if err != nil {
					return err
				}
				if !bytes.Equal(latest, data) {
					continue
				}
				if err := statepkg.WriteFileAtomic(source, canonicalData, 0o600); err != nil {
					return err
				}
			}
			continue
		}
		latest, err := os.ReadFile(source)
		if err != nil {
			return err
		}
		if !bytes.Equal(latest, data) {
			continue
		}

		doneRoot := filepath.Join(scopeRoot, DoneNamespace())
		if exists, err := existingRealPlanDirectory(doneRoot); err != nil {
			return err
		} else if !exists {
			// The archive is a direct child of the existing scope. MkdirAll
			// would silently follow an attacker-supplied done/ symlink.
			if err := os.Mkdir(doneRoot, 0o700); err != nil {
				return err
			}
		}
		if _, err := existingRealPlanDirectory(doneRoot); err != nil {
			return err
		}
		target := filepath.Join(doneRoot, name)
		if existing, err := os.ReadFile(target); err == nil {
			existingDocument, parseErr := ParseVersioned(existing)
			if parseErr != nil {
				continue
			}
			existingCanonical, metadataErr := existingDocument.WithArtifactMetadata(planName, worktreeID)
			if metadataErr != nil || existingCanonical.Status() != StatusCompleted {
				continue
			}
			if existingCanonical.ContentID() == canonical.ContentID() {
				if !bytes.Equal(existing, existingCanonical.Render()) {
					if err := statepkg.WriteFileAtomic(target, existingCanonical.Render(), 0o600); err != nil {
						return err
					}
				}
				if err := os.Remove(source); err != nil {
					return err
				}
			}
			continue
		} else if !errors.Is(err, os.ErrNotExist) {
			return err
		}
		if err := statepkg.WriteFileAtomic(target, canonicalData, 0o600); err != nil {
			return err
		}
		if err := os.Remove(source); err != nil {
			return err
		}
	}
	if err := reconcileDoneMetadata(filepath.Join(scopeRoot, DoneNamespace()), worktreeID); err != nil {
		return err
	}
	return reconcileAbandonedMetadata(filepath.Join(scopeRoot, ArchiveNamespace()), worktreeID)
}

func reconcileDoneMetadata(doneRoot, worktreeID string) error {
	if _, err := existingRealPlanDirectory(doneRoot); err != nil {
		return err
	}
	entries, err := os.ReadDir(doneRoot)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	for _, entry := range entries {
		if entry.IsDir() || entry.Type()&os.ModeSymlink != 0 || !entry.Type().IsRegular() || filepath.Ext(entry.Name()) != ".md" {
			continue
		}
		name := strings.TrimSuffix(entry.Name(), ".md")
		if ValidateName(name) != nil {
			continue
		}
		path := filepath.Join(doneRoot, entry.Name())
		data, err := os.ReadFile(path)
		if err != nil {
			return err
		}
		document, _, err := UpgradeHistoricalArchive(data, name, worktreeID)
		if err != nil || document.Status() != StatusCompleted {
			continue
		}
		if !bytes.Equal(data, document.Render()) {
			current, err := os.ReadFile(path)
			if err != nil {
				return err
			}
			if !bytes.Equal(current, data) {
				continue
			}
			if err := statepkg.WriteFileAtomic(path, document.Render(), 0o600); err != nil {
				return err
			}
		}
	}
	return nil
}

func reconcileAbandonedMetadata(archiveRoot, worktreeID string) error {
	if _, err := existingRealPlanDirectory(archiveRoot); err != nil {
		return err
	}
	entries, err := os.ReadDir(archiveRoot)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	for _, entry := range entries {
		if !entry.Type().IsRegular() || entry.Type()&os.ModeSymlink != 0 || filepath.Ext(entry.Name()) != ".md" {
			continue
		}
		name := strings.TrimSuffix(entry.Name(), ".md")
		if ValidateName(name) != nil {
			continue
		}
		path := filepath.Join(archiveRoot, entry.Name())
		source, err := os.ReadFile(path)
		if err != nil {
			return err
		}
		canonical, changed, err := UpgradeHistoricalArchive(source, name, worktreeID)
		if err != nil || !changed {
			continue
		}
		current, err := os.ReadFile(path)
		if err != nil {
			return err
		}
		if !bytes.Equal(current, source) {
			continue
		}
		if err := statepkg.WriteFileAtomic(path, canonical.Render(), 0o600); err != nil {
			return err
		}
	}
	return nil
}

// existingRealPlanDirectory rejects a pre-existing symlink at an archive,
// worktree namespace or plan scope boundary. This is a fail-closed shape
// check, not a replacement for OS isolation from hostile same-user writers.
func existingRealPlanDirectory(path string) (bool, error) {
	info, err := os.Lstat(path)
	if errors.Is(err, os.ErrNotExist) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	if !info.IsDir() || info.Mode()&os.ModeSymlink != 0 {
		return false, fmt.Errorf("plan directory must be a real directory: %s", path)
	}
	return true, nil
}
