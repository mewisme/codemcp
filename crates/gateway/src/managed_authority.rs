//! What a claimed managed child may call. One table, in one place: every registered tool is classified (a unit test
//! fails when a new tool is added without a decision), and the check runs on every call from a bound session.

use codemcp_agents::managed::{AgentPolicy, ChildAuthority};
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
    ("problem_trace", Delegation::Denied),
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
    ("execute", Delegation::Allowed),
    ("execute_sessions", Delegation::Allowed),
    ("execute_status", Delegation::Allowed),
    ("execute_interrupt", Delegation::Denied),
    ("execute_reset", Delegation::Denied),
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
    ("learn", Delegation::Denied),
    ("memory_save", Delegation::Denied),
    ("memory_update", Delegation::Denied),
    ("memory_delete", Delegation::Denied),
    ("plan_list", Delegation::Allowed),
    ("plan_read", Delegation::Allowed),
    ("plan_history", Delegation::Allowed),
    ("plan_status", Delegation::Allowed),
    ("plan_lint", Delegation::Allowed),
    ("plan_implement_prompt", Delegation::Allowed),
    ("plan_mode_enter", Delegation::Denied),
    ("plan_create", Delegation::Denied),
    ("plan_update", Delegation::Denied),
    ("plan_patch", Delegation::Denied),
    ("plan_ledger_update", Delegation::Denied),
    ("plan_comment", Delegation::Denied),
    ("plan_withdraw", Delegation::Denied),
    ("plan_submit", Delegation::Denied),
    ("plan_progress", Delegation::Denied),
    ("plan_complete", Delegation::Denied),
    ("plan_archive", Delegation::Denied),
    ("plan_restore", Delegation::Denied),
    ("plan_delete", Delegation::Denied),
    ("agent_spawn", Delegation::Denied),
    ("agent_revive", Delegation::Denied),
    ("agent_list", Delegation::Denied),
    ("agent_get", Delegation::Denied),
    ("agent_poll", Delegation::Denied),
    ("agent_send", Delegation::Denied),
    ("agent_cancel", Delegation::Denied),
    ("agent_fanout", Delegation::Denied),
    ("agent_claim", Delegation::Denied),
    ("agent_checkpoint", Delegation::Child),
    ("agent_reasoning", Delegation::Child),
    ("agent_complete", Delegation::Child),
    ("approval_wait", Delegation::Allowed),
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
    ("browser_new_tab", Delegation::Denied),
    ("browser_list_tabs", Delegation::Denied),
    ("browser_activate", Delegation::Denied),
    ("browser_close_tab", Delegation::Denied),
    ("browser_upload", Delegation::Denied),
    ("browser_scroll", Delegation::Denied),
    ("browser_evaluate", Delegation::Denied),
    ("browser_ax", Delegation::Denied),
    ("browser_actionables", Delegation::Denied),
    ("browser_table_rows", Delegation::Denied),
    ("browser_mouse_wheel", Delegation::Denied),
    ("browser_drag", Delegation::Denied),
    ("browser_init_script", Delegation::Denied),
    ("browser_export_storage_state", Delegation::Denied),
    ("browser_import_local_storage", Delegation::Denied),
    ("browser_back", Delegation::Denied),
    ("browser_forward", Delegation::Denied),
    ("browser_refresh", Delegation::Denied),
    ("browser_press", Delegation::Denied),
    ("browser_select", Delegation::Denied),
    ("browser_viewport", Delegation::Denied),
    ("browser_wait", Delegation::Denied),
    ("browser_extract", Delegation::Denied),
    ("browser_links", Delegation::Denied),
    ("browser_images", Delegation::Denied),
    ("browser_import_cookies", Delegation::Denied),
    ("browser_console", Delegation::Denied),
    ("browser_network", Delegation::Denied),
    ("browser_dialog", Delegation::Denied),
    ("browser_downloads", Delegation::Denied),
    ("browser_emulate", Delegation::Denied),
    ("browser_export_har", Delegation::Denied),
];

/// How a tool relates to the path policy of a managed agent. The host enforces the policy at the file boundary for
/// `Aware` tools; `Pure` tools read no workspace file data; an `Unconfinable` tool (it runs code, or reaches files
/// in a way the matcher cannot confine) is refused to an agent that has a path policy. A tool missing here is refused
/// too. The same table lives in the host catalogue (`pathClassTable`); a test on the extension side compares them.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PathClass {
    /// The host checks every path the tool touches against the policy.
    Aware,
    /// The tool touches no workspace file data.
    Pure,
    /// The tool cannot be confined to a path policy.
    Unconfinable,
}

