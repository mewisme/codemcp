package instructioncontext

import (
	"errors"
	"os"
	"strings"
	"testing"
)

func TestAgentWorkflowCoversNativeToolFlow(t *testing.T) {
	workflow := AgentWorkflow()
	for _, expected := range []string{
		"MCP session", "project_context", "workspace_container_context", "load_path_rules", "load_skill", "read_files", "read_text_file", "apply_patch", "edit_file", "multi_edit", "run_command", "rewind", "remember", "verify", "agent_complete",
	} {
		if !strings.Contains(workflow, expected) {
			t.Fatalf("workflow missing %q: %s", expected, workflow)
		}
	}
}

func TestAgentWorkflowRequiresExplicitTerminalCompletionWhenCapabilityExists(t *testing.T) {
	workflow := AgentWorkflow()
	server := StaticServerInstructions()
	for _, expected := range []string{
		"agent_complete is available in the current tool profile",
		"finish verification first",
		"final CodeMCP tool call",
		"completed only when",
		"partial",
		"blocked",
		"cancelled",
		"intermediate steps",
		"MCP disconnect",
		"transport close",
		"model-process exit",
		"never successful completion",
		"does not close the MCP transport",
	} {
		if !strings.Contains(workflow, expected) {
			t.Fatalf("workflow missing completion guidance %q: %s", expected, workflow)
		}
		if !strings.Contains(server, expected) {
			t.Fatalf("server instructions missing completion guidance %q: %s", expected, server)
		}
	}
}

func TestAgentWorkflowRequiresLifecycleDrivenBackgroundWaiting(t *testing.T) {
	workflow := AgentWorkflow()
	server := StaticServerInstructions()
	for _, expected := range []string{
		"start_process",
		"lifecycle-driven",
		"Do not poll process_status/process_output",
		"inspection/recovery",
		"stop_process is explicit cancellation/intervention",
		"No model continuation is proven",
		"return control after starting background work",
		"Intentional in-process sleep is valid",
	} {
		if !strings.Contains(workflow, expected) {
			t.Fatalf("workflow missing background guidance %q: %s", expected, workflow)
		}
		if !strings.Contains(server, expected) {
			t.Fatalf("server instructions missing background guidance %q: %s", expected, server)
		}
	}
}

func TestBackgroundWorkGuidanceCapabilityCombinations(t *testing.T) {
	tests := []struct {
		name         string
		capabilities BackgroundWorkCapabilities
		continuation string
	}{
		{name: "unproven", continuation: "No model continuation is proven, so return control after starting background work."},
		{name: "tasks-only", capabilities: BackgroundWorkCapabilities{TaskObservation: true}, continuation: "Tasks provide observation only and do not prove model continuation; return control after starting background work."},
		{name: "notification-only", capabilities: BackgroundWorkCapabilities{ServerNotification: true}, continuation: "Server notifications do not prove model continuation; return control after starting background work."},
		{name: "continuation", capabilities: BackgroundWorkCapabilities{ModelContinuation: true}, continuation: "The client proves model continuation; rely on that lifecycle path instead of polling."},
		{name: "continuation-and-steering", capabilities: BackgroundWorkCapabilities{ModelContinuation: true, InFlightSteering: true}, continuation: "The client proves model continuation and in-flight steering; rely on that lifecycle path instead of polling."},
	}
	const prefix = "Use start_process for long work; completion is lifecycle-driven. Do not poll process_status/process_output or Tasks to wait. Status/output are inspection/recovery; stop_process is explicit cancellation/intervention. "
	const suffix = " Intentional in-process sleep is valid."
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			want := prefix + tc.continuation + suffix
			if got := BackgroundWorkGuidanceFor(tc.capabilities); got != want {
				t.Fatalf("guidance=%q want=%q", got, want)
			}
			workflow := AgentWorkflowForBackground(tc.capabilities)
			if !strings.Contains(workflow, want) {
				t.Fatalf("workflow missing capability-specific guidance: %s", workflow)
			}
		})
	}
}

func TestAgentWorkflowDocumentsWorkspaceContainerOrchestration(t *testing.T) {
	workflow := AgentWorkflow()
	server := StaticServerInstructions()
	for _, expected := range []string{"ws_*", "wsc_*", "workspace-container orchestration scope", "workspace_container_context first", "member ws_*", "Never pass wsc_* as workspace_id", "never merge member cwd"} {
		if !strings.Contains(workflow, expected) {
			t.Fatalf("workflow missing container guidance %q: %s", expected, workflow)
		}
		if !strings.Contains(server, expected) {
			t.Fatalf("server instructions missing container guidance %q: %s", expected, server)
		}
	}
}

