//! MCP protocol surface: tools, resources, prompts, client catalogues, Code Mode and eval.

#[path = "../common/mod.rs"]
mod common;
#[path = "../managed_support/mod.rs"]
mod managed_support;

mod client_catalogs;
mod code_mode;
mod eval_bridge;
mod eval_tools;
mod mcp_http;
mod prompt_catalogue;
mod prompts_http;
mod resources_http;
mod resources_local;
