package plan

import (
	"bytes"
	"reflect"
	"strings"
	"testing"
)

func TestPlanSchedulingPolicyDefaultsAndValidation(t *testing.T) {
	if got := (PlanScheduling{}).Effective(); got.Priority != PriorityP2 || got.Availability != AvailabilityEnabled ||
		got.Preemption != PreemptionAfterPhase || len(got.DependsOn) != 0 {
		t.Fatalf("unsafe scheduling default: %#v", got)
	}
	name := "authenticated-transports"
	valid := PlanScheduling{
		Priority: PriorityP0, PriorityReason: "User-selected critical window",
		Availability: AvailabilityOnHold, HoldReason: "Awaiting trusted confirmation",
		DependsOn: []string{"verified-transport", "local-safety"}, Preemption: PreemptionManualOnly,
	}
	if err := valid.Validate(name); err != nil {
		t.Fatalf("authored policy rejected: %v", err)
	}
	tests := map[string]func(*PlanScheduling){
		"unknown priority":          func(p *PlanScheduling) { p.Priority = "critical" },
		"numeric priority spoof":    func(p *PlanScheduling) { p.Priority = "0" },
		"unknown availability":      func(p *PlanScheduling) { p.Availability = "running" },
		"unknown preemption":        func(p *PlanScheduling) { p.Preemption = "immediate" },
		"empty hold reason":         func(p *PlanScheduling) { p.HoldReason = "" },
		"enabled with hold reason":  func(p *PlanScheduling) { p.Availability = AvailabilityEnabled },
		"too long priority reason":  func(p *PlanScheduling) { p.PriorityReason = strings.Repeat("x", MaxSchedulingReasonRunes+1) },
		"untrimmed priority reason": func(p *PlanScheduling) { p.PriorityReason = " improper" },
		"too long hold reason":      func(p *PlanScheduling) { p.HoldReason = strings.Repeat("x", MaxSchedulingReasonRunes+1) },
		"self dependency":           func(p *PlanScheduling) { p.DependsOn = []string{name} },
		"duplicate dependency":      func(p *PlanScheduling) { p.DependsOn = []string{"verified-transport", "verified-transport"} },
		"cross-worktree identifier": func(p *PlanScheduling) { p.DependsOn = []string{"worktrees/main/verified-transport"} },
		"invalid canonical name":    func(p *PlanScheduling) { p.DependsOn = []string{"Not-Canonical"} },
		"too many dependencies": func(p *PlanScheduling) {
			for i := 0; i <= MaxPlanDependencies; i++ {
				p.DependsOn = append(p.DependsOn, "dep-"+strings.Repeat("x", i))
			}
		},
	}
	for label, mutate := range tests {
		t.Run(label, func(t *testing.T) {
			other := valid
			other.DependsOn = append([]string(nil), valid.DependsOn...)
			mutate(&other)
			if err := other.Validate(name); err == nil {
				t.Fatal("invalid scheduling accepted")
			}
		})
	}
}

func TestPlanSchedulingV2RoundTripAndProgressIndependence(t *testing.T) {
	tree := fixturePlanTree()
	originalStatus, originalProgress := tree.DerivedV2Status(), tree.DerivedV2Progress()
	tree.Scheduling = PlanScheduling{
		Priority: PriorityP1, PriorityReason: "Operator requested priority",
		Availability: AvailabilityOnHold, HoldReason: "Review first",
		Preemption: PreemptionManualOnly,
	}
	details := "## Authentication contract\n\nThe owner signs requests.\n\n## Recovery contract\n\nRecovery is fenced."
	created, err := NewV2CanonicalDocument(tree, details)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Contains(created.Render(), []byte("priority: p1")) ||
		!bytes.Contains(created.Render(), []byte("availability: on_hold")) {
		t.Fatal("authored policy missing from YAML")
	}
	parsed, err := ParseV2Frontmatter(created.Render(), tree.Name, tree.Worktree)
	if err != nil || !reflect.DeepEqual(parsed.Tree.Scheduling, tree.Scheduling) {
		t.Fatalf("policy identity changed: %#v %v", parsed.Tree.Scheduling, err)
	}
	if got, err := ParseV2CanonicalDocument(created.Render(), tree.Name, tree.Worktree); err != nil || got.ContentID() != created.ContentID() {
		t.Fatalf("policy changed canonical content identity: %v", err)
	}
	if tree.DerivedV2Status() != originalStatus || tree.DerivedV2Progress() != originalProgress {
		t.Fatal("priority/hold altered progress or task-derived state")
	}
	for _, invalid := range []string{
		"priority: urgent",
		"priority: \"p0\\n\"",
		"availability: active",
		"preemption: immediate",
		"depends_on: [unknown, unknown]",
		"priority: p1\n  priority: p3",
	} {
		input := strings.Replace(string(created.Render()), "priority: p1", invalid, 1)
		if _, err := ParseV2Frontmatter([]byte(input), tree.Name, tree.Worktree); err == nil {
			t.Fatalf("authored schedule spoof accepted: %q", invalid)
		}
	}
}