func TestAgentWorkflowRequiresImmediateRememberOnExplicitUserRequest(t *testing.T) {
	workflow := AgentWorkflow()
	for _, expected := range []string{"explicitly asks to remember", "call remember immediately in that same turn", "do not merely acknowledge or defer", "optional child key", "never repeat the scope as its child key", "memory_get", "complete canonical replacement note", "supersedes conflicting older memory", "instead of concatenating contradictory statements"} {
		if !strings.Contains(workflow, expected) {
			t.Fatalf("workflow missing immediate remember guidance %q: %s", expected, workflow)
		}
	}
}

func TestAgentWorkflowStoresMemoryConclusionsNotConversationHistory(t *testing.T) {
	workflow := AgentWorkflow()
	for _, expected := range []string{"durable workspace-specific conclusions", "do not store conversation history"} {
		if !strings.Contains(workflow, expected) {
			t.Fatalf("workflow missing canonical memory guidance %q: %s", expected, workflow)
		}
	}
}

func TestServerInstructionsRequireMemoryFetchEverySession(t *testing.T) {
	workflow := AgentWorkflow()
	server := StaticServerInstructions()
	for _, expected := range []string{"start of every MCP session", "fetch workspace memory", "project_context with memory enabled", "first work in each additional workspace"} {
		if !strings.Contains(workflow, expected) {
			t.Fatalf("workflow missing session memory bootstrap %q: %s", expected, workflow)
		}
		if !strings.Contains(server, expected) {
			t.Fatalf("server instructions missing session memory bootstrap %q: %s", expected, server)
		}
	}
}

func TestAgentWorkflowDocumentsMultiWorkspaceIsolationInvariant(t *testing.T) {
	workflow := AgentWorkflow()
	for _, expected := range []string{"multiple registered workspaces", "explicitly target workspace_id", "persisted shell cwd", "never carry workspace-specific state into another workspace"} {
		if !strings.Contains(workflow, expected) {
			t.Fatalf("workflow missing multi-workspace isolation invariant %q", expected)
		}
	}
}

func TestAgentWorkflowDoesNotRequireSkillBodiesUpFront(t *testing.T) {
	workflow := AgentWorkflow()
	if strings.Contains(workflow, "load every skill") || strings.Contains(workflow, "all skill bodies") {
		t.Fatalf("workflow eagerly loads skills: %s", workflow)
	}
	if !strings.Contains(workflow, "When a skill is applicable") {
		t.Fatalf("workflow must load only applicable skills: %s", workflow)
	}
}

func TestAgentAndServerWorkflowExposeCanonicalSlashSemantics(t *testing.T) {
	for _, value := range []string{AgentWorkflow(), StaticServerInstructions()} {
		for _, expected := range []string{
			"/plan",
			"/create-plan",
			"/skill",
			"/create-skill",
			"/rule",
			"/create-rule",
			"/<skill-name>",
			"skills/list",
			"skills/get",
			"list_skills/load_skill",
			"never fuzzy",
			"No /<rule-name>",
			"plan_execution=true",
			"raw-prompt interpretation belongs to the host agent",
		} {
			if !strings.Contains(value, expected) {
				t.Fatalf("workflow missing slash guidance %q: %s", expected, value)
			}
		}
	}
}

func TestAgentWorkflowIsStableAndNonEmpty(t *testing.T) {
	if strings.TrimSpace(DefaultAgentWorkflow) == "" || AgentWorkflow() != DefaultAgentWorkflow {
		t.Fatalf("workflow = %q", AgentWorkflow())
	}
}

func TestAgentWorkflowRequiresManagedProjectLocalTempStorage(t *testing.T) {
	workflow := AgentWorkflow()
	server := StaticServerInstructions()
	for _, expected := range []string{
		"create_temp_directory",
		".cm/tmp/<folder-name>",
		"release_temp_directory",
		"Unnamed project-local temp",
		"Keep explicit destinations",
		"agent_complete/runtime cleans leftovers",
	} {
		if !strings.Contains(workflow, expected) {
			t.Fatalf("workflow missing temp guidance %q: %s", expected, workflow)
		}
		if !strings.Contains(server, expected) {
			t.Fatalf("server instructions missing temp guidance %q: %s", expected, server)
		}
	}
	model := CanonicalServerInstructionModel()
	count := 0
	for _, directive := range model.Workflow {
		if directive.ID == "temporary-storage" {
			count++
			if directive.Text != guidanceTemp {
				t.Fatalf("temporary-storage directive text drifted: %q", directive.Text)
			}
		}
	}
	if count != 1 {
		t.Fatalf("temporary-storage directive count=%d", count)
	}
}

