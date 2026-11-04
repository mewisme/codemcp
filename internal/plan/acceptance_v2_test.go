package plan

import (
	"bytes"
	"strings"
	"testing"
)

func planWithPhaseAcceptance() PlanTree {
	tree := fixturePlanTree()
	tree.Phases[1].Acceptance = []TreeAcceptance{
		{ID: "A1", Title: "Verify stale operation fencing", Status: TaskPending},
		{ID: "A2", Title: "Confirm retry independence", Status: TaskPending},
	}
	return tree
}

func TestV2PhaseAcceptanceDerivesExactStatesAndNextActions(t *testing.T) {
	tree := planWithPhaseAcceptance()
	test := func(want V2PhaseStatus, completedPhases, completedTasks int, kind, phaseID, taskID, gateID string) {
		t.Helper()
		if err := tree.Validate(); err != nil {
			t.Fatalf("invalid tree: %v", err)
		}
		progress := tree.DerivedV2Progress()
		if got := tree.Phases[1].DerivedV2Status(); got != want {
			t.Fatalf("phase state = %q, want %q", got, want)
		}
		if progress.CompletedPhases != completedPhases || progress.CompletedTasks != completedTasks {
			t.Fatalf("wrong progress: %#v; want %d/%d", progress, completedPhases, completedTasks)
		}
		action, ok := tree.NextAction()
		if !ok || action != (V2NextAction{Kind: kind, PhaseID: phaseID, TaskID: taskID, AcceptanceID: gateID}) {
			t.Fatalf("next action = %#v / %t, want %s %s %s %s", action, ok, kind, phaseID, taskID, gateID)
		}
		if progress.NextPhaseID != phaseID || progress.NextTaskID != taskID || progress.NextAcceptanceID != gateID {
			t.Fatalf("next progress projection mismatches action: %#v", progress)
		}
	}
	tree.Phases[1].Tasks[0].Status = TaskPending
	test(V2PhasePending, 1, 2, V2ActionTask, "21", "21.1", "")
	tree.Phases[1].Tasks[0].Status = TaskInProgress
	test(V2PhaseInProgress, 1, 2, V2ActionTask, "21", "21.1", "")
	tree.Phases[1].Tasks[0].Status = TaskBlocked
	tree.Phases[1].Tasks[0].BlockedReason = "waiting for owner token"
	test(V2PhaseBlocked, 1, 2, V2ActionTask, "21", "21.1", "")
	tree.Phases[1].Tasks[0].Status, tree.Phases[1].Tasks[0].BlockedReason = TaskCompleted, ""
	test(V2PhaseInProgress, 1, 3, V2ActionTask, "21", "21.4", "")
	tree.Phases[1].Tasks[1].Status = TaskCompleted
	test(V2PhaseInProgress, 1, 4, V2ActionPhaseAcceptance, "21", "", "A1")
	if tree.DerivedV2Status() != StatusInProgress {
		t.Fatal("all required tasks must not complete phase or plan without acceptance")
	}
	tree.Phases[1].Acceptance[0].Status = TaskBlocked
	tree.Phases[1].Acceptance[0].BlockedReason = "external verification pending"
	test(V2PhaseBlocked, 1, 4, V2ActionPhaseAcceptance, "21", "", "A1")
	tree.Phases[1].Acceptance[0].Status, tree.Phases[1].Acceptance[0].BlockedReason = TaskCompleted, ""
	test(V2PhaseInProgress, 1, 4, V2ActionPhaseAcceptance, "21", "", "A2")
	tree.Phases[1].Acceptance[1].Status = TaskCompleted
	test(V2PhaseCompleted, 2, 4, V2ActionTerminalAcceptance, "", "", "A1")
	if tree.DerivedV2Status() != StatusInProgress {
		t.Fatal("100% phases cannot imply terminal plan completion")
	}
	tree.Acceptance[0].Status = TaskBlocked
	tree.Acceptance[0].BlockedReason = "independent acceptance incomplete"
	test(V2PhaseCompleted, 2, 4, V2ActionTerminalAcceptance, "", "", "A1")
	if tree.DerivedV2Status() != StatusInProgress {
		t.Fatal("blocked terminal acceptance cannot complete plan")
	}
	tree.Acceptance[0].Status, tree.Acceptance[0].BlockedReason = TaskCompleted, ""
	if tree.DerivedV2Status() != StatusCompleted {
		t.Fatal("all phases and terminal gates complete but plan not terminal")
	}
	if _, ok := tree.NextAction(); ok {
		t.Fatal("completed tree exposes a next action")
	}
}

