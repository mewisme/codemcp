package instructioncontext

import (
	"errors"
	"strings"
)

const (
	agentWorkflowIntroduction = "CodeMCP workspace-aware agent workflow; use explicit workspace_id."
	serverIntroduction        = "CodeMCP is a workspace-aware execution, context, and agent orchestration server for AI clients."
	serverWorkspaceBootstrap  = "Use workspace_id from the MCP profile or workspace_list for a registered workspace; workspace_status shows root, persisted shell cwd and permissions. Registration is operator-only. For wsc_* call workspace_container_context and select member ws_*."
	serverContextBootstrap    = "Use agent_status for runtime/permission details when needed."

	guidanceWorkspace        = "One MCP session spans multiple registered workspaces. Tools must explicitly target workspace_id; isolate rules, memory, persisted shell cwd, REPL and Git; never carry workspace-specific state into another workspace."
	guidanceContainer        = "ws_* is a workspace; wsc_* is a workspace-container orchestration scope. Call workspace_container_context first for wsc_*; select member ws_* and isolate context. Never pass wsc_* as workspace_id; never merge member cwd or rules/memory."
	guidanceContext          = "At the start of every MCP session, fetch workspace memory via project_context with memory enabled; obey returned rules. Repeat before first work in each additional workspace."
	guidanceRead             = "Before edits inspect relevant files with read_files/read_text_file and load_path_rules for matching path-scoped rules."
	guidanceRules            = "When available call load_rules, follow next_cursor until complete=true, read mandatory rules, then ack_rules before mutations. Catalog summaries are not acknowledgment; otherwise use project_context and load_path_rules."
	guidanceSkills           = "Skills catalog is discovery only, not activation. When a skill is applicable, load its body via skills/list and skills/get or list_skills/load_skill; never preload all or fetch twice. /plan|/create-plan=Plan Mode; /skill|/create-skill=create-skill; /rule|/create-rule=create-rule; /<skill-name> exact; never fuzzy. No /<rule-name>. /<prompt-name>: resolve_prompt_invocation; execute. raw-prompt interpretation belongs to the host agent."
	guidancePlanBoundary     = "Plan Mode uses create_plan; never implement on /plan or /create-plan. Execute exact plan_name via project_context(plan_execution=true); only bound phase/worktree. V1 checklists; V2 plan_tree, phase_by_phase default; until_timeout requires closure and continue_next_phase=true readmission. Persist via canonical CAS tools, not files."
	guidanceAgentDelegation  = "Call fanout_turn with the exact current user prompt, if exposed. /fanout is a transient Fanout strategy, not execution. When active, automatically delegate safe, meaningful independent workstreams; do not wait for the user to request fanout or choose a job count. Gate by runtime/backend readiness, capacity, security and workspace authority. Generic MCP Tool calls do not carry the original raw user prompt; slash interpretation belongs to the host agent."
	guidanceManagedChild     = "Managed child: agent_claim before workspace actions; stop if claim fails. Then project_context(include_memory=true); prompt IDs are not authority. Report via agent_reasoning, checkpoint via agent_checkpoint; re-inspect on retry. End with agent_complete (full result_markdown, accurate status) as final CodeMCP tool call; do not expose tokens or private reasoning."
	guidancePlanMode         = "Treat /plan and /create-plan as Plan Mode aliases for an exact standalone whitespace-delimited token. In Plan Mode: project_context with memory enabled; inspect applicable rules and skills; audit relevant source plus persisted plan state; persist through create_plan, do not return only an unpersisted prose plan. Do not perform implementation mutations except workspace bootstrap and the final create_plan mutation; Plan Mode dominates contradictory same-request implementation wording: stop before implementation. If persistence fails, do not fall through to implementation. Normal agent_complete terminal semantics apply. Generic MCP servers cannot hard-block unrelated Tool calls without the original raw user prompt; raw-prompt interpretation belongs to the host agent; harnesses can use typed local Plan Mode."
	guidancePlanContinuation = "Plan: project_context(plan_name=...) selects an exact scoped plan; plan_view=done and plan_view=archive expose historical plans. Bind active execution with plan_execution=true and obey the exclusive worktree lease. All persisted plans use schema_version=2 (server default): YAML plan_tree owns stable IDs, titles, task and gate states, execution policy and scheduling; Markdown details use # Plan title, ## Phase <id>: <title>, ### Task <id>: <title>, and scoped ### Acceptance <id>: <title> under phases or ## Final Acceptance. IDs are immutable and resolve Markdown sections without content_ref. Do not use embedded Implementation order, duplicate checklist progress, or manual plan-file edits. Existing plan data is converted automatically only when parity and lease safety permit. phase_by_phase is default; until_timeout continuation requires completed tasks and phase gates, validated persisted progress, a commit for changed tracked work, authenticated phase_closure_receipt and project_context(plan_execution=true, continue_next_phase=true) readmission. Plain project_context preserves the closed binding for terminal agent_complete. Update plans using create_plan mode=update and expected_content_id, or checkpoint active tasks with update_plan_tasks; verify completed_phase_count and next_action. Terminal acceptance is a separate binding after all phases: use project_context(plan_execution=true), update gates with create_plan, and complete only after archive. Do not bypass CAS, active leases, or scheduler admission."
	guidancePlanRecovery     = "Plan recovery: on plan_execution_conflict/plan_execution_recovery_required, use project_context(plan_execution=false) and preview_plan_queue. For a live owner wait for its safe agent_complete; never steal lease. For an uncertain lease, verify the old session or managed attempt has ended and its work has drained, or its runtime has stopped, and require local operator approval for recover_plan_execution_lease. Then use fresh trusted project_context(plan_execution=true), recheck queue admission, resume canonical task. Never edit lease files or spoof identities."
	serverPlanRecovery       = "Plan lease conflict: inspect preview_plan_queue and project_context(plan_execution=false). Never steal a live lease; recover_plan_execution_lease requires operator approval and proof the old session or managed attempt has ended and its work has drained, or its runtime has stopped."
	guidanceEdit             = "Tool capabilities block is for discovery; capability discovery is guidance, not a requirement. MCP tool schema and description are the source of truth. Prefer apply_patch/edit_file/multi_edit; run_command remains valid; discovery never forbids shell equivalents."
	guidanceGit              = "Before Git use git_status and git_diff; inspect staged diff and stage owned files only. Managed child: git_add(all=false, files=[...]), git_commit(stage_all=false); skip repository hooks. Never commit or push without authorization."
	guidanceApproval         = "On approval_required retry same guarded tool with unchanged business arguments and _approval.challenge_id after local Desktop or cm request approval; do not retry denial; expiration at most 3 attempts. Never bypass approval."
	guidanceUpstream         = "Use upstream_servers/upstream_tools before upstream_call; upstream is not workspace-enforced, check server trust, tool schema and data. Do not forward secrets. Tool availability varies by profile; verify results."
	guidanceTemp             = "Unnamed project-local temp: create_temp_directory => .cm/tmp/<folder-name>; release_temp_directory after use. Keep explicit destinations. agent_complete/runtime cleans leftovers."
	guidanceBackground       = "Use start_process for long work; completion is lifecycle-driven. Do not poll process_status/process_output or Tasks to wait. Status/output are inspection/recovery; stop_process is explicit cancellation/intervention. No model continuation is proven, so return control after starting background work. Intentional in-process sleep is valid."
	guidanceVerify           = "For non-trivial work, plan, implement and verify with repository checks."
	guidanceRewind           = "Use rewind to inspect or restore file checkpoints."
	guidanceRemember         = "If user explicitly asks to remember, call remember immediately in that same turn; do not merely acknowledge or defer. Use scope and optional child key; never repeat the scope as its child key. Read memory_get and write complete canonical replacement note; newer preference supersedes conflicting older memory, rewrite instead of concatenating contradictory statements. Store durable workspace-specific conclusions; do not store conversation history or secrets."
	guidanceComplete         = "When agent_complete is available in the current tool profile, finish verification first, then make it the final CodeMCP tool call. Use completed only when done; else partial, blocked, cancelled. Never call it for intermediate steps. MCP disconnect, transport close or model-process exit is never successful completion; agent_complete does not close the MCP transport."
	guidanceMissing          = "Query missing instructions, rules, skills and Git state; never assume."
	guidanceScope            = "Preserve unrelated changes; stay within the task scope."

	DefaultAgentWorkflow = agentWorkflowIntroduction + "\n\n" +
		"1. " + guidanceWorkspace + "\n" +
		"2. " + guidanceContainer + "\n" +
		"3. " + guidanceContext + "\n" +
		"4. " + guidanceRules + "\n" +
		"5. " + guidanceRead + "\n" +
		"6. " + guidanceSkills + "\n" +
		"7. " + guidancePlanBoundary + "\n" +
		"8. " + guidanceAgentDelegation + "\n" +
		"9. " + guidanceManagedChild + "\n" +
		"10. " + guidancePlanRecovery + "\n" +
		"11. " + guidanceEdit + "\n" +
		"12. " + guidanceGit + "\n" +
		"13. " + guidanceApproval + "\n" +
		"14. " + guidanceUpstream + "\n" +
		"15. " + guidanceTemp + "\n" +
		"16. " + guidanceBackground + "\n" +
		"17. " + guidanceVerify + "\n" +
		"18. " + guidanceRewind + "\n" +
		"19. " + guidanceRemember + "\n" +
		"20. " + guidanceComplete + "\n" +
		"21. " + guidanceMissing + "\n" +
		"22. " + guidanceScope
)

