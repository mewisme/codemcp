package skills

import "strings"

const (
	BuiltinSource          = "codemcp"
	BuiltinCreateRuleName  = "create-rule"
	BuiltinCreateSkillName = "create-skill"
	BuiltinCreatePlanName  = "create-plan"
)

const builtinCreateRuleContent = `---
name: create-rule
description: Create or update a CodeMCP-native workspace rule through the canonical authoring tool.
---
# Create a CodeMCP rule

Use the create_rule tool for CodeMCP-native rule authoring.

- The agent tool is workspace-scoped. Pass the registered workspace_id; do not request a global destination.
- Set mode to create for a new rule or update for an existing native rule.
- Use a canonical lowercase name containing letters, digits, and hyphens.
- For an always-on rule set always_apply: true and omit globs.
- For a scoped rule set always_apply: false and provide one or more forward-slash globs.
- Put the rule body in content. Use dry_run: true to validate without mutation when useful.
- CodeMCP chooses and protects the native destination; do not construct a provider path yourself.

If native authoring fails, report the authoring error. Do not use generic file, patch, or shell tools as an equivalent fallback to write the rule.
`

const builtinCreateSkillContent = `---
name: create-skill
description: Create or update a CodeMCP-native workspace skill through the canonical authoring tool.
---
# Create a CodeMCP skill

Use the create_skill tool for CodeMCP-native skill authoring.

- The agent tool is workspace-scoped. Pass the registered workspace_id; do not request a global destination.
- Set mode to create or update.
- Use a canonical lowercase name containing letters, digits, and hyphens.
- Provide a concise one-line description and the complete skill body in instructions.
- Supporting files use relative forward-slash paths only. Do not use absolute paths, parent traversal, volume prefixes, or backslashes.
- Mark a supporting file executable: true only when executable metadata is intentionally required.
- Use dry_run: true to validate the complete skill tree without mutation when useful.
- CodeMCP stages and activates the native skill tree atomically; do not construct provider paths yourself.

If native authoring fails, report the authoring error. Do not use generic file, patch, or shell tools as an equivalent fallback to write the skill.
`

