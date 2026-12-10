//! What a claimed managed child may call. One table, in one place: every registered tool is classified (a unit test
//! fails when a new tool is added without a decision), and the check runs on every call from a bound session.

use codemcp_agents::managed::ChildAuthority;
use codemcp_protocol::{Category, ErrorCode, ProtocolError};
use serde_json::Value;

/// A tool's place in the delegation table.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Delegation {
    /// One of the three child lifecycle tools: always allowed to a bound child, refused to everybody else.
    Child,
    /// Allowed to a child when the tool's category is within the child's scopes.
    Allowed,
    /// Never delegated.
    Denied,
}

/// The gateway-local claim tool: the only tool a session may call before it is bound.
pub const CLAIM_TOOL: &str = "agent_claim";
/// Child tools that need a bound session.
pub const CHILD_TOOLS: [&str; 3] = ["agent_checkpoint", "agent_reasoning", "agent_complete"];

/// Every tool and its delegation. `agent_*` management, browser tools, reviewer agents, memory writes, debugging,
/// experiments, commits and grammar downloads are never delegated.
pub const TABLE: &[(&str, Delegation)] = &[
    ("workspace_info", Delegation::Allowed),
    ("read_file", Delegation::Allowed),
    ("list_files", Delegation::Allowed),
    ("search_text", Delegation::Allowed),
    ("get_diagnostics", Delegation::Allowed),
    ("find_symbols", Delegation::Allowed),
    ("go_to_definition", Delegation::Allowed),
    ("find_references", Delegation::Allowed),
    ("ast_search", Delegation::Allowed),
    ("ast_grammars", Delegation::Allowed),
    ("ast_grammar_install", Delegation::Denied),
    ("find_implementations", Delegation::Allowed),
    ("document_symbols", Delegation::Allowed),
    ("hover", Delegation::Allowed),
    ("code_actions", Delegation::Allowed),
    ("git_status", Delegation::Allowed),
    ("git_diff", Delegation::Allowed),
    ("git_log", Delegation::Allowed),
    ("git_hunks", Delegation::Allowed),
    ("git_show", Delegation::Allowed),
    ("git_conflicts", Delegation::Allowed),
    ("git_resolve_preview", Delegation::Allowed),
    ("git_draft", Delegation::Denied),
    ("changes_list", Delegation::Allowed),
    ("artifact_read", Delegation::Allowed),
    ("git_commit_plan", Delegation::Denied),
    ("git_commit_apply", Delegation::Denied),
    ("edit_file", Delegation::Allowed),
    ("edit_lines", Delegation::Allowed),
    ("edit_apply", Delegation::Allowed),
    ("lsp_rename", Delegation::Allowed),
    ("ast_rewrite", Delegation::Allowed),
    ("write_file", Delegation::Allowed),
    ("delete_path", Delegation::Allowed),
    ("rename_path", Delegation::Allowed),
    ("run_command", Delegation::Allowed),
    ("eval", Delegation::Allowed),
    ("eval_sessions", Delegation::Allowed),
    ("eval_status", Delegation::Allowed),
    ("eval_interrupt", Delegation::Denied),
    ("eval_reset", Delegation::Denied),
    ("debug_sessions", Delegation::Denied),
    ("debug_launch", Delegation::Denied),
    ("debug_adopt", Delegation::Denied),
    ("debug_control", Delegation::Denied),
    ("debug_inspect", Delegation::Denied),
    ("debug_evaluate", Delegation::Denied),
    ("debug_breakpoints", Delegation::Denied),
    ("debug_breakpoint_add", Delegation::Denied),
    ("debug_breakpoint_remove", Delegation::Denied),
    ("process_start", Delegation::Allowed),
    ("process_status", Delegation::Allowed),
    ("process_output", Delegation::Allowed),
    ("process_list", Delegation::Allowed),
    ("process_cancel", Delegation::Denied),
    ("test_discover", Delegation::Allowed),
    ("test_run", Delegation::Allowed),
    ("test_status", Delegation::Allowed),
    ("test_failures", Delegation::Allowed),
    ("test_cancel", Delegation::Denied),
    ("skill_list", Delegation::Allowed),
    ("skill_read", Delegation::Allowed),
    ("project_context", Delegation::Allowed),
    ("memory_search", Delegation::Allowed),
    ("memory_list", Delegation::Allowed),
    ("memory_save", Delegation::Denied),
    ("memory_update", Delegation::Denied),
    ("memory_delete", Delegation::Denied),
    ("agent_spawn", Delegation::Denied),
    ("agent_revive", Delegation::Denied),
    ("agent_list", Delegation::Denied),
    ("agent_get", Delegation::Denied),
    ("agent_wait", Delegation::Denied),
    ("agent_send", Delegation::Denied),
    ("agent_cancel", Delegation::Denied),
    ("agent_fanout", Delegation::Denied),
    ("agent_claim", Delegation::Denied),
    ("agent_checkpoint", Delegation::Child),
    ("agent_reasoning", Delegation::Child),
    ("agent_complete", Delegation::Child),
    ("resource_read", Delegation::Allowed),
    ("resource_list", Delegation::Allowed),
    ("review_diff", Delegation::Allowed),
    ("review_commit", Delegation::Allowed),
    ("review_branch", Delegation::Allowed),
    ("review_status", Delegation::Allowed),
    ("review_import", Delegation::Denied),
    ("review_assist", Delegation::Denied),
    ("experiment_prepare", Delegation::Denied),
    ("experiment_run", Delegation::Denied),
    ("experiment_results", Delegation::Denied),
    ("experiment_compare", Delegation::Denied),
    ("experiment_cancel", Delegation::Denied),
    ("browser_open", Delegation::Denied),
    ("browser_navigate", Delegation::Denied),
    ("browser_snapshot", Delegation::Denied),
    ("browser_screenshot", Delegation::Denied),
    ("browser_click", Delegation::Denied),
    ("browser_type", Delegation::Denied),
    ("browser_list", Delegation::Denied),
    ("browser_close", Delegation::Denied),
];

