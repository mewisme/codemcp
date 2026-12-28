//! The catalogue entries of the work plan tools. The store, the rules and the workspace-side implementation live in
//! `crates/plans` and `extensions/codemcp/src/workspace/plans.ts`; `plan_mode_enter` is answered by the gateway itself
//! (see [`crate::plan_mode`]). Every plan tool except `plan_delete` skips the permission prompt: a plan is
//! reviewed and approved by a person in the Control Center, not per edit, and the store is private to the extension.

use codemcp_mcp::ToolDef;
use codemcp_protocol::Category;
use serde_json::{Value, json};

fn def(
    name: &'static str,
    title: &'static str,
    category: Category,
    input_schema: Value,
) -> ToolDef {
    ToolDef {
        name: name.into(),
        title: title.into(),
        description: codemcp_prompts::tool_description(name)
            .unwrap_or_else(|| panic!("prompts/tools/{name}.md is missing"))
            .into(),
        input_schema,
        category,
    }
}

fn plan_id() -> Value {
    json!({"type": "string", "minLength": 6, "maxLength": 40, "pattern": "^plan-[0-9a-f]{12}$", "description": "The id returned by plan_create or plan_list."})
}

fn strings(max_items: u32, max_len: u32) -> Value {
    json!({"type": "array", "maxItems": max_items, "items": {"type": "string", "maxLength": max_len}})
}

fn item_id() -> Value {
    json!({"type": "string", "pattern": "^[A-Za-z0-9._-]{1,40}$"})
}

fn tag() -> Value {
    json!({"type": "string", "enum": ["V", "W", "D", "I", "M"], "description": "Evidence tag: V verified in the repo or by running it, W read from the web, D from documentation, I inference, M from memory."})
}

/// The ledger object of the `spec` flow: what is locked, what is open, the sources and the step graph.
fn ledger_schema() -> Value {
    let text = |n: u32| json!({"type": "string", "maxLength": n});
    json!({
        "type": "object",
        "properties": {
            "goal": {"type": "object", "properties": {"text": text(4000), "successCriteria": strings(50, 1000)}, "additionalProperties": false},
            "constraints": {"type": "object", "properties": {"fixed": strings(100, 1000), "userSet": strings(100, 1000)}, "additionalProperties": false},
            "lockedDecisions": {"type": "array", "maxItems": 200, "items": {"type": "object", "properties": {
                "id": item_id(), "decision": text(2000), "why": text(2000), "rejectedAlternatives": strings(20, 1000),
                "source": {"type": "string", "enum": ["user", "agent-reported", "docs"], "description": "Default agent-reported. user marks a decision the person locked in the Control Center: send it back unchanged; a new one is refused."}
            }, "required": ["id", "decision"], "additionalProperties": false}},
            "openItems": {"type": "array", "maxItems": 200, "items": {"type": "object", "properties": {
                "id": item_id(), "text": text(2000), "blocking": {"type": "boolean"}, "recommendedDefault": text(1000)
            }, "required": ["id", "text"], "additionalProperties": false}},
            "assumptions": {"type": "array", "maxItems": 200, "items": {"type": "object", "properties": {"text": text(2000), "tag": tag()}, "required": ["text", "tag"], "additionalProperties": false}},
            "risks": {"type": "array", "maxItems": 200, "items": {"type": "object", "properties": {"risk": text(2000), "mitigation": text(2000)}, "required": ["risk"], "additionalProperties": false}},
            "sources": {"type": "array", "maxItems": 200, "items": {"type": "object", "properties": {
                "url": text(2000), "readOn": {"type": "string", "pattern": "^[0-9]{4}-[0-9]{2}-[0-9]{2}$"}, "supports": text(2000), "tag": tag()
            }, "required": ["url", "tag"], "additionalProperties": false}},
            "steps": {"type": "array", "maxItems": 100, "items": {"type": "object", "properties": {
                "id": item_id(), "title": text(300), "description": text(4000),
                "dependsOn": {"type": "array", "maxItems": 50, "items": item_id()},
                "parallelizable": {"type": "boolean"},
                "acceptanceCriteria": strings(30, 1000),
                "verification": {"type": "array", "maxItems": 30, "items": {"type": "object", "properties": {
                    "type": {"type": "string", "enum": ["command", "manual", "test"]}, "value": text(2000)
                }, "required": ["type", "value"], "additionalProperties": false}}
            }, "required": ["id", "title"], "additionalProperties": false}}
        },
        "additionalProperties": false
    })
}

