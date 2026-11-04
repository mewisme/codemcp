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
description: Create or update one canonical CodeMCP workspace plan.
---
# Create a CodeMCP plan

Use create_plan for all plan authoring. There is one persisted schema: schema_version: 2. Omit schema_version in tool calls when convenient; the server fills 2 automatically. Do not send the historical plan_content or implementation_order fields.

- Author plan_tree with a title and ordered phases. Every phase, task, phase acceptance, and terminal acceptance must have a stable ID and a nonempty title. Task IDs are phase-prefixed (for example 2.3); acceptance IDs are A-numbers and scoped to their phase or the terminal gates. An ID is an immutable identity, not an ordinal to renumber when inserting work.
- The Markdown details document maps to IDs using headings: # Plan title, ## Phase 2: Phase title, ### Task 2.3: Task title, ### Acceptance A1: Gate title, ## Final Acceptance, and ### Acceptance A1: Terminal title. Title text must match YAML. Indented detail headings (such as #### Verification) may follow each task. Plan overview belongs immediately under the first # heading or in ## Overview. Do not author content_ref, details_ref, separate phase ordering, or Markdown progress checkboxes.
- Worktree and name identity are owned by the server. Each new task and acceptance defaults to pending; omit status if no work has started. Task and gate statuses, blocked reasons and evidence are the only authored progress. Phase and plan status, progress, content_id, and next_action are derived by the server.
- Execution.mode defaults to phase_by_phase. Optional until_timeout continues only across verified phase boundaries with persisted checkpoints, a clean and committed tracked source tree, a trusted phase_closure_receipt and an explicit project_context(plan_execution=true, continue_next_phase=true) scheduler readmission. A plain project_context(plan_execution=true) retains the closed binding for agent_complete. Never bypass worktree execution leases.
- Scheduling is an authored policy: priority p0-p3 (p2 default), availability, hold_reason, same-worktree depends_on, and preemption. Use set_plan_scheduling with expected_content_id for scheduling changes. Do not change scheduling while an execution lease is active or infer hard dependencies from prose.
- mode=create creates a plan. mode=update requires the latest expected_content_id to prevent stale overwrites. For a bound execution use update_plan_tasks to checkpoint only the current phase, with explicit task evidence and validation; finalize all phase-local acceptance gates before completing the bound phase. Terminal acceptance remains independent of phase completion.
- When every phase is completed but final gates remain, project_context(plan_execution=true) admits a dedicated final acceptance binding under the same lease and scheduling rules. Update the remaining final gates through create_plan mode=update with expected_content_id; update_plan_tasks cannot mutate final gates. Only after all gates are persisted and the plan is archived may agent_complete(status=completed) release this final binding.
- The plan service converts historical plan formats to the canonical representation when safe, preserving structure, completed evidence, and state. If conversion cannot prove parity or an execution lease owns the file, it fails closed or defers mutation; do not bypass it with manual filesystem writes.
- Plan Mode is planning-only: create or revise the plan, then stop. To implement a plan, first request project_context(plan_name=..., plan_execution=true) and honor worktree-local queue, blockers, dependencies and exclusive lease/epoch requirements. Do not steal a binding or modify another worktree.
- Use project_context(plan_task_id=..., plan_name=...) to retrieve a bounded Markdown detail section for one task. plan_view=done reads completed history; plan_view=archive reads abandoned plans. preview_plan_queue is a read-only scheduling view. Recovery after an uncertain restart requires trusted operator authorization, never manual deletion of leases.
- End an implementation session with agent_complete(status=completed) only after the currently bound phase and its evidence are persisted. Use partial, blocked, or cancelled for unfinished work. Keep the Git tree and canonical plan state consistent.
- dry_run validates a proposed create or update without writing. Canonical plan files must never be edited with generic file or shell tools.

If authoring fails, inspect the exact diagnostic and correct the canonical inputs. Do not use generic file, patch, or shell tools as a fallback to write plan metadata.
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
