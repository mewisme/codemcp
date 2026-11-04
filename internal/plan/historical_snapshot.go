package plan

import (
	"bytes"
	"fmt"
	"strings"
)

// UpgradeHistoricalArchive provides lossless source preservation when an
// immutable completed/abandoned record cannot be converted task-for-task.
// Phase IDs, titles, progress, next phase and terminal state stay authoritative;
// no ambiguous historical checkbox is promoted into a synthetic checkpoint.
// This representation must never be used to resume an active plan.
func UpgradeHistoricalArchive(source []byte, name, worktree string) (VersionedDocument, bool, error) {
	if converted, changed, err := UpgradeToCanonical(source, name, worktree); err == nil {
		return converted, changed, nil
	}
	original, err := ParseVersioned(source)
	if err != nil {
		return VersionedDocument{}, false, err
	}
	if original.SchemaVersion() == V2SchemaVersion {
		return VersionedDocument{}, false, validationError(ErrorInvalidFormat, "upgrade", 0, "typed historical plan must pass exact canonical conversion")
	}
	if _, err := original.WithArtifactMetadata(name, worktree); err != nil {
		return VersionedDocument{}, false, err
	}
	if len(original.legacy.phases) == 0 {
		return VersionedDocument{}, false, validationError(ErrorInvalidFormat, "upgrade", 0, "historical plan has no phases")
	}
	previous := original.legacy
	tree := PlanTree{
		Name: name, Title: previous.title, Worktree: worktree,
		Execution:  ExecutionPolicy{Mode: ExecutionPhaseByPhase},
		Scheduling: PlanScheduling{Priority: PriorityP2},
		Phases:     make([]TreePhase, 0, len(previous.phases)),
	}
	var details strings.Builder
	appendSection := func(level int, title, content string) {
		if details.Len() > 0 {
			details.WriteString("\n\n")
		}
		details.WriteString(strings.Repeat("#", level))
		details.WriteString(" ")
		details.WriteString(escapeContentHeadingTitle(title))
		if content != "" {
			details.WriteString("\n\n")
			details.WriteString(content)
		}
	}
	appendSection(1, previous.title,
		"Archived historical plan. Its original source is retained verbatim below. Phase completion and terminal acceptance are preserved; individual task checkpoints were not inferred from ambiguous source checkboxes.")
	for _, phase := range previous.phases {
		status := TaskPending
		if phase.Completed {
			status = TaskCompleted
		} else if previous.status == StatusInProgress && phase.ID == nextHistoricalPhaseID(previous.phases) {
			status = TaskInProgress
		}
		task := TreeTask{
			ID: phase.ID + ".1", Title: "Preserved historical phase record", Status: status,
		}
		tree.Phases = append(tree.Phases, TreePhase{
			ID: phase.ID, Title: phase.Title, Tasks: []TreeTask{task},
		})
		appendSection(2, "Phase "+phase.ID+": "+phase.Title, "Historical phase state is preserved from the original plan.")
		appendSection(3, "Task "+task.ID+": "+task.Title,
			"Refer to the verbatim historical source for the original tasks, acceptance criteria, and supporting details.")
	}
	gateStatus := TaskPending
	if previous.terminalAcceptanceComplete {
		gateStatus = TaskCompleted
	}
	gate := TreeAcceptance{ID: "A1", Title: "Preserved terminal acceptance record", Status: gateStatus}
	tree.Acceptance = []TreeAcceptance{gate}
	appendSection(2, "Final Acceptance", "")
	appendSection(3, "Acceptance A1: "+gate.Title,
		"Terminal acceptance state is preserved from the original plan.")
	raw := string(source)
	fence := historicalMarkdownFence(raw)
	appendSection(2, "Historical source (verbatim)", fence+"markdown\n"+raw+"\n"+fence)
	canonical, err := NewVersionedV2(tree, details.String())
	if err != nil {
		return VersionedDocument{}, false, err
	}
	if original.Status() != canonical.Status() ||
		original.PhaseCount() != canonical.PhaseCount() ||
		original.CompletedPhaseCount() != canonical.CompletedPhaseCount() {
		return VersionedDocument{}, false, fmt.Errorf("historical archive representation failed status/phase parity")
	}
	if expected, has := original.NextPhase(); has {
		got, found := canonical.NextPhase()
		if !found || got.ID != expected.ID {
			return VersionedDocument{}, false, fmt.Errorf("historical archive representation changed next phase")
		}
	}
	return canonical, !bytes.Equal(source, canonical.Render()), nil
}

func nextHistoricalPhaseID(phases []Phase) string {
	for _, phase := range phases {
		if !phase.Completed {
			return phase.ID
		}
	}
	return ""
}

func historicalMarkdownFence(source string) string {
	maxRun, run := 3, 0
	for _, char := range source {
		if char == '~' {
			run++
			if run > maxRun {
				maxRun = run
			}
		} else {
			run = 0
		}
	}
	return strings.Repeat("~", maxRun+1)
}
