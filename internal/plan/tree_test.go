package plan

import (
	"strings"
	"testing"
)

func fixturePlanTree() PlanTree {
	return PlanTree{
		Name:     "transport-integrity",
		Title:    "Transport integrity",
		Overview: "Verify transport authentication and recovery.",
		Worktree: MainWorktreeID,
		Phases: []TreePhase{
			{
				ID: "1A", Title: "Authorization contract",
				Tasks: []TreeTask{
					{ID: "1A.1", Title: "Validate operation scope", Status: TaskCompleted, DetailsRef: "authentication-contract"},
					{ID: "1A.3", Title: "Verify denied requests", Status: TaskCompleted},
				},
			},
			{
				ID: "21", Title: "Recovery contract", Overview: "Preserve stale-run fencing.",
				Tasks: []TreeTask{
					{ID: "21.1", Title: "Reproduce stale request", Status: TaskInProgress, DetailsRef: "recovery-contract"},
					{ID: "21.4", Title: "Test safe recovery", Status: TaskPending},
				},
			},
		},
		Acceptance: []TreeAcceptance{{ID: "A1", Title: "Transport safety verified", Status: TaskPending}},
	}
}

func TestTypedPlanTreeAcceptsStableNonSequentialIDsAndExecutionModes(t *testing.T) {
	tree := fixturePlanTree()
	if err := tree.Validate(); err != nil {
		t.Fatalf("valid tree: %v", err)
	}
	if mode := tree.Execution.EffectiveMode(); mode != ExecutionPhaseByPhase {
		t.Fatalf("default mode = %q, want %q", mode, ExecutionPhaseByPhase)
	}
	phase, task, found := tree.NextIncompleteTask()
	if !found || phase != "21" || task != "21.1" {
		t.Fatalf("next incomplete = (%q, %q, %v)", phase, task, found)
	}
	tree.Phases[0].ID = "1"
	tree.Phases[0].Tasks[0].ID = "1.1"
	tree.Phases[0].Tasks[1].ID = "1.3"
	if err := tree.Validate(); err != nil {
		t.Fatalf("numeric phase identity: %v", err)
	}
	tree.Execution.Mode = ExecutionUntilTimeout
	if err := tree.Validate(); err != nil {
		t.Fatalf("opt-in execution mode: %v", err)
	}
	tree.Execution.Mode = ExecutionMode("unlimited")
	if err := tree.Validate(); !IsErrorCode(err, ErrorInvalidFormat) {
		t.Fatalf("invalid mode error = %v", err)
	}
}

func TestTypedPlanTreeDoesNotRequireMarkdownPhaseHeadings(t *testing.T) {
	tree := fixturePlanTree()
	tree.Overview = "Describe canonical runtime semantics without separate progress or phase headings."
	if err := tree.Validate(); err != nil {
		t.Fatalf("structure-only plan: %v", err)
	}
	if strings.Contains(tree.Overview, "Implementation order") || strings.Contains(tree.Overview, "## Phase") {
		t.Fatal("domain overview unexpectedly depends on Markdown phase tracking")
	}
}

func TestTypedPlanTreeRejectsDuplicateInvalidAndCrossPhaseTaskIDs(t *testing.T) {
	tests := []struct {
		name   string
		change func(*PlanTree)
	}{
		{"duplicate phase identity", func(tree *PlanTree) { tree.Phases[1].ID = tree.Phases[0].ID }},
		{"invalid phase identity", func(tree *PlanTree) { tree.Phases[1].ID = "21bad" }},
		{"duplicate task identity", func(tree *PlanTree) { tree.Phases[1].Tasks[1].ID = tree.Phases[1].Tasks[0].ID }},
		{"wrong parent phase", func(tree *PlanTree) { tree.Phases[1].Tasks[0].ID = "1A.5" }},
		{"non-positive task suffix", func(tree *PlanTree) { tree.Phases[1].Tasks[0].ID = "21.0" }},
		{"unstable numeric prefix", func(tree *PlanTree) { tree.Phases[1].Tasks[0].ID = "21.01" }},
		{"invalid detail reference", func(tree *PlanTree) { tree.Phases[1].Tasks[0].DetailsRef = "Phase 21" }},
		{"duplicate acceptance", func(tree *PlanTree) { tree.Acceptance = append(tree.Acceptance, tree.Acceptance[0]) }},
		{"invalid acceptance ID", func(tree *PlanTree) { tree.Acceptance[0].ID = "A0" }},
		{"empty task group", func(tree *PlanTree) { tree.Phases[1].Tasks = nil }},
		{"empty acceptance gates", func(tree *PlanTree) { tree.Acceptance = nil }},
		{"too many phases", func(tree *PlanTree) {
			original := tree.Phases[1]
			for i := len(tree.Phases); i <= MaxPhaseCount; i++ {
				tree.Phases = append(tree.Phases, original)
			}
		}},
		{"invalid worktree", func(tree *PlanTree) { tree.Worktree = "../escape" }},
		{"invalid name", func(tree *PlanTree) { tree.Name = "../escape" }},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			tree := fixturePlanTree()
			test.change(&tree)
			if err := tree.Validate(); err == nil {
				t.Fatal("expected invalid plan structure")
			}
		})
	}
}