const builtinCreatePlanContent = `---
name: create-plan
description: Create or update a canonical CodeMCP workspace implementation plan through the plan authoring tool.
---
# Create a CodeMCP plan

Use the create_plan tool for canonical workspace plan authoring. New plans should use the V2 schema; keep V1 support for existing legacy plans.

- Treat Plan Mode as a planning workflow: inspect the current workspace architecture, relevant constraints, and existing implementation state before authoring or revising the plan.
- The agent tool is workspace-scoped. Pass the registered workspace_id; global and provider-owned instruction destinations are not valid plan targets.
- Use a canonical lowercase name containing letters, digits, and hyphens. The name is the durable semantic identity of the plan within its Git worktree; the same name may exist independently in another worktree.
- For backwards-compatible V1 authoring (schema_version omitted or 1), put the substantive plan in plan_content and the execution sequence in implementation_order. V1 must contain execution rules, ordering rationale, ordered phase checklists, and terminal acceptance. These legacy fields apply only to V1.
- For V2 authoring call create_plan with schema_version=2, plan_tree (ordered IDs, content_ref on plan, phase, task and acceptance, status, optional execution.mode and scheduling) plus Markdown details containing all descriptive titles, overview and requirements. The server renders a single canonical YAML tree/frontmatter with schema_version: 2; V2 must never contain an embedded # Implementation order, separate implementation_order, or legacy plan_content. No descriptive title or overview is authored in YAML; root overview, phase and task requirements live only in Markdown sections selected by content_ref. Keep progress in the tree, not in duplicated Markdown checklists. Typed scheduling supports authored priority p0/p1/p2/p3 (default p2), bounded priority_reason, enabled/on_hold with required hold_reason, exact same-worktree depends_on plan names, and after_phase/manual_only preemption. Do not infer dependencies or priority from prose, filenames or modification times; V1 receives read-only p2 default without rewriting user-authored content. Held/dependency states never rewrite task or plan progress. Active execution leases forbid scheduling edits until released; trusted scheduler/queue logic is handled by later planning stages. The server owns worktree identity and derives phase status, progress, and content_id; details_ref resolves only to semantic headings in details.
- Set mode to create for a new plan. For update, pass the current expected_content_id so stale sessions cannot overwrite newer progress.
- V1 progress uses canonical checklists; V2 progress uses the task and acceptance states in plan_tree. For bound V2 implementation, call update_plan_tasks with phase_id, task_id/status, optional blocked_reason/evidence and current expected_content_id to atomically checkpoint task progress without resending Markdown details. Do not maintain a separate active-plan pointer or progress file.
- CodeMCP materializes canonical YAML metadata for name, title, derived status, worktree, phase count, and completed phase count. Treat that metadata as a human-readable projection of canonical state; do not hand-edit or spoof it.
- Plan Mode is planning-only: author or revise the canonical document through create_plan, then stop before implementation. Do not enable plan execution binding merely because a plan was created or edited.
- Plan discovery, authoring, progress, and execution binding are isolated by Git worktree. project_context resolves the worktree from an explicit path or the persisted shell cwd; do not assume a plan from main is visible in a linked worktree or vice versa.
- project_context returns active plans by default. Its V2 all-plan summaries contain bounded overview, task/acceptance counts and next_action; selecting an exact plan_name returns a separate bounded YAML-derived phase/task tree with status, blocked_reason and details_ref. Request semantic Markdown only for the needed task via plan_task_id together with plan_name; heed explicit truncation and diagnostics instead of inferring progress from omitted entries. Use plan_view=done for completed plans and plan_view=archive to inspect abandoned plans read-only. Abandoned plans can never be reopened or resumed; create a new plan with a new name instead.
- Use set_plan_scheduling with exact expected_content_id, a minimal typed patch and optional dry_run to update V2 priority, reasons, hard dependencies, availability and preemption without resending tasks or semantic Markdown. The atomic authoring path rejects stale revisions, active execution leases and invalid complete-worktree dependency DAGs; never use ordinary file writes as a workaround. The optional authorize_plan_queue_override records an expiring, audited out-of-order operator choice only when a trusted host authorizer approves and the target is already eligible with all hard prerequisites completed. It never grants execution admission or bypasses dependencies, permissions or existing leases. Avoid requesting an override without a meaningful operator decision; no authorizer means fail-closed.
- For read-only scheduling insight, call preview_plan_queue with workspace_id. It reads a bounded, worktree-isolated dependency graph across active, done and abandoned plans, reporting eligibility, dependency blockers, priority source/effective priority, active binding and stable recommendation rationale. Priority ranks eligible candidates only; critical plans cannot outrun incomplete terminal acceptance or hard prerequisites. Any incomplete/malformed/cyclic/ambiguous discovery prevents queue admission. Optional focus_name permits exact read-only plan inspection even when global discovery is incomplete. This preview never binds or starts an agent. Soft before hints are deliberately deferred: do not implement or infer them from prose until their semantic and operator override review rules are defined.
- To implement a persisted plan, select the exact plan when multiple non-completed plans exist in the current worktree and call project_context with plan_view=active and plan_execution=true before implementation mutations. Execution admission now requires a complete valid worktree queue, satisfied hard dependencies, and the exclusive scheduler-owned worktree lease/epoch; explicit plan_name never bypasses readiness. Competing sessions cannot bind or advance a different plan in the same worktree. Read-only contexts and independent worktrees do not acquire execution leases. If an execution marker remains after uncertain runtime restart, admission fails closed until a trusted operator verifies the old runtime has stopped and explicitly authorizes recover_plan_execution_lease with local approval; never remove or forge epoch markers manually. This binds the canonical current next phase to the trusted MCP session, workspace, and worktree.
- Default execution.mode to phase_by_phase when omitted: complete exactly one bound phase per implementation session. Explicit V2 execution.mode=until_timeout permits a sequential multi-phase attempt only when every phase independently completes all canonical tasks, phase acceptance gates and validation, persists its canonical state, commits tracked source changes with exactly one nonempty phase commit, obtains a phase_closure_receipt and explicit project_context(plan_view=active, plan_execution=true, continue_next_phase=true) scheduler/queue readmission before the next phase. Plain project_context(plan_execution=true) retains the closed current phase, without a receipt or next-phase admission, so agent_complete(status=completed) can verify it. continue_next_phase without plan_execution=true or without a closed V2 until_timeout binding is rejected. The phase_closure_receipt is an internal handoff proof, not terminal agent_complete; it never replaces a needed Git commit or fresh scheduler readmission. Call agent_complete(status=completed) when ending a session after a fully closed phase; if the session ends, resume in a later session rather than continuing the old one. Stop on denied admission, stale epoch, incomplete prerequisite, or uncertain restart. phase_by_phase and V1 never rebind in the same session. If a higher-priority eligible p0 appears during the current phase, finish and validate that phase first. At a completed boundary, until_timeout cannot bypass p0; persist code/test evidence with canonical tasks, reconcile or commit dirty Git files without auto-stash/reset, and call agent_complete(status=completed) to release the owner lease before urgent admission. Resume a displaced plan by requesting the exact canonical next phase/task: the server revalidates the original revision and clean Git state and explicitly surfaces a changed source HEAD without rewriting historical progress or priority. For opt-in cooperative mid-phase urgency, only a trusted operator may call request_plan_interrupt with an explicit deadline and rationale while a distinct eligible p0 exists. The owning agent checks inspect_plan_interrupt, persists completed V2 task evidence through update_plan_tasks (without completing the phase), then calls acknowledge_plan_interrupt with the request_id only after source is clean and the trusted host reports no non-idempotent operation still running. Acknowledgment seals the worktree epoch against additional writes, and the owning agent must call agent_complete(status=partial, blocked, or cancelled) to release it. Do not use completed for an interrupted phase. The server never auto-kills an agent or releases a lease on timeout; expired requests are audited and require operator review. cancel_plan_interrupt can cancel only unacknowledged requests and never releases the lease; a missing/unresponsive agent after verified runtime termination requires the separately authorized recover_plan_execution_lease flow. Never auto-stash, reset, or silently modify user files. A later session (including after a clean runtime restart) resumes from the first incomplete canonical task after Git and revision revalidation; a bounded handoff reference lives only in ignored workspace state, never in application source or a duplicate progress file. Treat a malformed/stale handoff receipt as a reconciliation blocker, not something to delete or bypass with a generic filesystem tool.
- Before agent_complete(status=completed), persist the bound phase with create_plan mode=update and the latest expected_content_id: in V1 check every finished phase task/validation item plus the matching phase under the embedded Ordered phases checklist; in V2 complete all required task states and any phase-local acceptance gates in plan_tree without rewriting completed history. Verify completed_phase_count and next_action reflect at most one phase advance. V2 next_action distinguishes an incomplete task, phase acceptance and independent terminal acceptance. Completing every phase does not archive the plan while terminal acceptance remains pending; the canonical writer archives only after terminal acceptance is completed. Use the returned archived flag and path as the canonical location.
- If create_plan reports stale state, refresh project_context/read the latest canonical plan and retry from the newest content_id; never bypass the conflict with generic file edits.
- If the phase ends partial, blocked, or cancelled, preserve any already-validated V2 task progress with update_plan_tasks before agent_complete, but never mark unfinished tasks completed. The terminal completion releases the ephemeral binding; a later session binds the same next incomplete phase/task using project_context. A successful nonterminal V2 checkpoint refreshes the current bound CAS revision; use its returned content_id for subsequent checkpoints.
- V1 plans remain readable and executable without implicit conversion. To migrate an existing V1 plan, use the separate opt-in migrate_plan workflow: dry_run first to review its parity report and projected V2 tree, then provide the current expected_content_id, preview_content_id and explicit acknowledge_migration only after resolving blockers. Never change schema_version through create_plan mode=update or silently rewrite completed V1 history.
- Use dry_run: true to validate target resolution, document structure, conflicts, and stale state without mutation when useful.
- CodeMCP owns the canonical worktree-scoped plan destination. Do not use generic file, patch, move, delete, or shell tools to mutate canonical plan artifacts.

If plan authoring fails, report the bounded authoring error and resolve the conflict or stale state explicitly. Do not bypass create_plan with an equivalent filesystem mutation.
`

