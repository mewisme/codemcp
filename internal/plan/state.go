package plan

import (
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
)

func ValidateWorkspaceState(root string) error {
	return validateWorkspaceState(root, true, true, "")
}

func ValidateScopedWorkspaceState(root string, mainWorktree bool) error {
	return validateWorkspaceState(root, mainWorktree, false, "")
}

func ValidateScopedWorkspaceStateForUpdate(root string, mainWorktree bool, targetName string) error {
	if err := ValidateName(targetName); err != nil {
		return err
	}
	return validateWorkspaceState(root, mainWorktree, false, targetName)
}

func validateWorkspaceState(root string, mainWorktree, validateLinkedWorktrees bool, repairTarget string) error {
	info, err := os.Lstat(root)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	if !info.IsDir() || info.Mode()&os.ModeSymlink != 0 {
		return errors.New("workspace plans state must be a real directory")
	}

	entries, err := os.ReadDir(root)
	if err != nil {
		return err
	}
	worktreeID := MainWorktreeID
	if !mainWorktree {
		worktreeID = filepath.Base(root)
	}
	for _, entry := range entries {
		name := entry.Name()
		path := filepath.Join(root, name)
		entryInfo, err := os.Lstat(path)
		if err != nil {
			return err
		}
		if entryInfo.Mode()&os.ModeSymlink != 0 {
			return fmt.Errorf("workspace plans state contains symlink: %s", name)
		}
		if name == DoneNamespace() {
			if !entryInfo.IsDir() {
				return fmt.Errorf("workspace completed-plan archive must be a real directory: %s", name)
			}
			if err := validateDoneDirectory(path, worktreeID); err != nil {
				return err
			}
			continue
		}
		if name == ArchiveNamespace() {
			if !entryInfo.IsDir() {
				return fmt.Errorf("workspace abandoned-plan archive must be a real directory: %s", name)
			}
			if err := validateArchiveDirectory(path, worktreeID); err != nil {
				return err
			}
			continue
		}
		if mainWorktree && name == WorktreeNamespace() {
			if !entryInfo.IsDir() {
				return fmt.Errorf("workspace plan worktree namespace must be a real directory: %s", name)
			}
			if validateLinkedWorktrees {
				if err := validateWorktreeDirectory(path); err != nil {
					return err
				}
			}
			continue
		}
		if !entryInfo.Mode().IsRegular() {
			return fmt.Errorf("workspace plans state contains non-regular entry: %s", name)
		}
		if filepath.Base(path) != name || filepath.Ext(name) != ".md" {
			return fmt.Errorf("workspace plans state contains unsupported plan path: %s", name)
		}
		planName := strings.TrimSuffix(name, ".md")
		if err := ValidateName(planName); err != nil {
			return fmt.Errorf("workspace plans state contains invalid plan name %q: %w", planName, err)
		}
		if entryInfo.Size() > int64(MaxDocumentBytes) {
			return fmt.Errorf("workspace plan %q exceeds size limit", planName)
		}

		file, err := os.Open(path)
		if err != nil {
			return err
		}
		opened, statErr := file.Stat()
		if statErr != nil || !opened.Mode().IsRegular() || !os.SameFile(entryInfo, opened) {
			_ = file.Close()
			if statErr != nil {
				return statErr
			}
			return fmt.Errorf("workspace plan changed while opening: %s", name)
		}
		data, readErr := io.ReadAll(io.LimitReader(file, int64(MaxDocumentBytes)+1))
		closeErr := file.Close()
		if readErr != nil {
			return readErr
		}
		if closeErr != nil {
			return closeErr
		}
		if len(data) > MaxDocumentBytes {
			return fmt.Errorf("workspace plan %q exceeds size limit", planName)
		}
		if planName == repairTarget {
			continue
		}
		document, err := ParseVersioned(data)
		if err != nil {
			return fmt.Errorf("workspace plan %q is invalid: %w", planName, err)
		}
		if err := validateVersionedScope(document, planName, worktreeID); err != nil {
			return fmt.Errorf("workspace plan %q has invalid scope: %w", planName, err)
		}
	}
	return nil
}

