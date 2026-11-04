package plan

import (
	"bytes"
	"fmt"
)

// UpgradeToCanonical is the one-way import boundary for historical plan data.
// No legacy representation is produced by the canonical writer. The caller is
// responsible for an atomic, race-checked replacement only when the plan is
// not held by an execution lease.
func UpgradeToCanonical(source []byte, name, worktree string) (VersionedDocument, bool, error) {
	if err := ValidateName(name); err != nil {
		return VersionedDocument{}, false, err
	}
	if err := ValidateWorktreeID(worktree); err != nil {
		return VersionedDocument{}, false, err
	}
	original, err := ParseVersioned(source)
	if err != nil {
		return VersionedDocument{}, false, err
	}
	if _, err := original.WithArtifactMetadata(name, worktree); err != nil {
		return VersionedDocument{}, false, err
	}
	var tree PlanTree
	var details string
	if original.SchemaVersion() == V2SchemaVersion {
		parsed, err := ParseV2Frontmatter(source, name, worktree)
		if err != nil {
			return VersionedDocument{}, false, err
		}
		tree, details = parsed.Tree, parsed.Details
	} else {
		var report MigrationParityReport
		tree, details, report, err = ConvertLegacyPlan(original.legacy, name, worktree)
		if err != nil {
			return VersionedDocument{}, false, fmt.Errorf("automatic plan conversion rejected by parity validation: %w; blockers=%v", err, report.Blockers)
		}
	}
	canonical, err := NewVersionedV2(tree, details)
	if err != nil {
		return VersionedDocument{}, false, err
	}
	if original.Status() != canonical.Status() ||
		original.PhaseCount() != canonical.PhaseCount() ||
		original.CompletedPhaseCount() != canonical.CompletedPhaseCount() {
		return VersionedDocument{}, false, validationError(ErrorStateRegression, "upgrade", 0, "conversion changed persisted progress")
	}
	if original.SchemaVersion() == V2SchemaVersion {
		before, _ := original.V2Tree()
		after, _ := canonical.V2Tree()
		if len(before.Phases) != len(after.Phases) || len(before.Acceptance) != len(after.Acceptance) {
			return VersionedDocument{}, false, validationError(ErrorStateRegression, "upgrade", 0, "conversion changed plan structure")
		}
		for i, phase := range before.Phases {
			updated := after.Phases[i]
			if phase.ID != updated.ID || phase.Title != updated.Title ||
				len(phase.Tasks) != len(updated.Tasks) || len(phase.Acceptance) != len(updated.Acceptance) {
				return VersionedDocument{}, false, validationError(ErrorStateRegression, "upgrade", 0, "conversion changed phase identity")
			}
			for j, task := range phase.Tasks {
				next := updated.Tasks[j]
				if task.ID != next.ID || task.Title != next.Title || task.Status != next.Status ||
					task.Evidence != next.Evidence || task.BlockedReason != next.BlockedReason {
					return VersionedDocument{}, false, validationError(ErrorStateRegression, "upgrade", 0, "conversion changed task state or evidence")
				}
			}
			for j, gate := range phase.Acceptance {
				next := updated.Acceptance[j]
				if gate.ID != next.ID || gate.Title != next.Title || gate.Status != next.Status ||
					gate.BlockedReason != next.BlockedReason {
					return VersionedDocument{}, false, validationError(ErrorStateRegression, "upgrade", 0, "conversion changed phase acceptance")
				}
			}
		}
		for i, gate := range before.Acceptance {
			next := after.Acceptance[i]
			if gate.ID != next.ID || gate.Title != next.Title || gate.Status != next.Status ||
				gate.BlockedReason != next.BlockedReason {
				return VersionedDocument{}, false, validationError(ErrorStateRegression, "upgrade", 0, "conversion changed final acceptance")
			}
		}
	}
	return canonical, !bytes.Equal(source, canonical.Render()), nil
}
