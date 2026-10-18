package plan

import (
	"errors"
	"strings"
	"testing"
)

func TestExecutionManagerBindingIsIdempotentAndWorkspaceScoped(t *testing.T) {
	manager := NewExecutionManager()
	binding := ExecutionBinding{
		WorkspaceID:       "ws_alpha",
		PlanName:          "alpha-plan",
		BaselineContentID: "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
		Phase:             Phase{ID: "1A", Title: "Define model"},
	}
	first, err := manager.Bind("session-one", binding)
	if err != nil {
		t.Fatal(err)
	}
	second, err := manager.Bind("session-one", binding)
	if err != nil || second != first {
		t.Fatalf("idempotent Bind() = %#v, %v; want %#v", second, err, first)
	}
	if got, ok := manager.Lookup("session-one", binding.WorkspaceID); !ok || got != binding {
		t.Fatalf("Lookup() = %#v, %v; want %#v, true", got, ok, binding)
	}

	otherWorkspace := binding
	otherWorkspace.WorkspaceID = "ws_beta"
	if _, err := manager.Bind("session-one", otherWorkspace); err != nil {
		t.Fatalf("Bind(other workspace) error = %v", err)
	}
}

func TestExecutionManagerRejectsConflictingBinding(t *testing.T) {
	manager := NewExecutionManager()
	first := ExecutionBinding{
		WorkspaceID:       "ws_alpha",
		PlanName:          "alpha-plan",
		BaselineContentID: "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
		Phase:             Phase{ID: "1A", Title: "Define model"},
	}
	if _, err := manager.Bind("session-one", first); err != nil {
		t.Fatal(err)
	}
	second := first
	second.PlanName = "beta-plan"
	second.BaselineContentID = "sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
	if _, err := manager.Bind("session-one", second); !errors.Is(err, ErrExecutionBindingConflict) {
		t.Fatalf("Bind(conflict) error = %v, want ErrExecutionBindingConflict", err)
	}
}

func TestExecutionManagerRefreshesBaselineForSameBoundPhase(t *testing.T) {
	manager := NewExecutionManager()
	first := ExecutionBinding{
		WorkspaceID:       "ws_alpha",
		PlanName:          "alpha-plan",
		BaselineContentID: "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
		CompletedPhases:   1,
		Phase:             Phase{ID: "1B", Title: "Verify model"},
	}
	if _, err := manager.Bind("session-one", first); err != nil {
		t.Fatal(err)
	}
	refreshed := first
	refreshed.BaselineContentID = "sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
	got, err := manager.Bind("session-one", refreshed)
	if err != nil {
		t.Fatalf("Bind(refresh baseline) error = %v", err)
	}
	if got != refreshed {
		t.Fatalf("Bind(refresh baseline) = %#v, want %#v", got, refreshed)
	}
	if stored, ok := manager.Lookup("session-one", first.WorkspaceID); !ok || stored != refreshed {
		t.Fatalf("Lookup() = %#v, %v; want %#v, true", stored, ok, refreshed)
	}
}