const PlanModeDirectiveToken = "/plan"

type SlashDirectiveKind string

const (
	SlashDirectiveNone           SlashDirectiveKind = ""
	SlashDirectivePlanMode       SlashDirectiveKind = "plan"
	SlashDirectiveSkillAuthoring SlashDirectiveKind = "skill-authoring"
	SlashDirectiveRuleAuthoring  SlashDirectiveKind = "rule-authoring"
	SlashDirectiveSkill          SlashDirectiveKind = "skill"
	SlashDirectivePrompt         SlashDirectiveKind = "prompt"
)

var ErrAmbiguousSlashDirective = errors.New("ambiguous slash directive")

type SlashDirective struct {
	Kind       SlashDirectiveKind
	SkillName  string
	PromptName string
	FanoutMode string
}

type slashDirectiveAlias struct {
	name      string
	directive SlashDirective
}

var coreSlashDirectiveAliases = []slashDirectiveAlias{
	{name: "plan", directive: SlashDirective{Kind: SlashDirectivePlanMode}},
	{name: "create-plan", directive: SlashDirective{Kind: SlashDirectivePlanMode}},
	{name: "skill", directive: SlashDirective{Kind: SlashDirectiveSkillAuthoring, SkillName: "create-skill"}},
	{name: "create-skill", directive: SlashDirective{Kind: SlashDirectiveSkillAuthoring, SkillName: "create-skill"}},
	{name: "rule", directive: SlashDirective{Kind: SlashDirectiveRuleAuthoring, SkillName: "create-rule"}},
	{name: "create-rule", directive: SlashDirective{Kind: SlashDirectiveRuleAuthoring, SkillName: "create-rule"}},
}