func TestPlanModeDirectiveUsesStandaloneWhitespaceDelimitedToken(t *testing.T) {
	for _, prompt := range []string{
		"/plan",
		" /plan ",
		"please /plan this change",
		"/plan\nthen describe the work",
		"implement this\t/plan\tbut do not code yet",
		"prefix\u2003/plan\u2003suffix",
	} {
		if !RequestsPlanMode(prompt) {
			t.Fatalf("expected Plan Mode for %q", prompt)
		}
	}
	for _, prompt := range []string{
		"",
		"plan",
		"/PLAN",
		"/planner",
		"/plan/foo",
		"./plan",
		"https://example.com/plan",
		"file:///plan",
		"say '/plan'",
		"(/plan)",
		"/plan,",
		"docs mention /planner mode",
	} {
		if RequestsPlanMode(prompt) {
			t.Fatalf("unexpected Plan Mode for %q", prompt)
		}
	}
}

func TestResolveSlashDirectiveUsesCanonicalAliasesAndExactSkillNames(t *testing.T) {
	tests := []struct {
		name       string
		prompt     string
		skillNames []string
		want       SlashDirective
		wantErr    error
	}{
		{name: "plan", prompt: "/plan", want: SlashDirective{Kind: SlashDirectivePlanMode}},
		{name: "create plan alias", prompt: "please /create-plan this", want: SlashDirective{Kind: SlashDirectivePlanMode}},
		{name: "skill authoring", prompt: "/skill", want: SlashDirective{Kind: SlashDirectiveSkillAuthoring, SkillName: "create-skill"}},
		{name: "skill core collision", prompt: "/skill", skillNames: []string{"skill"}, want: SlashDirective{Kind: SlashDirectiveSkillAuthoring, SkillName: "create-skill"}},
		{name: "create skill alias", prompt: "/create-skill", want: SlashDirective{Kind: SlashDirectiveSkillAuthoring, SkillName: "create-skill"}},
		{name: "rule authoring", prompt: "/rule", want: SlashDirective{Kind: SlashDirectiveRuleAuthoring, SkillName: "create-rule"}},
		{name: "rule core collision", prompt: "/rule", skillNames: []string{"rule"}, want: SlashDirective{Kind: SlashDirectiveRuleAuthoring, SkillName: "create-rule"}},
		{name: "create rule alias", prompt: "/create-rule", want: SlashDirective{Kind: SlashDirectiveRuleAuthoring, SkillName: "create-rule"}},
		{name: "fanout default", prompt: "/fanout", want: SlashDirective{FanoutMode: "default"}},
		{name: "fanout auto", prompt: "/fanout auto", want: SlashDirective{FanoutMode: "auto"}},
		{name: "fanout conservative", prompt: "please /fanout conservative now", want: SlashDirective{FanoutMode: "conservative"}},
		{name: "fanout aggressive", prompt: "/fanout aggressive", want: SlashDirective{FanoutMode: "aggressive"}},
		{name: "fanout off", prompt: "/fanout off", want: SlashDirective{FanoutMode: "off"}},
		{name: "fanout core collision", prompt: "/fanout aggressive", skillNames: []string{"fanout"}, want: SlashDirective{FanoutMode: "aggressive"}},
		{name: "fanout modifies exact skill", prompt: "/release-check /fanout aggressive", skillNames: []string{"release-check"}, want: SlashDirective{Kind: SlashDirectiveSkill, SkillName: "release-check", FanoutMode: "aggressive"}},
		{name: "exact dynamic skill", prompt: "use /release-check now", skillNames: []string{"release", "release-check"}, want: SlashDirective{Kind: SlashDirectiveSkill, SkillName: "release-check"}},
		{name: "unknown dynamic skill", prompt: "/release-chec", skillNames: []string{"release-check"}, want: SlashDirective{}},
		{name: "case sensitive", prompt: "/SKILL", want: SlashDirective{}},
		{name: "punctuation sensitive", prompt: "/skill,", want: SlashDirective{}},
		{name: "wrapped token", prompt: "(/skill)", want: SlashDirective{}},
		{name: "embedded slash", prompt: "/skill/foo", want: SlashDirective{}},
		{name: "double slash", prompt: "//skill", want: SlashDirective{}},
		{name: "unicode whitespace", prompt: "prefix\u2003/skill\u2003suffix", want: SlashDirective{Kind: SlashDirectiveSkillAuthoring, SkillName: "create-skill"}},
		{name: "same workflow aliases are compatible", prompt: "/skill /create-skill", want: SlashDirective{Kind: SlashDirectiveSkillAuthoring, SkillName: "create-skill"}},
		{name: "same dynamic skill repeated", prompt: "/release /release", skillNames: []string{"release"}, want: SlashDirective{Kind: SlashDirectiveSkill, SkillName: "release"}},
		{name: "conflicting authoring directives", prompt: "/skill /rule", wantErr: ErrAmbiguousSlashDirective},
		{name: "conflicting dynamic skills", prompt: "/release /review", skillNames: []string{"release", "review"}, wantErr: ErrAmbiguousSlashDirective},
		{name: "conflicting fanout modes", prompt: "/fanout conservative /fanout aggressive", wantErr: ErrAmbiguousFanoutMode},
		{name: "unknown token does not create ambiguity", prompt: "/skill /missing", want: SlashDirective{Kind: SlashDirectiveSkillAuthoring, SkillName: "create-skill"}},
		{name: "plan dominates authoring", prompt: "/skill /plan /rule", want: SlashDirective{Kind: SlashDirectivePlanMode}},
		{name: "plan dominates fanout", prompt: "/fanout aggressive /plan", want: SlashDirective{Kind: SlashDirectivePlanMode}},
		{name: "plan dominates conflicting fanout", prompt: "/fanout conservative /fanout aggressive /plan", want: SlashDirective{Kind: SlashDirectivePlanMode}},
		{name: "plan core collision", prompt: "/plan", skillNames: []string{"plan"}, want: SlashDirective{Kind: SlashDirectivePlanMode}},
		{name: "plan dominates earlier ambiguity", prompt: "/skill /rule /plan", want: SlashDirective{Kind: SlashDirectivePlanMode}},
		{name: "create plan dominates dynamic skill", prompt: "/release /create-plan", skillNames: []string{"release"}, want: SlashDirective{Kind: SlashDirectivePlanMode}},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			got, err := ResolveSlashDirective(tt.prompt, tt.skillNames)
			if !errors.Is(err, tt.wantErr) {
				t.Fatalf("ResolveSlashDirective(%q) error = %v, want %v", tt.prompt, err, tt.wantErr)
			}
			if got != tt.want {
				t.Fatalf("ResolveSlashDirective(%q) = %#v, want %#v", tt.prompt, got, tt.want)
			}
		})
	}
}

