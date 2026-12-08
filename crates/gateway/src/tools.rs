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