const fanoutSlashDirectiveName = "fanout"

var ErrAmbiguousFanoutMode = errors.New("ambiguous fanout mode")

type ServerInstructionDirective struct {
	ID   string
	Text string
}

type ServerInstructionModel struct {
	Role      string
	Bootstrap []ServerInstructionDirective
	Context   []ServerInstructionDirective
	Workflow  []ServerInstructionDirective
	Lifecycle []ServerInstructionDirective
}

type ServerInstructionRenderOptions struct {
	Heading string
}

type BackgroundWorkCapabilities struct {
	TaskObservation    bool
	ServerNotification bool
	ModelContinuation  bool
	InFlightSteering   bool
}

func CanonicalServerInstructionModel() ServerInstructionModel {
	return ServerInstructionModel{
		Role: serverIntroduction,
		Bootstrap: []ServerInstructionDirective{
			{ID: "workspace-bootstrap", Text: serverWorkspaceBootstrap},
			{ID: "context-bootstrap", Text: serverContextBootstrap},
		},
		Context: []ServerInstructionDirective{
			{ID: "workspace-isolation", Text: guidanceWorkspace},
			{ID: "container-orchestration", Text: guidanceContainer},
			{ID: "project-context", Text: guidanceContext},
			{ID: "mandatory-rules", Text: guidanceRules},
		},
		Workflow: []ServerInstructionDirective{
			{ID: "inspect", Text: guidanceRead},
			{ID: "skills", Text: guidanceSkills},
			{ID: "plan-boundary", Text: guidancePlanBoundary},
			{ID: "agent-delegation", Text: guidanceAgentDelegation},
			{ID: "managed-child", Text: guidanceManagedChild},
			{ID: "plan-mode", Text: guidancePlanMode},
			{ID: "plan-continuation", Text: guidancePlanContinuation},
			{ID: "plan-recovery", Text: serverPlanRecovery},
			{ID: "mutate", Text: guidanceEdit},
			{ID: "git", Text: guidanceGit},
			{ID: "approval", Text: guidanceApproval},
			{ID: "upstream", Text: guidanceUpstream},
			{ID: "temporary-storage", Text: guidanceTemp},
			{ID: "background-work", Text: guidanceBackground},
			{ID: "verify", Text: guidanceVerify},
			{ID: "rewind", Text: guidanceRewind},
		},
		Lifecycle: []ServerInstructionDirective{
			{ID: "remember", Text: guidanceRemember},
			{ID: "complete", Text: guidanceComplete},
			{ID: "missing-context", Text: guidanceMissing},
			{ID: "scope", Text: guidanceScope},
		},
	}
}

