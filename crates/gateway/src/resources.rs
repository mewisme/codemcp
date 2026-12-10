//! The canonical list of `codemcp://` resource families. Rust owns what is advertised (native `resources/list`,
//! `resources/templates/list`) and what a native read may match; the workspace host (`workspace/resources.ts`) owns
//! the implementation behind each id, and `extensions/codemcp/test/resources-parity.test.ts` fails when the two
//! lists drift. Every family is read-only: a reference never changes anything, and reading one is the same call, with
//! the same checks, as the `resource_read` tool.

use codemcp_mcp::{ResourceDef, ResourceTemplateDef};

/// One resource family.
pub struct Family {
    /// Stable identifier, equal to the host handler id.
    pub id: &'static str,
    /// An exact URI, or a template when it contains `{`.
    pub uri: &'static str,
    /// Display name.
    pub name: &'static str,
    /// What it contains.
    pub description: &'static str,
    /// MIME type of the content.
    pub mime_type: &'static str,
}

impl Family {
    /// Whether this family is a URI template rather than one fixed URI.
    pub fn is_template(&self) -> bool {
        self.uri.contains('{')
    }
}

macro_rules! family {
    ($id:expr, $uri:expr, $name:expr, $desc:expr, $mime:expr) => {
        Family {
            id: $id,
            uri: $uri,
            name: $name,
            description: $desc,
            mime_type: $mime,
        }
    };
}