func TestPlanSchedulingDependencyEditDeniedAfterTaskExecutionBegins(t *testing.T) {
	previous := fixturePlanTree()
	for i := range previous.Phases {
		for j := range previous.Phases[i].Tasks {
			previous.Phases[i].Tasks[j].Status = TaskPending
		}
	}
	next := previous
	next.Scheduling.DependsOn = []string{"verified-owner"}
	if err := ValidateSchedulingUpdate(previous, next); err != nil {
		t.Fatalf("pending plan should allow explicit dependency review: %v", err)
	}
	previous.Phases = append([]TreePhase(nil), previous.Phases...)
	previous.Phases[1].Tasks = append([]TreeTask(nil), previous.Phases[1].Tasks...)
	previous.Phases[1].Tasks[0].Status = TaskInProgress
	if err := ValidateSchedulingUpdate(previous, next); err == nil {
		t.Fatal("hard prerequisites rewritten during task implementation")
	}
	previous = fixturePlanTree()
	next = previous
	next.Scheduling.Priority = PriorityP0
	if err := ValidateSchedulingUpdate(previous, next); err != nil {
		t.Fatalf("priority metadata must remain separate from task state: %v", err)
	}
}

func TestSchedulingLeaseRemainsOwnedUntilTerminalRelease(t *testing.T) {
	manager := NewExecutionManager()
	binding := ExecutionBinding{
		WorkspaceID: "ws-owner", WorktreeID: MainWorktreeID,
		SchemaVersion: V2SchemaVersion, PlanName: "leased-policy",
		BaselineContentID:     "sha256:" + strings.Repeat("a", 64),
		Phase:                 Phase{ID: "1A", Title: "Contract validation"},
		SchedulingFingerprint: (PlanScheduling{}).Fingerprint(),
	}
	if _, err := manager.Bind("owner-session", binding); err != nil {
		t.Fatal(err)
	}
	if !manager.HasActivePlanBinding(binding.WorkspaceID, binding.WorktreeID, binding.PlanName) {
		t.Fatal("active policy lease not reported")
	}
	finalRevision := "sha256:" + strings.Repeat("b", 64)
	if err := manager.CommitTaskCheckpointWorktree("owner-session", binding.WorkspaceID, binding.WorktreeID, binding.PlanName,
		binding.BaselineContentID, finalRevision, 1); err != nil {
		t.Fatal(err)
	}
	if !manager.HasActivePlanBinding(binding.WorkspaceID, binding.WorktreeID, binding.PlanName) {
		t.Fatal("closed phase incorrectly released scheduling lease before agent completion")
	}
	if manager.HasActivePlanBinding(binding.WorkspaceID, "wt_0123456789abcdef0123456789abcdef", binding.PlanName) ||
		manager.HasActivePlanBinding(binding.WorkspaceID, binding.WorktreeID, "different-plan") {
		t.Fatal("policy lease leaked into another plan or worktree")
	}
	if !manager.ReleaseWorktree("owner-session", binding.WorkspaceID, binding.WorktreeID) {
		t.Fatal("binding release failed")
	}
	if manager.HasActivePlanBinding(binding.WorkspaceID, binding.WorktreeID, binding.PlanName) {
		t.Fatal("scheduling lease remained after terminal release")
	}
}

func TestDefaultSchedulingPreservesExistingCanonicalV2Bytes(t *testing.T) {
	tree := fixturePlanTree()
	details := "## Authentication contract\n\nOwner authorization remains verified.\n\n## Recovery contract\n\nTransport recovery remains fenced."
	original, err := NewV2CanonicalDocument(tree, details)
	if err != nil {
		t.Fatal(err)
	}
	if bytes.Contains(original.Render(), []byte("scheduling:")) {
		t.Fatal("default scheduling rewrote a preexisting V2 canonical frontmatter")
	}
	parsed, err := ParseV2Frontmatter(original.Render(), tree.Name, tree.Worktree)
	if err != nil {
		t.Fatal(err)
	}
	if parsed.Tree.Scheduling.IsExplicit() || parsed.Tree.Scheduling.Effective().Priority != PriorityP2 {
		t.Fatalf("legacy V2 defaults not read safely: %#v", parsed.Tree.Scheduling)
	}
	reencoded, err := NewV2CanonicalDocument(parsed.Tree, parsed.Details)
	if err != nil || reencoded.ContentID() != original.ContentID() || !bytes.Equal(reencoded.Render(), original.Render()) {
		t.Fatalf("default schedule changed canonical bytes or digest: %v", err)
	}
}
