package skills

import (
	"strings"
	"testing"
)

func TestBuiltinCreatePlanSkillDocumentsSingleCanonicalSchemaAndPhaseClosure(t *testing.T) {
	loaded, ok := builtinLoaded(BuiltinCreatePlanName, 500_000)
	if !ok || loaded.Truncated {
		t.Fatalf("builtin create-plan unavailable or truncated: ok=%t truncated=%t", ok, loaded.Truncated)
	}
	for _, expected := range []string{
		"schema_version: 2",
		"server fills 2 automatically",
		"plan_tree",
		"ID and a nonempty title",
		"## Phase 2: Phase title",
		"### Task 2.3: Task title",
		"## Final Acceptance",
		"content_ref",
		"phase_by_phase",
		"until_timeout",
		"phase_closure_receipt",
		"agent_complete(status=completed)",
		"continue_next_phase=true",
		"terminal acceptance",
		"parity",
		"automatically",
		"plan_view=done",
		"plan_view=archive",
	} {
		if !strings.Contains(loaded.Content, expected) {
			t.Errorf("builtin create-plan guidance missing %q", expected)
		}
	}
	for _, forbidden := range []string{"backwards-compatible", "migrate_plan", "preview_content_id", "acknowledge_migration"} {
		if strings.Contains(loaded.Content, forbidden) {
			t.Errorf("obsolete authoring pathway exposed in builtin guidance: %s", forbidden)
		}
	}
}