func TestV2PhaseAcceptanceRejectsPrematureAndAmbiguousGates(t *testing.T) {
	cases := map[string]func(*PlanTree){
		"premature phase gate":    func(tree *PlanTree) { tree.Phases[1].Acceptance[0].Status = TaskCompleted },
		"premature terminal gate": func(tree *PlanTree) { tree.Acceptance[0].Status = TaskCompleted },
		"out of order phase gate": func(tree *PlanTree) {
			for index := range tree.Phases[1].Tasks {
				tree.Phases[1].Tasks[index].Status = TaskCompleted
			}
			tree.Phases[1].Acceptance[1].Status = TaskCompleted
		},
		"duplicate phase gate":    func(tree *PlanTree) { tree.Phases[1].Acceptance[1].ID = "A1" },
		"invalid phase gate":      func(tree *PlanTree) { tree.Phases[1].Acceptance[0].ID = "A0" },
		"reason without blocking": func(tree *PlanTree) { tree.Phases[1].Acceptance[0].BlockedReason = "not blocked" },
		"blocked without reason":  func(tree *PlanTree) { tree.Phases[1].Acceptance[0].Status = TaskBlocked },
	}
	for name, change := range cases {
		t.Run(name, func(t *testing.T) {
			tree := planWithPhaseAcceptance()
			change(&tree)
			if err := tree.Validate(); err == nil {
				t.Fatal("malformed phase acceptance accepted")
			}
		})
	}
}

func TestV2PhaseAcceptanceRoundTripAndSpoofedProjection(t *testing.T) {
	tree := planWithPhaseAcceptance()
	for index := range tree.Phases[1].Tasks {
		tree.Phases[1].Tasks[index].Status = TaskCompleted
	}
	details := "## Authentication contract\n\nOwner checks.\n\n## Recovery contract\n\nFenced state."
	canonical, err := NewV2CanonicalDocument(tree, details)
	if err != nil {
		t.Fatal(err)
	}
	parsed, err := ParseV2Frontmatter(canonical.Render(), tree.Name, tree.Worktree)
	if err != nil {
		t.Fatal(err)
	}
	if len(parsed.Tree.Phases[1].Acceptance) != len(tree.Phases[1].Acceptance) ||
		parsed.Tree.Phases[1].Acceptance[0].Title != tree.Phases[1].Acceptance[0].Title ||
		parsed.Tree.Phases[1].Acceptance[0].ID != tree.Phases[1].Acceptance[0].ID ||
		parsed.Tree.Phases[1].Acceptance[0].Status != tree.Phases[1].Acceptance[0].Status ||
		parsed.Progress.NextPhaseID != "21" || parsed.Progress.NextAcceptanceID != "A1" {
		t.Fatalf("phase gates lost or projection changed: %#v", parsed)
	}
	if canonical.Status() != StatusInProgress || canonical.Progress().CompletedPhases != 1 {
		t.Fatal("phase gate pending forged phase completion")
	}
	reencoded, err := NewV2CanonicalDocument(parsed.Tree, parsed.Details)
	if err != nil || !bytes.Equal(reencoded.Render(), canonical.Render()) || reencoded.ContentID() != canonical.ContentID() {
		t.Fatalf("round trip changed canonical representation: %v", err)
	}
	for name, value := range map[string][]byte{
		"status spoof":       bytes.Replace(canonical.Render(), []byte("name: transport-integrity"), []byte("name: transport-integrity\nstatus: completed"), 1),
		"count spoof":        bytes.Replace(canonical.Render(), []byte("name: transport-integrity"), []byte("name: transport-integrity\nprogress:\n  total_phases: 999\n  completed_phases: 1\n  total_tasks: 4\n  completed_tasks: 4"), 1),
		"next action spoof":  bytes.Replace(canonical.Render(), []byte("name: transport-integrity"), []byte("name: transport-integrity\nprogress:\n  total_phases: 2\n  completed_phases: 1\n  total_tasks: 4\n  completed_tasks: 4\n  next_phase_id: \"21\"\n  next_acceptance_id: A9"), 1),
		"phase status spoof": bytes.Replace(canonical.Render(), []byte("title: Recovery contract"), []byte("title: Recovery contract\n      status: completed"), 1),
	} {
		t.Run(name, func(t *testing.T) {
			if _, err := ParseV2Frontmatter(value, tree.Name, tree.Worktree); err == nil {
				t.Fatal("authored metadata spoof bypassed derived state")
			}
		})
	}
	if strings.Contains(string(canonical.Render()), "# Implementation order") {
		t.Fatal("V2 phase gate rendered V1 execution structure")
	}
}

