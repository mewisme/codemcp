package application

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"

	plandoc "go.mewis.me/codemcp/internal/plan"
)

func validateAuthoredPlanDependencies(root *os.Root, target planAuthoringTarget, tree plandoc.PlanTree, scopeExists bool) error {
	if len(tree.Scheduling.DependsOn) == 0 {
		return nil
	}
	if !scopeExists {
		return fmt.Errorf("%w: dependency plans do not exist in this worktree", ErrPlanInvalid)
	}
	for _, dependency := range tree.Scheduling.DependsOn {
		activePath := filepath.Join(target.scopeRel, dependency+".md")
		donePath := filepath.Join(target.scopeRel, plandoc.DoneNamespace(), dependency+".md")
		abandonedPath := filepath.Join(target.scopeRel, plandoc.ArchiveNamespace(), dependency+".md")
		if _, err := root.Lstat(abandonedPath); err == nil {
			return fmt.Errorf("%w: dependency %q has been abandoned", ErrPlanConflict, dependency)
		} else if !errors.Is(err, os.ErrNotExist) {
			return fmt.Errorf("%w: cannot inspect dependency archive %q: %v", ErrPlanInvalid, dependency, err)
		}
		var candidate plandoc.VersionedDocument
		found := false
		for _, path := range []string{activePath, donePath} {
			document, exists, err := snapshotRootPlan(root, path)
			if err != nil {
				return fmt.Errorf("%w: dependency %q is invalid: %v", ErrPlanInvalid, dependency, err)
			}
			if !exists {
				continue
			}
			if found {
				return fmt.Errorf("%w: dependency %q has ambiguous active and completed artifacts", ErrPlanConflict, dependency)
			}
			candidate = document
			found = true
		}
		if !found {
			return fmt.Errorf("%w: dependency %q is not a canonical plan in the current worktree", ErrPlanInvalid, dependency)
		}
		if _, err := candidate.WithArtifactMetadata(dependency, target.worktreeID); err != nil {
			return fmt.Errorf("%w: dependency %q worktree or artifact identity mismatch", ErrPlanInvalid, dependency)
		}
	}
	return nil
}