/// Every family, in the order they are listed.
pub const FAMILIES: &[Family] = &[
    family!(
        "workspace.info",
        "codemcp://workspace/info",
        "Active workspace",
        "The active workspace as returned by the workspace_info tool.",
        "application/json"
    ),
    family!(
        "index",
        "codemcp://",
        "Resource index",
        "The resource families the workspace host serves, with their URI shapes.",
        "text/markdown"
    ),
    family!(
        "workspace.active",
        "codemcp://workspace/active",
        "Workspace context manifest",
        "Sizes and digests of the context sources of the active workspace.",
        "application/json"
    ),
    family!(
        "workspace.roots",
        "codemcp://workspace/roots",
        "Workspace roots",
        "The roots of the active workspace by index and name (no paths).",
        "application/json"
    ),
    family!(
        "capabilities.list",
        "codemcp://capabilities",
        "Capabilities",
        "What the workspace host can and cannot do right now, with the reason when it cannot.",
        "application/json"
    ),
    family!(
        "capabilities.item",
        "codemcp://capabilities/{capabilityId}",
        "Capability",
        "One capability row of the workspace host.",
        "application/json"
    ),
    family!(
        "git.diff",
        "codemcp://git/diff",
        "Working tree diff",
        "The Git diff of the first workspace root.",
        "text/x-diff"
    ),
    family!(
        "git.status",
        "codemcp://git/status",
        "Git status",
        "Branch and changed files of the first workspace root.",
        "application/json"
    ),
    family!(
        "git.commit",
        "codemcp://git/commits/{sha}",
        "Git commit",
        "One commit (message and capped diff) of the first workspace root, by hexadecimal object id.",
        "text/x-diff"
    ),
    family!(
        "git.draft",
        "codemcp://git/drafts/{draftId}",
        "Git draft",
        "One commit draft of the caller (hunks with attribution). Committing stays with git_commit_plan and git_commit_apply.",
        "application/json"
    ),
    family!(
        "git.plan",
        "codemcp://git/plans/{planId}",
        "Commit plan",
        "One commit plan of the caller; committing stays with git_commit_apply, which re-checks the plan.",
        "application/json"
    ),
    family!(
        "plans.item",
        "codemcp://plans/{planId}",
        "Commit plan",
        "One commit plan of the caller; the same plan as codemcp://git/plans/{planId}.",
        "application/json"
    ),
    family!(
        "proposals.item",
        "codemcp://proposals/{proposalId}",
        "Edit proposal",
        "The diff of one edit proposal of the caller; applying it stays with edit_apply.",
        "text/plain"
    ),
    family!(
        "changes.list",
        "codemcp://changes",
        "Changes",
        "Recorded changes with their attribution for the caller and activation (metadata only).",
        "application/json"
    ),
    family!(
        "changes.item",
        "codemcp://changes/{changeId}",
        "Change",
        "One recorded change.",
        "application/json"
    ),
    family!(
        "agents.list",
        "codemcp://agents",
        "Agents",
        "The chat tasks and managed agents of the caller.",
        "application/json"
    ),
    family!(
        "agents.item",
        "codemcp://agents/{agentId}",
        "Agent",
        "State of one agent of the caller. Any reply text in it is untrusted data.",
        "application/json"
    ),
    family!(
        "agents.result",
        "codemcp://agents/{agentId}/result",
        "Agent result",
        "The result of one agent, marked as untrusted chat data.",
        "text/plain"
    ),
    family!(
        "processes.list",
        "codemcp://processes",
        "Processes",
        "The background processes of the caller in this activation.",
        "application/json"
    ),
    family!(
        "processes.item",
        "codemcp://processes/{processId}",
        "Process",
        "State of one process of the caller. Stopping it stays with process_cancel.",
        "application/json"
    ),
    family!(
        "processes.output",
        "codemcp://processes/{processId}/output",
        "Process output",
        "The retained (masked, bounded) output of one process.",
        "text/plain"
    ),
    family!(
        "artifacts.item",
        "codemcp://artifacts/{artifactId}",
        "Output artifact",
        "A long command output the host kept for the caller; it expires.",
        "text/plain"
    ),
    family!(
        "eval.kernels",
        "codemcp://eval/kernels",
        "Eval kernels",
        "The code kernels (Python, Bun) of the caller: state and counters only, never code, variables or paths.",
        "application/json"
    ),
    family!(
        "eval.kernel",
        "codemcp://eval/kernels/{kernelId}",
        "Eval kernel",
        "One kernel of the caller (state, queue, age); stopping it stays with eval_interrupt and eval_reset.",
        "application/json"
    ),
    family!(
        "memory.item",
        "codemcp://memory/{id}",
        "Memory",
        "One memory of the caller.",
        "application/json"
    ),
    family!(
        "skills.skill",
        "codemcp://skills/{name}",
        "Skill",
        "The instructions of one skill discovered for the workspace (see skill_list).",
        "text/markdown"
    ),
    family!(
        "skills.file",
        "codemcp://skills/{name}/{+path}",
        "Skill file",
        "A file inside a skill directory.",
        "text/plain"
    ),
    family!(
        "help",
        "codemcp://help/{+topic}",
        "Help guide",
        "A built-in guide by id; the fixed entries below list every guide.",
        "text/markdown"
    ),
];

/// The fixed (non-template) families as native resources.
pub fn fixed() -> impl Iterator<Item = ResourceDef> {
    FAMILIES
        .iter()
        .filter(|f| !f.is_template())
        .map(|f| ResourceDef {
            uri: f.uri,
            name: f.name,
            description: f.description,
            mime_type: f.mime_type,
        })
}

/// Candidates for template arguments that can be answered without asking anyone: only the help guide ids, which are
/// the same for every caller.
fn complete(argument: &str, typed: &str) -> Vec<String> {
    if argument != "topic" {
        return Vec::new();
    }
    codemcp_prompts::guides()
        .iter()
        .map(|g| g.id)
        .filter(|id| id.starts_with(typed))
        .map(str::to_owned)
        .collect()
}

/// The template families as native resource templates.
pub fn templates() -> impl Iterator<Item = ResourceTemplateDef> {
    FAMILIES
        .iter()
        .filter(|f| f.is_template())
        .map(|f| ResourceTemplateDef {
            uri_template: f.uri,
            name: f.name,
            description: f.description,
            mime_type: f.mime_type,
            completer: (f.id == "help").then_some(complete as codemcp_mcp::Completer),
        })
}
