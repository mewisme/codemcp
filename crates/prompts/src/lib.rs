//! The model-facing prompt catalogue of CodeMCP, compiled into the binary.
//!
//! Three kinds of text live in the repository's `prompts/` directory and are embedded by `build.rs`:
//!
//! * `tools/<tool_name>.md`: the short description each MCP tool advertises in `tools/list`. Text only: the tool's
//!   name, schema and category stay in `crates/gateway/src/tools.rs`, and this crate cannot add or change a tool;
//! * `guides/<section>/<topic>.md`: progressive-disclosure help served as `codemcp://help/<section>/<topic>`;
//! * `workflows/<name>.md`: user-selected MCP prompt templates (`prompts/get`). Rendering them only produces text.
//!
//! Nothing here reads a file, the network or the environment at run time, and nothing here grants anything.

#![forbid(unsafe_code)]

use std::collections::BTreeMap;

#[cfg(test)]
#[allow(dead_code)]
mod meta;
mod render;
mod vars;

pub use render::{
    MAX_ITERATIONS, MAX_OUTPUT_BYTES, MAX_TEMPLATE_BYTES, RenderError, Template, Var, Vars,
    quote_data,
};
pub use vars::GUIDE_VARIABLES;

/// A help guide.
#[derive(Debug, Clone, Copy)]
pub struct Guide {
    /// Path below `guides/` without extension, e.g. `git/draft`; the URI is `codemcp://help/<id>`.
    pub id: &'static str,
    /// The URI the guide is read at: `codemcp://help/<id>`.
    pub uri: &'static str,
    /// Display title.
    pub title: &'static str,
    /// One line saying what the guide covers.
    pub summary: &'static str,
    /// Tools the guide is about (verified against the registry by tests).
    pub tools: &'static [&'static str],
    /// Related guide ids.
    pub guides: &'static [&'static str],
    /// Whether the body is a template rendered from host facts (see [`GUIDE_VARIABLES`]); otherwise it is verbatim.
    pub template: bool,
    /// The Markdown body (without front matter).
    pub body: &'static str,
    /// SHA-256 of the source file, lowercase hex.
    pub revision: &'static str,
}

/// An argument of a workflow prompt.
#[derive(Debug, Clone, Copy)]
pub struct WorkflowArg {
    /// Argument name.
    pub name: &'static str,
    /// What it is for.
    pub description: &'static str,
    /// Whether the client must supply it.
    pub required: bool,
}

/// A user-selected workflow prompt.
#[derive(Debug, Clone, Copy)]
pub struct Workflow {
    /// Prompt name.
    pub name: &'static str,
    /// Display title.
    pub title: &'static str,
    /// What the prompt asks the model to do.
    pub description: &'static str,
    /// Declared arguments.
    pub arguments: &'static [WorkflowArg],
    /// Tools the workflow mentions (verified against the registry by tests).
    pub tools: &'static [&'static str],
    /// The template source.
    pub template: &'static str,
    /// SHA-256 of the source file, lowercase hex.
    pub revision: &'static str,
}

include!(concat!(env!("OUT_DIR"), "/catalogue.rs"));

/// Scheme and host of every help URI.
pub const HELP_PREFIX: &str = "codemcp://help/";

/// The description of a tool, or `None` when no file exists for that name.
pub fn tool_description(name: &str) -> Option<&'static str> {
    TOOLS
        .binary_search_by(|(n, _, _)| (*n).cmp(name))
        .ok()
        .map(|i| TOOLS[i].1)
}

/// The server instructions of an MCP mode: `code_mode` exposes only `search` and `execute`, otherwise the native tools
/// are public. `fanout` adds the sentence about the advisory fan-out tool.
pub fn instructions(code_mode: bool, fanout: bool) -> String {
    let mode = if code_mode {
        INSTRUCTIONS_CODE
    } else {
        INSTRUCTIONS_DIRECT
    };
    let mut out = format!("{INSTRUCTIONS_COMMON}\n\n{mode}");
    if fanout {
        out.push_str("\n\n");
        out.push_str(INSTRUCTIONS_FANOUT);
    }
    out
}

/// The note put before workflow prompts and help guides in code mode: the tools they name are hidden and are run
/// through `execute`.
pub fn code_mode_note() -> &'static str {
    INSTRUCTIONS_CODE_NOTE
}

/// Every tool that has a description file, sorted.
pub fn tool_names() -> impl Iterator<Item = &'static str> {
    TOOLS.iter().map(|(n, _, _)| *n)
}

/// Every guide, sorted by id.
pub fn guides() -> &'static [Guide] {
    GUIDES
}

/// One guide.
pub fn guide(id: &str) -> Option<&'static Guide> {
    GUIDES.iter().find(|g| g.id == id)
}

/// Every workflow, sorted by name.
pub fn workflows() -> &'static [Workflow] {
    WORKFLOWS
}

/// One workflow.
pub fn workflow(name: &str) -> Option<&'static Workflow> {
    WORKFLOWS.iter().find(|w| w.name == name)
}