func TestV2PhaseAcceptancePreservesCompletedGateAndPhaseIdentity(t *testing.T) {
	previous := planWithPhaseAcceptance()
	for i := range previous.Phases[1].Tasks {
		previous.Phases[1].Tasks[i].Status = TaskCompleted
	}
	previous.Phases[1].Acceptance[0].Status = TaskCompleted
	current := previous
	current.Phases = append([]TreePhase(nil), previous.Phases...)
	current.Phases[1] = previous.Phases[1]
	current.Phases[1].Acceptance = append([]TreeAcceptance(nil), previous.Phases[1].Acceptance...)
	current.Phases[1].Acceptance[1].Status = TaskCompleted
	if err := ValidatePlanTreeUpdate(previous, current); err != nil {
		t.Fatalf("legal final phase gate completion rejected: %v", err)
	}
	changed := previous
	changed.Phases = append([]TreePhase(nil), previous.Phases...)
	changed.Phases[1] = previous.Phases[1]
	changed.Phases[1].Acceptance = append([]TreeAcceptance(nil), previous.Phases[1].Acceptance...)
	changed.Phases[1].Acceptance[0].Title = "Changed accepted contract"
	if err := ValidatePlanTreeUpdate(previous, changed); !IsErrorCode(err, ErrorStateRegression) {
		t.Fatalf("accepted gate mutated without rejection: %v", err)
	}
	previous = current
	current = previous
	current.Phases = append([]TreePhase(nil), previous.Phases...)
	current.Phases[1] = previous.Phases[1]
	current.Phases[1].Acceptance = append([]TreeAcceptance(nil), previous.Phases[1].Acceptance...)
	current.Phases[1].Acceptance = append(current.Phases[1].Acceptance, TreeAcceptance{ID: "A3", Title: "Reopened phase", Status: TaskPending})
	if err := ValidatePlanTreeUpdate(previous, current); !IsErrorCode(err, ErrorStateRegression) {
		t.Fatalf("completed phase reopened without rejection: %v", err)
	}
}

func TestV2StartedAcceptanceContractsCannotBeBypassedByStructuralEdits(t *testing.T) {
	makeStarted := func() PlanTree {
		tree := planWithPhaseAcceptance()
		for index := range tree.Phases[1].Tasks {
			tree.Phases[1].Tasks[index].Status = TaskCompleted
		}
		return tree
	}
	for name, edit := range map[string]func(*PlanTree){
		"remove phase gates":     func(tree *PlanTree) { tree.Phases[1].Acceptance = nil },
		"remove last phase gate": func(tree *PlanTree) { tree.Phases[1].Acceptance = tree.Phases[1].Acceptance[:1] },
		"rename phase gate":      func(tree *PlanTree) { tree.Phases[1].Acceptance[0].Title = "Different acceptance contract" },
		"swap phase gates": func(tree *PlanTree) {
			tree.Phases[1].Acceptance[0], tree.Phases[1].Acceptance[1] = tree.Phases[1].Acceptance[1], tree.Phases[1].Acceptance[0]
		},
	} {
		t.Run(name, func(t *testing.T) {
			previous := makeStarted()
			next := makeStarted()
			next.Phases[1].Acceptance = append([]TreeAcceptance(nil), next.Phases[1].Acceptance...)
			edit(&next)
			if err := ValidatePlanTreeUpdate(previous, next); !IsErrorCode(err, ErrorStateRegression) {
				t.Fatalf("structural gate bypass allowed: %v", err)
			}
		})
	}
	previous := makeStarted()
	for index := range previous.Phases[1].Acceptance {
		previous.Phases[1].Acceptance[index].Status = TaskCompleted
	}
	if previous.DerivedV2Status() != StatusInProgress {
		t.Fatal("terminal acceptance must still be outstanding")
	}
	next := previous
	next.Acceptance = append([]TreeAcceptance(nil), previous.Acceptance...)
	next.Acceptance[0].Title = "Different terminal gate"
	if err := ValidatePlanTreeUpdate(previous, next); !IsErrorCode(err, ErrorStateRegression) {
		t.Fatalf("replaced terminal acceptance contract was accepted: %v", err)
	}
	next = previous
	next.Acceptance = []TreeAcceptance{{ID: "A2", Title: "Replacement terminal requirement", Status: TaskCompleted}}
	if err := ValidatePlanTreeUpdate(previous, next); !IsErrorCode(err, ErrorStateRegression) {
		t.Fatalf("replaced terminal gate forged completion: %v", err)
	}
}