/// The catalogue entries of every work plan tool (including the gateway-local `plan_mode_enter`).
pub fn defs() -> Vec<ToolDef> {
    let rev = |d: &str| json!({"type": "integer", "minimum": 1, "description": d});
    let expected_rev = rev(
        "The revision you read. The call fails with Conflict when somebody changed the plan since, so concurrent writers never overwrite each other.",
    );
    let expected_ledger = rev("The ledgerVersion you read; a stale one fails with Conflict.");
    let body = json!({"type": "string", "minLength": 1, "maxLength": 262_144, "description": "The plan as Markdown with the nine sections of codemcp://help/plans/workflow."});
    let title = json!({"type": "string", "minLength": 1, "maxLength": 200});
    vec![
        def(
            "plan_mode_enter",
            "Enter plan mode",
            Category::Control,
            json!({"type": "object", "properties": {}, "required": [], "additionalProperties": false}),
        ),
        def(
            "plan_list",
            "List work plans",
            Category::Read,
            json!({"type": "object", "properties": {
                "status": {"type": "string", "enum": ["draft", "in_review", "approved", "archived"]},
                "includeArchived": {"type": "boolean"},
                "limit": {"type": "integer", "minimum": 1, "maximum": 200}
            }, "required": [], "additionalProperties": false}),
        ),
        def(
            "plan_read",
            "Read a work plan",
            Category::Read,
            json!({"type": "object", "properties": {
                "planId": plan_id(),
                "revision": {"description": "A revision number, \"latest\" (default) or \"approved\".", "oneOf": [{"type": "integer", "minimum": 1}, {"type": "string", "enum": ["latest", "approved"]}]},
                "offset": {"type": "integer", "minimum": 0, "description": "Byte offset of the body to continue from (nextOffset)."},
                "maxBytes": {"type": "integer", "minimum": 1000, "maximum": 262_144, "description": "Default 32768."}
            }, "required": ["planId"], "additionalProperties": false}),
        ),
        def(
            "plan_history",
            "Work plan history",
            Category::Read,
            json!({"type": "object", "properties": {"planId": plan_id()}, "required": ["planId"], "additionalProperties": false}),
        ),
        def(
            "plan_status",
            "Work plan status",
            Category::Read,
            json!({"type": "object", "properties": {"planId": plan_id()}, "required": ["planId"], "additionalProperties": false}),
        ),
        def(
            "plan_lint",
            "Lint a work plan",
            Category::Read,
            json!({"type": "object", "properties": {"planId": plan_id(), "revision": rev("Default: the latest."), "ledgerVersion": rev("Default: the latest.")}, "required": ["planId"], "additionalProperties": false}),
        ),
        def(
            "plan_implement_prompt",
            "Implement prompt of an approved plan",
            Category::Read,
            json!({"type": "object", "properties": {"planId": plan_id()}, "required": ["planId"], "additionalProperties": false}),
        ),
        def(
            "plan_create",
            "Create a work plan",
            Category::Write,
            json!({"type": "object", "properties": {"title": title.clone(), "body": body.clone(), "ledger": ledger_schema()}, "required": ["title", "body"], "additionalProperties": false}),
        ),
        def(
            "plan_update",
            "Replace the body of a work plan",
            Category::Write,
            json!({"type": "object", "properties": {"planId": plan_id(), "expectedRevision": expected_rev.clone(), "body": body, "title": title, "note": {"type": "string", "maxLength": 500}}, "required": ["planId", "expectedRevision", "body"], "additionalProperties": false}),
        ),
        def(
            "plan_patch",
            "Patch the body of a work plan",
            Category::Write,
            json!({"type": "object", "properties": {"planId": plan_id(), "expectedRevision": expected_rev.clone(), "edits": {"type": "array", "minItems": 1, "maxItems": 50, "items": {"type": "object", "properties": {
                "find": {"type": "string", "minLength": 1, "maxLength": 20000}, "replace": {"type": "string", "maxLength": 20000}, "all": {"type": "boolean"}
            }, "required": ["find", "replace"], "additionalProperties": false}}}, "required": ["planId", "expectedRevision", "edits"], "additionalProperties": false}),
        ),
        def(
            "plan_ledger_update",
            "Update the ledger of a work plan",
            Category::Write,
            json!({"type": "object", "properties": {"planId": plan_id(), "expectedLedgerVersion": expected_ledger.clone(), "ledger": ledger_schema(), "set": {"type": "object", "description": "Replace only these top-level ledger keys (goal, constraints, lockedDecisions, openItems, assumptions, risks, sources, steps)."}}, "required": ["planId", "expectedLedgerVersion"], "additionalProperties": false}),
        ),
        def(
            "plan_comment",
            "Comment on a work plan",
            Category::Write,
            json!({"type": "object", "properties": {"planId": plan_id(), "text": {"type": "string", "minLength": 1, "maxLength": 4000}, "revision": rev("The revision the comment is about; default the latest."), "anchor": {"type": "object", "properties": {"line": {"type": "integer", "minimum": 1}, "text": {"type": "string", "maxLength": 500}}, "additionalProperties": false}, "resolveCommentId": {"type": "string", "minLength": 1, "maxLength": 64, "description": "Resolve this comment instead of adding one."}}, "required": ["planId"], "additionalProperties": false}),
        ),
        def(
            "plan_withdraw",
            "Withdraw a plan from review",
            Category::Write,
            json!({"type": "object", "properties": {"planId": plan_id()}, "required": ["planId"], "additionalProperties": false}),
        ),
        def(
            "plan_submit",
            "Submit a work plan for review",
            Category::Control,
            json!({"type": "object", "properties": {"planId": plan_id(), "expectedRevision": expected_rev, "expectedLedgerVersion": expected_ledger}, "required": ["planId", "expectedRevision", "expectedLedgerVersion"], "additionalProperties": false}),
        ),
        def(
            "plan_progress",
            "Record progress on an approved plan",
            Category::Write,
            json!({"type": "object", "properties": {
                "planId": plan_id(), "stepId": item_id(),
                "outcome": {"type": "string", "enum": ["started", "done", "blocked", "skipped"]},
                "expectedProgressVersion": {"type": "integer", "minimum": 0},
                "approvedRevision": rev("The approved revision you are implementing."),
                "approvedLedgerHash": {"type": "string", "pattern": "^sha256:[0-9a-f]{64}$"},
                "evidence": {"type": "string", "maxLength": 2000}
            }, "required": ["planId", "stepId", "outcome", "expectedProgressVersion", "approvedRevision", "approvedLedgerHash"], "additionalProperties": false}),
        ),
        def(
            "plan_complete",
            "Complete or abandon an approved plan",
            Category::Write,
            json!({"type": "object", "properties": {
                "planId": plan_id(), "outcome": {"type": "string", "enum": ["done", "abandoned"]},
                "summary": {"type": "string", "minLength": 1, "maxLength": 4000},
                "approvedRevision": rev("The approved revision you implemented."),
                "approvedLedgerHash": {"type": "string", "pattern": "^sha256:[0-9a-f]{64}$"}
            }, "required": ["planId", "outcome", "summary", "approvedRevision", "approvedLedgerHash"], "additionalProperties": false}),
        ),
        def(
            "plan_archive",
            "Archive a work plan",
            Category::Write,
            json!({"type": "object", "properties": {"planId": plan_id()}, "required": ["planId"], "additionalProperties": false}),
        ),
        def(
            "plan_restore",
            "Restore an archived work plan",
            Category::Write,
            json!({"type": "object", "properties": {"planId": plan_id()}, "required": ["planId"], "additionalProperties": false}),
        ),
        def(
            "plan_delete",
            "Delete a work plan",
            Category::Write,
            json!({"type": "object", "properties": {"planId": plan_id()}, "required": ["planId"], "additionalProperties": false}),
        ),
    ]
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_ledger_schema_requires_the_tag_the_store_requires() {
        let ledger = ledger_schema();
        for list in ["assumptions", "sources"] {
            let required = &ledger["properties"][list]["items"]["required"];
            assert!(
                required.as_array().unwrap().contains(&json!("tag")),
                "{list}: {required}"
            );
        }
    }

    #[test]
    fn every_plan_tool_is_defined_once_and_only_delete_asks() {
        let defs = defs();
        let mut names: Vec<_> = defs.iter().map(|d| &*d.name).collect();
        names.sort_unstable();
        names.dedup();
        assert_eq!(names.len(), defs.len());
        for d in &defs {
            assert!(d.name.starts_with("plan_"));
            let asks = crate::governance::needs_approval(d.category, &d.name);
            assert_eq!(asks, d.name == "plan_delete", "{}", d.name);
        }
    }
}
