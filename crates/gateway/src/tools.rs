//! The canonical tool catalogue. Names, schemas and categories are defined here once; the workspace host only
//! implements the tools listed here and every call is validated against these schemas before it is dispatched.

use crate::governance::shown;
use codemcp_mcp::{Hints, PromptArgDef, PromptDef, ResourceDef, ToolDef};
use codemcp_protocol::Category;
use serde_json::json;

/// Resource URI exposing the active workspace description.
pub const WORKSPACE_RESOURCE: &str = "codemcp://workspace/info";

/// The description of a tool: its Markdown file under `prompts/tools/`, embedded at build time. Only the text comes
/// from there; the tool's name, schema and category are defined in this file.
fn doc(name: &str) -> &'static str {
    codemcp_prompts::tool_description(name).unwrap_or_else(|| {
        panic!("prompts/tools/{name}.md is missing (tests prove every tool has one)")
    })
}

/// The description of the public `search` tool. It is not a native tool: it has no entry in the catalogue.
pub fn search_description() -> &'static str {
    doc("search")
}

/// Largest page a read tool returns: with its envelope it stays below [`codemcp_mcp::MAX_RESULT_BYTES`].
const MAX_READ: usize = 512 * 1024;
/// Longest text one argument takes: escaped as JSON it stays below [`codemcp_mcp::MAX_REQUEST_BYTES`] with its envelope.
const MAX_TEXT: usize = 700 * 1024;

/// The tools whose category, which decides permissions, does not describe what a client may expect of a call.
pub fn adjust_hints(name: &str, hints: &mut Hints) {
    match name {
        // They keep a review or a draft that later calls and the owner see.
        "review_diff" | "review_commit" | "review_branch" | "review_import" | "git_draft" => {
            hints.read_only = false;
            hints.idempotent = false;
        }
        // They end running work or drop what it held.
        "process_cancel" | "test_cancel" | "execute_reset" | "experiment_cancel" => {
            hints.destructive = true;
        }
        // It works through a model API.
        "subagent_start" => hints.open_world = true,
        // Pages belong to other people.
        n if n.starts_with("browser_") => hints.open_world = true,
        _ => {}
    }
}

/// Optional call metadata every effectful tool accepts. The gateway lifts both out of the arguments into the execution
/// envelope, so tool implementations never see them.
pub const CALL_META_KEYS: [&str; 2] = ["idempotencyKey", "intent"];

/// Tools that are really implemented. A tool that is not here does not exist; there are no success-reporting stubs.
/// Effectful tools additionally accept [`CALL_META_KEYS`].
pub fn tools() -> Vec<ToolDef> {
    let mut all = catalogue();
    for t in &mut all {
        crate::roots::add_selectors(&mut t.input_schema, t.category);
        if crate::roots::is_store_tool(&t.name) {
            crate::roots::add_project(&mut t.input_schema);
        }
    }
    for t in all.iter_mut().filter(|t| t.category.is_effectful()) {
        if let Some(props) = t
            .input_schema
            .get_mut("properties")
            .and_then(|p| p.as_object_mut())
        {
            props.insert("idempotencyKey".into(), json!({"type": "string", "minLength": 1, "maxLength": 128, "pattern": "^[A-Za-z0-9._:-]+$", "description": "Optional. A key already used by an earlier call of yours is refused instead of running the call again."}));
            props.insert("intent".into(), json!({"type": "string", "minLength": 1, "maxLength": 200, "description": "Optional. What this call is for; shown in the approval prompt and the operation journal."}));
        }
    }
    all
}

/// Names of the native tools whose calls target one workspace folder.
pub(crate) static TOOLS_TAKING_ROOT: std::sync::LazyLock<std::collections::HashSet<String>> =
    std::sync::LazyLock::new(|| {
        tools()
            .into_iter()
            .filter(|t| crate::roots::takes_root(&t.input_schema))
            .map(|t| t.name.into_owned())
            .collect()
    });

/// The advertised catalogue as JSON (`name`, `title`, `category`, `description`, `inputSchema`), in registration order.
/// Build tooling reads it through `codemcp-gateway --print-tools`, so validators never parse Rust source.
pub fn catalogue_json() -> String {
    let list: Vec<serde_json::Value> = tools()
        .iter()
        .map(|t| json!({"name": t.name, "title": t.title, "category": t.category.as_str(), "description": t.description, "inputSchema": t.input_schema}))
        .collect();
    serde_json::Value::Array(list).to_string()
}