func TestExecutionManagerValidatesAndCommitsBoundProgress(t *testing.T) {
	manager := NewExecutionManager()
	basePlan, baseOrder := lifecycleFixture(false, false, false)
	base, err := ParseParts(basePlan, baseOrder)
	if err != nil {
		t.Fatal(err)
	}
	binding := ExecutionBinding{
		WorkspaceID:       "ws_alpha",
		PlanName:          "alpha-plan",
		BaselineContentID: base.ContentID(),
		CompletedPhases:   0,
		Phase:             Phase{ID: "1A", Title: "Define model"},
	}
	if _, err := manager.Bind("session-one", binding); err != nil {
		t.Fatal(err)
	}

	editedPlan := strings.Replace(basePlan, "Exercise derived lifecycle state.", "Exercise derived lifecycle state with edited future detail.", 1)
	edited, err := ParseParts(editedPlan, baseOrder)
	if err != nil {
		t.Fatal(err)
	}
	transition, err := manager.PrepareUpdate("session-one", binding.WorkspaceID, binding.PlanName, base.ContentID(), edited)
	if err != nil {
		t.Fatalf("PrepareUpdate(non-progress) error = %v", err)
	}
	if transition.closes {
		t.Fatal("non-progress transition unexpectedly closes binding")
	}
	if err := manager.CommitUpdate("session-one", transition); err != nil {
		t.Fatal(err)
	}
	afterEdit, ok := manager.Lookup("session-one", binding.WorkspaceID)
	if !ok || afterEdit.Closed || afterEdit.BaselineContentID != edited.ContentID() || afterEdit.CompletedPhases != 0 {
		t.Fatalf("binding after non-progress edit = %#v", afterEdit)
	}

	progressPlan, progressOrder := lifecycleFixture(true, false, false)
	progress, err := ParseParts(progressPlan, progressOrder)
	if err != nil {
		t.Fatal(err)
	}
	transition, err = manager.PrepareUpdate("session-one", binding.WorkspaceID, binding.PlanName, edited.ContentID(), progress)
	if err != nil {
		t.Fatalf("PrepareUpdate(progress) error = %v", err)
	}
	if !transition.closes {
		t.Fatal("bound phase completion did not close transition")
	}
	if err := manager.CommitUpdate("session-one", transition); err != nil {
		t.Fatal(err)
	}
	closed, ok := manager.Lookup("session-one", binding.WorkspaceID)
	if !ok || !closed.Closed || closed.CompletedPhases != 1 || closed.BaselineContentID != progress.ContentID() {
		t.Fatalf("closed binding = %#v", closed)
	}
}

func TestExecutionManagerRejectsSkippedMultiPhaseAndBoundIdentityChanges(t *testing.T) {
	manager := NewExecutionManager()
	basePlan, baseOrder := lifecycleFixture(false, false, false)
	base, err := ParseParts(basePlan, baseOrder)
	if err != nil {
		t.Fatal(err)
	}
	binding := ExecutionBinding{
		WorkspaceID:       "ws_alpha",
		PlanName:          "alpha-plan",
		BaselineContentID: base.ContentID(),
		CompletedPhases:   0,
		Phase:             Phase{ID: "1A", Title: "Define model"},
	}
	if _, err := manager.Bind("session-one", binding); err != nil {
		t.Fatal(err)
	}

	multiPlan, multiOrder := lifecycleFixture(true, true, false)
	multi, err := ParseParts(multiPlan, multiOrder)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := manager.PrepareUpdate("session-one", binding.WorkspaceID, binding.PlanName, base.ContentID(), multi); err == nil || !strings.Contains(err.Error(), "only bound phase") {
		t.Fatalf("PrepareUpdate(multi phase) error = %v", err)
	}

	renamedPlan := strings.Replace(basePlan, "Phase 1A - Define model", "Phase 1A - Rename model", 1)
	renamedOrder := strings.Replace(baseOrder, "Phase 1A - Define model", "Phase 1A - Rename model", 1)
	renamed, err := ParseParts(renamedPlan, renamedOrder)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := manager.PrepareUpdate("session-one", binding.WorkspaceID, binding.PlanName, base.ContentID(), renamed); err == nil || !strings.Contains(err.Error(), "renamed") {
		t.Fatalf("PrepareUpdate(renamed bound phase) error = %v", err)
	}
}