func TestResolveSlashDirectiveWithPrompts(t *testing.T) {
	tests := []struct {
		name    string
		message string
		skills  []string
		prompts []string
		want    SlashDirective
		wantErr error
	}{
		{name: "workspace prompt", message: "/commit", prompts: []string{"commit"}, want: SlashDirective{Kind: SlashDirectivePrompt, PromptName: "commit"}},
		{name: "prompt with instructions", message: "/commit only relevant files", prompts: []string{"commit"}, want: SlashDirective{Kind: SlashDirectivePrompt, PromptName: "commit"}},
		{name: "prompt within message", message: "please /commit now", prompts: []string{"commit"}, want: SlashDirective{Kind: SlashDirectivePrompt, PromptName: "commit"}},
		{name: "exact hyphen name", message: "/release-check", prompts: []string{"release-check"}, want: SlashDirective{Kind: SlashDirectivePrompt, PromptName: "release-check"}},
		{name: "only authorized prompt names", message: "/commit", prompts: []string{"other"}, want: SlashDirective{}},
		{name: "no fuzzy name", message: "/com", prompts: []string{"commit"}, want: SlashDirective{}},
		{name: "case sensitive", message: "/Commit", prompts: []string{"commit"}, want: SlashDirective{}},
		{name: "punctuation sensitive", message: "/commit,", prompts: []string{"commit"}, want: SlashDirective{}},
		{name: "no path syntax", message: "/commit/sub", prompts: []string{"commit"}, want: SlashDirective{}},
		{name: "no double slash", message: "//commit", prompts: []string{"commit"}, want: SlashDirective{}},
		{name: "repeated prompt", message: "/commit /commit", prompts: []string{"commit"}, want: SlashDirective{Kind: SlashDirectivePrompt, PromptName: "commit"}},
		{name: "prompt with fanout", message: "/commit /fanout auto", prompts: []string{"commit"}, want: SlashDirective{Kind: SlashDirectivePrompt, PromptName: "commit", FanoutMode: "auto"}},
		{name: "core precedence", message: "/skill", skills: []string{"skill"}, prompts: []string{"skill"}, want: SlashDirective{Kind: SlashDirectiveSkillAuthoring, SkillName: "create-skill"}},
		{name: "plan precedence", message: "/plan /commit", prompts: []string{"plan", "commit"}, want: SlashDirective{Kind: SlashDirectivePlanMode}},
		{name: "skill precedence", message: "/commit", skills: []string{"commit"}, prompts: []string{"commit"}, want: SlashDirective{Kind: SlashDirectiveSkill, SkillName: "commit"}},
		{name: "different prompts conflict", message: "/commit /review", prompts: []string{"commit", "review"}, wantErr: ErrAmbiguousSlashDirective},
		{name: "prompt and skill conflict", message: "/commit /review", prompts: []string{"commit"}, skills: []string{"review"}, wantErr: ErrAmbiguousSlashDirective},
		{name: "legacy resolver ignores prompts", message: "/commit", want: SlashDirective{}},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			got, err := ResolveSlashDirectiveWithPrompts(tc.message, tc.skills, tc.prompts)
			if !errors.Is(err, tc.wantErr) || got != tc.want {
				t.Fatalf("ResolveSlashDirectiveWithPrompts(%q) = %#v, %v; want %#v, %v", tc.message, got, err, tc.want, tc.wantErr)
			}
		})
	}
}

