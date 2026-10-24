package skills

import (
	"strings"
	"testing"
)

func TestBuiltinCreatePlanSkillDocumentsVersionedAuthoringAndPhaseClosure(t *testing.T) {
	loaded, ok := builtinLoaded(BuiltinCreatePlanName, 500_000)
	if !ok || loaded.Truncated {
		t.Fatalf("builtin create-plan unavailable or truncated: ok=%t truncated=%t", ok, loaded.Truncated)
	}
	for _, expected := range []string{
		"New plans should use the V2 schema",
		"schema_version=2",
		"No descriptive title or overview is authored in YAML",
		"content_ref",
		"plan_tree",
		"Markdown details containing all descriptive titles",
		"single canonical YAML tree/frontmatter",
		"V2 must never contain an embedded # Implementation order",
		"separate implementation_order, or legacy plan_content",
		"Default execution.mode to phase_by_phase when omitted",
		"execution.mode=until_timeout",
		"all canonical tasks, phase acceptance gates and validation",
		"one nonempty phase commit",
		"agent_complete(status=completed)",
		"project_context(plan_view=active, plan_execution=true, continue_next_phase=true)",
		"Plain project_context(plan_execution=true) retains the closed current phase",
		"phase_closure_receipt is an internal handoff proof, not terminal agent_complete",
		"it never replaces a needed Git commit or fresh scheduler readmission",
		"terminal acceptance",
		"backwards-compatible V1 authoring",
		"embedded Ordered phases checklist",
		"migrate_plan workflow",
		"parity report",
		"preview_content_id",
		"acknowledge_migration",
	} {
		if !strings.Contains(loaded.Content, expected) {
			t.Errorf("builtin create-plan guidance missing %q", expected)
		}
	}
	if strings.Contains(loaded.Content, "calls agent_complete(status=completed), and obtains fresh") {
		t.Fatal("terminal completion is not an in-session phase rebind")
	}
}
