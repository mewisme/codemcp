package application

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"

	plandoc "go.mewis.me/codemcp/internal/plan"
	"go.mewis.me/codemcp/internal/projectcontext"
)

func validateAuthoredPlanGraph(root *os.Root, target planAuthoringTarget, tree plandoc.PlanTree, mode PlanAuthoringMode, scopeExists bool) error {
	if err := validateAuthoredPlanDependencies(root, target, tree, scopeExists); err != nil {
		return err
	}
	var (
		preview projectcontext.PlanQueuePreview
		err     error
	)
	if mode == PlanCreate {
		preview, err = projectcontext.PreviewPlanQueue(target.workspaceRoot, target.worktreeID, "", nil)
	} else {
		preview, err = projectcontext.PreviewPlanQueueWithScheduling(target.workspaceRoot, target.worktreeID, tree.Name, tree.Scheduling, nil)
	}
	if err != nil {
		return fmt.Errorf("%w: cannot inspect scoped dependency graph: %v", ErrPlanConflict, err)
	}
	if !preview.ScanComplete || preview.DiagnosticCount > 0 {
		return fmt.Errorf("%w: scoped dependency graph is incomplete or invalid: %s", ErrPlanConflict, preview.RecommendationReason)
	}

	state := make(map[string]uint8)
	var visit func(string, []string) error
	visit = func(name string, dependencies []string) error {
		state[name] = 1
		for _, dependency := range dependencies {
			if state[dependency] == 1 {
				return fmt.Errorf("%w: scoped dependency graph contains a cycle through %q", ErrPlanConflict, dependency)
			}
		}
		if err := validateAuthoredPlanDependencies(root, target, plandoc.PlanTree{
			Scheduling: plandoc.PlanScheduling{DependsOn: dependencies},
		}, scopeExists); err != nil {
			return err
		}
		for _, dependency := range dependencies {
			if state[dependency] == 2 {
				continue
			}
			document, found, err := snapshotRootPlan(root, filepath.Join(target.scopeRel, dependency+".md"))
			if err != nil {
				return fmt.Errorf("%w: cannot inspect dependency %q: %v", ErrPlanInvalid, dependency, err)
			}
			if !found {
				document, found, err = snapshotRootPlan(root, filepath.Join(target.scopeRel, plandoc.DoneNamespace(), dependency+".md"))
				if err != nil {
					return fmt.Errorf("%w: cannot inspect dependency %q: %v", ErrPlanInvalid, dependency, err)
				}
			}
			if !found {
				return fmt.Errorf("%w: dependency %q disappeared during graph validation", ErrPlanStale, dependency)
			}
			var next []string
			if dependencyTree, ok := document.V2Tree(); ok {
				next = dependencyTree.Scheduling.DependsOn
			}
			if err := visit(dependency, next); err != nil {
				return err
			}
		}
		state[name] = 2
		return nil
	}
	return visit(tree.Name, tree.Scheduling.DependsOn)
}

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
