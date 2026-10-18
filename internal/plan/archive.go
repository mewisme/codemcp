package plan

import (
	"bytes"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"

	statepkg "go.mewis.me/codemcp/internal/state"
)

func ReconcileWorkspacePlans(plansRoot string) error {
	plansRoot = filepath.Clean(strings.TrimSpace(plansRoot))
	if plansRoot == "." || plansRoot == "" {
		return errors.New("plans root is required")
	}
	if err := reconcilePlanScope(plansRoot, MainWorktreeID); err != nil {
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
		if err := reconcilePlanScope(filepath.Join(worktreesRoot, entry.Name()), entry.Name()); err != nil {
			return err
		}
	}
	return nil
}

func ArchiveCompletedPlans(plansRoot string) error {
	return ReconcileWorkspacePlans(plansRoot)
}

func reconcilePlanScope(scopeRoot, worktreeID string) error {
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
		document, err := ParseVersioned(data)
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
				if err := statepkg.WriteFileAtomic(source, canonicalData, 0o600); err != nil {
					return err
				}
			}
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
	return reconcileDoneMetadata(filepath.Join(scopeRoot, DoneNamespace()), worktreeID)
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
		document, err := ParseVersioned(data)
		if err != nil || document.Status() != StatusCompleted {
			continue
		}
		canonical, err := document.WithArtifactMetadata(name, worktreeID)
		if err != nil {
			continue
		}
		if !bytes.Equal(data, canonical.Render()) {
			if err := statepkg.WriteFileAtomic(path, canonical.Render(), 0o600); err != nil {
				return err
			}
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
