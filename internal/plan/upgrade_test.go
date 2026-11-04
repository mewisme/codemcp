package plan

import (
	"bytes"
	"strings"
	"testing"
)

func TestUpgradeHistoricalPlanPreservesCompletedAndPendingProgress(t *testing.T) {
	for _, completed := range []bool{false, true} {
		body, order := lifecycleFixture(completed, completed, completed)
		source, err := ParseParts(body, order)
		if err != nil {
			t.Fatal(err)
		}
		source, err = source.WithArtifactMetadata("lifecycle-plan", MainWorktreeID)
		if err != nil {
			t.Fatal(err)
		}
		raw := source.Render()
		converted, changed, err := UpgradeToCanonical(raw, "lifecycle-plan", MainWorktreeID)
		if err != nil {
			t.Fatalf("automatic import (completed=%t): %v", completed, err)
		}
		if !changed || converted.SchemaVersion() != V2SchemaVersion || converted.Status() != source.Status() ||
			converted.CompletedPhaseCount() != source.CompletedPhaseCount() {
			t.Fatalf("historical plan parity lost: %v %v", changed, converted)
		}
		for _, value := range []string{"schema_version: 2", "### Task", "## Final Acceptance"} {
			if !bytes.Contains(converted.Render(), []byte(value)) {
				t.Errorf("missing canonical structure %q", value)
			}
		}
		again, changed, err := UpgradeToCanonical(converted.Render(), "lifecycle-plan", MainWorktreeID)
		if err != nil || changed || !bytes.Equal(again.Render(), converted.Render()) {
			t.Fatalf("canonical import not idempotent: changed=%t, error=%v", changed, err)
		}
	}
}

func TestUpgradeHistoricalYAMLPlanPreservesEvidenceAndIdentity(t *testing.T) {
	source := []byte(v2YAMLFixture())
	converted, changed, err := UpgradeToCanonical(source, "transport-integrity", MainWorktreeID)
	if err != nil || !changed {
		t.Fatalf("historical YAML import: changed=%t error=%v", changed, err)
	}
	read, err := ParseV2Frontmatter(converted.Render(), "transport-integrity", MainWorktreeID)
	if err != nil {
		t.Fatal(err)
	}
	if read.Tree.Phases[0].ID != "1A" || read.Tree.Phases[1].Tasks[0].ID != "21.1" ||
		read.Tree.Phases[0].Tasks[0].Status != TaskCompleted ||
		read.Progress.NextTaskID != "21.1" {
		t.Fatalf("historical typed progress changed: %#v", read.Tree)
	}
	if !bytes.Contains(converted.Render(), []byte("## Phase 1A: Authorization")) {
		t.Fatal("historical phase metadata did not become structural Markdown")
	}
}

func TestUpgradeRejectsAmbiguousHistoricalChecklist(t *testing.T) {
	body, order := lifecycleFixture(false, false, false)
	body = strings.Replace(body, "- [ ] Define the model.", "- [ ] Define the model.\n- [X] Unclear work.", 1)
	source, err := ParseParts(body, order)
	if err != nil {
		t.Fatal(err)
	}
	source, err = source.WithArtifactMetadata("lifecycle-plan", MainWorktreeID)
	if err != nil {
		t.Fatal(err)
	}
	if _, _, err := UpgradeToCanonical(source.Render(), "lifecycle-plan", MainWorktreeID); err == nil {
		t.Fatal("ambiguous historical progress converted without a parity diagnostic")
	}
	archived, changed, err := UpgradeHistoricalArchive(source.Render(), "lifecycle-plan", MainWorktreeID)
	if err != nil || !changed {
		t.Fatalf("historical archive snapshot was rejected: changed=%t err=%v", changed, err)
	}
	if archived.Status() != source.Status() || archived.CompletedPhaseCount() != source.CompletedPhaseCount() ||
		archived.PhaseCount() != source.PhaseCount() {
		t.Fatal("historical archive lost phase-level status parity")
	}
	if !bytes.Contains(archived.Render(), source.Render()) {
		t.Fatal("historical archive did not retain the unmodified source verbatim")
	}
	if bytes.Contains(archived.Render(), []byte("content_ref:")) {
		t.Fatal("historical archive emitted obsolete structural metadata")
	}
	repeat, changed, err := UpgradeHistoricalArchive(archived.Render(), "lifecycle-plan", MainWorktreeID)
	if err != nil || changed || !bytes.Equal(repeat.Render(), archived.Render()) {
		t.Fatalf("historical archive conversion is not idempotent: %t %v", changed, err)
	}
}