/// Every tool and its path class (the data of `PATH_CLASSES` in sync with the host catalogue; rows are generated in
/// catalogue order, gateway-local tools first).
pub const PATH_CLASSES: &[(&str, PathClass)] = &[
    ("workspace_info", PathClass::Pure),
    ("agent_checkpoint", PathClass::Pure),
    ("agent_claim", PathClass::Pure),
    ("agent_complete", PathClass::Pure),
    ("agent_fanout", PathClass::Pure),
    ("agent_reasoning", PathClass::Pure),
    ("approval_wait", PathClass::Pure),
    ("browser_actionables", PathClass::Unconfinable),
    ("browser_activate", PathClass::Unconfinable),
    ("browser_ax", PathClass::Unconfinable),
    ("browser_back", PathClass::Unconfinable),
    ("browser_click", PathClass::Unconfinable),
    ("browser_close", PathClass::Unconfinable),
    ("browser_close_tab", PathClass::Unconfinable),
    ("browser_console", PathClass::Unconfinable),
    ("browser_dialog", PathClass::Unconfinable),
    ("browser_downloads", PathClass::Unconfinable),
    ("browser_drag", PathClass::Unconfinable),
    ("browser_emulate", PathClass::Unconfinable),
    ("browser_evaluate", PathClass::Unconfinable),
    ("browser_export_har", PathClass::Unconfinable),
    ("browser_export_storage_state", PathClass::Unconfinable),
    ("browser_extract", PathClass::Unconfinable),
    ("browser_forward", PathClass::Unconfinable),
    ("browser_images", PathClass::Unconfinable),
    ("browser_import_cookies", PathClass::Unconfinable),
    ("browser_import_local_storage", PathClass::Unconfinable),
    ("browser_init_script", PathClass::Unconfinable),
    ("browser_links", PathClass::Unconfinable),
    ("browser_list", PathClass::Unconfinable),
    ("browser_list_tabs", PathClass::Unconfinable),
    ("browser_mouse_wheel", PathClass::Unconfinable),
    ("browser_navigate", PathClass::Unconfinable),
    ("browser_network", PathClass::Unconfinable),
    ("browser_new_tab", PathClass::Unconfinable),
    ("browser_open", PathClass::Unconfinable),
    ("browser_press", PathClass::Unconfinable),
    ("browser_refresh", PathClass::Unconfinable),
    ("browser_screenshot", PathClass::Unconfinable),
    ("browser_scroll", PathClass::Unconfinable),
    ("browser_select", PathClass::Unconfinable),
    ("browser_snapshot", PathClass::Unconfinable),
    ("browser_table_rows", PathClass::Unconfinable),
    ("browser_type", PathClass::Unconfinable),
    ("browser_upload", PathClass::Unconfinable),
    ("browser_viewport", PathClass::Unconfinable),
    ("browser_wait", PathClass::Unconfinable),
    ("read_file", PathClass::Aware),
    ("list_files", PathClass::Aware),
    ("search_text", PathClass::Aware),
    ("get_diagnostics", PathClass::Aware),
    ("problem_trace", PathClass::Unconfinable),
    ("find_symbols", PathClass::Aware),
    ("go_to_definition", PathClass::Aware),
    ("find_references", PathClass::Aware),
    ("ast_search", PathClass::Aware),
    ("ast_grammars", PathClass::Pure),
    ("ast_grammar_install", PathClass::Pure),
    ("find_implementations", PathClass::Aware),
    ("document_symbols", PathClass::Aware),
    ("hover", PathClass::Aware),
    ("code_actions", PathClass::Aware),
    ("git_status", PathClass::Aware),
    ("git_diff", PathClass::Aware),
    ("git_log", PathClass::Aware),
    ("git_hunks", PathClass::Unconfinable),
    ("git_show", PathClass::Unconfinable),
    ("git_conflicts", PathClass::Unconfinable),
    ("git_resolve_preview", PathClass::Unconfinable),
    ("artifact_read", PathClass::Pure),
    ("changes_list", PathClass::Aware),
    ("git_draft", PathClass::Unconfinable),
    ("git_commit_plan", PathClass::Unconfinable),
    ("git_commit_apply", PathClass::Unconfinable),
    ("edit_file", PathClass::Aware),
    ("edit_lines", PathClass::Aware),
    ("edit_apply", PathClass::Aware),
    ("lsp_rename", PathClass::Aware),
    ("ast_rewrite", PathClass::Aware),
    ("write_file", PathClass::Aware),
    ("delete_path", PathClass::Aware),
    ("rename_path", PathClass::Aware),
    ("run_command", PathClass::Unconfinable),
    ("execute", PathClass::Unconfinable),
    ("execute_sessions", PathClass::Pure),
    ("execute_status", PathClass::Pure),
    ("execute_interrupt", PathClass::Pure),
    ("execute_reset", PathClass::Pure),
    ("debug_sessions", PathClass::Unconfinable),
    ("debug_launch", PathClass::Unconfinable),
    ("debug_adopt", PathClass::Unconfinable),
    ("debug_control", PathClass::Unconfinable),
    ("debug_inspect", PathClass::Unconfinable),
    ("debug_evaluate", PathClass::Unconfinable),
    ("debug_breakpoints", PathClass::Unconfinable),
    ("debug_breakpoint_add", PathClass::Unconfinable),
    ("debug_breakpoint_remove", PathClass::Unconfinable),
    ("process_start", PathClass::Unconfinable),
    ("process_status", PathClass::Unconfinable),
    ("process_output", PathClass::Unconfinable),
    ("process_list", PathClass::Unconfinable),
    ("process_cancel", PathClass::Unconfinable),
    ("test_discover", PathClass::Unconfinable),
    ("test_run", PathClass::Unconfinable),
    ("test_status", PathClass::Unconfinable),
    ("test_failures", PathClass::Unconfinable),
    ("test_cancel", PathClass::Unconfinable),
    ("skill_list", PathClass::Unconfinable),
    ("skill_read", PathClass::Unconfinable),
    ("project_context", PathClass::Unconfinable),
    ("agent_spawn", PathClass::Pure),
    ("agent_list", PathClass::Pure),
    ("agent_get", PathClass::Pure),
    ("agent_poll", PathClass::Pure),
    ("agent_send", PathClass::Pure),
    ("resource_read", PathClass::Unconfinable),
    ("review_diff", PathClass::Unconfinable),
    ("review_commit", PathClass::Unconfinable),
    ("review_branch", PathClass::Unconfinable),
    ("review_assist", PathClass::Unconfinable),
    ("review_import", PathClass::Unconfinable),
    ("review_status", PathClass::Unconfinable),
    ("experiment_prepare", PathClass::Unconfinable),
    ("experiment_run", PathClass::Unconfinable),
    ("experiment_results", PathClass::Unconfinable),
    ("experiment_compare", PathClass::Unconfinable),
    ("experiment_cancel", PathClass::Unconfinable),
    ("resource_list", PathClass::Pure),
    ("agent_cancel", PathClass::Pure),
    ("agent_revive", PathClass::Pure),
    ("memory_search", PathClass::Pure),
    ("memory_list", PathClass::Pure),
    ("learn", PathClass::Pure),
    ("memory_save", PathClass::Pure),
    ("memory_update", PathClass::Pure),
    ("memory_delete", PathClass::Pure),
    ("plan_list", PathClass::Pure),
    ("plan_read", PathClass::Pure),
    ("plan_history", PathClass::Pure),
    ("plan_status", PathClass::Pure),
    ("plan_lint", PathClass::Pure),
    ("plan_implement_prompt", PathClass::Pure),
    ("plan_mode_enter", PathClass::Pure),
    ("plan_create", PathClass::Pure),
    ("plan_update", PathClass::Pure),
    ("plan_patch", PathClass::Pure),
    ("plan_ledger_update", PathClass::Pure),
    ("plan_comment", PathClass::Pure),
    ("plan_withdraw", PathClass::Pure),
    ("plan_submit", PathClass::Pure),
    ("plan_progress", PathClass::Pure),
    ("plan_complete", PathClass::Pure),
    ("plan_archive", PathClass::Pure),
    ("plan_restore", PathClass::Pure),
    ("plan_delete", PathClass::Pure),
];

