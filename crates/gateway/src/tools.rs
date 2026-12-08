//! The canonical tool catalogue. Names, schemas and categories are defined here once; the workspace host only
//! implements the tools listed here and every call is validated against these schemas before it is dispatched.

use codemcp_mcp::{ResourceDef, ToolDef};
use codemcp_protocol::Category;
use serde_json::json;

/// Resource URI exposing the active workspace description.
pub const WORKSPACE_RESOURCE: &str = "codemcp://workspace/info";

/// Tools that are really implemented. A tool that is not here does not exist; there are no success-reporting stubs.
pub fn tools() -> Vec<ToolDef> {
    vec![
        ToolDef {
            name: "workspace_info",
            title: "Workspace info",
            description: "Describe the active workspace: its exact roots (URI, scheme, authority), remote environment, trust state, native module state, activation generation and component versions. Fails with NotActive when no workspace is active.",
            input_schema: json!({"type": "object", "properties": {}, "additionalProperties": false}),
            category: Category::Read,
        },
        ToolDef {
            name: "read_file",
            title: "Read file",
            description: "Read a UTF-8 text file from the active workspace. `path` is relative to a workspace root (absolute paths, `..`, backslashes and symlinks leaving the root are rejected). Unsaved editor changes are returned when the file is open and dirty. Binary files are refused. Output is limited to maxBytes (default 262144, at most 1048576).",
            input_schema: json!({
                "type": "object",
                "properties": {
                    "path": {"type": "string", "minLength": 1, "maxLength": 4096, "description": "File path relative to a workspace root."},
                    "root": {"type": "integer", "minimum": 0, "maximum": 63, "description": "Index of the workspace root (multi-root workspaces). Defaults to 0."},
                    "offset": {"type": "integer", "minimum": 0, "description": "Byte offset to start reading at."},
                    "maxBytes": {"type": "integer", "minimum": 1, "maximum": 1_048_576, "description": "Maximum bytes to return."}
                },
                "required": ["path"],
                "additionalProperties": false
            }),
            category: Category::Read,
        },
        ToolDef {
            name: "list_files",
            title: "List files",
            description: "List files in the active workspace matching a glob (default every file), excluding what the editor excludes (node_modules, .git). Paths are relative to the root.",
            input_schema: json!({"type": "object", "properties": {"pattern": {"type": "string", "minLength": 1, "maxLength": 256, "description": "Glob such as src/**/*.ts. Defaults to **/*."}, "root": {"type": "integer", "minimum": 0, "maximum": 63, "description": "Index of the workspace root (multi-root workspaces). Defaults to 0."}, "maxResults": {"type": "integer", "minimum": 1, "maximum": 1000, "description": "Default 200."}}, "required": [], "additionalProperties": false}),
            category: Category::Read,
        },
        ToolDef {
            name: "search_text",
            title: "Search text",
            description: "Search file contents in the active workspace (literal text or a regular expression). Unsaved editor buffers are searched instead of stale disk content. Binary and very large files are skipped.",
            input_schema: json!({"type": "object", "properties": {"query": {"type": "string", "minLength": 1, "maxLength": 512}, "regex": {"type": "boolean"}, "caseSensitive": {"type": "boolean"}, "glob": {"type": "string", "minLength": 1, "maxLength": 256, "description": "Restrict to files matching this glob."}, "root": {"type": "integer", "minimum": 0, "maximum": 63, "description": "Index of the workspace root (multi-root workspaces). Defaults to 0."}, "maxResults": {"type": "integer", "minimum": 1, "maximum": 500, "description": "Default 100."}}, "required": ["query"], "additionalProperties": false}),
            category: Category::Read,
        },
        ToolDef {
            name: "get_diagnostics",
            title: "Get diagnostics",
            description: "Return the editor's diagnostics (errors, warnings) for one file or every file in the active workspace, from the language servers.",
            input_schema: json!({"type": "object", "properties": {"path": {"type": "string", "minLength": 1, "maxLength": 4096, "description": "File path relative to a workspace root. Omit for all files."}, "root": {"type": "integer", "minimum": 0, "maximum": 63, "description": "Index of the workspace root (multi-root workspaces). Defaults to 0."}, "severity": {"type": "string", "enum": ["error", "warning", "information", "hint"], "description": "Minimum severity to include. Defaults to warning."}, "maxResults": {"type": "integer", "minimum": 1, "maximum": 1000}}, "required": [], "additionalProperties": false}),
            category: Category::Read,
        },
        ToolDef {
            name: "find_symbols",
            title: "Find symbols",
            description: "Search symbols (functions, classes, ...) by name across the workspace using the editor's language providers.",
            input_schema: json!({"type": "object", "properties": {"query": {"type": "string", "minLength": 0, "maxLength": 256}, "maxResults": {"type": "integer", "minimum": 1, "maximum": 200}}, "required": ["query"], "additionalProperties": false}),
            category: Category::Read,
        },
        ToolDef {
            name: "go_to_definition",
            title: "Go to definition",
            description: "Find the definition(s) of the symbol at a position using the editor's language providers.",
            input_schema: json!({"type": "object", "properties": {"path": {"type": "string", "minLength": 1, "maxLength": 4096, "description": "File path relative to a workspace root."}, "root": {"type": "integer", "minimum": 0, "maximum": 63, "description": "Index of the workspace root (multi-root workspaces). Defaults to 0."}, "line": {"type": "integer", "minimum": 1, "maximum": 10000000, "description": "1-based line."}, "column": {"type": "integer", "minimum": 1, "maximum": 100000, "description": "1-based column."}}, "required": ["path", "line", "column"], "additionalProperties": false}),
            category: Category::Read,
        },
        ToolDef {
            name: "find_references",
            title: "Find references",
            description: "Find references to the symbol at a position using the editor's language providers.",
            input_schema: json!({"type": "object", "properties": {"path": {"type": "string", "minLength": 1, "maxLength": 4096, "description": "File path relative to a workspace root."}, "root": {"type": "integer", "minimum": 0, "maximum": 63, "description": "Index of the workspace root (multi-root workspaces). Defaults to 0."}, "line": {"type": "integer", "minimum": 1, "maximum": 10000000, "description": "1-based line."}, "column": {"type": "integer", "minimum": 1, "maximum": 100000, "description": "1-based column."}, "includeDeclaration": {"type": "boolean"}, "maxResults": {"type": "integer", "minimum": 1, "maximum": 500}}, "required": ["path", "line", "column"], "additionalProperties": false}),
            category: Category::Read,
        },
        ToolDef {
            name: "git_status",
            title: "Git status",
            description: "Show the Git status of a workspace root (branch, staged, unstaged and untracked paths). Read-only.",
            input_schema: json!({"type": "object", "properties": {"root": {"type": "integer", "minimum": 0, "maximum": 63, "description": "Index of the workspace root (multi-root workspaces). Defaults to 0."}}, "required": [], "additionalProperties": false}),
            category: Category::Read,
        },
        ToolDef {
            name: "git_diff",
            title: "Git diff",
            description: "Show the Git diff of a workspace root (unstaged by default, or staged), optionally limited to paths. Read-only; output is truncated at maxBytes.",
            input_schema: json!({"type": "object", "properties": {"root": {"type": "integer", "minimum": 0, "maximum": 63, "description": "Index of the workspace root (multi-root workspaces). Defaults to 0."}, "staged": {"type": "boolean"}, "paths": {"type": "array", "items": {"type": "string", "minLength": 1, "maxLength": 4096, "description": "Pathspec relative to the root."}, "maxItems": 50}, "maxBytes": {"type": "integer", "minimum": 1024, "maximum": 1048576}}, "required": [], "additionalProperties": false}),
            category: Category::Read,
        },
        ToolDef {
            name: "git_log",
            title: "Git log",
            description: "Show recent commits (hash, author, date, subject) of a workspace root, optionally for one path. Read-only.",
            input_schema: json!({"type": "object", "properties": {"root": {"type": "integer", "minimum": 0, "maximum": 63, "description": "Index of the workspace root (multi-root workspaces). Defaults to 0."}, "path": {"type": "string", "minLength": 1, "maxLength": 4096, "description": "Limit to this path."}, "maxCount": {"type": "integer", "minimum": 1, "maximum": 100}}, "required": [], "additionalProperties": false}),
            category: Category::Read,
        },
        ToolDef {
            name: "edit_file",
            title: "Edit file",
            description: "Edit a text file through the editor (undo-able, visible, honours unsaved changes). Each edit replaces one exact occurrence of oldText with newText; oldText must match exactly once unless replaceAll is true. Pass expectedVersion (from a previous read_file/edit_file `version`) to refuse the edit when the document changed in the meantime. Requires user approval.",
            input_schema: json!({"type": "object", "properties": {"path": {"type": "string", "minLength": 1, "maxLength": 4096, "description": "File path relative to a workspace root."}, "root": {"type": "integer", "minimum": 0, "maximum": 63, "description": "Index of the workspace root (multi-root workspaces). Defaults to 0."}, "edits": {"type": "array", "minItems": 1, "maxItems": 50, "items": {"type": "object", "properties": {"oldText": {"type": "string", "minLength": 1, "maxLength": 200000}, "newText": {"type": "string", "maxLength": 200000}, "replaceAll": {"type": "boolean"}}, "required": ["oldText", "newText"], "additionalProperties": false}}, "expectedVersion": {"type": "integer", "minimum": 0, "description": "Document version the edit was based on."}, "save": {"type": "boolean", "description": "Save the document after editing. Defaults to false."}}, "required": ["path", "edits"], "additionalProperties": false}),
            category: Category::Write,
        },
        ToolDef {
            name: "write_file",
            title: "Write file",
            description: "Create a text file, or replace an existing one when overwrite is true, through the editor. Requires user approval.",
            input_schema: json!({"type": "object", "properties": {"path": {"type": "string", "minLength": 1, "maxLength": 4096, "description": "File path relative to a workspace root."}, "root": {"type": "integer", "minimum": 0, "maximum": 63, "description": "Index of the workspace root (multi-root workspaces). Defaults to 0."}, "content": {"type": "string", "maxLength": 1048576}, "overwrite": {"type": "boolean", "description": "Replace an existing file. Defaults to false."}, "expectedVersion": {"type": "integer", "minimum": 0, "description": "When overwriting an open document, refuse if its version differs."}}, "required": ["path", "content"], "additionalProperties": false}),
            category: Category::Write,
        },
        ToolDef {
            name: "delete_path",
            title: "Delete path",
            description: "Delete a file or directory (to the trash when the editor supports it). Requires user approval.",
            input_schema: json!({"type": "object", "properties": {"path": {"type": "string", "minLength": 1, "maxLength": 4096, "description": "Path relative to a workspace root."}, "root": {"type": "integer", "minimum": 0, "maximum": 63, "description": "Index of the workspace root (multi-root workspaces). Defaults to 0."}, "recursive": {"type": "boolean", "description": "Required to delete a non-empty directory."}}, "required": ["path"], "additionalProperties": false}),
            category: Category::Write,
        },
        ToolDef {
            name: "rename_path",
            title: "Rename path",
            description: "Rename or move a file or directory inside the same workspace root. Fails when the destination exists. Requires user approval.",
            input_schema: json!({"type": "object", "properties": {"from": {"type": "string", "minLength": 1, "maxLength": 4096, "description": "Existing path relative to a workspace root."}, "to": {"type": "string", "minLength": 1, "maxLength": 4096, "description": "New path relative to the same root."}, "root": {"type": "integer", "minimum": 0, "maximum": 63, "description": "Index of the workspace root (multi-root workspaces). Defaults to 0."}}, "required": ["from", "to"], "additionalProperties": false}),
            category: Category::Write,
        },
        ToolDef {
            name: "run_command",
            title: "Run command",
            description: "Run a shell command in the workspace (or a relative cwd inside it) in a visible CodeMCP terminal. Returns exit code, bounded output and whether it timed out. The command is exactly what the user approves; the environment is an allow-list with secrets masked in the output. Requires user approval and a trusted workspace.",
            input_schema: json!({"type": "object", "properties": {"command": {"type": "string", "minLength": 1, "maxLength": 8192}, "cwd": {"type": "string", "minLength": 1, "maxLength": 4096, "description": "Working directory relative to a workspace root. Defaults to the root."}, "root": {"type": "integer", "minimum": 0, "maximum": 63, "description": "Index of the workspace root (multi-root workspaces). Defaults to 0."}, "timeoutMs": {"type": "integer", "minimum": 1000, "maximum": 600000, "description": "Default 120000."}}, "required": ["command"], "additionalProperties": false}),
            category: Category::Execute,
        },
    ]
}

/// Readable resources.
pub fn resources() -> Vec<ResourceDef> {
    vec![ResourceDef {
        uri: WORKSPACE_RESOURCE,
        name: "Active workspace",
        description: "The active workspace as returned by the workspace_info tool.",
        mime_type: "application/json",
    }]
}
