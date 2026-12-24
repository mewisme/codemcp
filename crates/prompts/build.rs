//! Embeds the prompt catalogue (`prompts/` at the repository root) into the crate as `&'static str` tables, so the
//! gateway needs no files, no network and no other runtime at run time. Everything that can be wrong with a file is a
//! build error: unknown files, bad names, bad front matter, templates that do not parse or read undeclared variables.
//! Output is deterministic: sorted, LF-normalised, free of machine paths.

#![allow(missing_docs, dead_code)]

use sha2::{Digest, Sha256};
use std::collections::BTreeSet;
use std::fmt::Write as _;
use std::fs;
use std::path::{Path, PathBuf};

#[path = "src/meta.rs"]
mod meta;
#[path = "src/render.rs"]
mod render;
#[path = "src/vars.rs"]
mod vars;

fn fail(m: &str) -> ! {
    println!("cargo:warning=prompt catalogue: {m}");
    panic!("prompt catalogue: {m}");
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().fold(String::new(), |mut s, b| {
        let _ = write!(s, "{b:02x}");
        s
    })
}

fn sha(text: &str) -> String {
    hex(&Sha256::digest(text.as_bytes()))
}

fn read_normalised(path: &Path) -> String {
    let raw =
        fs::read_to_string(path).unwrap_or_else(|e| fail(&format!("{}: {e}", path.display())));
    let text = raw.replace("\r\n", "\n");
    if text.contains('\r') || text.contains('\0') {
        fail(&format!("{} contains a bare CR or NUL", path.display()));
    }
    text
}

fn list(dir: &Path) -> Vec<PathBuf> {
    let mut v: Vec<PathBuf> = fs::read_dir(dir)
        .unwrap_or_else(|e| fail(&format!("{}: {e}", dir.display())))
        .map(|e| e.unwrap_or_else(|e| fail(&e.to_string())).path())
        .collect();
    v.sort();
    v
}

fn name_ok(s: &str, underscore: bool) -> bool {
    let mut c = s.chars();
    c.next()
        .is_some_and(|c| c.is_ascii_lowercase() || c.is_ascii_digit())
        && s.len() <= 64
        && c.all(|c| {
            c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-' || (underscore && c == '_')
        })
}

fn collect_guides(dir: &Path, prefix: &str, out: &mut Vec<(String, PathBuf)>) {
    for p in list(dir) {
        let name = p
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or_default()
            .to_owned();
        if p.is_dir() {
            if !name_ok(&name, false) {
                fail(&format!(
                    "guide directory {name:?} is not a plain lowercase name"
                ));
            }
            collect_guides(&p, &format!("{prefix}{name}/"), out);
        } else if let Some(stem) = name.strip_suffix(".md") {
            if !name_ok(stem, false) {
                fail(&format!(
                    "guide file {name:?} is not a plain lowercase name"
                ));
            }
            out.push((format!("{prefix}{stem}"), p));
        } else {
            fail(&format!("unexpected file {name:?} in guides"));
        }
    }
}

fn lit(s: &str) -> String {
    format!("{s:?}")
}

fn str_list(v: &[String]) -> String {
    let items: Vec<String> = v.iter().map(|s| lit(s)).collect();
    format!("&[{}]", items.join(", "))
}

/// The templated prompts of one directory (`workflows/`, `handoff/`): the same front matter and the same rules for both.
struct Templated {
    name: String,
    front: meta::Front,
    body: String,
    revision: String,
}

