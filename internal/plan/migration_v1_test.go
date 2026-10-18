package plan

import (
	"encoding/json"
	"strings"
	"testing"
)

func TestConvertLegacyPlanMovesPhaseDescriptionIntoSemanticDetails(t *testing.T) {
	body, order := lifecycleFixture(false, false, false)
	start := strings.Index(body, "## Phase ")
	if start < 0 {
		t.Fatal("legacy plan fixture has no phase")
	}
	end := start + strings.Index(body[start:], "\n")
	body = body[:end+1] + "\nAuthoritative owner rejects stale writes.\n\n" + body[end+1:]
	source, err := ParseParts(body, order)
	if err != nil {
		t.Fatal(err)
	}
	tree, details, report, err := ConvertLegacyPlan(source, "root-description", MainWorktreeID)
	if err != nil {
		t.Fatalf("convert legacy plan: %v (%+v)", err, report)
	}
	if !strings.Contains(details, "Authoritative owner rejects stale writes.") {
		t.Fatal("legacy phase requirement dropped from semantic details")
	}
	phaseJSON, err := json.Marshal(tree.Phases[0])
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(phaseJSON), "overview") {
		t.Fatal("legacy migration generated nested overview")
	}
}

func TestConvertLegacyPlanPreservesCompletedHistoryAndDomainProse(t *testing.T) {
	body, order := lifecycleFixture(true, false, false)
	body = strings.Replace(body, "## Goal\nExercise derived lifecycle state.", "## Goal\nExercise derived lifecycle state.\n\n## Security rationale\nKeep the owner authenticated.", 1)
	legacy, err := ParseParts(body, order)
	if err != nil {
		t.Fatal(err)
	}
	before := string(legacy.Render())
	tree, details, report, err := ConvertLegacyPlan(legacy, "lifecycle-plan", MainWorktreeID)
	if err != nil {
		t.Fatalf("conversion: %v (%+v)", err, report)
	}
	if report.SourceTasks != 2 || report.SourceCompletedTasks != 1 || report.SourceCompletedPhases != 1 || report.SourceTerminalGates != 1 || report.SourceNextPhase != "1B" {
		t.Fatalf("unexpected report: %+v", report)
	}
	if tree.Phases[0].Tasks[0].ID != "1A.1" || tree.Phases[0].Tasks[0].Status != TaskCompleted ||
		tree.Phases[1].Tasks[0].ID != "1B.1" || tree.Phases[1].Tasks[0].Status != TaskPending {
		t.Fatalf("task identities or progress changed: %+v", tree.Phases)
	}
	if tree.Scheduling.Effective().Priority != PriorityP2 || len(tree.Scheduling.DependsOn) != 0 {
		t.Fatalf("unexpected scheduling inference: %+v", tree.Scheduling)
	}
	for _, want := range []string{"Keep the owner authenticated.", "The service depends on the model.", "Complete one phase per session."} {
		if !strings.Contains(details, want) {
			t.Fatalf("missing semantic text %q: %s", want, details)
		}
	}
	for _, forbidden := range []string{"- [x]", "- [ ]", "## Why this order", "## Execution rules", "## Phase ", "## Ordered phases"} {
		if strings.Contains(details, forbidden) {
			t.Fatalf("forbidden details content %q: %s", forbidden, details)
		}
	}
	if _, err := NewV2CanonicalDocument(tree, details); err != nil {
		t.Fatalf("converted V2 cannot render: %v", err)
	}
	if string(legacy.Render()) != before {
		t.Fatal("source mutated")
	}
	again, detailAgain, _, err := ConvertLegacyPlan(legacy, "lifecycle-plan", MainWorktreeID)
	if err != nil || detailAgain != details || again.Phases[0].Tasks[0].ID != tree.Phases[0].Tasks[0].ID {
		t.Fatalf("non-deterministic conversion: %v", err)
	}
}

func TestConvertLegacyPlanPreservesTerminalAcceptance(t *testing.T) {
	body, order := lifecycleFixture(true, true, true)
	legacy, err := ParseParts(body, order)
	if err != nil {
		t.Fatal(err)
	}
	tree, details, report, err := ConvertLegacyPlan(legacy, "lifecycle-plan", MainWorktreeID)
	if err != nil {
		t.Fatalf("convert complete plan: %v (%+v)", err, report)
	}
	if report.ResultStatus != StatusCompleted || !report.ResultTerminalAcceptance || tree.Acceptance[0].Status != TaskCompleted {
		t.Fatalf("completion parity: %+v / %+v", report, tree.Acceptance)
	}
	if _, err := NewV2CanonicalDocument(tree, details); err != nil {
		t.Fatal(err)
	}
}