func TestPromptSlashGuidanceIsSharedAcrossClients(t *testing.T) {
	for _, instructions := range []string{AgentWorkflow(), StaticServerInstructions()} {
		for _, expected := range []string{
			"/<prompt-name>", "resolve_prompt_invocation", "execute",
			"/<skill-name>", "never fuzzy", "raw-prompt interpretation belongs to the host agent",
		} {
			if !strings.Contains(instructions, expected) {
				t.Errorf("instructions missing %q", expected)
			}
		}
	}
}

func TestCoreSlashDirectiveNamesAreCanonicalAndDefensive(t *testing.T) {
	want := []string{"plan", "create-plan", "skill", "create-skill", "rule", "create-rule", "fanout"}
	got := CoreSlashDirectiveNames()
	if strings.Join(got, ",") != strings.Join(want, ",") {
		t.Fatalf("CoreSlashDirectiveNames() = %#v, want %#v", got, want)
	}
	got[0] = "mutated"
	if again := CoreSlashDirectiveNames(); again[0] != "plan" {
		t.Fatalf("CoreSlashDirectiveNames leaked mutable state: %#v", again)
	}
}

func TestFanoutDirectiveUsesExactWhitespaceDelimitedGrammar(t *testing.T) {
	for _, prompt := range []string{
		"/fanout",
		"/fanout auto",
		"prefix /fanout conservative suffix",
		"prefix\u2003/fanout\u2003aggressive",
		"/fanout off",
	} {
		directive, err := ResolveSlashDirective(prompt, nil)
		if err != nil || directive.FanoutMode == "" {
			t.Fatalf("expected Fanout directive for %q: %#v err=%v", prompt, directive, err)
		}
	}
	for _, prompt := range []string{
		"/FANOUT aggressive",
		"/fanout, aggressive",
		"(/fanout) aggressive",
		"/fanout/aggressive",
		"//fanout aggressive",
	} {
		directive, err := ResolveSlashDirective(prompt, nil)
		if err != nil || directive.FanoutMode != "" {
			t.Fatalf("unexpected Fanout directive for %q: %#v err=%v", prompt, directive, err)
		}
	}
	directive, err := ResolveSlashDirective("/fanout AGGRESSIVE", nil)
	if err != nil || directive.FanoutMode != "default" {
		t.Fatalf("case-sensitive mode must leave bare Fanout default: %#v err=%v", directive, err)
	}
}

func TestPlanModeGuidanceIsCanonicalAndStopsBeforeImplementation(t *testing.T) {
	server := StaticServerInstructions()
	for _, expected := range []string{
		"exact standalone whitespace-delimited token",
		"project_context with memory enabled",
		"inspect applicable rules and skills",
		"audit relevant source plus persisted plan state",
		"persist through create_plan",
		"do not return only an unpersisted prose plan",
		"Do not perform implementation mutations",
		"final create_plan mutation",
		"dominates contradictory same-request implementation wording",
		"stop before implementation",
		"do not fall through to implementation",
		"agent_complete terminal semantics",
		"Generic MCP servers cannot hard-block unrelated Tool calls",
		"original raw user prompt",
		"raw-prompt interpretation belongs to the host agent",
		"typed local Plan Mode",
	} {
		if !strings.Contains(server, expected) {
			t.Fatalf("Plan Mode guidance missing %q: %s", expected, server)
		}
	}

	model := CanonicalServerInstructionModel()
	count := 0
	for _, directive := range model.Workflow {
		if directive.ID == "plan-mode" {
			count++
			if directive.Text != guidancePlanMode {
				t.Fatalf("plan-mode directive text drifted: %q", directive.Text)
			}
		}
	}
	if count != 1 || strings.Count(server, guidancePlanMode) != 1 {
		t.Fatalf("plan-mode directive count=%d rendered=%d", count, strings.Count(server, guidancePlanMode))
	}
}