fn templated(root: &Path, dir: &str) -> Vec<Templated> {
    let mut out = Vec::new();
    for p in list(&root.join(dir)) {
        let file = p
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or_default()
            .to_owned();
        let Some(name) = file.strip_suffix(".md") else {
            fail(&format!("{dir}/{file} is not a .md file"));
        };
        if !name_ok(name, true) || name.contains('-') {
            fail(&format!(
                "{dir}/{file}: the file name is the prompt name (lowercase, digits, underscore)"
            ));
        }
        let text = read_normalised(&p);
        let (front, body) =
            meta::split(&text).unwrap_or_else(|e| fail(&format!("{dir}/{name}: {e}")));
        let f = meta::parse(front, &["title", "description", "tools", "arguments"])
            .unwrap_or_else(|e| fail(&format!("{dir}/{name}: {e}")));
        if f.title.is_none() || f.description.is_none() {
            fail(&format!("{dir}/{name}: title and description are required"));
        }
        if body.trim().is_empty() || body.len() > 8 * 1024 {
            fail(&format!("{dir}/{name}: the template is 1 byte to 8 KiB"));
        }
        let t =
            render::Template::parse(body).unwrap_or_else(|e| fail(&format!("{dir}/{name}: {e}")));
        let declared: BTreeSet<&str> = f.arguments.iter().map(|a| a.name.as_str()).collect();
        if declared.len() != f.arguments.len() {
            fail(&format!("{dir}/{name}: duplicate argument"));
        }
        for a in &f.arguments {
            if a.description.is_empty() {
                fail(&format!(
                    "{dir}/{name}: argument {} needs a description",
                    a.name
                ));
            }
        }
        for v in t.free_variables() {
            if !declared.contains(v.as_str()) {
                fail(&format!("{dir}/{name}: reads undeclared variable {v}"));
            }
        }
        let body = body.to_owned();
        out.push(Templated {
            name: name.to_owned(),
            front: f,
            body,
            revision: sha(&text),
        });
    }
    out
}

/// The files of `instructions/`, without extension.
const INSTRUCTIONS: &[&str] = &["code", "code_note", "common", "direct", "fanout"];