/// The delegation of a tool; `None` for a tool that is not in the table (refused: fail closed).
pub fn classify(tool: &str) -> Option<Delegation> {
    TABLE.iter().find(|(n, _)| *n == tool).map(|(_, d)| *d)
}

/// Whether a tool is one of the lifecycle tools that need a bound child session.
pub fn is_child_tool(tool: &str) -> bool {
    CHILD_TOOLS.contains(&tool)
}

fn refuse(message: &str) -> ProtocolError {
    ProtocolError::new(ErrorCode::InvalidRequest, message)
}

/// Whether a bound child may call `tool` with `args` given its scopes. The workspace and generation check happens
/// where the call is bound to the lease.
pub fn authorize(
    tool: &str,
    category: Category,
    args: &Value,
    authority: &ChildAuthority,
) -> Result<(), ProtocolError> {
    match classify(tool) {
        Some(Delegation::Child) => Ok(()),
        Some(Delegation::Allowed) => {
            if category == Category::Control || !authority.scopes.contains(&category) {
                return Err(refuse(
                    "this tool is outside the scopes delegated to this managed agent",
                ));
            }
            // Resource references of other agents are not the child's to read.
            if tool == "resource_read"
                && args
                    .get("uri")
                    .and_then(Value::as_str)
                    .is_some_and(|u| u.starts_with("codemcp://agents/"))
            {
                return Err(refuse("agent results are not available to a managed agent"));
            }
            Ok(())
        }
        Some(Delegation::Denied) | None => {
            Err(refuse("this tool is not available to a managed agent"))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_registered_tool_is_classified_and_the_table_has_no_strangers() {
        let registered: Vec<&str> = crate::tools::tools().iter().map(|t| t.name).collect();
        for name in &registered {
            assert!(
                classify(name).is_some(),
                "{name} is not in the delegation table"
            );
        }
        for (name, _) in TABLE {
            assert!(registered.contains(name), "{name} is not a registered tool");
        }
        let mut seen = std::collections::HashSet::new();
        assert!(
            TABLE.iter().all(|(n, _)| seen.insert(*n)),
            "duplicate entry"
        );
    }

    #[test]
    fn nothing_dangerous_is_delegable() {
        for t in crate::tools::tools() {
            let d = classify(t.name).unwrap();
            if t.category == Category::Control {
                assert_ne!(
                    d,
                    Delegation::Allowed,
                    "{} is a control tool and must not be delegated",
                    t.name
                );
            }
            if t.name.starts_with("browser_") || t.name.starts_with("agent_") {
                assert_ne!(d, Delegation::Allowed, "{}", t.name);
            }
        }
    }
}