fn catalogue() -> Vec<ToolDef> {
    let mut all = vec![
        ToolDef {
            name: "workspace_info".into(),
            title: "Workspace info".into(),
            description: doc("workspace_info").into(),
            input_schema: json!({"type": "object", "properties": {}, "additionalProperties": false}),
            category: Category::Read,
        },
        ToolDef {
            name: "read_file".into(),
            title: "Read file".into(),
            description: doc("read_file").into(),
            input_schema: json!({
                "type": "object",
                "properties": {
                    "path": {"type": "string", "minLength": 1, "maxLength": 4096, "description": "File path relative to a workspace root."},
                    "root": {"type": "integer", "minimum": 0, "maximum": 63, "description": "Index of the workspace root (multi-root workspaces). Defaults to 0."},
                    "offset": {"type": "integer", "minimum": 0, "description": "Byte offset to start reading at."},
                    "maxBytes": {"type": "integer", "minimum": 1, "maximum": MAX_READ, "description": "Maximum bytes to return."},
                    "startLine": {"type": "integer", "minimum": 1, "maximum": 10000000, "description": "1-based first line of a line-range read (use instead of offset). Whole lines are returned within maxBytes; nextStartLine continues."},
                    "endLine": {"type": "integer", "minimum": 1, "maximum": 10000000, "description": "1-based last line, inclusive. Defaults to 2000 lines after startLine."},
                    "anchors": {"type": "boolean", "description": "Prefix every returned line with its anchor (LINE#HASH|text) for edit_lines. Needs a line range or no offset."}, "outline": {"type": "boolean", "description": "Also return the file's symbol outline from the language server when one answers."}
                },
                "required": ["path"],
                "additionalProperties": false
            }),
            category: Category::Read,
        },
        ToolDef {
            name: "list_files".into(),
            title: "List files".into(),
            description: doc("list_files").into(),
            input_schema: json!({"type": "object", "properties": {"pattern": {"type": "string", "minLength": 1, "maxLength": 256, "description": "Glob such as src/**/*.ts. Defaults to **/*."}, "root": {"type": "integer", "minimum": 0, "maximum": 63, "description": "Index of the workspace root (multi-root workspaces). Defaults to 0."}, "maxResults": {"type": "integer", "minimum": 1, "maximum": 1000, "description": "Default 200."}}, "required": [], "additionalProperties": false}),
            category: Category::Read,
        },
        ToolDef {
            name: "search_text".into(),
            title: "Search text".into(),
            description: doc("search_text").into(),
            input_schema: json!({"type": "object", "properties": {"query": {"type": "string", "minLength": 1, "maxLength": 512}, "regex": {"type": "boolean"}, "caseSensitive": {"type": "boolean"}, "glob": {"type": "string", "minLength": 1, "maxLength": 256, "description": "Restrict to files matching this glob."}, "root": {"type": "integer", "minimum": 0, "maximum": 63, "description": "Index of the workspace root (multi-root workspaces). Defaults to 0."}, "maxResults": {"type": "integer", "minimum": 1, "maximum": 500, "description": "Default 100."}}, "required": ["query"], "additionalProperties": false}),
            category: Category::Read,
        },
        ToolDef {
            name: "get_diagnostics".into(),
            title: "Get diagnostics".into(),
            description: doc("get_diagnostics").into(),
            input_schema: json!({"type": "object", "properties": {"path": {"type": "string", "minLength": 1, "maxLength": 4096, "description": "File path relative to a workspace root. Omit for all files."}, "root": {"type": "integer", "minimum": 0, "maximum": 63, "description": "Index of the workspace root (multi-root workspaces). Without path, only that folder's diagnostics; omit for all folders. With path, the folder it is relative to (default 0)."}, "severity": {"type": "string", "enum": ["error", "warning", "information", "hint"], "description": "Minimum severity to include. Defaults to warning."}, "maxResults": {"type": "integer", "minimum": 1, "maximum": 1000}}, "required": [], "additionalProperties": false}),
            category: Category::Read,
        },
        ToolDef {
            name: "problem_trace".into(),
            title: "Trace a problem".into(),
            description: doc("problem_trace").into(),
            input_schema: json!({"type": "object", "properties": {"id": {"type": "string", "pattern": "^p-[0-9a-f]{8}$", "description": "Id of a problem the user handed over."}, "path": {"type": "string", "minLength": 1, "maxLength": 4096, "description": "File path relative to a workspace root."}, "root": {"type": "integer", "minimum": 0, "maximum": 63, "description": "Index of the workspace root (multi-root workspaces). Defaults to 0."}, "line": {"type": "integer", "minimum": 1, "maximum": 10000000, "description": "1-based line."}}, "required": [], "additionalProperties": false}),
            category: Category::Read,
        },
        ToolDef {
            name: "find_symbols".into(),
            title: "Find symbols".into(),
            description: doc("find_symbols").into(),
            input_schema: json!({"type": "object", "properties": {"query": {"type": "string", "minLength": 0, "maxLength": 256}, "maxResults": {"type": "integer", "minimum": 1, "maximum": 200}}, "required": ["query"], "additionalProperties": false}),
            category: Category::Read,
        },
        ToolDef {
            name: "go_to_definition".into(),
            title: "Go to definition".into(),
            description: doc("go_to_definition").into(),
            input_schema: json!({"type": "object", "properties": {"path": {"type": "string", "minLength": 1, "maxLength": 4096, "description": "File path relative to a workspace root."}, "root": {"type": "integer", "minimum": 0, "maximum": 63, "description": "Index of the workspace root (multi-root workspaces). Defaults to 0."}, "line": {"type": "integer", "minimum": 1, "maximum": 10000000, "description": "1-based line."}, "column": {"type": "integer", "minimum": 1, "maximum": 100000, "description": "1-based column."}}, "required": ["path", "line", "column"], "additionalProperties": false}),
            category: Category::Read,
        },
        ToolDef {
            name: "find_references".into(),
            title: "Find references".into(),
            description: doc("find_references").into(),
            input_schema: json!({"type": "object", "properties": {"path": {"type": "string", "minLength": 1, "maxLength": 4096, "description": "File path relative to a workspace root."}, "root": {"type": "integer", "minimum": 0, "maximum": 63, "description": "Index of the workspace root (multi-root workspaces). Defaults to 0."}, "line": {"type": "integer", "minimum": 1, "maximum": 10000000, "description": "1-based line."}, "column": {"type": "integer", "minimum": 1, "maximum": 100000, "description": "1-based column."}, "includeDeclaration": {"type": "boolean"}, "maxResults": {"type": "integer", "minimum": 1, "maximum": 500}}, "required": ["path", "line", "column"], "additionalProperties": false}),
            category: Category::Read,
        },
        ToolDef {
            name: "ast_search".into(),
            title: "Structural search".into(),
            description: doc("ast_search").into(),
            input_schema: json!({"type": "object", "properties": {"pattern": {"type": "string", "minLength": 1, "maxLength": 2048}, "language": {"type": "string", "minLength": 1, "maxLength": 32, "description": "Language name or alias from ast_grammars. Defaults to the file extension."}, "path": {"type": "string", "minLength": 1, "maxLength": 4096, "description": "One file, relative to a workspace root."}, "glob": {"type": "string", "minLength": 1, "maxLength": 256}, "root": {"type": "integer", "minimum": 0, "maximum": 63, "description": "Index of the workspace root (multi-root workspaces). Defaults to 0."}, "maxResults": {"type": "integer", "minimum": 1, "maximum": 500, "description": "Default 100."}}, "required": ["pattern"], "additionalProperties": false}),
            category: Category::Read,
        },
        ToolDef {
            name: "ast_grammars".into(),
            title: "Grammar status".into(),
            description: doc("ast_grammars").into(),
            input_schema: json!({"type": "object", "properties": {"state": {"enum": ["linked", "installed", "notInstalled", "invalid"]}}, "required": [], "additionalProperties": false}),
            category: Category::Read,
        },
        ToolDef {
            name: "ast_grammar_install".into(),
            title: "Install a grammar".into(),
            description: doc("ast_grammar_install").into(),
            input_schema: json!({"type": "object", "properties": {"language": {"type": "string", "minLength": 1, "maxLength": 32}}, "required": ["language"], "additionalProperties": false}),
            category: Category::Network,
        },
        ToolDef {
            name: "find_implementations".into(),
            title: "Find implementations".into(),
            description: doc("find_implementations").into(),
            input_schema: json!({"type": "object", "properties": {"path": {"type": "string", "minLength": 1, "maxLength": 4096, "description": "File path relative to a workspace root."}, "root": {"type": "integer", "minimum": 0, "maximum": 63, "description": "Index of the workspace root (multi-root workspaces). Defaults to 0."}, "line": {"type": "integer", "minimum": 1, "maximum": 10000000, "description": "1-based line."}, "column": {"type": "integer", "minimum": 1, "maximum": 100000, "description": "1-based column."}, "maxResults": {"type": "integer", "minimum": 1, "maximum": 500}}, "required": ["path", "line", "column"], "additionalProperties": false}),
            category: Category::Read,
        },
        ToolDef {
            name: "document_symbols".into(),
            title: "Document symbols".into(),
            description: doc("document_symbols").into(),
            input_schema: json!({"type": "object", "properties": {"path": {"type": "string", "minLength": 1, "maxLength": 4096, "description": "File path relative to a workspace root."}, "root": {"type": "integer", "minimum": 0, "maximum": 63, "description": "Index of the workspace root (multi-root workspaces). Defaults to 0."}}, "required": ["path"], "additionalProperties": false}),
            category: Category::Read,
        },
        ToolDef {
            name: "hover".into(),
            title: "Hover".into(),
            description: doc("hover").into(),
            input_schema: json!({"type": "object", "properties": {"path": {"type": "string", "minLength": 1, "maxLength": 4096, "description": "File path relative to a workspace root."}, "root": {"type": "integer", "minimum": 0, "maximum": 63, "description": "Index of the workspace root (multi-root workspaces). Defaults to 0."}, "line": {"type": "integer", "minimum": 1, "maximum": 10000000, "description": "1-based line."}, "column": {"type": "integer", "minimum": 1, "maximum": 100000, "description": "1-based column."}}, "required": ["path", "line", "column"], "additionalProperties": false}),
            category: Category::Read,
        },
        ToolDef {
            name: "code_actions".into(),
            title: "Code actions".into(),
            description: doc("code_actions").into(),
            input_schema: json!({"type": "object", "properties": {"path": {"type": "string", "minLength": 1, "maxLength": 4096, "description": "File path relative to a workspace root."}, "root": {"type": "integer", "minimum": 0, "maximum": 63, "description": "Index of the workspace root (multi-root workspaces). Defaults to 0."}, "startLine": {"type": "integer", "minimum": 1, "maximum": 10000000}, "startColumn": {"type": "integer", "minimum": 1, "maximum": 100000}, "endLine": {"type": "integer", "minimum": 1, "maximum": 10000000}, "endColumn": {"type": "integer", "minimum": 1, "maximum": 100000}, "maxResults": {"type": "integer", "minimum": 1, "maximum": 200}}, "required": ["path", "startLine"], "additionalProperties": false}),
            category: Category::Read,
        },
        ToolDef {
            name: "git_status".into(),
            title: "Git status".into(),
            description: doc("git_status").into(),
            input_schema: json!({"type": "object", "properties": {"root": {"type": "integer", "minimum": 0, "maximum": 63, "description": "Index of the workspace root (multi-root workspaces). Defaults to 0."}}, "required": [], "additionalProperties": false}),
            category: Category::Read,
        },
        ToolDef {
            name: "git_diff".into(),
            title: "Git diff".into(),
            description: doc("git_diff").into(),
            input_schema: json!({"type": "object", "properties": {"root": {"type": "integer", "minimum": 0, "maximum": 63, "description": "Index of the workspace root (multi-root workspaces). Defaults to 0."}, "staged": {"type": "boolean"}, "paths": {"type": "array", "items": {"type": "string", "minLength": 1, "maxLength": 4096, "description": "Pathspec relative to the root."}, "maxItems": 50}, "maxBytes": {"type": "integer", "minimum": 1024, "maximum": MAX_READ}}, "required": [], "additionalProperties": false}),
            category: Category::Read,
        },
        ToolDef {
            name: "git_log".into(),
            title: "Git log".into(),
            description: doc("git_log").into(),
            input_schema: json!({"type": "object", "properties": {"root": {"type": "integer", "minimum": 0, "maximum": 63, "description": "Index of the workspace root (multi-root workspaces). Defaults to 0."}, "path": {"type": "string", "minLength": 1, "maxLength": 4096, "description": "Limit to this path."}, "maxCount": {"type": "integer", "minimum": 1, "maximum": 100}}, "required": [], "additionalProperties": false}),
            category: Category::Read,
        },
        ToolDef {
            name: "git_hunks".into(),
            title: "Git hunks".into(),
            description: doc("git_hunks").into(),
            input_schema: json!({"type": "object", "properties": {"against": {"enum": ["head", "index", "staged"]}, "paths": {"type": "array", "maxItems": 100, "items": {"type": "string", "minLength": 1, "maxLength": 4096}}, "root": {"type": "integer", "minimum": 0, "maximum": 63, "description": "Index of the workspace root (multi-root workspaces). Defaults to 0."}}, "required": [], "additionalProperties": false}),
            category: Category::Read,
        },
        ToolDef {
            name: "git_show".into(),
            title: "Git show".into(),
            description: doc("git_show").into(),
            input_schema: json!({"type": "object", "properties": {"rev": {"type": "string", "minLength": 1, "maxLength": 100}, "maxBytes": {"type": "integer", "minimum": 1000, "maximum": MAX_READ}, "root": {"type": "integer", "minimum": 0, "maximum": 63, "description": "Index of the workspace root (multi-root workspaces). Defaults to 0."}}, "required": [], "additionalProperties": false}),
            category: Category::Read,
        },
        ToolDef {
            name: "git_conflicts".into(),
            title: "Git conflicts".into(),
            description: doc("git_conflicts").into(),
            input_schema: json!({"type": "object", "properties": {"root": {"type": "integer", "minimum": 0, "maximum": 63, "description": "Index of the workspace root (multi-root workspaces). Defaults to 0."}}, "required": [], "additionalProperties": false}),
            category: Category::Read,
        },
        ToolDef {
            name: "git_resolve_preview".into(),
            title: "Preview a conflict resolution".into(),
            description: doc("git_resolve_preview").into(),
            input_schema: json!({"type": "object", "properties": {"path": {"type": "string", "minLength": 1, "maxLength": 4096}, "region": {"type": "integer", "minimum": 1, "maximum": 100}, "choice": {"enum": ["ours", "theirs", "both", "base"]}, "root": {"type": "integer", "minimum": 0, "maximum": 63, "description": "Index of the workspace root (multi-root workspaces). Defaults to 0."}}, "required": ["path", "region", "choice"], "additionalProperties": false}),
            category: Category::Read,
        },
        ToolDef {
            name: "git_draft".into(),
            title: "Draft commits from your own changes".into(),
            description: doc("git_draft").into(),
            input_schema: json!({"type": "object", "properties": {"action": {"enum": ["create", "show", "select", "discard"]}, "draftId": {"type": "string", "minLength": 1, "maxLength": 128}, "paths": {"type": "array", "maxItems": 100, "items": {"type": "string", "minLength": 1, "maxLength": 4096}, "description": "create: limit the draft to these paths."}, "include": {"type": "array", "maxItems": 300, "items": {"type": "object", "properties": {"path": {"type": "string", "minLength": 1, "maxLength": 4096}, "hunks": {"type": "array", "minItems": 1, "maxItems": 200, "items": {"type": "string", "maxLength": 64}}}, "required": ["path"], "additionalProperties": false}, "description": "select: the exact selection (replaces the preselection)."}, "exclude": {"type": "array", "maxItems": 300, "items": {"type": "object", "properties": {"path": {"type": "string", "minLength": 1, "maxLength": 4096}, "hunks": {"type": "array", "minItems": 1, "maxItems": 200, "items": {"type": "string", "maxLength": 64}}}, "required": ["path"], "additionalProperties": false}}, "acceptUnverified": {"type": "boolean"}, "root": {"type": "integer", "minimum": 0, "maximum": 63, "description": "Index of the workspace root (multi-root workspaces). Defaults to 0."}}, "required": [], "additionalProperties": false}),
            category: Category::Read,
        },
        ToolDef {
            name: "artifact_read".into(),
            title: "Read a stored output".into(),
            description: doc("artifact_read").into(),
            input_schema: json!({"type": "object", "properties": {"artifactId": {"type": "string", "minLength": 1, "maxLength": 128}, "offset": {"type": "integer", "minimum": 0}, "limit": {"type": "integer", "minimum": 1, "maximum": 65536}}, "required": ["artifactId"], "additionalProperties": false}),
            category: Category::Read,
        },
        ToolDef {
            name: "changes_list".into(),
            title: "List your recorded changes".into(),
            description: doc("changes_list").into(),
            input_schema: json!({"type": "object", "properties": {"id": {"type": "string", "minLength": 1, "maxLength": 64}, "operationId": {"type": "string", "minLength": 1, "maxLength": 128}, "path": {"type": "string", "minLength": 1, "maxLength": 4096}, "root": {"type": "integer", "minimum": 0, "maximum": 63}, "limit": {"type": "integer", "minimum": 1, "maximum": 100}}, "required": [], "additionalProperties": false}),
            category: Category::Read,
        },
        ToolDef {
            name: "git_commit_plan".into(),
            title: "Plan commits".into(),
            description: doc("git_commit_plan").into(),
            input_schema: json!({"type": "object", "properties": {"groups": {"type": "array", "minItems": 1, "maxItems": 20, "items": {"type": "object", "properties": {"message": {"type": "string", "minLength": 1, "maxLength": 4000, "description": "Conventional Commits message: `type(scope): subject`, type one of feat, fix, docs, style, refactor, perf, test, build, ci, chore, revert; lowercase scope; subject at most 100 characters, no trailing period; blank line before the body."}, "files": {"type": "array", "minItems": 1, "maxItems": 200, "items": {"type": "object", "properties": {"path": {"type": "string", "minLength": 1, "maxLength": 4096}, "hunks": {"type": "array", "minItems": 1, "maxItems": 200, "items": {"type": "string", "maxLength": 64}}}, "required": ["path"], "additionalProperties": false}}, "dependsOn": {"type": "array", "maxItems": 20, "items": {"type": "integer", "minimum": 1}}, "evidence": {"type": "array", "maxItems": 20, "items": {"type": "string", "maxLength": 128}}}, "required": ["message", "files"], "additionalProperties": false}}, "includeStaged": {"type": "boolean"}, "draftId": {"type": "string", "minLength": 1, "maxLength": 128, "description": "Plan ONE commit from the selection of a git_draft instead of listing groups."}, "message": {"type": "string", "minLength": 1, "maxLength": 4000, "description": "Conventional Commits message for a draft (with draftId): `type(scope): subject`, type one of feat, fix, docs, style, refactor, perf, test, build, ci, chore, revert; lowercase scope; first line at most 100 characters, no trailing period."}, "evidence": {"type": "array", "maxItems": 20, "items": {"type": "string", "maxLength": 128}, "description": "Your test run ids for a draft (with draftId)."}, "root": {"type": "integer", "minimum": 0, "maximum": 63, "description": "Index of the workspace root (multi-root workspaces). Defaults to 0."}}, "required": [], "additionalProperties": false}),
            category: Category::Read,
        },
        ToolDef {
            name: "git_commit_apply".into(),
            title: "Apply commit plan".into(),
            description: doc("git_commit_apply").into(),
            input_schema: json!({"type": "object", "properties": {"planId": {"type": "string", "minLength": 1, "maxLength": 128}, "planDigest": {"type": "string", "pattern": "^[0-9a-f]{16}$"}}, "required": ["planId"], "additionalProperties": false}),
            category: Category::Write,
        },
        ToolDef {
            name: "edit_file".into(),
            title: "Edit file".into(),
            description: doc("edit_file").into(),
            input_schema: json!({"type": "object", "properties": {"path": {"type": "string", "minLength": 1, "maxLength": 4096, "description": "File path relative to a workspace root."}, "root": {"type": "integer", "minimum": 0, "maximum": 63, "description": "Index of the workspace root (multi-root workspaces). Defaults to 0."}, "edits": {"type": "array", "minItems": 1, "maxItems": shown::EDITS, "items": {"type": "object", "properties": {"oldText": {"type": "string", "minLength": 1, "maxLength": shown::EDIT_TEXT}, "newText": {"type": "string", "maxLength": shown::EDIT_TEXT}, "replaceAll": {"type": "boolean"}}, "required": ["oldText", "newText"], "additionalProperties": false}}, "expectedRevision": {"type": "string", "pattern": "^sha256:[0-9a-f]{64}$", "description": "Revision from read_file; the edit is refused when the text changed since."}, "expectedVersion": {"type": "integer", "minimum": 0, "description": "Document version the edit was based on."}, "save": {"type": "boolean", "description": "Save the document after editing. Defaults to false."}}, "required": ["path", "edits"], "additionalProperties": false}),
            category: Category::Write,
        },
        ToolDef {
            name: "edit_lines".into(),
            title: "Edit lines by anchor".into(),
            description: doc("edit_lines").into(),
            input_schema: json!({"type": "object", "properties": {"path": {"type": "string", "minLength": 1, "maxLength": 4096, "description": "File path relative to a workspace root."}, "root": {"type": "integer", "minimum": 0, "maximum": 63, "description": "Index of the workspace root (multi-root workspaces). Defaults to 0."}, "edits": {"type": "array", "minItems": 1, "maxItems": shown::EDITS, "items": {"oneOf": [{"type": "object", "properties": {"op": {"const": "replace"}, "start": {"type": "string", "pattern": "^[0-9]+#[0-9a-f]{4}$"}, "end": {"type": "string", "pattern": "^[0-9]+#[0-9a-f]{4}$"}, "lines": {"type": "array", "maxItems": 2000, "items": {"type": "string", "maxLength": shown::EDIT_TEXT}, "description": "Lines without line terminators, at most 400 characters each."}}, "required": ["op", "start", "lines"], "additionalProperties": false}, {"type": "object", "properties": {"op": {"enum": ["insertBefore", "insertAfter"]}, "at": {"type": "string", "pattern": "^[0-9]+#[0-9a-f]{4}$"}, "lines": {"type": "array", "maxItems": 2000, "items": {"type": "string", "maxLength": shown::EDIT_TEXT}, "description": "Lines without line terminators, at most 400 characters each."}}, "required": ["op", "at", "lines"], "additionalProperties": false}]}}, "expectedRevision": {"type": "string", "pattern": "^sha256:[0-9a-f]{64}$"}, "expectedVersion": {"type": "integer", "minimum": 0}, "save": {"type": "boolean"}}, "required": ["path", "edits"], "additionalProperties": false}),
            category: Category::Write,
        },
        ToolDef {
            name: "edit_apply".into(),
            title: "Apply edit proposal".into(),
            description: doc("edit_apply").into(),
            input_schema: json!({"type": "object", "properties": {"proposalId": {"type": "string", "minLength": 1, "maxLength": 128}, "save": {"type": "boolean"}}, "required": ["proposalId"], "additionalProperties": false}),
            category: Category::Write,
        },
        ToolDef {
            name: "lsp_rename".into(),
            title: "Preview a rename".into(),
            description: doc("lsp_rename").into(),
            input_schema: json!({"type": "object", "properties": {"path": {"type": "string", "minLength": 1, "maxLength": 4096, "description": "File path relative to a workspace root."}, "root": {"type": "integer", "minimum": 0, "maximum": 63, "description": "Index of the workspace root (multi-root workspaces). Defaults to 0."}, "line": {"type": "integer", "minimum": 1, "maximum": 10000000}, "column": {"type": "integer", "minimum": 1, "maximum": 100000}, "newName": {"type": "string", "minLength": 1, "maxLength": 256}}, "required": ["path", "line", "column", "newName"], "additionalProperties": false}),
            category: Category::Read,
        },
        ToolDef {
            name: "ast_rewrite".into(),
            title: "Preview a structural rewrite".into(),
            description: doc("ast_rewrite").into(),
            input_schema: json!({"type": "object", "properties": {"pattern": {"type": "string", "minLength": 1, "maxLength": 2048}, "replacement": {"type": "string", "maxLength": 20000}, "language": {"type": "string", "minLength": 1, "maxLength": 32, "description": "Language name or alias from ast_grammars. Defaults to the file extension."}, "path": {"type": "string", "minLength": 1, "maxLength": 4096}, "glob": {"type": "string", "minLength": 1, "maxLength": 256}, "root": {"type": "integer", "minimum": 0, "maximum": 63}, "maxResults": {"type": "integer", "minimum": 1, "maximum": 500}}, "required": ["pattern", "replacement"], "additionalProperties": false}),
            category: Category::Read,
        },
        ToolDef {
            name: "write_file".into(),
            title: "Write file".into(),
            description: doc("write_file").into(),
            input_schema: json!({"type": "object", "properties": {"path": {"type": "string", "minLength": 1, "maxLength": 4096, "description": "File path relative to a workspace root."}, "root": {"type": "integer", "minimum": 0, "maximum": 63, "description": "Index of the workspace root (multi-root workspaces). Defaults to 0."}, "content": {"type": "string", "maxLength": MAX_TEXT}, "overwrite": {"type": "boolean", "description": "Replace an existing file. Defaults to false."}, "expectedVersion": {"type": "integer", "minimum": 0, "description": "When overwriting an open document, refuse if its version differs."}}, "required": ["path", "content"], "additionalProperties": false}),
            category: Category::Write,
        },
        ToolDef {
            name: "delete_path".into(),
            title: "Delete path".into(),
            description: doc("delete_path").into(),
            input_schema: json!({"type": "object", "properties": {"path": {"type": "string", "minLength": 1, "maxLength": 4096, "description": "Path relative to a workspace root."}, "root": {"type": "integer", "minimum": 0, "maximum": 63, "description": "Index of the workspace root (multi-root workspaces). Defaults to 0."}, "recursive": {"type": "boolean", "description": "Required to delete a non-empty directory."}}, "required": ["path"], "additionalProperties": false}),
            category: Category::Write,
        },
        ToolDef {
            name: "rename_path".into(),
            title: "Rename path".into(),
            description: doc("rename_path").into(),
            input_schema: json!({"type": "object", "properties": {"from": {"type": "string", "minLength": 1, "maxLength": 4096, "description": "Existing path relative to a workspace root."}, "to": {"type": "string", "minLength": 1, "maxLength": 4096, "description": "New path relative to the same root."}, "root": {"type": "integer", "minimum": 0, "maximum": 63, "description": "Index of the workspace root (multi-root workspaces). Defaults to 0."}}, "required": ["from", "to"], "additionalProperties": false}),
            category: Category::Write,
        },
        ToolDef {
            name: "run_command".into(),
            title: "Run command".into(),
            description: doc("run_command").into(),
            input_schema: json!({"type": "object", "properties": {"command": {"type": "string", "minLength": 1, "maxLength": shown::COMMAND, "description": "At most 30 lines."}, "cwd": {"type": "string", "minLength": 1, "maxLength": shown::CWD, "description": "Working directory relative to a workspace root. Defaults to the root, or to where the session is."}, "root": {"type": "integer", "minimum": 0, "maximum": 63, "description": "Index of the workspace root (multi-root workspaces). Defaults to 0."}, "timeoutMs": {"type": "integer", "minimum": 1000, "maximum": 600000, "description": "Default 120000."}, "shell": {"enum": ["native", "embedded", "auto"], "description": "Engine that runs the command text. auto (default) runs the bundled bash engine with built-in utilities (ls, cat, grep, rg, sed, awk, find, jq, ...), so write bash even on Windows; only a host without that engine falls back to PowerShell 7, Windows PowerShell, then cmd.exe (Windows) or /bin/sh. embedded requires the bundled engine. native is the platform shell (cmd.exe on Windows) (not an OS sandbox; git, cargo, npm and other programs still run as normal executables);"}, "outputMode": {"enum": ["auto", "raw", "optimized"], "description": "auto (default) condenses long output of recognised commands when the complete masked output stays readable with artifact_read; raw never condenses; optimized condenses whenever a safe filter applies. Exit status and the terminal are never changed."}, "maxOutputTokens": {"type": "integer", "minimum": 256, "maximum": 100000, "description": "Approximate size budget (about four characters per token) for the returned output; error and failure lines are kept."}, "session": {"type": "string", "pattern": "^[A-Za-z0-9._:-]{1,64}$", "description": "With shell embedded: run in a persistent bash session of this name, which keeps variables, functions and the working directory between your calls. Sessions are yours alone, per workspace root and activation, end with the activation or after 15 idle minutes, and merge stdout and stderr. The cell is still approved like any command."}, "resetSession": {"type": "boolean", "description": "End the named session first and start a fresh one."}}, "required": ["command"], "additionalProperties": false}),
            category: Category::Execute,
        },
        ToolDef {
            name: "execute".into(),
            title: "Run code in a kernel".into(),
            description: doc("execute").into(),
            input_schema: json!({"type": "object", "properties": {"language": {"enum": ["py", "js", "ts"], "description": "py = Python; js and ts = Bun (js and ts cells of one sessionId share a kernel)."}, "code": {"type": "string", "minLength": 1, "maxLength": 65536}, "title": {"type": "string", "minLength": 1, "maxLength": 120, "description": "Short label for the operations list."}, "root": {"type": "integer", "minimum": 0, "maximum": 63, "description": "Index of the workspace root the kernel starts in (multi-root workspaces). Defaults to 0."}, "sessionId": {"type": "string", "pattern": "^[A-Za-z0-9._:-]{1,64}$", "description": "Name of your kernel session. Defaults to default. Never shared with other callers."}, "timeoutMs": {"type": "integer", "minimum": 1, "maximum": 600000, "description": "Default 120000."}, "reset": {"type": "boolean", "description": "Start this session with fresh globals before the cell runs."}, "persistent": {"type": "boolean", "description": "Default true. false runs the cell in a throw-away kernel (no sessionId, no reset)."}, "background": {"type": "boolean", "description": "Default false. true lets a cell that is still running after foregroundMs continue in the background; the call then returns a jobId instead of a result."}, "foregroundMs": {"type": "integer", "minimum": 0, "maximum": 30000, "description": "With background: how long the call waits for the cell before it returns a jobId. Default 5000."}}, "required": ["language", "code"], "additionalProperties": false}),
            category: Category::Execute,
        },
        ToolDef {
            name: "execute_sessions".into(),
            title: "List execute sessions".into(),
            description: doc("execute_sessions").into(),
            input_schema: json!({"type": "object", "properties": {}, "required": [], "additionalProperties": false}),
            category: Category::Read,
        },
        ToolDef {
            name: "execute_status".into(),
            title: "Execute runtime status".into(),
            description: doc("execute_status").into(),
            input_schema: json!({"type": "object", "properties": {"language": {"enum": ["py", "js", "ts"]}, "sessionId": {"type": "string", "pattern": "^[A-Za-z0-9._:-]{1,64}$"}, "root": {"type": "integer", "minimum": 0, "maximum": 63}, "jobId": {"type": "string", "pattern": "^evj-[0-9a-f]{16}$", "description": "A background execute job of yours."}, "waitMs": {"type": "integer", "minimum": 0, "maximum": 30000, "description": "With jobId: wait this long for the job to finish. Default 0."}}, "required": [], "additionalProperties": false}),
            category: Category::Read,
        },
        ToolDef {
            name: "execute_interrupt".into(),
            title: "Interrupt an execute cell".into(),
            description: doc("execute_interrupt").into(),
            input_schema: json!({"type": "object", "properties": {"language": {"enum": ["py", "js", "ts"]}, "sessionId": {"type": "string", "pattern": "^[A-Za-z0-9._:-]{1,64}$"}, "root": {"type": "integer", "minimum": 0, "maximum": 63}, "jobId": {"type": "string", "pattern": "^evj-[0-9a-f]{16}$", "description": "A background execute job of yours."}}, "required": [], "additionalProperties": false}),
            category: Category::Control,
        },
        ToolDef {
            name: "execute_reset".into(),
            title: "Reset an execute session".into(),
            description: doc("execute_reset").into(),
            input_schema: json!({"type": "object", "properties": {"language": {"enum": ["py", "js", "ts"]}, "sessionId": {"type": "string", "pattern": "^[A-Za-z0-9._:-]{1,64}$"}, "root": {"type": "integer", "minimum": 0, "maximum": 63}}, "required": ["language"], "additionalProperties": false}),
            category: Category::Control,
        },
        ToolDef {
            name: "debug_sessions".into(),
            title: "Debug sessions".into(),
            description: doc("debug_sessions").into(),
            input_schema: json!({"type": "object", "properties": {}, "required": [], "additionalProperties": false}),
            category: Category::Read,
        },
        ToolDef {
            name: "debug_launch".into(),
            title: "Launch debugging".into(),
            description: doc("debug_launch").into(),
            input_schema: json!({"type": "object", "properties": {"configuration": {"oneOf": [{"type": "string", "minLength": 1, "maxLength": 256}, {"type": "object", "properties": {"type": {"type": "string", "minLength": 1, "maxLength": 64}, "request": {"enum": ["launch", "attach"]}, "name": {"type": "string", "minLength": 1, "maxLength": 256}}, "required": ["type", "request", "name"]}]}, "noDebug": {"type": "boolean"}, "root": {"type": "integer", "minimum": 0, "maximum": 63, "description": "Index of the workspace root (multi-root workspaces). Defaults to 0."}}, "required": ["configuration"], "additionalProperties": false}),
            category: Category::Execute,
        },
        ToolDef {
            name: "debug_adopt".into(),
            title: "Adopt a debug session".into(),
            description: doc("debug_adopt").into(),
            input_schema: json!({"type": "object", "properties": {"sessionId": {"type": "string", "minLength": 1, "maxLength": 256}}, "required": ["sessionId"], "additionalProperties": false}),
            category: Category::Control,
        },
        ToolDef {
            name: "debug_control".into(),
            title: "Control debugging".into(),
            description: doc("debug_control").into(),
            input_schema: json!({"type": "object", "properties": {"sessionId": {"type": "string", "minLength": 1, "maxLength": 256}, "action": {"enum": ["continue", "pause", "stepOver", "stepIn", "stepOut", "terminate"]}, "threadId": {"type": "integer", "minimum": 0}}, "required": ["sessionId", "action"], "additionalProperties": false}),
            category: Category::Control,
        },
        ToolDef {
            name: "debug_inspect".into(),
            title: "Inspect debug state".into(),
            description: doc("debug_inspect").into(),
            input_schema: json!({"type": "object", "properties": {"sessionId": {"type": "string", "minLength": 1, "maxLength": 256}, "what": {"enum": ["threads", "stack", "scopes", "variables"]}, "threadId": {"type": "integer", "minimum": 0}, "frameId": {"type": "integer", "minimum": 0}, "variablesReference": {"type": "integer", "minimum": 0}, "maxItems": {"type": "integer", "minimum": 1, "maximum": 200}}, "required": ["sessionId", "what"], "additionalProperties": false}),
            category: Category::Read,
        },
        ToolDef {
            name: "debug_evaluate".into(),
            title: "Evaluate in debuggee".into(),
            description: doc("debug_evaluate").into(),
            input_schema: json!({"type": "object", "properties": {"sessionId": {"type": "string", "minLength": 1, "maxLength": 256}, "expression": {"type": "string", "minLength": 1, "maxLength": shown::EXPRESSION}, "frameId": {"type": "integer", "minimum": 0}, "context": {"enum": ["repl", "watch", "hover"]}}, "required": ["sessionId", "expression"], "additionalProperties": false}),
            category: Category::Execute,
        },
        ToolDef {
            name: "debug_breakpoints".into(),
            title: "List breakpoints".into(),
            description: doc("debug_breakpoints").into(),
            input_schema: json!({"type": "object", "properties": {}, "required": [], "additionalProperties": false}),
            category: Category::Read,
        },
        ToolDef {
            name: "debug_breakpoint_add".into(),
            title: "Set breakpoint".into(),
            description: doc("debug_breakpoint_add").into(),
            input_schema: json!({"type": "object", "properties": {"path": {"type": "string", "minLength": 1, "maxLength": 4096}, "root": {"type": "integer", "minimum": 0, "maximum": 63, "description": "Index of the workspace root (multi-root workspaces). Defaults to 0."}, "line": {"type": "integer", "minimum": 1, "maximum": 10000000}, "condition": {"type": "string", "maxLength": 500}, "logMessage": {"type": "string", "maxLength": 500}}, "required": ["path", "line"], "additionalProperties": false}),
            category: Category::Control,
        },
        ToolDef {
            name: "debug_breakpoint_remove".into(),
            title: "Remove breakpoints".into(),
            description: doc("debug_breakpoint_remove").into(),
            input_schema: json!({"type": "object", "properties": {"ids": {"type": "array", "minItems": 1, "maxItems": 100, "items": {"type": "string", "maxLength": 256}}}, "required": ["ids"], "additionalProperties": false}),
            category: Category::Control,
        },
        ToolDef {
            name: "process_start".into(),
            title: "Start background command".into(),
            description: doc("process_start").into(),
            input_schema: json!({"type": "object", "properties": {"command": {"type": "string", "minLength": 1, "maxLength": shown::COMMAND, "description": "At most 30 lines."}, "cwd": {"type": "string", "minLength": 1, "maxLength": shown::CWD, "description": "Working directory relative to a workspace root. Defaults to the root."}, "root": {"type": "integer", "minimum": 0, "maximum": 63, "description": "Index of the workspace root (multi-root workspaces). Defaults to 0."}, "timeoutMs": {"type": "integer", "minimum": 1000, "maximum": 3600000, "description": "Default 120000."}, "shell": {"enum": ["native", "embedded", "auto"], "description": "Engine that runs the command text. auto (default) runs the bundled bash engine with built-in utilities (ls, cat, grep, rg, sed, awk, find, jq, ...), so write bash even on Windows; only a host without that engine falls back to PowerShell 7, Windows PowerShell, then cmd.exe (Windows) or /bin/sh. embedded requires the bundled engine. native is the platform shell (cmd.exe on Windows) (not an OS sandbox; git, cargo, npm and other programs still run as normal executables);"}}, "required": ["command"], "additionalProperties": false}),
            category: Category::Execute,
        },
        ToolDef {
            name: "process_status".into(),
            title: "Process status".into(),
            description: doc("process_status").into(),
            input_schema: json!({"type": "object", "properties": {"processId": {"type": "string", "minLength": 1, "maxLength": 128}}, "required": ["processId"], "additionalProperties": false}),
            category: Category::Read,
        },
        ToolDef {
            name: "process_output".into(),
            title: "Process output".into(),
            description: doc("process_output").into(),
            input_schema: json!({"type": "object", "properties": {"processId": {"type": "string", "minLength": 1, "maxLength": 128}, "offset": {"type": "integer", "minimum": 0}, "maxChars": {"type": "integer", "minimum": 1, "maximum": 100000}, "outputMode": {"enum": ["auto", "raw", "optimized"], "description": "Condenses the returned output text of a recognised, simple command; never the run itself. Default raw: pages stay raw and offset-based; auto or optimized condense only a finished process read from its first kept offset to its end."}, "maxOutputTokens": {"type": "integer", "minimum": 256, "maximum": 100000, "description": "Approximate size budget (about four characters per token) for the returned output; error and failure lines are kept."}}, "required": ["processId"], "additionalProperties": false}),
            category: Category::Read,
        },
        ToolDef {
            name: "process_list".into(),
            title: "List processes".into(),
            description: doc("process_list").into(),
            input_schema: json!({"type": "object", "properties": {}, "required": [], "additionalProperties": false}),
            category: Category::Read,
        },
        ToolDef {
            name: "process_cancel".into(),
            title: "Cancel process".into(),
            description: doc("process_cancel").into(),
            input_schema: json!({"type": "object", "properties": {"processId": {"type": "string", "minLength": 1, "maxLength": 128, "description": "A process of `process_start`."}, "callId": {"type": "string", "minLength": 1, "maxLength": 64, "description": "Instead of `processId`: a call of yours that returned status `running`."}}, "required": [], "additionalProperties": false}),
            category: Category::Control,
        },
        ToolDef {
            name: "test_discover".into(),
            title: "Discover tests".into(),
            description: doc("test_discover").into(),
            input_schema: json!({"type": "object", "properties": {"root": {"type": "integer", "minimum": 0, "maximum": 63, "description": "Index of the workspace root (multi-root workspaces). Defaults to 0."}}, "required": [], "additionalProperties": false}),
            category: Category::Read,
        },
        ToolDef {
            name: "test_run".into(),
            title: "Run tests".into(),
            description: doc("test_run").into(),
            input_schema: json!({"type": "object", "properties": {"command": {"type": "string", "minLength": 1, "maxLength": shown::COMMAND, "description": "At most 30 lines."}, "cwd": {"type": "string", "minLength": 1, "maxLength": shown::CWD, "description": "Working directory relative to a workspace root. Defaults to the root."}, "root": {"type": "integer", "minimum": 0, "maximum": 63, "description": "Index of the workspace root (multi-root workspaces). Defaults to 0."}, "timeoutMs": {"type": "integer", "minimum": 1000, "maximum": 3600000}, "shell": {"enum": ["native", "embedded", "auto"], "description": "Engine that runs the command text. auto (default) runs the bundled bash engine with built-in utilities (ls, cat, grep, rg, sed, awk, find, jq, ...), so write bash even on Windows; only a host without that engine falls back to PowerShell 7, Windows PowerShell, then cmd.exe (Windows) or /bin/sh. embedded requires the bundled engine. native is the platform shell (cmd.exe on Windows) (not an OS sandbox; git, cargo, npm and other programs still run as normal executables);"}, "report": {"type": "object", "properties": {"format": {"enum": ["junit", "tap"]}, "path": {"type": "string", "minLength": 1, "maxLength": 4096}}, "required": ["format", "path"], "additionalProperties": false}, "wait": {"type": "boolean"}, "outputMode": {"enum": ["auto", "raw", "optimized"], "description": "Condenses the returned output text of a recognised, simple command; never the run itself. Remembered for test_failures: it shapes the output tail returned when no report exists."}, "maxOutputTokens": {"type": "integer", "minimum": 256, "maximum": 100000, "description": "Approximate size budget (about four characters per token) for the returned output; error and failure lines are kept."}, "rerunOf": {"type": "string", "maxLength": 128}}, "required": ["command"], "additionalProperties": false}),
            category: Category::Execute,
        },
        ToolDef {
            name: "test_status".into(),
            title: "Test run status".into(),
            description: doc("test_status").into(),
            input_schema: json!({"type": "object", "properties": {"runId": {"type": "string", "minLength": 1, "maxLength": 128}}, "required": ["runId"], "additionalProperties": false}),
            category: Category::Read,
        },
        ToolDef {
            name: "test_failures".into(),
            title: "Test failures".into(),
            description: doc("test_failures").into(),
            input_schema: json!({"type": "object", "properties": {"runId": {"type": "string", "minLength": 1, "maxLength": 128}, "maxResults": {"type": "integer", "minimum": 1, "maximum": 500}, "outputMode": {"enum": ["auto", "raw", "optimized"], "description": "Condenses the returned output text of a recognised, simple command; never the run itself. Applies to the output tail returned when the run has no usable report; defaults to what test_run was given."}, "maxOutputTokens": {"type": "integer", "minimum": 256, "maximum": 100000, "description": "Approximate size budget (about four characters per token) for the returned output; error and failure lines are kept."}}, "required": ["runId"], "additionalProperties": false}),
            category: Category::Read,
        },
        ToolDef {
            name: "test_cancel".into(),
            title: "Cancel test run".into(),
            description: doc("test_cancel").into(),
            input_schema: json!({"type": "object", "properties": {"runId": {"type": "string", "minLength": 1, "maxLength": 128}}, "required": ["runId"], "additionalProperties": false}),
            category: Category::Control,
        },
        ToolDef {
            name: "skill_list".into(),
            title: "List skills".into(),
            description: doc("skill_list").into(),
            input_schema: json!({"type": "object", "properties": {}, "required": [], "additionalProperties": false}),
            category: Category::Read,
        },
        ToolDef {
            name: "skill_read".into(),
            title: "Read skill".into(),
            description: doc("skill_read").into(),
            input_schema: json!({"type": "object", "properties": {"name": {"type": "string", "minLength": 1, "maxLength": 65}, "resource": {"type": "string", "minLength": 1, "maxLength": 512, "description": "Path of a resource relative to the skill directory."}, "expectedRevision": {"type": "string", "pattern": "^sha256:[0-9a-f]{64}$", "description": "The revision from skill_list or an earlier read. The answer says outdated when the skill changed since."}, "root": {"type": "integer", "minimum": 0, "maximum": 63, "description": "Index of the workspace root whose project skill is meant. Needed when several roots have a skill of this name."}}, "required": ["name"], "additionalProperties": false}),
            category: Category::Read,
        },
        ToolDef {
            name: "project_context".into(),
            title: "Project context".into(),
            description: doc("project_context").into(),
            input_schema: json!({"type": "object", "properties": {"root": {"type": "integer", "minimum": 0, "maximum": 63, "description": "Index of the only workspace root to describe. Default: every root, each with a share of the budget."}, "include": {"type": "array", "maxItems": 7, "items": {"type": "string", "enum": ["instructions", "memory", "skills", "editor", "diagnostics", "git", "tree"]}}, "maxBytes": {"type": "integer", "minimum": 2048, "maximum": 200000, "description": "Overall budget. Default 32768."}, "mode": {"type": "string", "enum": ["full", "manifest", "delta"], "description": "full (default) returns the text of every source; manifest returns only each source's size and digest; delta returns only the sources whose digest differs from `known`."}, "known": {"type": "object", "description": "Digests you already hold, by source id (from an earlier answer), for mode delta.", "additionalProperties": {"type": "string", "pattern": "^[0-9a-f]{16}$"}}}, "required": [], "additionalProperties": false}),
            category: Category::Read,
        },
        ToolDef {
            name: "memory_search".into(),
            title: "Search memory".into(),
            description: doc("memory_search").into(),
            input_schema: json!({"type": "object", "properties": {"query": {"type": "string", "minLength": 1, "maxLength": 256}, "scope": {"type": "string", "enum": ["session", "workspace", "user"], "description": "Where the memory applies. Defaults to workspace."}, "session": {"type": "string", "minLength": 1, "maxLength": 128}, "limit": {"type": "integer", "minimum": 1, "maximum": 100}}, "required": ["query"], "additionalProperties": false}),
            category: Category::Read,
        },
        ToolDef {
            name: "memory_list".into(),
            title: "List memory".into(),
            description: doc("memory_list").into(),
            input_schema: json!({"type": "object", "properties": {"scope": {"type": "string", "enum": ["session", "workspace", "user"], "description": "Where the memory applies. Defaults to workspace."}, "session": {"type": "string", "minLength": 1, "maxLength": 128}, "limit": {"type": "integer", "minimum": 1, "maximum": 100}, "beforeSeq": {"type": "integer", "minimum": 1}}, "required": [], "additionalProperties": false}),
            category: Category::Read,
        },
        ToolDef {
            name: "learn".into(),
            title: "Learn".into(),
            description: doc("learn").into(),
            input_schema: json!({"type": "object", "properties": {"memory": {"type": "string", "minLength": 1, "maxLength": 6000, "description": "The durable, self-contained lesson to remember (what, when, why)."}, "context": {"type": "string", "minLength": 1, "maxLength": 1500, "description": "Optional context the lesson came from."}, "scope": {"type": "string", "enum": ["workspace", "user"], "description": "workspace (default): about this project; user: about the person. Both stay in this workspace's memory."}, "tags": {"type": "array", "maxItems": 15, "items": {"type": "string", "minLength": 1, "maxLength": 40}}}, "required": ["memory"], "additionalProperties": false}),
            category: Category::Write,
        },
        ToolDef {
            name: "memory_save".into(),
            title: "Save memory".into(),
            description: doc("memory_save").into(),
            input_schema: json!({"type": "object", "properties": {"text": {"type": "string", "minLength": 1, "maxLength": 8192}, "kind": {"type": "string", "enum": ["fact", "observation", "preference", "instruction"]}, "scope": {"type": "string", "enum": ["session", "workspace", "user"], "description": "Where the memory applies. Defaults to workspace."}, "session": {"type": "string", "minLength": 1, "maxLength": 128, "description": "Required for session scope."}, "tags": {"type": "array", "maxItems": 16, "items": {"type": "string", "minLength": 1, "maxLength": 40}}, "confidence": {"type": "number", "minimum": 0, "maximum": 1}}, "required": ["text"], "additionalProperties": false}),
            category: Category::Write,
        },
        ToolDef {
            name: "memory_update".into(),
            title: "Update memory".into(),
            description: doc("memory_update").into(),
            input_schema: json!({"type": "object", "properties": {"id": {"type": "string", "minLength": 1, "maxLength": 64}, "text": {"type": "string", "minLength": 1, "maxLength": 8192}, "tags": {"type": "array", "maxItems": 16, "items": {"type": "string", "minLength": 1, "maxLength": 40}}, "confidence": {"type": "number", "minimum": 0, "maximum": 1}, "expectedRevision": {"type": "integer", "minimum": 1, "description": "The revision from the memory you read. The call is refused when somebody changed the memory since, so concurrent agents cannot silently overwrite each other."}}, "required": ["id"], "additionalProperties": false}),
            category: Category::Write,
        },
        ToolDef {
            name: "memory_delete".into(),
            title: "Delete memory".into(),
            description: doc("memory_delete").into(),
            input_schema: json!({"type": "object", "properties": {"id": {"type": "string", "minLength": 1, "maxLength": 64}, "expectedRevision": {"type": "integer", "minimum": 1, "description": "The revision from the memory you read. The call is refused when somebody changed the memory since, so concurrent agents cannot silently overwrite each other."}}, "required": ["id"], "additionalProperties": false}),
            category: Category::Write,
        },
        ToolDef {
            name: "subagent_start".into(),
            title: "Start a subagent".into(),
            description: doc("subagent_start").into(),
            input_schema: json!({"type": "object", "properties": {"task": {"type": "string", "minLength": 1, "maxLength": shown::TASK, "description": "The task, complete in itself: the subagent sees nothing of your conversation. Name the files, the goal and what the result must contain. It is sent to the owner's model provider and shown to the owner in full, so it must fit 4000 characters. No secrets."}, "title": {"type": "string", "minLength": 1, "maxLength": 80, "description": "A short name shown to the owner in lists."}, "workload": {"type": "string", "enum": ["light", "coding", "reasoning", "multimodal"], "description": "Kind of work, for the owner's model routing. Default coding. No subagent sees images."}, "model": {"type": "string", "minLength": 1, "maxLength": 192, "description": "A model from `subagent_capacity`, as `endpoint/model`. Omit it to use the owner's routing."}, "effort": {"type": "string", "minLength": 1, "maxLength": 32, "description": "Reasoning effort, as the provider names it."}, "scopes": {"type": "array", "minItems": 1, "maxItems": 4, "items": {"type": "string", "enum": ["read", "write", "execute", "network"]}, "description": "The tool categories the subagent may use: at most your own and what the owner allows; control is never delegated. Default: read only."}, "policy": {"type": "object", "additionalProperties": false, "description": "Restrictions beyond the scopes, enforced by CodeMCP on every call it makes: tools.allow lists the only tools it may call, tools.deny lists tools it never may; paths.read and paths.write are gitignore-style globs relative to the workspace root (for example src/**/*.ts) that the files it reads and writes must match, paths.deny always wins. With paths set, tools that run commands or reach files by other means are refused. Shown in full in the approval.", "properties": {"tools": {"type": "object", "additionalProperties": false, "properties": {"allow": {"type": "array", "maxItems": 64, "items": {"type": "string", "minLength": 1, "maxLength": 64}}, "deny": {"type": "array", "maxItems": 64, "items": {"type": "string", "minLength": 1, "maxLength": 64}}}}, "paths": {"type": "object", "additionalProperties": false, "properties": {"read": {"type": "array", "maxItems": 64, "items": {"type": "string", "minLength": 1, "maxLength": 256}}, "write": {"type": "array", "maxItems": 64, "items": {"type": "string", "minLength": 1, "maxLength": 256}}, "deny": {"type": "array", "maxItems": 64, "items": {"type": "string", "minLength": 1, "maxLength": 256}}, "roots": {"type": "object", "maxProperties": 64, "additionalProperties": {"type": "object", "additionalProperties": false, "properties": {"read": {"type": "array", "maxItems": 64, "items": {"type": "string", "minLength": 1, "maxLength": 256}}, "write": {"type": "array", "maxItems": 64, "items": {"type": "string", "minLength": 1, "maxLength": 256}}, "deny": {"type": "array", "maxItems": 64, "items": {"type": "string", "minLength": 1, "maxLength": 256}}}}}}}}}, "capabilities": {"type": "array", "maxItems": 16, "items": {"type": "string", "minLength": 1, "maxLength": 40}, "description": "MCP server ids of this workspace whose tools the subagent may also use, within its scopes. Default: none."}, "agent": {"type": "string", "minLength": 1, "maxLength": 48, "description": "Name of an agent definition of the workspace: its instructions go before the task, its scopes cap yours and its profile narrows the subagent. Grants nothing."}, "budget": {"type": "object", "additionalProperties": false, "description": "Ceilings of this run. The owner's defaults apply to what you leave out.", "properties": {"maxTurns": {"type": "integer", "minimum": 1, "maximum": 200}, "maxToolCalls": {"type": "integer", "minimum": 1, "maximum": 1000}, "maxTokens": {"type": "integer", "minimum": 1000, "maximum": 20000000}, "maxWallSeconds": {"type": "integer", "minimum": 10, "maximum": 14400}}}, "idempotencyKey": {"type": "string", "minLength": 1, "maxLength": 128, "description": "Retrying with the same key and task returns the same run instead of starting another."}}, "required": ["task"], "additionalProperties": false}),
            category: Category::Control,
        },
        ToolDef {
            name: "subagent_get".into(),
            title: "Get a subagent run".into(),
            description: doc("subagent_get").into(),
            input_schema: json!({"type": "object", "properties": {"runId": {"type": "string", "minLength": 1, "maxLength": 64}}, "required": ["runId"], "additionalProperties": false}),
            category: Category::Read,
        },
        ToolDef {
            name: "subagent_list".into(),
            title: "List subagent runs".into(),
            description: doc("subagent_list").into(),
            input_schema: json!({"type": "object", "properties": {"state": {"type": "string", "enum": ["queued", "running", "completed", "failed", "cancelled", "interrupted", "unknown"]}, "limit": {"type": "integer", "minimum": 1, "maximum": 50}, "cursor": {"type": "string", "minLength": 1, "maxLength": 64}}, "required": [], "additionalProperties": false}),
            category: Category::Read,
        },
        ToolDef {
            name: "subagent_wait".into(),
            title: "Wait for subagent runs".into(),
            description: doc("subagent_wait").into(),
            input_schema: json!({"type": "object", "properties": {"runIds": {"type": "array", "minItems": 1, "maxItems": 8, "items": {"type": "string", "minLength": 1, "maxLength": 64}, "description": "The runs to wait for. The call returns when any of them has ended, so leave out runs you already know the end of."}, "timeoutMs": {"type": "integer", "minimum": 1000, "maximum": 60000, "description": "How long to wait. Default 30000."}}, "required": ["runIds"], "additionalProperties": false}),
            category: Category::Read,
        },
        ToolDef {
            name: "subagent_cancel".into(),
            title: "Cancel a subagent run".into(),
            description: doc("subagent_cancel").into(),
            input_schema: json!({"type": "object", "properties": {"runId": {"type": "string", "minLength": 1, "maxLength": 64}}, "required": ["runId"], "additionalProperties": false}),
            category: Category::Control,
        },
        ToolDef {
            name: "subagent_capacity".into(),
            title: "Show what subagents can do now".into(),
            description: doc("subagent_capacity").into(),
            input_schema: json!({"type": "object", "properties": {}, "required": [], "additionalProperties": false}),
            category: Category::Read,
        },
        ToolDef {
            name: crate::wait::WAIT_TOOL.into(),
            title: "Wait for an approval or the workspace".into(),
            description: doc(crate::wait::WAIT_TOOL).into(),
            input_schema: crate::wait::schema(),
            category: Category::Read,
        },
        ToolDef {
            name: "resource_read".into(),
            title: "Read resource".into(),
            description: doc("resource_read").into(),
            input_schema: json!({"type": "object", "properties": {"uri": {"type": "string", "minLength": 10, "maxLength": 256, "pattern": "^codemcp://([a-z]+(/.*)?)?$"}, "offset": {"type": "integer", "minimum": 0, "description": "Byte offset to continue from (nextOffset of the previous page)."}, "maxBytes": {"type": "integer", "minimum": 1000, "maximum": 262144, "description": "Default 32768."}, "expectedChecksum": {"type": "string", "pattern": "^sha256:[0-9a-f]{64}$", "description": "Checksum of an earlier read; when the content changed since, the read fails with Conflict and returns no page."}}, "required": ["uri"], "additionalProperties": false}),
            category: Category::Read,
        },
        ToolDef {
            name: "resource_list".into(),
            title: "List resource kinds".into(),
            description: doc("resource_list").into(),
            input_schema: json!({"type": "object", "properties": {}, "required": [], "additionalProperties": false}),
            category: Category::Read,
        },
        ToolDef {
            name: "review_diff".into(),
            title: "Review working tree changes".into(),
            description: doc("review_diff").into(),
            input_schema: json!({"type": "object", "properties": {"against": {"enum": ["head", "index", "staged"]}, "paths": {"type": "array", "maxItems": 100, "items": {"type": "string", "minLength": 1, "maxLength": 4096}}, "root": {"type": "integer", "minimum": 0, "maximum": 63, "description": "Index of the workspace root (multi-root workspaces). Defaults to 0."}}, "required": [], "additionalProperties": false}),
            category: Category::Read,
        },
        ToolDef {
            name: "review_commit".into(),
            title: "Review a commit".into(),
            description: doc("review_commit").into(),
            input_schema: json!({"type": "object", "properties": {"rev": {"type": "string", "minLength": 1, "maxLength": 100}, "root": {"type": "integer", "minimum": 0, "maximum": 63, "description": "Index of the workspace root (multi-root workspaces). Defaults to 0."}}, "required": [], "additionalProperties": false}),
            category: Category::Read,
        },
        ToolDef {
            name: "review_branch".into(),
            title: "Review a branch".into(),
            description: doc("review_branch").into(),
            input_schema: json!({"type": "object", "properties": {"base": {"type": "string", "minLength": 1, "maxLength": 100}, "root": {"type": "integer", "minimum": 0, "maximum": 63, "description": "Index of the workspace root (multi-root workspaces). Defaults to 0."}}, "required": ["base"], "additionalProperties": false}),
            category: Category::Read,
        },
        ToolDef {
            name: "review_import".into(),
            title: "Import review findings".into(),
            description: doc("review_import").into(),
            input_schema: json!({"type": "object", "properties": {"reviewId": {"type": "string", "minLength": 1, "maxLength": 100}, "sarif": {"type": "string", "minLength": 2, "maxLength": MAX_TEXT}}, "required": ["reviewId", "sarif"], "additionalProperties": false}),
            category: Category::Read,
        },
        ToolDef {
            name: "review_status".into(),
            title: "Review status".into(),
            description: doc("review_status").into(),
            input_schema: json!({"type": "object", "properties": {"reviewId": {"type": "string", "minLength": 1, "maxLength": 100}}, "required": ["reviewId"], "additionalProperties": false}),
            category: Category::Read,
        },
        ToolDef {
            name: "experiment_prepare".into(),
            title: "Prepare experiment".into(),
            description: doc("experiment_prepare").into(),
            input_schema: json!({"type": "object", "properties": {"name": {"type": "string", "minLength": 1, "maxLength": 60}, "command": {"type": "string", "minLength": 1, "maxLength": shown::COMMAND, "description": "At most 30 lines."}, "metric": {"type": "object", "properties": {"name": {"type": "string", "minLength": 1, "maxLength": 40}, "direction": {"enum": ["min", "max"], "description": "Which direction is better."}}, "required": ["name", "direction"], "additionalProperties": false}, "runs": {"type": "integer", "minimum": 3, "maximum": 20, "description": "Measured runs per label. Default 5."}, "warmup": {"type": "integer", "minimum": 0, "maximum": 3, "description": "Discarded runs before the measured ones. Default 0."}, "timeoutMs": {"type": "integer", "minimum": 1000, "maximum": 600000, "description": "Per run. Default 120000."}, "permittedPaths": {"type": "array", "maxItems": 20, "items": {"type": "string", "minLength": 1, "maxLength": 512}, "description": "Paths a candidate patch may change; empty allows any non-credential path."}, "root": {"type": "integer", "minimum": 0, "maximum": 63, "description": "Index of the workspace root (multi-root workspaces). Defaults to 0."}}, "required": ["name", "command", "metric"], "additionalProperties": false}),
            category: Category::Execute,
        },
        ToolDef {
            name: "experiment_run".into(),
            title: "Run experiment label".into(),
            description: doc("experiment_run").into(),
            input_schema: json!({"type": "object", "properties": {"experimentId": {"type": "string", "minLength": 1, "maxLength": 100}, "label": {"type": "string", "minLength": 1, "maxLength": 30, "pattern": "^[a-z0-9][a-z0-9-]*$"}, "patch": {"type": "string", "minLength": 1, "maxLength": shown::PATCH}}, "required": ["experimentId", "label"], "additionalProperties": false}),
            category: Category::Execute,
        },
        ToolDef {
            name: "experiment_results".into(),
            title: "Experiment results".into(),
            description: doc("experiment_results").into(),
            input_schema: json!({"type": "object", "properties": {"experimentId": {"type": "string", "minLength": 1, "maxLength": 100}}, "required": ["experimentId"], "additionalProperties": false}),
            category: Category::Read,
        },
        ToolDef {
            name: "experiment_compare".into(),
            title: "Compare experiment labels".into(),
            description: doc("experiment_compare").into(),
            input_schema: json!({"type": "object", "properties": {"experimentId": {"type": "string", "minLength": 1, "maxLength": 100}, "baseline": {"type": "string", "minLength": 1, "maxLength": 30}, "candidate": {"type": "string", "minLength": 1, "maxLength": 30}}, "required": ["experimentId", "baseline", "candidate"], "additionalProperties": false}),
            category: Category::Read,
        },
        ToolDef {
            name: "experiment_cancel".into(),
            title: "Cancel experiment".into(),
            description: doc("experiment_cancel").into(),
            input_schema: json!({"type": "object", "properties": {"experimentId": {"type": "string", "minLength": 1, "maxLength": 100}, "discard": {"type": "boolean"}}, "required": ["experimentId"], "additionalProperties": false}),
            category: Category::Control,
        },
    ];
    all.extend(crate::browser_tools::defs());
    all.extend(crate::plan_tools::defs());
    all
}

/// Fixed resources: the fixed families of [`crate::resources::FAMILIES`] and one `text/markdown` help guide per file
/// under `prompts/guides/`. Native `resources/read` serves these URIs and the registered templates; nothing else
/// matches, and nothing enumerates objects that belong to a caller.
pub fn resources() -> Vec<ResourceDef> {
    let mut all: Vec<ResourceDef> = crate::resources::fixed().collect();
    all.extend(codemcp_prompts::guides().iter().map(|g| ResourceDef {
        uri: g.uri,
        name: g.title,
        description: g.summary,
        mime_type: "text/markdown",
    }));
    all
}

/// The user-selected workflow prompts (`prompts/get`): text templates from `prompts/workflows/`.
pub fn prompts() -> Vec<PromptDef> {
    codemcp_prompts::workflows()
        .iter()
        .map(|w| PromptDef {
            name: w.name,
            title: w.title,
            description: w.description,
            arguments: w
                .arguments
                .iter()
                .map(|a| PromptArgDef {
                    name: a.name,
                    description: a.description,
                    required: a.required,
                })
                .collect(),
        })
        .collect()
}