func TestExecutionManagerRejectsPreparedTransitionAfterBindingChanges(t *testing.T) {
	manager := NewExecutionManager()
	basePlan, baseOrder := lifecycleFixture(false, false, false)
	base, err := ParseParts(basePlan, baseOrder)
	if err != nil {
		t.Fatal(err)
	}
	binding := ExecutionBinding{
		WorkspaceID:       "ws_alpha",
		PlanName:          "alpha-plan",
		BaselineContentID: base.ContentID(),
		CompletedPhases:   0,
		Phase:             Phase{ID: "1A", Title: "Define model"},
	}
	if _, err := manager.Bind("session-one", binding); err != nil {
		t.Fatal(err)
	}
	editedPlan := strings.Replace(basePlan, "Exercise derived lifecycle state.", "Exercise updated lifecycle state.", 1)
	edited, err := ParseParts(editedPlan, baseOrder)
	if err != nil {
		t.Fatal(err)
	}
	first, err := manager.PrepareUpdate("session-one", binding.WorkspaceID, binding.PlanName, base.ContentID(), edited)
	if err != nil {
		t.Fatal(err)
	}
	second, err := manager.PrepareUpdate("session-one", binding.WorkspaceID, binding.PlanName, base.ContentID(), edited)
	if err != nil {
		t.Fatal(err)
	}
	if err := manager.CommitUpdate("session-one", first); err != nil {
		t.Fatal(err)
	}
	if err := manager.CommitUpdate("session-one", second); !errors.Is(err, ErrExecutionBindingConflict) {
		t.Fatalf("second CommitUpdate() error = %v, want ErrExecutionBindingConflict", err)
	}
}

func TestExecutionManagerReleaseIsWorkspaceScopedAndIdempotent(t *testing.T) {
	manager := NewExecutionManager()
	binding := ExecutionBinding{
		WorkspaceID:       "ws_alpha",
		PlanName:          "alpha-plan",
		BaselineContentID: "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
		Phase:             Phase{ID: "1A", Title: "Define model"},
	}
	if _, err := manager.Bind("session-one", binding); err != nil {
		t.Fatal(err)
	}
	other := binding
	other.WorkspaceID = "ws_beta"
	if _, err := manager.Bind("session-one", other); err != nil {
		t.Fatal(err)
	}
	if !manager.Release("session-one", binding.WorkspaceID) {
		t.Fatal("Release() = false, want true")
	}
	if manager.Release("session-one", binding.WorkspaceID) {
		t.Fatal("second Release() = true, want false")
	}
	if _, ok := manager.Lookup("session-one", binding.WorkspaceID); ok {
		t.Fatal("released binding still present")
	}
	if got, ok := manager.Lookup("session-one", other.WorkspaceID); !ok || got != other {
		t.Fatalf("other workspace binding = %#v, %v; want %#v, true", got, ok, other)
	}
}