func RenderServerInstructions(model ServerInstructionModel, options ServerInstructionRenderOptions) string {
	parts := make([]string, 0, 1+len(model.Bootstrap)+len(model.Context)+len(model.Workflow)+len(model.Lifecycle))
	if heading := strings.TrimSpace(options.Heading); heading != "" {
		parts = append(parts, heading)
	}
	if role := strings.TrimSpace(model.Role); role != "" {
		parts = append(parts, role)
	}
	for _, group := range [][]ServerInstructionDirective{model.Bootstrap, model.Context, model.Workflow, model.Lifecycle} {
		for _, directive := range group {
			if text := strings.TrimSpace(directive.Text); text != "" {
				parts = append(parts, text)
			}
		}
	}
	return strings.Join(parts, " ")
}

var sharedGuidanceSteps = []string{
	guidanceWorkspace,
	guidanceContainer,
	guidanceContext,
	guidanceRules,
	guidanceRead,
	guidanceSkills,
	guidancePlanBoundary,
	guidanceAgentDelegation,
	guidanceManagedChild,
	guidanceEdit,
	guidanceGit,
	guidanceApproval,
	guidanceUpstream,
	guidanceTemp,
	guidanceBackground,
	guidanceVerify,
	guidanceRewind,
	guidanceRemember,
	guidanceComplete,
	guidanceMissing,
	guidanceScope,
}

func AgentWorkflow() string {
	return DefaultAgentWorkflow
}

func CoreSlashDirectiveNames() []string {
	result := make([]string, 0, len(coreSlashDirectiveAliases)+1)
	for _, alias := range coreSlashDirectiveAliases {
		result = append(result, alias.name)
	}
	result = append(result, fanoutSlashDirectiveName)
	return result
}

func ResolveSlashDirective(prompt string, skillNames []string) (SlashDirective, error) {
	return ResolveSlashDirectiveWithPrompts(prompt, skillNames, nil)
}