func TestPlanContinuationGuidanceUsesDeterministicSelectionAndCanonicalProgressUpdates(t *testing.T) {
	server := StaticServerInstructions()
	for _, expected := range []string{
		"exact plan_name wins",
		"project_context defaults active",
		"infers only one active plan",
		"plan_view=done for completed; plan_view=archive read-only",
		"plan_view=archive",
		"plan_view=done",
		"plan_execution=true",
		"session/workspace/worktree",
		"embedded Implementation order",
		"V2 has no embedded Implementation order",
		"name scopes worktree",
		"content_id tracks revision",
		"Implement only bound phase",
		"synced Ordered phases",
		"create_plan update",
		"latest expected_content_id",
		"completed_phase_count",
		"next_phase",
		"completed plans archive",
		"incomplete phases reject status=completed",
		"Never edit progress or metadata through generic file tools",
	} {
		if !strings.Contains(server, expected) {
			t.Fatalf("plan continuation guidance missing %q: %s", expected, server)
		}
	}
	model := CanonicalServerInstructionModel()
	count := 0
	for _, directive := range model.Workflow {
		if directive.ID == "plan-continuation" {
			count++
			if directive.Text != guidancePlanContinuation {
				t.Fatalf("plan-continuation directive text drifted: %q", directive.Text)
			}
		}
	}
	if count != 1 || strings.Count(server, guidancePlanContinuation) != 1 {
		t.Fatalf("plan-continuation directive count=%d rendered=%d", count, strings.Count(server, guidancePlanContinuation))
	}
	if strings.Contains(DefaultAgentWorkflow, guidancePlanContinuation) {
		t.Fatal("plan continuation guidance was duplicated into project-context workflow budget")
	}
}

func TestPlanInstructionsSeparateV2YAMLTreeFromLegacyChecklistAndRequireReadmission(t *testing.T) {
	workflow := AgentWorkflow()
	server := StaticServerInstructions()
	if !strings.Contains(workflow, "/plan|/create-plan=Plan Mode") || !strings.Contains(workflow, "plan_execution=true") {
		t.Fatal("project workflow no longer directs agents to canonical Plan Mode and execution binding")
	}
	for _, expected := range []string{
		"schema_version=2",
		"plan_tree",
		"Implementation order",
		"migrate_plan",
		"phase_by_phase",
		"until_timeout",
		"agent_complete",
		"readmission",
	} {
		if !strings.Contains(server, expected) {
			t.Errorf("server instructions must include %q", expected)
		}
	}
	for _, expected := range []string{
		"V2 has no embedded Implementation order",
		"all canonical tasks and phase acceptance gates",
		"persisted update_plan_tasks/create_plan",
		"a commit for changed tracked work",
		"authenticated phase_closure_receipt",
		"terminal agent_complete",
		"project_context(plan_execution=true, continue_next_phase=true) scheduler readmission",
		"plain project_context(plan_execution=true) preserves the closed binding",
		"receipt alone insufficient",
		"terminal acceptance independent",
		"embedded Implementation order for V1",
		"migrate_plan requires parity preview and acknowledgement",
	} {
		if !strings.Contains(server, expected) {
			t.Errorf("server instructions missing canonical plan contract %q", expected)
		}
	}
}

func TestPlanRecoveryGuidanceRequiresVerifiedOwnershipAndApproval(t *testing.T) {
	workflow := AgentWorkflow()
	server := StaticServerInstructions()
	for _, expected := range []string{
		"plan_execution_conflict", "plan_execution_recovery_required",
		"project_context(plan_execution=false)", "preview_plan_queue",
		"live owner", "safe agent_complete", "never steal lease",
		"old session or managed attempt has ended", "work has drained", "local operator approval", "recover_plan_execution_lease",
		"fresh trusted project_context(plan_execution=true)",
		"recheck queue admission", "resume canonical task", "Never edit lease files or spoof identities",
	} {
		if !strings.Contains(workflow, expected) {
			t.Fatalf("project workflow missing recovery guidance %q", expected)
		}
	}
	for _, expected := range []string{
		"Plan lease conflict", "preview_plan_queue", "project_context(plan_execution=false)",
		"Never steal a live lease", "recover_plan_execution_lease", "operator approval",
		"old session or managed attempt has ended", "work has drained",
	} {
		if !strings.Contains(server, expected) {
			t.Fatalf("server instructions missing recovery guidance %q", expected)
		}
	}
	count := 0
	for _, directive := range CanonicalServerInstructionModel().Workflow {
		if directive.ID == "plan-recovery" {
			count++
			if directive.Text != serverPlanRecovery {
				t.Fatalf("plan recovery directive drifted: %q", directive.Text)
			}
		}
	}
	if count != 1 || strings.Count(server, serverPlanRecovery) != 1 || strings.Count(workflow, guidancePlanRecovery) != 1 {
		t.Fatalf("plan recovery guidance not rendered exactly once: directive=%d server=%d project=%d", count, strings.Count(server, serverPlanRecovery), strings.Count(workflow, guidancePlanRecovery))
	}
}