func TestTypedPlanTreeTaskStatusAndCompletedPrefix(t *testing.T) {
	tests := []struct {
		name   string
		change func(*PlanTree)
	}{
		{"invalid status", func(tree *PlanTree) { tree.Phases[1].Tasks[0].Status = "done" }},
		{"blocked without reason", func(tree *PlanTree) { tree.Phases[1].Tasks[0].Status = TaskBlocked }},
		{"stray reason", func(tree *PlanTree) { tree.Phases[1].Tasks[0].BlockedReason = "not blocked" }},
		{"completed task out of order", func(tree *PlanTree) { tree.Phases[1].Tasks[1].Status = TaskCompleted }},
		{"completed later phase", func(tree *PlanTree) {
			tree.Phases[0].Tasks[1].Status = TaskPending
			for i := range tree.Phases[1].Tasks {
				tree.Phases[1].Tasks[i].Status = TaskCompleted
			}
		}},
		{"premature acceptance", func(tree *PlanTree) { tree.Acceptance[0].Status = TaskCompleted }},
		{"acceptance blocked no reason", func(tree *PlanTree) { tree.Acceptance[0].Status = TaskBlocked }},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			tree := fixturePlanTree()
			test.change(&tree)
			if err := tree.Validate(); err == nil {
				t.Fatal("expected invalid status or completion order")
			}
		})
	}
	tree := fixturePlanTree()
	tree.Phases[1].Tasks[0].Status = TaskBlocked
	tree.Phases[1].Tasks[0].BlockedReason = "Awaiting authenticated owner."
	if err := tree.Validate(); err != nil {
		t.Fatalf("valid blocked task: %v", err)
	}
}

func TestTypedPlanTreePreservesCompletedHistoryAcrossUpdates(t *testing.T) {
	prior := fixturePlanTree()
	next := fixturePlanTree()
	next.Phases[1].Tasks = append(next.Phases[1].Tasks, TreeTask{ID: "21.9", Title: "Check recovery retry", Status: TaskPending})
	if err := ValidatePlanTreeUpdate(prior, next); err != nil {
		t.Fatalf("adding an unfinished task without renumbering: %v", err)
	}
	next = fixturePlanTree()
	next.Phases[0].Tasks[0].Status = TaskPending
	if err := ValidatePlanTreeUpdate(prior, next); !IsErrorCode(err, ErrorStateRegression) {
		t.Fatalf("completed task regression = %v", err)
	}
	next = fixturePlanTree()
	next.Phases[0].Tasks[0].Title = "Changed completed contract"
	if err := ValidatePlanTreeUpdate(prior, next); !IsErrorCode(err, ErrorStateRegression) {
		t.Fatalf("completed task identity regression = %v", err)
	}
	next = fixturePlanTree()
	next.Phases = next.Phases[1:]
	if err := ValidatePlanTreeUpdate(prior, next); !IsErrorCode(err, ErrorStateRegression) {
		t.Fatalf("completed phase removed = %v", err)
	}
	next = fixturePlanTree()
	next.Phases[0], next.Phases[1] = next.Phases[1], next.Phases[0]
	if err := ValidatePlanTreeUpdate(prior, next); err == nil {
		t.Fatal("reordered completed phase accepted")
	}
	next = fixturePlanTree()
	next.Worktree = "wt_0123456789abcdef0123456789abcdef"
	if err := ValidatePlanTreeUpdate(prior, next); !IsErrorCode(err, ErrorStateRegression) {
		t.Fatalf("changed worktree = %v", err)
	}
}

func TestTypedPlanTreeCompletedAcceptanceCannotRegress(t *testing.T) {
	prior := fixturePlanTree()
	for i := range prior.Phases[1].Tasks {
		prior.Phases[1].Tasks[i].Status = TaskCompleted
	}
	prior.Acceptance[0].Status = TaskCompleted
	if err := prior.Validate(); err != nil {
		t.Fatalf("valid terminal tree: %v", err)
	}
	_, _, found := prior.NextIncompleteTask()
	if found {
		t.Fatal("completed tree has next incomplete task")
	}
	next := prior
	next.Acceptance = []TreeAcceptance{{ID: "A1", Title: "Transport safety verified", Status: TaskPending}}
	if err := ValidatePlanTreeUpdate(prior, next); !IsErrorCode(err, ErrorStateRegression) {
		t.Fatalf("terminal acceptance regression = %v", err)
	}
}