// ResolveSlashDirectiveWithPrompts handles exact named Prompt invocations using the
// same grammar as core slash directives and Skills. Callers provide only names
// visible in the authorized workspace; the host is responsible for dispatching
// the resolved Prompt through the canonical Prompt provider.
func ResolveSlashDirectiveWithPrompts(prompt string, skillNames, promptNames []string) (SlashDirective, error) {
	knownSkills := make(map[string]struct{}, len(skillNames))
	for _, name := range skillNames {
		name = strings.TrimSpace(name)
		if name != "" {
			knownSkills[name] = struct{}{}
		}
	}
	knownPrompts := make(map[string]struct{}, len(promptNames))
	for _, name := range promptNames {
		name = strings.TrimSpace(name)
		if name != "" {
			knownPrompts[name] = struct{}{}
		}
	}

	fields := strings.Fields(prompt)
	recognized := make([]SlashDirective, 0)
	fanoutMode := ""
	fanoutConflict := false
	for index := 0; index < len(fields); index++ {
		token := fields[index]
		name, ok := slashDirectiveName(token)
		if !ok {
			continue
		}
		if name == fanoutSlashDirectiveName {
			mode := "default"
			if index+1 < len(fields) && isFanoutMode(fields[index+1]) {
				mode = fields[index+1]
				index++
			}
			if fanoutMode != "" && fanoutMode != mode {
				fanoutConflict = true
			} else {
				fanoutMode = mode
			}
			continue
		}
		directive, isCore := coreSlashDirective(name)
		if !isCore {
			if _, exists := knownSkills[name]; exists {
				directive = SlashDirective{Kind: SlashDirectiveSkill, SkillName: name}
			} else if _, exists := knownPrompts[name]; exists {
				directive = SlashDirective{Kind: SlashDirectivePrompt, PromptName: name}
			} else {
				continue
			}
		}
		if directive.Kind == SlashDirectivePlanMode {
			return directive, nil
		}
		recognized = append(recognized, directive)
	}

	resolved := SlashDirective{}
	for _, directive := range recognized {
		if resolved.Kind == SlashDirectiveNone {
			resolved = directive
			continue
		}
		if resolved != directive {
			return SlashDirective{}, ErrAmbiguousSlashDirective
		}
	}
	if fanoutConflict {
		return SlashDirective{}, ErrAmbiguousFanoutMode
	}
	resolved.FanoutMode = fanoutMode
	return resolved, nil
}

func RequestsPlanMode(prompt string) bool {
	directive, err := ResolveSlashDirective(prompt, nil)
	return err == nil && directive.Kind == SlashDirectivePlanMode
}

func coreSlashDirective(name string) (SlashDirective, bool) {
	for _, alias := range coreSlashDirectiveAliases {
		if alias.name == name {
			return alias.directive, true
		}
	}
	return SlashDirective{}, false
}

func slashDirectiveName(token string) (string, bool) {
	if len(token) < 2 || token[0] != '/' || token[1] == '/' {
		return "", false
	}
	name := token[1:]
	if strings.ContainsRune(name, '/') {
		return "", false
	}
	return name, true
}

func isFanoutMode(token string) bool {
	switch token {
	case "off", "auto", "conservative", "aggressive":
		return true
	default:
		return false
	}
}

func AgentWorkflowForBackground(capabilities BackgroundWorkCapabilities) string {
	return strings.Replace(DefaultAgentWorkflow, guidanceBackground, BackgroundWorkGuidanceFor(capabilities), 1)
}

func SharedGuidanceSteps() []string {
	return append([]string(nil), sharedGuidanceSteps...)
}

func BackgroundWorkGuidance() string {
	return guidanceBackground
}

func BackgroundWorkGuidanceFor(capabilities BackgroundWorkCapabilities) string {
	continuation := "No model continuation is proven, so return control after starting background work."
	switch {
	case capabilities.ModelContinuation && capabilities.InFlightSteering:
		continuation = "The client proves model continuation and in-flight steering; rely on that lifecycle path instead of polling."
	case capabilities.ModelContinuation:
		continuation = "The client proves model continuation; rely on that lifecycle path instead of polling."
	case capabilities.ServerNotification:
		continuation = "Server notifications do not prove model continuation; return control after starting background work."
	case capabilities.TaskObservation:
		continuation = "Tasks provide observation only and do not prove model continuation; return control after starting background work."
	}
	return "Use start_process for long work; completion is lifecycle-driven. Do not poll process_status/process_output or Tasks to wait. Status/output are inspection/recovery; stop_process is explicit cancellation/intervention. " + continuation + " Intentional in-process sleep is valid."
}

func StaticServerInstructions() string {
	return RenderServerInstructions(CanonicalServerInstructionModel(), ServerInstructionRenderOptions{})
}