func TestSharedToolLifecycleGuidanceIsConsistentAndBounded(t *testing.T) {
	workflow := AgentWorkflow()
	server := StaticServerInstructions()
	model := CanonicalServerInstructionModel()
	for _, tc := range []struct {
		id       string
		guidance string
		terms    []string
	}{
		{"plan-boundary", guidancePlanBoundary, []string{"Plan Mode", "never implement", "plan_execution=true", "plan_tree", "phase_by_phase", "until_timeout", "continue_next_phase=true", "CAS"}},
		{"managed-child", guidanceManagedChild, []string{"agent_claim", "stop if claim fails", "project_context(include_memory=true)", "agent_reasoning", "agent_checkpoint", "agent_complete", "result_markdown", "final CodeMCP tool call"}},
		{"git", guidanceGit, []string{"git_status", "git_diff", "git_add(all=false, files=[...])", "git_commit(stage_all=false)", "staged diff", "repository hooks", "Never commit or push without authorization"}},
		{"approval", guidanceApproval, []string{"approval_required", "unchanged business arguments", "_approval", "challenge_id", "Desktop", "cm request", "do not retry denial", "at most 3 attempts", "Never bypass approval"}},
		{"upstream", guidanceUpstream, []string{"upstream_servers", "upstream_tools", "upstream_call", "not workspace-enforced", "server trust", "tool schema", "Do not forward secrets", "Tool availability varies by profile"}},
	} {
		if strings.Count(workflow, tc.guidance) != 1 || strings.Count(server, tc.guidance) != 1 {
			t.Fatalf("%s guidance missing or duplicated", tc.id)
		}
		count := 0
		for _, directive := range model.Workflow {
			if directive.ID == tc.id {
				count++
				if directive.Text != tc.guidance {
					t.Fatalf("%s server directive drifted", tc.id)
				}
			}
		}
		if count != 1 {
			t.Fatalf("%s directive count = %d", tc.id, count)
		}
		for _, term := range tc.terms {
			if !strings.Contains(workflow, term) || !strings.Contains(server, term) {
				t.Errorf("%s guidance missing %q", tc.id, term)
			}
		}
	}
	if len(workflow) > 9000 {
		t.Fatalf("shared agent workflow exceeded compact instruction budget: %d bytes", len(workflow))
	}
}

func TestInstructionBootstrapLoadsAndAcknowledgesRulesSeparatelyFromSkills(t *testing.T) {
	for _, instructions := range []string{AgentWorkflow(), StaticServerInstructions()} {
		for _, required := range []string{"load_rules", "ack_rules", "mandatory rules", "before work", "Skills catalog", "not activation", "When a skill is applicable", "skills/list", "skills/get", "list_skills/load_skill", "never preload all"} {
			if !strings.Contains(instructions, required) {
				t.Errorf("missing rules/skills bootstrap guidance %q", required)
			}
		}
		if strings.Index(instructions, "load_rules") > strings.Index(instructions, "ack_rules") || strings.Count(instructions, guidanceRules) != 1 || strings.Count(instructions, guidanceSkills) != 1 {
			t.Error("mandatory rule bootstrap or Skill activation guidance is out of order or duplicated")
		}
	}
	model := CanonicalServerInstructionModel()
	count := 0
	for _, directive := range model.Context {
		if directive.ID == "mandatory-rules" {
			count++
			if directive.Text != guidanceRules {
				t.Fatal("server mandatory-rules directive drifted")
			}
		}
	}
	if count != 1 {
		t.Fatalf("mandatory-rules directive count=%d", count)
	}
}

func TestDefaultInstructionBudgetsRemainBelowTransportLimits(t *testing.T) {
	if size := len(DefaultAgentWorkflow); size >= 7000 {
		t.Fatalf("DefaultAgentWorkflow is %d bytes, must be below 7000", size)
	}
	if size := len(StaticServerInstructions()); size >= 8192 {
		t.Fatalf("StaticServerInstructions is %d bytes, must be below 8192", size)
	}
}

func TestSharedGuidanceRendersIntoWorkflowAndServerInstructions(t *testing.T) {
	workflow := AgentWorkflow()
	server := StaticServerInstructions()
	steps := SharedGuidanceSteps()
	if len(steps) == 0 {
		t.Fatal("shared guidance is empty")
	}
	for _, step := range steps {
		if !strings.Contains(workflow, step) {
			t.Fatalf("workflow missing shared guidance %q", step)
		}
		if !strings.Contains(server, step) {
			t.Fatalf("server instructions missing shared guidance %q", step)
		}
	}
	for _, expected := range []string{"workspace_list", "workspace_status", "workspace_container_context", "persisted shell cwd", "agent_status", "project_context", "list_skills"} {
		if !strings.Contains(server, expected) {
			t.Fatalf("server instructions missing bootstrap %q: %s", expected, server)
		}
	}
	if strings.Contains(server, "workspace_register") {
		t.Fatalf("server instructions still expose workspace_register: %s", server)
	}
}

func TestSharedGuidanceStepsReturnsCopy(t *testing.T) {
	first := SharedGuidanceSteps()
	first[0] = "mutated"
	second := SharedGuidanceSteps()
	if len(second) == 0 || second[0] == "mutated" {
		t.Fatalf("shared guidance leaked mutable state: %#v", second)
	}
}