/// The path class of a tool; `None` for a tool that is not in the table (refused under a path policy).
pub fn path_class(tool: &str) -> Option<PathClass> {
    PATH_CLASSES
        .iter()
        .find(|(n, _)| *n == tool)
        .map(|(_, c)| *c)
}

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
    permits(tool, category, authority)?;
    if tool == "resource_read" && classify(tool) == Some(Delegation::Allowed) {
        authorize_resource(args, authority)?;
    }
    Ok(())
}

/// Whether a bound child may call the tool of the upstream server `alias`: only servers the owner delegated at spawn,
/// within the child's scopes and tool lists. A child confined to paths gets none: what a remote server reaches cannot
/// be confined.
pub fn permits_upstream(
    alias: &str,
    tool: &str,
    category: Category,
    authority: &ChildAuthority,
) -> Result<(), ProtocolError> {
    let policy = authority
        .policy
        .as_ref()
        .filter(|p| p.capabilities.iter().any(|a| a == alias))
        .ok_or_else(|| refuse("this MCP server was not delegated to this managed agent"))?;
    if category == Category::Control || !authority.scopes.contains(&category) {
        return Err(refuse(
            "this tool is outside the scopes delegated to this managed agent",
        ));
    }
    if !policy.permits_tool(tool) || policy.has_paths() {
        return Err(refuse(
            "this tool is outside the tools allowed to this managed agent",
        ));
    }
    Ok(())
}