/// SHA-256 over the sorted `kind:id:revision` lines of everything embedded. Equal in the Node validator, the VS Code
/// bundle and this crate, or the build is out of sync.
pub fn manifest_digest() -> &'static str {
    MANIFEST_DIGEST
}

/// Source revision of every embedded entry as `(kind, id, revision)`, sorted.
pub fn revisions() -> Vec<(&'static str, &'static str, &'static str)> {
    let mut v: Vec<_> = TOOLS
        .iter()
        .map(|(n, _, r)| ("tool", *n, *r))
        .chain(GUIDES.iter().map(|g| ("guide", g.id, g.revision)))
        .chain(WORKFLOWS.iter().map(|w| ("workflow", w.name, w.revision)))
        .chain(HANDOFFS.iter().map(|(n, r)| ("handoff", *n, *r)))
        .collect();
    v.sort_unstable();
    v
}

/// The URI of a guide.
pub fn help_uri(id: &str) -> String {
    format!("{HELP_PREFIX}{id}")
}

/// The guide id of a help URI, or `None` for any other string. Does not check that the guide exists.
pub fn help_id(uri: &str) -> Option<&str> {
    uri.strip_prefix(HELP_PREFIX)
}

/// Renders a workflow for the given client arguments. The dispatcher has already checked names, types and sizes; the
/// values are bound as untrusted data (quoted and escaped), never as template text.
pub fn render_workflow(
    w: &Workflow,
    args: &BTreeMap<String, String>,
) -> Result<String, RenderError> {
    let mut vars = Vars::new();
    for a in w.arguments {
        let v = args.get(a.name).cloned().unwrap_or_default();
        vars.insert(a.name.to_owned(), Var::Data(v));
    }
    Template::parse(w.template)?.render(&vars)
}

/// Renders a templated guide with host facts; a verbatim guide is returned as is and ignores `vars`.
pub fn render_guide(g: &Guide, vars: &Vars) -> Result<String, RenderError> {
    if !g.template {
        return Ok(g.body.to_owned());
    }
    for k in vars.keys() {
        if !GUIDE_VARIABLES.contains(&k.as_str()) {
            return Err(RenderError::UnknownVariable(k.clone()));
        }
    }
    Template::parse(g.body)?.render(vars)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn front_matter_accepts_the_subset_and_rejects_everything_else() {
        let ok = "title: T\nsummary: \"A: b\"\ntools:\n  - x_y\nguides:\n  - a/b\ntemplate: true\n";
        let f = meta::parse(ok, &["title", "summary", "tools", "guides", "template"]).unwrap();
        assert_eq!(f.summary.as_deref(), Some("A: b"));
        assert_eq!((f.tools.len(), f.guides.len(), f.template), (1, 1, true));
        let allowed = ["title", "tools", "arguments"];
        for bad in [
            "title: a\ntitle: b\n",
            "nope: 1\n",
            "title: a: b\n",
            "title: [x]\n",
            "title: \"x\\n\"\n",
            "tools: x\n",
            "\ttitle: x\n",
            "  - stray\n",
            "arguments:\n  - description: x\n",
        ] {
            assert!(meta::parse(bad, &allowed).is_err(), "{bad:?}");
        }
        let a = meta::parse(
            "arguments:\n  - name: focus\n    description: Scope\n    required: true\n",
            &allowed,
        )
        .unwrap();
        assert_eq!(a.arguments[0].name, "focus");
        assert!(a.arguments[0].required);
        assert!(meta::split("no front matter").is_err());
        assert!(meta::split("---\nunclosed\n").is_err());
    }

    #[test]
    fn instructions_follow_the_mode_and_the_fanout_setting() {
        let code = instructions(true, false);
        let direct = instructions(false, false);
        for text in [&code, &direct] {
            assert!(text.contains("NotActive") && text.contains("project_context"));
            assert!(text.contains("codemcp://help/index") && !text.contains("agent_fanout"));
        }
        assert!(code.contains("only the tools search, execute and approval_wait are public"));
        assert!(code.contains("execute {\"action\":\"call\""));
        assert!(!direct.contains("Code mode"));
        for mode in [true, false] {
            assert!(
                instructions(mode, true).ends_with("agent_fanout gives advice and starts nothing.")
            );
        }
        assert!(code_mode_note().contains("execute {\"action\":\"call\""));
    }

    #[test]
    fn the_embedded_catalogue_is_sorted_unique_and_digested() {
        let names: Vec<_> = tool_names().collect();
        assert!(
            names.windows(2).all(|w| w[0] < w[1]),
            "tool table must be sorted for the binary search"
        );
        assert!(names.iter().all(|n| tool_description(n).is_some()));
        assert!(guides().windows(2).all(|w| w[0].id < w[1].id));
        assert!(workflows().windows(2).all(|w| w[0].name < w[1].name));
        assert_eq!(manifest_digest().len(), 64);
        assert!(guides().iter().all(|g| g.uri == help_uri(g.id)));
        assert!(tool_description("no_such_tool").is_none());
        assert!(tool_description("search").is_some() && tool_description("execute").is_some());
        assert_eq!(help_id("codemcp://help/git/draft"), Some("git/draft"));
        assert_eq!(help_id("codemcp://skills/x"), None);
    }
}