func TestCanonicalServerInstructionModelIsDeterministicAndBounded(t *testing.T) {
	model := CanonicalServerInstructionModel()
	first := RenderServerInstructions(model, ServerInstructionRenderOptions{})
	second := RenderServerInstructions(CanonicalServerInstructionModel(), ServerInstructionRenderOptions{})
	if first != second || first != StaticServerInstructions() {
		t.Fatalf("server instruction rendering is not deterministic")
	}
	if len(first) == 0 || len(first) > 8192 {
		t.Fatalf("server instructions length=%d", len(first))
	}
	for _, expected := range []string{"workspace_list", "workspace_container_context", "project_context", "load_path_rules", "load_skill", "/plan", "create_plan", "apply_patch", "run_command", "verify", "agent_complete"} {
		if !strings.Contains(first, expected) {
			t.Fatalf("server instructions missing %q", expected)
		}
	}
	if strings.Contains(first, "workspace_register") {
		t.Fatalf("server instructions still expose workspace_register")
	}
}

func TestToolCapabilityDiscoveryGuidanceIsNonCoerciveAndSchemaAuthoritative(t *testing.T) {
	for _, guidance := range []string{AgentWorkflow(), StaticServerInstructions()} {
		for _, expected := range []string{
			"Tool capabilities block",
			"capability discovery is guidance, not a requirement",
			"MCP tool schema and description are the source of truth",
			"run_command remains valid",
			"never forbids shell equivalents",
		} {
			if !strings.Contains(guidance, expected) {
				t.Fatalf("capability discovery guidance missing %q: %s", expected, guidance)
			}
		}
	}
}

func TestCapabilityDiscoveryGuidanceDoesNotHardCodeSpecializedInventory(t *testing.T) {
	for _, path := range []string{"formatter.go", "workflow.go"} {
		data, err := os.ReadFile(path)
		if err != nil {
			t.Fatal(err)
		}
		for _, tool := range []string{"git_push", "git_log", "agent_spawn"} {
			if strings.Contains(string(data), tool) {
				t.Fatalf("%s hard-codes specialized inventory tool %q", path, tool)
			}
		}
	}
}

func TestAgentDelegationGuidanceBootstrapsFanoutWithoutDuplicatingPolicy(t *testing.T) {
	workflow := AgentWorkflow()
	server := StaticServerInstructions()
	for _, expected := range []string{
		"fanout_turn",
		"exact current user prompt",
		"/fanout",
		"transient Fanout strategy",
		"automatically delegate safe, meaningful independent workstreams",
		"do not wait for the user to request fanout or choose a job count",
		"runtime/backend readiness, capacity",
		"Generic MCP Tool calls do not carry the original raw user prompt",
		"slash interpretation belongs to the host agent",
	} {
		if !strings.Contains(workflow, expected) {
			t.Fatalf("workflow missing Fanout bootstrap %q: %s", expected, workflow)
		}
		if !strings.Contains(server, expected) {
			t.Fatalf("server instructions missing Fanout bootstrap %q: %s", expected, server)
		}
	}
	for _, detailed := range []string{
		"Parallel mutation requires explicit disjoint ownership",
		"bounded `agent_wait`",
		"live idle child",
		"claimed children cannot use `agent_spawn`",
		"Deduplicate overlapping findings",
	} {
		if strings.Contains(workflow, detailed) || strings.Contains(server, detailed) {
			t.Fatalf("detailed Fanout policy leaked into unconditional workflow: %q", detailed)
		}
	}
	if len(workflow) == 0 || len(workflow) > 8192 {
		t.Fatalf("project-context workflow length=%d", len(workflow))
	}
	model := CanonicalServerInstructionModel()
	count := 0
	for _, directive := range model.Workflow {
		if directive.ID == "agent-delegation" {
			count++
			if directive.Text != guidanceAgentDelegation {
				t.Fatalf("agent-delegation directive drifted: %q", directive.Text)
			}
		}
	}
	if count != 1 {
		t.Fatalf("agent-delegation directive count=%d want=1", count)
	}
	for _, name := range CoreSlashDirectiveNames() {
		if name == "agent" {
			t.Fatal("managed-agent delegation was exposed as /agent slash mode")
		}
	}
}

func TestCanonicalServerInstructionModelContainsNoTransientWorkspaceContent(t *testing.T) {
	value := StaticServerInstructions()
	for _, forbidden := range []string{"ws_secret_runtime", "/tmp/private-workspace", "user@example.com", "Bearer ", "sk-"} {
		if strings.Contains(value, forbidden) {
			t.Fatalf("server instructions contain transient or secret marker %q", forbidden)
		}
	}
}
