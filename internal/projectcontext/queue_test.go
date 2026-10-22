package projectcontext

import (
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	plandoc "go.mewis.me/codemcp/internal/plan"
	workspacestate "go.mewis.me/codemcp/internal/workspace/state"
)

func queueFixture(t *testing.T, root, worktree, name string, view PlanView, priority plandoc.PlanPriority, availability plandoc.PlanAvailability, dependencies []string) {
	t.Helper()
	status := plandoc.TaskPending
	if view == PlanViewDone {
		status = plandoc.TaskCompleted
	}
	tree := plandoc.PlanTree{
		Name: name, Title: "Trusted plan", Overview: "Confirm safe execution.", Worktree: worktree,
		Scheduling: plandoc.PlanScheduling{Priority: priority, Availability: availability, DependsOn: dependencies},
		Phases:     []plandoc.TreePhase{{ID: "1A", Title: "Trusted owner validation", Tasks: []plandoc.TreeTask{{ID: "1A.1", Title: "Verify owner", Status: status}}}},
		Acceptance: []plandoc.TreeAcceptance{{ID: "A1", Title: "All requirements verified", Status: status}},
	}
	if availability == plandoc.AvailabilityOnHold {
		tree.Scheduling.HoldReason = "Waiting for operator"
	}
	document, err := plandoc.NewV2CanonicalDocument(tree, "## Owner contract\n\nOnly authorized transitions.")
	if err != nil {
		t.Fatal(err)
	}
	scope, err := plandoc.ScopeDirectory(worktree)
	if err != nil {
		t.Fatal(err)
	}
	if view != PlanViewActive {
		scope = filepath.Join(scope, string(view))
	}
	target := filepath.Join(workspacestate.New(root).Root(), scope, name+".md")
	if err := os.MkdirAll(filepath.Dir(target), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(target, document.Render(), 0600); err != nil {
		t.Fatal(err)
	}
}

func queueCandidate(t *testing.T, result PlanQueuePreview, name string) PlanQueueCandidate {
	t.Helper()
	for _, c := range result.Candidates {
		if c.Name == name {
			return c
		}
	}
	t.Fatalf("missing candidate %q", name)
	return PlanQueueCandidate{}
}

func TestPlanQueueRequiresRecoveryForPersistedLeaseWithoutLiveBinding(t *testing.T) {
	root := t.TempDir()
	queueFixture(t, root, plandoc.MainWorktreeID, "ready", PlanViewActive, plandoc.PriorityP0, plandoc.AvailabilityEnabled, nil)
	directory := filepath.Join(workspacestate.New(root).Root(), "plan-execution-leases")
	if err := os.MkdirAll(directory, 0700); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(directory, "main.lease")
	marker := strings.Repeat("a", 64) + "\n"
	if err := os.WriteFile(path, []byte(marker), 0600); err != nil {
		t.Fatal(err)
	}
	preview, err := PreviewPlanQueue(root, plandoc.MainWorktreeID, "", nil)
	if err != nil || preview.AdmissionAllowed || preview.LeaseState != "recovery_required" || !queueCandidate(t, preview, "ready").Eligible {
		t.Fatalf("stale lease was not visible: %#v %v", preview, err)
	}
	if !strings.Contains(preview.RecommendationReason, "no matching owner-lock metadata") {
		t.Fatalf("unattributed lease lacked actionable diagnosis: %q", preview.RecommendationReason)
	}
	if data, err := os.ReadFile(path); err != nil || string(data) != marker {
		t.Fatalf("read-only queue changed marker: %v", err)
	}
	active, err := PreviewPlanQueue(root, plandoc.MainWorktreeID, "", []PlanQueueLease{{PlanName: "ready", PhaseID: "1A"}})
	if err != nil || active.AdmissionAllowed || active.LeaseState != "active" {
		t.Fatalf("active lease preview = %#v %v", active, err)
	}
	if err := os.WriteFile(path, []byte("broken"), 0600); err != nil {
		t.Fatal(err)
	}
	invalid, err := PreviewPlanQueue(root, plandoc.MainWorktreeID, "", nil)
	if err != nil || invalid.AdmissionAllowed || invalid.ScanComplete || invalid.LeaseState != "invalid" {
		t.Fatalf("malformed marker admitted: %#v %v", invalid, err)
	}
	if err := os.Remove(path); err != nil {
		t.Fatal(err)
	}
	released, err := PreviewPlanQueue(root, plandoc.MainWorktreeID, "", nil)
	if err != nil || !released.AdmissionAllowed || released.LeaseState != "available" {
		t.Fatalf("released marker still blocks queue: %#v %v", released, err)
	}
}

func TestPlanQueuePriorityDependsOnCompletedTerminalAcceptanceAndHold(t *testing.T) {
	root := t.TempDir()
	queueFixture(t, root, plandoc.MainWorktreeID, "trusted-base", PlanViewDone, "", plandoc.AvailabilityEnabled, nil)
	queueFixture(t, root, plandoc.MainWorktreeID, "urgent-held", PlanViewActive, plandoc.PriorityP0, plandoc.AvailabilityOnHold, nil)
	queueFixture(t, root, plandoc.MainWorktreeID, "critical-blocked", PlanViewActive, plandoc.PriorityP0, plandoc.AvailabilityEnabled, []string{"unfinished-base"})
	queueFixture(t, root, plandoc.MainWorktreeID, "unfinished-base", PlanViewActive, plandoc.PriorityP1, plandoc.AvailabilityEnabled, nil)
	queueFixture(t, root, plandoc.MainWorktreeID, "critical-ready", PlanViewActive, plandoc.PriorityP0, plandoc.AvailabilityEnabled, []string{"trusted-base"})
	queueFixture(t, root, plandoc.MainWorktreeID, "another-critical", PlanViewActive, plandoc.PriorityP0, plandoc.AvailabilityEnabled, nil)
	queueFixture(t, root, plandoc.MainWorktreeID, "normal-ready", PlanViewActive, "", plandoc.AvailabilityEnabled, nil)
	queueFixture(t, root, plandoc.MainWorktreeID, "lower-ready", PlanViewActive, plandoc.PriorityP3, plandoc.AvailabilityEnabled, nil)
	preview, err := PreviewPlanQueue(root, plandoc.MainWorktreeID, "", nil)
	if err != nil {
		t.Fatal(err)
	}
	if !preview.ScanComplete || !preview.AdmissionAllowed || preview.DiagnosticCount != 0 || preview.Recommended != "another-critical" || len(preview.Candidates) != 7 {
		t.Fatalf("queue integrity: %#v", preview)
	}
	want := []string{"another-critical", "critical-ready", "unfinished-base", "normal-ready", "lower-ready", "critical-blocked", "urgent-held"}
	got := []string{}
	for _, c := range preview.Candidates {
		got = append(got, c.Name)
	}
	if !slices.Equal(got, want) {
		t.Fatalf("candidate order = %v, want %v", got, want)
	}
	if c := queueCandidate(t, preview, "critical-blocked"); c.Eligible || !slices.Contains(c.Blockers, "dependency_incomplete:unfinished-base") {
		t.Fatalf("blocked critical bypassed prerequisite: %#v", c)
	}
	if c := queueCandidate(t, preview, "urgent-held"); c.Eligible || !slices.Contains(c.Blockers, "on_hold") {
		t.Fatalf("held priority forged readiness: %#v", c)
	}
	if c := queueCandidate(t, preview, "normal-ready"); c.Priority != plandoc.PriorityP2 || c.EffectivePriority != plandoc.PriorityP2 || c.PrioritySource != "default" {
		t.Fatalf("legacy-like default priority wrong: %#v", c)
	}
	if !strings.Contains(preview.RecommendationReason, "ties") {
		t.Fatal("missing deterministic recommendation rationale")
	}
}

func TestPlanQueueRejectsCycleAndAbandonedAndUnknownDependencies(t *testing.T) {
	for name, depStatus := range map[string]PlanView{"cycle": PlanViewActive, "abandoned": PlanViewArchive, "missing": PlanViewDone} {
		t.Run(name, func(t *testing.T) {
			root := t.TempDir()
			switch name {
			case "cycle":
				queueFixture(t, root, plandoc.MainWorktreeID, "first", PlanViewActive, plandoc.PriorityP0, plandoc.AvailabilityEnabled, []string{"second"})
				queueFixture(t, root, plandoc.MainWorktreeID, "second", PlanViewActive, plandoc.PriorityP0, plandoc.AvailabilityEnabled, []string{"first"})
			case "abandoned":
				queueFixture(t, root, plandoc.MainWorktreeID, "first", PlanViewActive, plandoc.PriorityP0, plandoc.AvailabilityEnabled, []string{"second"})
				queueFixture(t, root, plandoc.MainWorktreeID, "second", depStatus, plandoc.PriorityP2, plandoc.AvailabilityEnabled, nil)
			case "missing":
				queueFixture(t, root, plandoc.MainWorktreeID, "first", PlanViewActive, plandoc.PriorityP0, plandoc.AvailabilityEnabled, []string{"second"})
			}
			queueFixture(t, root, plandoc.MainWorktreeID, "safe-other", PlanViewActive, plandoc.PriorityP2, plandoc.AvailabilityEnabled, nil)
			result, err := PreviewPlanQueue(root, plandoc.MainWorktreeID, "", nil)
			if err != nil {
				t.Fatal(err)
			}
			plan := queueCandidate(t, result, "first")
			if plan.Eligible || result.AdmissionAllowed || result.Recommended != "" {
				t.Fatalf("inconsistent dependency graph gave admission: %#v %#v", plan, result)
			}
			if name == "cycle" && !slices.Contains(plan.Blockers, "dependency_cycle") {
				t.Fatal("cycle not exposed")
			}
			if name == "abandoned" && !slices.Contains(plan.Blockers, "dependency_abandoned:second") {
				t.Fatal("abandoned prerequisite not exposed")
			}
			if name == "missing" && !slices.Contains(plan.Blockers, "dependency_missing:second") {
				t.Fatal("missing prerequisite not exposed")
			}
		})
	}
}

func TestPlanQueueRejectsCrossWorktreeAndIdentityCollision(t *testing.T) {
	root := t.TempDir()
	foreign := "wt_0123456789abcdef0123456789abcdef"
	queueFixture(t, root, plandoc.MainWorktreeID, "dependent", PlanViewActive, plandoc.PriorityP0, plandoc.AvailabilityEnabled, []string{"foreign-only"})
	queueFixture(t, root, foreign, "foreign-only", PlanViewDone, plandoc.PriorityP2, plandoc.AvailabilityEnabled, nil)
	queueFixture(t, root, plandoc.MainWorktreeID, "safe-other", PlanViewActive, plandoc.PriorityP2, plandoc.AvailabilityEnabled, nil)
	result, err := PreviewPlanQueue(root, plandoc.MainWorktreeID, "", nil)
	if err != nil {
		t.Fatal(err)
	}
	c := queueCandidate(t, result, "dependent")
	if c.Eligible || !slices.Contains(c.Blockers, "dependency_missing:foreign-only") || result.AdmissionAllowed {
		t.Fatalf("cross-worktree dependency was accepted: %#v %#v", c, result)
	}
	queueFixture(t, root, plandoc.MainWorktreeID, "safe-other", PlanViewDone, plandoc.PriorityP2, plandoc.AvailabilityEnabled, nil)
	result, err = PreviewPlanQueue(root, plandoc.MainWorktreeID, "safe-other", nil)
	if err != nil {
		t.Fatal(err)
	}
	if result.AdmissionAllowed || result.ScanComplete || result.DiagnosticCount == 0 {
		t.Fatalf("collision did not reject queue: %#v", result)
	}
	if result.Focus == nil || result.Focus.Name != "safe-other" {
		t.Fatalf("read-only selection lost: %#v", result.Focus)
	}
}

func TestPlanQueueIncompleteScanBlocksRecommendationButPreservesFocus(t *testing.T) {
	root := t.TempDir()
	for index := 0; index < MaxPlanQueueScanEntries+8; index++ {
		queueFixture(t, root, plandoc.MainWorktreeID, fmt.Sprintf("a-%03d", index), PlanViewActive, plandoc.PriorityP2, plandoc.AvailabilityEnabled, nil)
	}
	queueFixture(t, root, plandoc.MainWorktreeID, "z-focused", PlanViewActive, plandoc.PriorityP0, plandoc.AvailabilityEnabled, nil)
	result, err := PreviewPlanQueue(root, plandoc.MainWorktreeID, "z-focused", nil)
	if err != nil {
		t.Fatal(err)
	}
	if result.ScanComplete || result.AdmissionAllowed || result.Recommended != "" ||
		result.Focus == nil || result.Focus.Name != "z-focused" ||
		result.TotalEntries != MaxPlanQueueScanEntries+9 || result.ScannedEntries != MaxPlanQueueScanEntries {
		t.Fatalf("large scan created unsafe recommendation: %#v", result)
	}
}

func TestPlanQueueMalformedAndSymlinkArtifactsFailClosed(t *testing.T) {
	root := t.TempDir()
	queueFixture(t, root, plandoc.MainWorktreeID, "safe-ready", PlanViewActive, plandoc.PriorityP0, plandoc.AvailabilityEnabled, nil)
	target := filepath.Join(workspacestate.New(root).PlansRoot(), "invalid.md")
	if err := os.WriteFile(target, []byte("---\nschema_version: 2\ninvalid: true\n---\n\nSECRET_BODY"), 0600); err != nil {
		t.Fatal(err)
	}
	result, err := PreviewPlanQueue(root, plandoc.MainWorktreeID, "", nil)
	if err != nil {
		t.Fatal(err)
	}
	if result.AdmissionAllowed || result.ScanComplete || result.Recommended != "" || result.DiagnosticCount != 1 {
		t.Fatalf("malformed plan not surfaced: %#v", result)
	}
	if strings.Contains(fmt.Sprintf("%#v", result), "SECRET_BODY") {
		t.Fatal("malformed source exposed")
	}
	if err := os.Remove(target); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(filepath.Join(workspacestate.New(root).PlansRoot(), "safe-ready.md"), target); err != nil {
		t.Fatal(err)
	}
	result, err = PreviewPlanQueue(root, plandoc.MainWorktreeID, "", nil)
	if err != nil {
		t.Fatal(err)
	}
	if result.AdmissionAllowed || result.ScanComplete || result.DiagnosticCount != 1 {
		t.Fatalf("symlink plan accepted: %#v", result)
	}
}

func TestPlanQueueRejectsPrerequisiteUntilTerminalAcceptanceIsComplete(t *testing.T) {
	root := t.TempDir()
	dependency := plandoc.PlanTree{
		Name: "verified-phase-only", Worktree: plandoc.MainWorktreeID,
		Title: "Validated phases with pending terminal acceptance", Overview: "One final review remains.",
		Phases:     []plandoc.TreePhase{{ID: "1A", Title: "Completed authorization", Tasks: []plandoc.TreeTask{{ID: "1A.1", Title: "Prove authorization", Status: plandoc.TaskCompleted}}}},
		Acceptance: []plandoc.TreeAcceptance{{ID: "A1", Title: "Terminal owner approval", Status: plandoc.TaskPending}},
	}
	rendered, err := plandoc.NewV2CanonicalDocument(dependency, "## Owner contract\n\nOwner verified.")
	if err != nil {
		t.Fatal(err)
	}
	dest := filepath.Join(workspacestate.New(root).PlansRoot(), dependency.Name+".md")
	if err := os.MkdirAll(filepath.Dir(dest), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(dest, rendered.Render(), 0600); err != nil {
		t.Fatal(err)
	}
	queueFixture(t, root, plandoc.MainWorktreeID, "critical-dependent", PlanViewActive, plandoc.PriorityP0, plandoc.AvailabilityEnabled, []string{dependency.Name})
	queueFixture(t, root, plandoc.MainWorktreeID, "normal-ready", PlanViewActive, plandoc.PriorityP2, plandoc.AvailabilityEnabled, nil)
	result, err := PreviewPlanQueue(root, plandoc.MainWorktreeID, "", nil)
	if err != nil {
		t.Fatal(err)
	}
	if result.Recommended != "normal-ready" || !result.AdmissionAllowed {
		t.Fatalf("terminal acceptance interrupted unrelated ready candidate: %#v", result)
	}
	blocked := queueCandidate(t, result, "critical-dependent")
	if blocked.Eligible || !slices.Contains(blocked.Blockers, "dependency_incomplete:verified-phase-only") {
		t.Fatalf("100%% phases without terminal acceptance bypassed prerequisite: %#v", blocked)
	}
}

func TestPlanQueueDistinguishesExplicitP2AndReadDefault(t *testing.T) {
	root := t.TempDir()
	queueFixture(t, root, plandoc.MainWorktreeID, "explicit-normal", PlanViewActive, plandoc.PriorityP2, plandoc.AvailabilityEnabled, nil)
	queueFixture(t, root, plandoc.MainWorktreeID, "default-normal", PlanViewActive, "", plandoc.AvailabilityEnabled, nil)
	result, err := PreviewPlanQueue(root, plandoc.MainWorktreeID, "", nil)
	if err != nil {
		t.Fatal(err)
	}
	if authored := queueCandidate(t, result, "explicit-normal"); authored.PrioritySource != "authored" || authored.EffectivePriority != plandoc.PriorityP2 {
		t.Fatalf("explicit p2 source was overwritten: %#v", authored)
	}
	if assumed := queueCandidate(t, result, "default-normal"); assumed.PrioritySource != "default" || assumed.EffectivePriority != plandoc.PriorityP2 {
		t.Fatalf("default p2 source was forged: %#v", assumed)
	}
}