func validateDoneDirectory(root, worktreeID string) error {
	entries, err := os.ReadDir(root)
	if err != nil {
		return err
	}
	for _, entry := range entries {
		if entry.IsDir() || entry.Type()&os.ModeSymlink != 0 || !entry.Type().IsRegular() {
			return fmt.Errorf("completed-plan archive contains unsupported entry: %s", entry.Name())
		}
		name := entry.Name()
		if filepath.Ext(name) != ".md" {
			return fmt.Errorf("completed-plan archive contains unsupported plan path: %s", name)
		}
		planName := strings.TrimSuffix(name, ".md")
		if err := ValidateName(planName); err != nil {
			return fmt.Errorf("completed-plan archive contains invalid plan name %q: %w", planName, err)
		}
		data, err := os.ReadFile(filepath.Join(root, name))
		if err != nil {
			return err
		}
		document, err := ParseVersioned(data)
		if err != nil {
			return fmt.Errorf("completed plan %q is invalid: %w", planName, err)
		}
		if document.Status() != StatusCompleted {
			return fmt.Errorf("completed-plan archive contains non-completed plan %q", planName)
		}
		if err := validateVersionedScope(document, planName, worktreeID); err != nil {
			return fmt.Errorf("completed plan %q has invalid scope: %w", planName, err)
		}
	}
	return nil
}

func validateArchiveDirectory(root, worktreeID string) error {
	entries, err := os.ReadDir(root)
	if err != nil {
		return err
	}
	for _, entry := range entries {
		name := entry.Name()
		if entry.IsDir() || entry.Type()&os.ModeSymlink != 0 || !entry.Type().IsRegular() || filepath.Ext(name) != ".md" {
			return fmt.Errorf("abandoned-plan archive contains unsupported entry: %s", name)
		}
		if err := ValidateName(strings.TrimSuffix(name, ".md")); err != nil {
			return fmt.Errorf("abandoned-plan archive contains invalid plan name %q: %w", name, err)
		}
		info, err := entry.Info()
		if err != nil {
			return err
		}
		if info.Size() > int64(MaxDocumentBytes) {
			return fmt.Errorf("abandoned-plan archive entry exceeds size limit: %s", name)
		}
		data, err := os.ReadFile(filepath.Join(root, name))
		if err != nil {
			return err
		}
		document, err := ParseVersioned(data)
		if err != nil {
			return fmt.Errorf("abandoned plan %q is invalid: %w", name, err)
		}
		if err := validateVersionedScope(document, strings.TrimSuffix(name, ".md"), worktreeID); err != nil {
			return fmt.Errorf("abandoned plan %q has invalid scope: %w", name, err)
		}
	}
	return nil
}

func validateWorktreeDirectory(root string) error {
	entries, err := os.ReadDir(root)
	if err != nil {
		return err
	}
	for _, entry := range entries {
		if !entry.IsDir() || entry.Type()&os.ModeSymlink != 0 {
			return fmt.Errorf("workspace plan worktree namespace contains unsupported entry: %s", entry.Name())
		}
		if err := ValidateWorktreeID(entry.Name()); err != nil || entry.Name() == MainWorktreeID {
			return fmt.Errorf("workspace plan worktree namespace contains invalid worktree id: %s", entry.Name())
		}
		if err := validateWorkspaceState(filepath.Join(root, entry.Name()), false, true, ""); err != nil {
			return err
		}
	}
	return nil
}

func validateVersionedScope(document VersionedDocument, name, worktreeID string) error {
	if document.SchemaVersion() != V2SchemaVersion {
		return nil
	}
	_, err := document.WithArtifactMetadata(name, worktreeID)
	return err
}

func EquivalentDocuments(left, right []byte) (bool, error) {
	leftDocument, err := ParseVersioned(left)
	if err != nil {
		return false, err
	}
	rightDocument, err := ParseVersioned(right)
	if err != nil {
		return false, err
	}
	return leftDocument.ContentID() == rightDocument.ContentID(), nil
}