func TestConvertLegacyPlanBlocksNonPrefixTaskAndTerminalAcceptance(t *testing.T) {
	tests := []struct {
		name string
		edit func(string, string) (string, string)
	}{
		{"completed task suffix", func(body, order string) (string, string) {
			body = strings.Replace(body, "- [ ] Define the model.", "- [ ] First step.\n- [x] Define the model.", 1)
			return body, order
		}},
		{"terminal gate suffix", func(body, order string) (string, string) {
			order = strings.Replace(order, "- [ ] Release gate passes.", "- [ ] Initial gate.\n- [x] Release gate passes.", 1)
			return body, order
		}},
		{"partial completion pending status mismatch", func(body, order string) (string, string) {
			body = strings.Replace(body, "- [ ] Define the model.", "- [x] First step.\n- [ ] Define the model.", 1)
			return body, order
		}},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			body, order := lifecycleFixture(false, false, false)
			body, order = tt.edit(body, order)
			doc, err := ParseParts(body, order)
			if err != nil {
				t.Fatal(err)
			}
			_, _, report, err := ConvertLegacyPlan(doc, "lifecycle-plan", MainWorktreeID)
			if err == nil || len(report.Blockers) == 0 {
				t.Fatalf("expected blocked conversion: %+v", report)
			}
		})
	}
}

func TestConvertLegacyPlanReportsAmbiguousCheckbox(t *testing.T) {
	body, order := lifecycleFixture(false, false, false)
	body = strings.Replace(body, "- [ ] Define the model.", "- [ ] Define the model.\n- [X] Unclear work.", 1)
	doc, err := ParseParts(body, order)
	if err != nil {
		t.Fatal(err)
	}
	_, _, report, err := ConvertLegacyPlan(doc, "lifecycle-plan", MainWorktreeID)
	if err == nil || len(report.Ambiguities) == 0 || len(report.Blockers) == 0 {
		t.Fatalf("ambiguous checkbox was silently dropped: %v %+v", err, report)
	}
}

func TestConvertLegacyPlanPreservesDistinctBodyAcceptanceAndNestedTasks(t *testing.T) {
	body, order := lifecycleFixture(false, false, false)
	body = strings.Replace(body, "- [ ] Define the model.", "### Design checks\n\n- [ ] Define the model.", 1)
	body = strings.Replace(body, "## Acceptance\n", "## Acceptance\n\n- [ ] Keep security coverage.\n- [ ] Record contracts.\n", 1)
	legacy, err := ParseParts(body, order)
	if err != nil {
		t.Fatal(err)
	}
	tree, details, report, err := ConvertLegacyPlan(legacy, "reviewed-structure", MainWorktreeID)
	if err != nil {
		t.Fatalf("conversion failed: %v (%+v)", err, report)
	}
	if report.BodyAcceptanceCriteria != 2 || len(tree.Phases[0].Tasks) != 1 || tree.Phases[0].Tasks[0].ID != "1A.1" {
		t.Fatalf("misclassified acceptance or nested tasks: %#v %#v", report, tree.Phases)
	}
	for _, preserved := range []string{"Keep security coverage.", "Record contracts.", "### Design checks"} {
		if !strings.Contains(details, preserved) {
			t.Fatalf("lost domain requirement %q in %s", preserved, details)
		}
	}
	if strings.Contains(details, "- [x]") || strings.Contains(details, "- [ ]") {
		t.Fatalf("body checklist progress leaked into V2 details: %s", details)
	}
}

func TestConvertLegacyPlanBlocksUnverifiedCompletedBodyAcceptance(t *testing.T) {
	body, order := lifecycleFixture(false, false, false)
	body = strings.Replace(body, "## Acceptance\n", "## Acceptance\n\n- [x] Verified security condition.\n", 1)
	legacy, err := ParseParts(body, order)
	if err != nil {
		t.Fatal(err)
	}
	_, _, report, err := ConvertLegacyPlan(legacy, "body-acceptance", MainWorktreeID)
	if err == nil || report.BodyAcceptanceCriteria != 1 || len(report.Ambiguities) == 0 || len(report.Blockers) == 0 {
		t.Fatalf("lost completed acceptance provenance: %v %+v", err, report)
	}
}