type builtinSkill struct {
	skill   Skill
	content string
}

var builtinSkillCatalog = []builtinSkill{
	{
		skill: Skill{
			Name:        BuiltinCreateRuleName,
			Description: "Create or update a CodeMCP-native workspace rule through the canonical authoring tool.",
			Path:        "codemcp://skills/create-rule",
			Source:      BuiltinSource,
		},
		content: builtinCreateRuleContent,
	},
	{
		skill: Skill{
			Name:        BuiltinCreateSkillName,
			Description: "Create or update a CodeMCP-native workspace skill through the canonical authoring tool.",
			Path:        "codemcp://skills/create-skill",
			Source:      BuiltinSource,
		},
		content: builtinCreateSkillContent,
	},
	{
		skill: Skill{
			Name:        BuiltinCreatePlanName,
			Description: "Create or update a canonical CodeMCP workspace implementation plan through the plan authoring tool.",
			Path:        "codemcp://skills/create-plan",
			Source:      BuiltinSource,
		},
		content: builtinCreatePlanContent,
	},
}

func BuiltinSkills() []Skill {
	result := make([]Skill, 0, len(builtinSkillCatalog))
	for _, item := range builtinSkillCatalog {
		result = append(result, item.skill)
	}
	return result
}

func IsReservedName(name string) bool {
	name = strings.TrimSpace(name)
	for _, item := range builtinSkillCatalog {
		if item.skill.Name == name {
			return true
		}
	}
	return false
}

func IsBuiltin(skill Skill) bool {
	if skill.Source != BuiltinSource {
		return false
	}
	for _, item := range builtinSkillCatalog {
		if item.skill.Name == skill.Name && item.skill.Path == skill.Path {
			return true
		}
	}
	return false
}

func builtinLoaded(name string, maxBytes int) (Loaded, bool) {
	for _, item := range builtinSkillCatalog {
		if item.skill.Name != name {
			continue
		}
		data := []byte(item.content)
		truncated := len(data) > maxBytes
		if truncated {
			data = data[:maxBytes]
		}
		return Loaded{Skill: item.skill, Content: string(data), Truncated: truncated}, true
	}
	return Loaded{}, false
}

func appendReservedBuiltins(values []Skill) []Skill {
	result := make([]Skill, 0, len(values)+len(builtinSkillCatalog))
	for _, skill := range values {
		if IsReservedName(skill.Name) {
			continue
		}
		result = append(result, skill)
	}
	return append(result, BuiltinSkills()...)
}