/// The part of [`authorize`] that does not depend on the arguments: also what discovery shows a bound child.
pub fn permits(
    tool: &str,
    category: Category,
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
            if let Some(p) = &authority.policy {
                if !p.permits_tool(tool) {
                    return Err(refuse(
                        "this tool is outside the tools allowed to this managed agent",
                    ));
                }
                if p.has_paths()
                    && !matches!(path_class(tool), Some(PathClass::Aware | PathClass::Pure))
                {
                    return Err(refuse(
                        "this tool cannot be confined to the path policy of this managed agent",
                    ));
                }
            }
            Ok(())
        }
        Some(Delegation::Denied) | None => {
            Err(refuse("this tool is not available to a managed agent"))
        }
    }
}

/// The restrictions an `agent_spawn` call asks for (`policy: {tools: {allow, deny}, paths: {read, write, deny}}`) and
/// the upstream servers it delegates (`capabilities: [alias]`), as the stored form. `None` when the call asks for none.
/// A malformed or uncompilable policy is refused, never ignored: an agent must not start with less restriction than its
/// parent asked for.
pub fn parse_policy(args: &Value) -> Result<Option<AgentPolicy>, ProtocolError> {
    let delegated = args.get("capabilities").filter(|v| !v.is_null());
    let restrictions = args.get("policy").filter(|v| !v.is_null());
    if delegated.is_none() && restrictions.is_none() {
        return Ok(None);
    }
    let empty = serde_json::Map::new();
    let obj = match restrictions {
        Some(p) => p
            .as_object()
            .ok_or_else(|| refuse("policy must be an object"))?,
        None => &empty,
    };
    if obj.keys().any(|k| k != "tools" && k != "paths") {
        return Err(refuse("policy accepts only tools and paths"));
    }
    let list = |v: &Value, what: &str| -> Result<Vec<String>, ProtocolError> {
        v.as_array()
            .ok_or_else(|| refuse(&format!("{what} must be a list of strings")))?
            .iter()
            .map(|i| {
                i.as_str()
                    .map(str::to_owned)
                    .ok_or_else(|| refuse(&format!("{what} must be a list of strings")))
            })
            .collect()
    };
    let mut policy = AgentPolicy::default();
    if let Some(t) = obj.get("tools") {
        let t = t
            .as_object()
            .ok_or_else(|| refuse("policy.tools must be an object"))?;
        if t.keys().any(|k| k != "allow" && k != "deny") {
            return Err(refuse("policy.tools accepts only allow and deny"));
        }
        if let Some(a) = t.get("allow") {
            policy.tools_allow = Some(list(a, "policy.tools.allow")?);
        }
        if let Some(d) = t.get("deny") {
            policy.tools_deny = list(d, "policy.tools.deny")?;
        }
    }
    if let Some(paths) = obj.get("paths") {
        let spec: codemcp_path_policy::PolicySpec =
            serde_json::from_value(paths.clone()).map_err(|_| {
                refuse("policy.paths accepts only read, write, deny (lists of strings) and roots (the same lists per folder id or name)")
            })?;
        policy.path_layers.push(spec);
    }
    if let Some(c) = delegated {
        policy.capabilities = list(c, "capabilities")?;
        policy.capabilities.sort();
        policy.capabilities.dedup();
    }
    policy
        .validate()
        .map_err(|e| refuse(&format!("invalid policy: {e}")))?;
    Ok((!policy.is_empty()).then_some(policy))
}