fn main() {
    let root =
        Path::new(&std::env::var("CARGO_MANIFEST_DIR").unwrap_or_else(|e| fail(&e.to_string())))
            .join("../../prompts");
    println!("cargo:rerun-if-changed=../../prompts");
    println!("cargo:rerun-if-changed=src/meta.rs");
    println!("cargo:rerun-if-changed=src/render.rs");
    println!("cargo:rerun-if-changed=src/vars.rs");
    for entry in list(&root) {
        let n = entry
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or_default()
            .to_owned();
        if !matches!(
            n.as_str(),
            "tools"
                | "guides"
                | "workflows"
                | "handoff"
                | "instructions"
                | "README.md"
                | "manifest.json"
        ) {
            fail(&format!("unexpected entry {n:?} at the top of prompts/"));
        }
    }
    let mut digest_lines: Vec<(String, String, String)> = Vec::new();
    let mut code = String::new();

    // Tool descriptions: plain Markdown, no front matter, trimmed.
    code.push_str("pub(crate) static TOOLS: &[(&str, &str, &str)] = &[\n");
    for p in list(&root.join("tools")) {
        let file = p
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or_default()
            .to_owned();
        let Some(name) = file.strip_suffix(".md") else {
            fail(&format!("tools/{file} is not a .md file"));
        };
        if !name_ok(name, true) || name.contains('-') {
            fail(&format!(
                "tools/{file}: the file name must be the exact tool name"
            ));
        }
        let text = read_normalised(&p);
        if text.starts_with("---") {
            fail(&format!(
                "tools/{file}: tool descriptions have no front matter"
            ));
        }
        let body = text.trim();
        if body.is_empty() || body.len() > 4000 {
            fail(&format!("tools/{file}: a description is 1 to 4000 bytes"));
        }
        let rev = sha(&text);
        let _ = writeln!(code, "    ({}, {}, {}),", lit(name), lit(body), lit(&rev));
        digest_lines.push(("tool".into(), name.to_owned(), rev));
    }
    code.push_str("];\n\n");

    // Server instructions: a fixed set of plain Markdown pieces, trimmed.
    let dir = root.join("instructions");
    let found: Vec<String> = list(&dir)
        .iter()
        .map(|p| {
            p.file_name()
                .and_then(|n| n.to_str())
                .unwrap_or_default()
                .to_owned()
        })
        .collect();
    let mut expected: Vec<String> = INSTRUCTIONS.iter().map(|n| format!("{n}.md")).collect();
    expected.sort();
    if found != expected {
        fail(&format!("instructions/ must hold exactly {expected:?}"));
    }
    for name in INSTRUCTIONS {
        let text = read_normalised(&dir.join(format!("{name}.md")));
        let body = text.trim();
        if text.starts_with("---") || body.is_empty() || body.len() > 4000 {
            fail(&format!(
                "instructions/{name}.md: 1 to 4000 bytes without front matter"
            ));
        }
        let _ = writeln!(
            code,
            "pub(crate) static INSTRUCTIONS_{}: &str = {};",
            name.to_ascii_uppercase(),
            lit(body)
        );
        digest_lines.push(("instructions".into(), (*name).to_owned(), sha(&text)));
    }
    code.push('\n');

    // Guides.
    let mut guides = Vec::new();
    collect_guides(&root.join("guides"), "", &mut guides);
    guides.sort();
    let guide_ids: BTreeSet<String> = guides.iter().map(|(i, _)| i.clone()).collect();
    code.push_str("pub(crate) static GUIDES: &[crate::Guide] = &[\n");
    for (id, p) in &guides {
        let text = read_normalised(p);
        let (front, body) =
            meta::split(&text).unwrap_or_else(|e| fail(&format!("guides/{id}: {e}")));
        let f = meta::parse(front, &["title", "summary", "tools", "guides", "template"])
            .unwrap_or_else(|e| fail(&format!("guides/{id}: {e}")));
        let (Some(title), Some(summary)) = (&f.title, &f.summary) else {
            fail(&format!("guides/{id}: title and summary are required"));
        };
        if body.trim().is_empty() || body.len() > 24 * 1024 {
            fail(&format!("guides/{id}: the body is 1 byte to 24 KiB"));
        }
        for g in &f.guides {
            if !guide_ids.contains(g) {
                fail(&format!("guides/{id}: links to unknown guide {g}"));
            }
        }
        if f.template {
            let t = render::Template::parse(body)
                .unwrap_or_else(|e| fail(&format!("guides/{id}: {e}")));
            let allowed: BTreeSet<String> = vars::GUIDE_VARIABLES
                .iter()
                .map(|s| (*s).to_owned())
                .collect();
            for v in t.free_variables() {
                if !allowed.contains(&v) {
                    fail(&format!("guides/{id}: reads undeclared variable {v}"));
                }
            }
        }
        let rev = sha(&text);
        let _ = writeln!(
            code,
            "    crate::Guide {{ id: {}, uri: {}, title: {}, summary: {}, tools: {}, guides: {}, template: {}, body: {}, revision: {} }},",
            lit(id),
            lit(&format!("codemcp://help/{id}")),
            lit(title),
            lit(summary),
            str_list(&f.tools),
            str_list(&f.guides),
            f.template,
            lit(body),
            lit(&rev)
        );
        digest_lines.push(("guide".into(), id.clone(), rev));
    }
    code.push_str("];\n\n");

    // Workflows.
    code.push_str("pub(crate) static WORKFLOWS: &[crate::Workflow] = &[\n");
    for w in templated(&root, "workflows") {
        let (f, name, rev) = (&w.front, &w.name, &w.revision);
        let args: Vec<String> = f
            .arguments
            .iter()
            .map(|a| {
                format!(
                    "crate::WorkflowArg {{ name: {}, description: {}, required: {} }}",
                    lit(&a.name),
                    lit(&a.description),
                    a.required
                )
            })
            .collect();
        let _ = writeln!(
            code,
            "    crate::Workflow {{ name: {}, title: {}, description: {}, arguments: &[{}], tools: {}, template: {}, revision: {} }},",
            lit(name),
            lit(f.title.as_deref().unwrap_or_default()),
            lit(f.description.as_deref().unwrap_or_default()),
            args.join(", "),
            str_list(&f.tools),
            lit(&w.body),
            lit(rev)
        );
        digest_lines.push(("workflow".into(), name.clone(), rev.clone()));
    }
    code.push_str("];\n\n");

    // Hand-off prompts are copied by the editor extension, so only their revisions are compiled in.
    code.push_str("pub(crate) static HANDOFFS: &[(&str, &str)] = &[\n");
    for h in templated(&root, "handoff") {
        let _ = writeln!(code, "    ({}, {}),", lit(&h.name), lit(&h.revision));
        digest_lines.push(("handoff".into(), h.name, h.revision));
    }
    code.push_str("];\n\n");

    digest_lines.sort();
    let mut all = String::new();
    for (k, i, r) in &digest_lines {
        let _ = writeln!(all, "{k}:{i}:{r}");
    }
    let _ = writeln!(
        code,
        "pub(crate) static MANIFEST_DIGEST: &str = {};",
        lit(&sha(&all))
    );

    let out = PathBuf::from(std::env::var("OUT_DIR").unwrap_or_else(|e| fail(&e.to_string())))
        .join("catalogue.rs");
    fs::write(out, code).unwrap_or_else(|e| fail(&e.to_string()));
}