func TestExecutionReadmissionRequiresVerifiedBoundaryAndSchedulerApproval(t *testing.T) {
	manager := NewExecutionManager()
	first := ExecutionBinding{
		WorkspaceID: "ws_alpha", WorktreeID: MainWorktreeID, SchemaVersion: V2SchemaVersion,
		PlanName: "transport-contract", BaselineContentID: "sha256:" + strings.Repeat("a", 64),
		Phase: Phase{ID: "1A", Title: "Verify authorization"},
	}
	if _, err := manager.Bind("owner-session", first); err != nil {
		t.Fatal(err)
	}
	next := first
	next.Phase = Phase{ID: "21", Title: "Recover transport"}
	next.CompletedPhases = 1
	next.BaselineContentID = "sha256:" + strings.Repeat("b", 64)
	admitted := 0
	grant := func(old, requested ExecutionBinding) error {
		admitted++
		if old.Phase.ID != "1A" || requested.Phase.ID != "21" {
			t.Fatalf("admission called with wrong phase: %#v %#v", old, requested)
		}
		return nil
	}
	if _, err := manager.RebindClosedV2("owner-session", next, ExecutionUntilTimeout, grant); !errors.Is(err, ErrExecutionBindingConflict) {
		t.Fatalf("phase rebind before closure: %v", err)
	}
	if _, err := manager.RebindClosedV2("other-session", next, ExecutionUntilTimeout, grant); !errors.Is(err, ErrExecutionBindingConflict) {
		t.Fatalf("wrong caller could rebind: %v", err)
	}
	if err := manager.CommitTaskCheckpointWorktree("owner-session", first.WorkspaceID, first.WorktreeID, first.PlanName,
		first.BaselineContentID, next.BaselineContentID, 1); err != nil {
		t.Fatal(err)
	}
	closed, ok := manager.LookupWorktree("owner-session", first.WorkspaceID, first.WorktreeID)
	if !ok || !closed.Closed || closed.CompletedPhases != 1 || closed.BaselineContentID != next.BaselineContentID {
		t.Fatalf("persisted canonical boundary: %#v", closed)
	}
	for _, tc := range []struct {
		name  string
		adapt func(*ExecutionBinding)
		mode  ExecutionMode
		admit PhaseReadmission
	}{
		{"default phase by phase", nil, ExecutionPhaseByPhase, grant},
		{"unavailable admission", nil, ExecutionUntilTimeout, nil},
		{"wrong worktree", func(b *ExecutionBinding) { b.WorktreeID = "wt_0123456789abcdef0123456789abcdef" }, ExecutionUntilTimeout, grant},
		{"wrong plan", func(b *ExecutionBinding) { b.PlanName = "different-plan" }, ExecutionUntilTimeout, grant},
		{"stale revision", func(b *ExecutionBinding) { b.BaselineContentID = "sha256:" + strings.Repeat("c", 64) }, ExecutionUntilTimeout, grant},
		{"replayed phase", func(b *ExecutionBinding) { b.Phase = closed.Phase }, ExecutionUntilTimeout, grant},
		{"skipped phase", func(b *ExecutionBinding) { b.CompletedPhases = 2 }, ExecutionUntilTimeout, grant},
		{"V1 cross version", func(b *ExecutionBinding) { b.SchemaVersion = 1 }, ExecutionUntilTimeout, grant},
		{"scheduler declines", nil, ExecutionUntilTimeout, func(ExecutionBinding, ExecutionBinding) error { return errors.New("higher priority plan ready") }},
	} {
		t.Run(tc.name, func(t *testing.T) {
			requested := next
			if tc.adapt != nil {
				tc.adapt(&requested)
			}
			if _, err := manager.RebindClosedV2("owner-session", requested, tc.mode, tc.admit); !errors.Is(err, ErrExecutionBindingConflict) {
				t.Fatalf("unsafe phase rebind allowed: %v", err)
			}
		})
	}
	if _, err := manager.Bind("owner-session", next); !errors.Is(err, ErrExecutionBindingConflict) {
		t.Fatalf("ordinary bind bypassed closed boundary: %v", err)
	}
	bound, err := manager.RebindClosedV2("owner-session", next, ExecutionUntilTimeout, grant)
	if err != nil || bound != next {
		t.Fatalf("admitted next phase = %#v %v", bound, err)
	}
	if _, err := manager.RebindClosedV2("owner-session", next, ExecutionUntilTimeout, grant); !errors.Is(err, ErrExecutionBindingConflict) {
		t.Fatalf("closed boundary could be replayed: %v", err)
	}
	if admitted != 1 {
		t.Fatalf("scheduler was invoked %d times instead of once", admitted)
	}
	if !manager.ReleaseWorktree("owner-session", first.WorkspaceID, first.WorktreeID) {
		t.Fatal("terminal release failed")
	}
	if _, ok := manager.LookupWorktree("owner-session", first.WorkspaceID, first.WorktreeID); ok {
		t.Fatal("released V2 binding survived")
	}
}

func TestExecutionReadmissionCannotPromoteV1(t *testing.T) {
	manager := NewExecutionManager()
	legacy := ExecutionBinding{WorkspaceID: "ws_alpha", PlanName: "legacy", BaselineContentID: "sha256:" + strings.Repeat("a", 64), Phase: Phase{ID: "1A", Title: "Existing V1 phase"}}
	if _, err := manager.Bind("v1-session", legacy); err != nil {
		t.Fatal(err)
	}
	next := legacy
	next.SchemaVersion = V2SchemaVersion
	next.BaselineContentID = "sha256:" + strings.Repeat("b", 64)
	next.CompletedPhases = 1
	next.Phase = Phase{ID: "2A", Title: "Untrusted V2 phase"}
	grant := func(ExecutionBinding, ExecutionBinding) error { return nil }
	if _, err := manager.RebindClosedV2("v1-session", next, ExecutionUntilTimeout, grant); !errors.Is(err, ErrExecutionBindingConflict) {
		t.Fatalf("legacy binding was promoted to V2: %v", err)
	}
}