func TestTypedPlanTreeUpdateKeepsCompletedHistoryImmutable(t *testing.T) {
	tests := []struct {
		name string
		edit func(*PlanTree)
	}{
		{"completed task title", func(next *PlanTree) { next.Phases[0].Tasks[0].Title = "Renamed behavior" }},
		{"completed task detail reference", func(next *PlanTree) { next.Phases[0].Tasks[0].DetailsRef = "other-contract" }},
		{"completed task order", func(next *PlanTree) {
			next.Phases[0].Tasks[0], next.Phases[0].Tasks[1] = next.Phases[0].Tasks[1], next.Phases[0].Tasks[0]
		}},
		{"completed phase overview", func(next *PlanTree) { next.Phases[0].Overview = "Changed completed requirements" }},
		{"completed phase title", func(next *PlanTree) { next.Phases[0].Title = "Renamed completed capability" }},
		{"append completed task", func(next *PlanTree) {
			next.Phases[0].Tasks = append(next.Phases[0].Tasks, TreeTask{ID: "1A.7", Title: "Extra completed task", Status: TaskCompleted})
		}},
		{"append pending task to closed phase", func(next *PlanTree) {
			next.Phases[0].Tasks = append(next.Phases[0].Tasks, TreeTask{ID: "1A.7", Title: "Reopened work", Status: TaskPending})
		}},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			prior := fixturePlanTree()
			next := fixturePlanTree()
			tc.edit(&next)
			if err := ValidatePlanTreeUpdate(prior, next); !IsErrorCode(err, ErrorStateRegression) {
				t.Fatalf("completed work changed without state regression: %v", err)
			}
		})
	}
}

func TestTypedPlanTreeUpdateProtectsCompletedTaskPositionWithinActivePhase(t *testing.T) {
	prior := fixturePlanTree()
	prior.Phases[1].Tasks[0].Status = TaskCompleted
	next := fixturePlanTree()
	next.Phases[1].Tasks[0].Status = TaskCompleted
	next.Phases[1].Tasks = append([]TreeTask{
		{ID: "21.2", Title: "Inserted before completed task", Status: TaskCompleted},
	}, next.Phases[1].Tasks...)
	if err := next.Validate(); err != nil {
		t.Fatalf("reordered task model must be otherwise valid: %v", err)
	}
	if err := ValidatePlanTreeUpdate(prior, next); !IsErrorCode(err, ErrorStateRegression) {
		t.Fatalf("moved completed task = %v", err)
	}
	clean := fixturePlanTree()
	clean.Phases[1].Tasks[0].Status = TaskCompleted
	clean.Phases[1].Tasks = append(clean.Phases[1].Tasks,
		TreeTask{ID: "21.9", Title: "Additional unfinished coverage", Status: TaskPending})
	if err := ValidatePlanTreeUpdate(prior, clean); err != nil {
		t.Fatalf("append pending task after completed prefix: %v", err)
	}
}

func TestTypedPlanTreeUpdateProtectsCompletedAcceptance(t *testing.T) {
	prior := treeFromTerminal(t)
	prior.Acceptance = append(prior.Acceptance,
		TreeAcceptance{ID: "A2", Title: "Operator acceptance", Status: TaskPending})
	if err := prior.Validate(); err != nil {
		t.Fatalf("partially accepted tree: %v", err)
	}
	copyTree := func() PlanTree {
		next := prior
		next.Acceptance = append([]TreeAcceptance(nil), prior.Acceptance...)
		return next
	}
	next := copyTree()
	next.Acceptance[0].Title = "Altered accepted requirement"
	if err := ValidatePlanTreeUpdate(prior, next); !IsErrorCode(err, ErrorStateRegression) {
		t.Fatalf("modified accepted gate = %v", err)
	}
	next = copyTree()
	next.Acceptance[0], next.Acceptance[1] = next.Acceptance[1], next.Acceptance[0]
	if err := ValidatePlanTreeUpdate(prior, next); !IsErrorCode(err, ErrorStateRegression) {
		t.Fatalf("reordered completed acceptance = %v", err)
	}
	next = copyTree()
	next.Acceptance[1].Status = TaskCompleted
	if err := ValidatePlanTreeUpdate(prior, next); err != nil {
		t.Fatalf("legal terminal acceptance = %v", err)
	}
}

func TestTypedPlanTreeUpdateRejectsTerminalStructuralMutations(t *testing.T) {
	prior := treeFromTerminal(t)
	next := treeFromTerminal(t)
	if err := ValidatePlanTreeUpdate(prior, next); err != nil {
		t.Fatalf("terminal no-op should be idempotent: %v", err)
	}
	next.Overview = "Rewrite completed plan overview"
	if err := ValidatePlanTreeUpdate(prior, next); !IsErrorCode(err, ErrorStateRegression) {
		t.Fatalf("completed plan reopened through metadata: %v", err)
	}
}