/// The one resource policy for a managed child, used by the `resource_read` tool and the native `resources/read`:
/// the reference must belong to a known family, and the child must be able to call the tool behind that family
/// itself (so a resource is never a wider alias of a tool). Unmatched, malformed and denied references fail with one
/// message that reveals nothing about whether the object exists.
pub fn authorize_resource(args: &Value, authority: &ChildAuthority) -> Result<(), ProtocolError> {
    let denied = || refuse("this resource is not available to a managed agent");
    let uri = args.get("uri").and_then(Value::as_str).ok_or_else(denied)?;
    let family = crate::resources::family_of(uri).ok_or_else(denied)?;
    match crate::resources::need(family.id).ok_or_else(denied)? {
        crate::resources::Need::Read => Ok(()),
        crate::resources::Need::Tool(tool) => {
            let category = crate::tools::tools()
                .iter()
                .find(|t| t.name == tool)
                .map(|t| t.category)
                .ok_or_else(denied)?;
            if classify(tool) == Some(Delegation::Allowed)
                && category != Category::Control
                && authority.scopes.contains(&category)
            {
                Ok(())
            } else {
                Err(denied())
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_registered_tool_is_classified_and_the_table_has_no_strangers() {
        let tools = crate::tools::tools();
        let registered: Vec<&str> = tools.iter().map(|t| &*t.name).collect();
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
            let d = classify(&t.name).unwrap();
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

    fn child(scopes: Vec<Category>) -> ChildAuthority {
        ChildAuthority {
            agent_id: "a1".into(),
            attempt: 1,
            turn: 1,
            workspace_identity: "w".into(),
            generation: 1,
            scopes,
            parent_controller: "p".into(),
            backend: "b".into(),
            policy: None,
        }
    }

    fn read_uri(a: &ChildAuthority, uri: &str) -> Result<(), ProtocolError> {
        authorize(
            "resource_read",
            Category::Read,
            &serde_json::json!({"uri": uri}),
            a,
        )
    }

    #[test]
    fn every_family_has_a_requirement_that_is_never_wider_than_the_tool_behind_it() {
        use crate::resources::{FAMILIES, Need, need};
        for f in FAMILIES {
            match need(f.id).unwrap_or_else(|| panic!("{} has no requirement", f.id)) {
                Need::Read => {}
                Need::Tool(t) => {
                    let def = crate::tools::tools().into_iter().find(|d| d.name == t);
                    let def = def.unwrap_or_else(|| panic!("{t} is not a tool"));
                    assert_ne!(
                        def.category,
                        Category::Control,
                        "{} reads through {t}",
                        f.id
                    );
                }
            }
        }
    }

    #[test]
    fn a_read_only_child_reads_no_resource_whose_tool_it_may_not_call() {
        let c = child(vec![Category::Read]);
        for uri in [
            "codemcp://agents",
            "codemcp://agents/x",
            "codemcp://agents/x/result",
            "codemcp://git/drafts/x",
            "codemcp://git/plans/x",
            "codemcp://agents/",
            "codemcp://unknown",
            "codemcp://agents/%61/result",
        ] {
            assert!(read_uri(&c, uri).is_err(), "{uri}");
        }
        for uri in [
            "codemcp://",
            "codemcp://workspace/info",
            "codemcp://help/index",
            "codemcp://skills/a/b/c.md",
            "codemcp://tools",
            "codemcp://git/status",
            "codemcp://processes/p1/output",
            "codemcp://changes",
            "codemcp://plans",
            "codemcp://plans/x",
            "codemcp://plans/x/revisions/1",
        ] {
            assert!(read_uri(&c, uri).is_ok(), "{uri}");
        }
        // never wider than the direct tool: the direct calls are denied too
        for t in ["agent_list", "agent_get", "git_draft", "git_commit_plan"] {
            assert!(
                authorize(t, Category::Read, &serde_json::json!({}), &c).is_err(),
                "{t}"
            );
        }
        assert!(authorize("resource_read", Category::Read, &serde_json::json!({}), &c).is_err());
    }

    #[test]
    fn every_registered_tool_has_a_path_class_and_the_table_has_no_strangers() {
        let tools = crate::tools::tools();
        let registered: Vec<&str> = tools.iter().map(|t| &*t.name).collect();
        for name in &registered {
            assert!(path_class(name).is_some(), "{name} has no path class");
        }
        for (name, _) in PATH_CLASSES {
            // Internal operations the host serves but the gateway does not advertise (AGENTS.md: `agent_task_*`).
            if name.starts_with("agent_task_") {
                continue;
            }
            assert!(registered.contains(name), "{name} is not a registered tool");
        }
        let mut seen = std::collections::HashSet::new();
        assert!(
            PATH_CLASSES.iter().all(|(n, _)| seen.insert(*n)),
            "duplicate entry"
        );
    }

    #[test]
    fn nothing_that_runs_code_is_path_aware() {
        for name in [
            "run_command",
            "execute",
            "process_start",
            "test_run",
            "debug_launch",
        ] {
            if let Some(c) = path_class(name) {
                assert_eq!(c, PathClass::Unconfinable, "{name}");
            }
        }
        assert_eq!(path_class("write_file"), Some(PathClass::Aware));
    }

    fn with_policy(scopes: Vec<Category>, policy: AgentPolicy) -> ChildAuthority {
        ChildAuthority {
            policy: Some(policy),
            ..child(scopes)
        }
    }

    #[test]
    fn a_tool_list_policy_decides_per_tool() {
        let a = with_policy(
            vec![Category::Read],
            AgentPolicy {
                tools_allow: Some(vec!["read_file".into()]),
                tools_deny: vec!["list_files".into()],
                path_layers: Vec::new(),
                capabilities: Vec::new(),
                profiles: Vec::new(),
            },
        );
        let no = serde_json::json!({});
        assert!(authorize("read_file", Category::Read, &no, &a).is_ok());
        assert!(authorize("search_text", Category::Read, &no, &a).is_err());
        assert!(authorize("list_files", Category::Read, &no, &a).is_err());
    }

    #[test]
    fn a_path_policy_refuses_tools_that_cannot_be_confined() {
        let layer = codemcp_path_policy::PolicySpec {
            read: Some(vec!["src/**/*.ts".into()]),
            write: Some(Vec::new()),
            deny: Vec::new(),
            roots: None,
        };
        let a = with_policy(
            vec![Category::Read, Category::Write, Category::Execute],
            AgentPolicy {
                path_layers: vec![layer],
                ..AgentPolicy::default()
            },
        );
        let no = serde_json::json!({});
        assert!(authorize("read_file", Category::Read, &no, &a).is_ok());
        assert!(
            authorize("write_file", Category::Write, &no, &a).is_ok(),
            "the host decides the path"
        );
        let e = authorize("run_command", Category::Execute, &no, &a).unwrap_err();
        assert!(e.message.contains("cannot be confined"), "{}", e.message);
        assert!(authorize("skill_read", Category::Read, &no, &a).is_err());
        assert!(authorize("not_a_tool", Category::Read, &no, &a).is_err());
    }

    #[test]
    fn a_policy_argument_is_parsed_strictly() {
        use serde_json::json;
        let scoped = parse_policy(&json!({"policy": {"paths": {"roots": {"app": {"write": []}}}}}));
        assert!(scoped.unwrap().unwrap().path_layers[0].roots.is_some());
        let escaping = json!({"policy": {"paths": {"roots": {"app": {"read": ["../etc"]}}}}});
        assert!(parse_policy(&escaping).is_err());
        assert_eq!(parse_policy(&json!({})).unwrap(), None);
        assert_eq!(parse_policy(&json!({"policy": {}})).unwrap(), None);
        let p = parse_policy(&json!({"policy": {
            "tools": {"allow": ["read_file"]},
            "paths": {"read": ["src/**/*.ts"], "write": [], "deny": ["src/secret/**"]}
        }}))
        .unwrap()
        .unwrap();
        assert_eq!(p.tools_allow, Some(vec!["read_file".into()]));
        assert_eq!(p.path_layers.len(), 1);
        for bad in [
            json!({"policy": "src"}),
            json!({"policy": {"files": []}}),
            json!({"policy": {"tools": {"allow": "read_file"}}}),
            json!({"policy": {"tools": {"allow": ["Read File"]}}}),
            json!({"policy": {"paths": {"read": ["../etc"]}}}),
            json!({"policy": {"paths": {"read": ["!src"]}}}),
            json!({"policy": {"paths": {"reads": []}}}),
        ] {
            assert!(parse_policy(&bad).is_err(), "{bad}");
        }
    }
}
