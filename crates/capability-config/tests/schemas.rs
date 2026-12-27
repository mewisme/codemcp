//! The published JSON Schemas and the parser agree on the examples of the reference documentation.

use std::collections::BTreeSet;

use codemcp_capability_config::{Lockfile, Scope, Severity, SourceFile, resolve, sha256_digest};
use jsonschema::{Retrieve, Uri, Validator};
use serde_json::{Map, Value, json};

const DOCS: [&str; 2] = [
    include_str!("../../../docs/reference/capability-config.md"),
    include_str!("../../../docs/vi/reference/capability-config.md"),
];

/// Example name, its schema and the path a resolver reads it from.
const KINDS: [(&str, &str); 11] = [
    ("mcp", "mcp.json"),
    ("capabilities", "capabilities.json"),
    ("capabilities.lock", "capabilities.lock.json"),
    ("rule", ".agents/rules/example.md"),
    ("prompt", ".agents/prompts/example.md"),
    ("agent", ".agents/agents/example.json"),
    ("tool", ".agents/tools/example.json"),
    ("workflow", ".agents/workflows/example.json"),
    ("profile", ".agents/profiles/example.json"),
    ("bundle", ".agents/bundles/example.json"),
    ("plugin", ".agents/plugins/example.json"),
];

fn schema(file: &str) -> Value {
    let path = format!(
        "{}/../../docs/reference/schemas/{file}",
        env!("CARGO_MANIFEST_DIR")
    );
    let text = std::fs::read_to_string(&path).unwrap_or_else(|e| panic!("{path}: {e}"));
    serde_json::from_str(&text).unwrap_or_else(|e| panic!("{path}: {e}"))
}

struct Siblings;

impl Retrieve for Siblings {
    fn retrieve(
        &self,
        uri: &Uri<String>,
    ) -> Result<Value, Box<dyn std::error::Error + Send + Sync>> {
        Ok(schema(uri.path().as_str().trim_start_matches('/')))
    }
}

fn validator(name: &str) -> Validator {
    jsonschema::options()
        .with_retriever(Siblings)
        .build(&schema(&format!("{name}.schema.json")))
        .unwrap_or_else(|e| panic!("{name}: {e}"))
}

/// The fenced block that follows `<!-- example: name -->`.
fn example(doc: &str, name: &str) -> String {
    let marker = format!("<!-- example: {name} -->");
    let mut lines = doc.lines().skip_while(|l| l.trim() != marker).skip(1);
    assert!(
        lines.next().is_some_and(|l| l.starts_with("```")),
        "no example after {marker}"
    );
    lines
        .take_while(|l| *l != "```")
        .fold(String::new(), |out, line| out + line + "\n")
}

/// Front matter of the documented examples as the object its schema describes.
fn front_matter(text: &str) -> Value {
    let inner = text.strip_prefix("---\n").expect("front matter");
    let (inner, _) = inner.split_once("\n---\n").expect("closed front matter");
    let value = |raw: &str| serde_json::from_str(raw).unwrap_or_else(|_| json!(raw));
    let map: Map<String, Value> = inner
        .lines()
        .map(|line| {
            let (key, raw) = line.split_once(": ").expect("key: value");
            let list = raw.strip_prefix('[').and_then(|r| r.strip_suffix(']'));
            let value = list.map_or_else(
                || value(raw),
                |items| items.split(", ").map(value).collect::<Vec<_>>().into(),
            );
            (key.to_owned(), value)
        })
        .collect();
    map.into()
}

fn instance(name: &str, text: &str) -> Value {
    match name {
        "rule" | "prompt" => front_matter(text),
        _ => serde_json::from_str(text).unwrap_or_else(|e| panic!("{name}: {e}")),
    }
}

/// Whether the parser takes `text` as the file at `path`.
fn parses(path: &str, text: &str) -> bool {
    if path == "capabilities.lock.json" {
        return Lockfile::parse(text).is_ok();
    }
    let (scope, root) = match path.starts_with(".agents/") {
        true => (Scope::Project, Some(0)),
        false => (Scope::Global, None),
    };
    let file = SourceFile {
        scope,
        root,
        path: path.into(),
        digest: sha256_digest(text.as_bytes()),
        content: text.into(),
    };
    // Warnings are about names the example refers to and does not define.
    !resolve(&[file], 1)
        .diagnostics
        .iter()
        .any(|d| d.severity == Severity::Error)
}

#[test]
fn documented_examples_satisfy_schema_and_parser() {
    for doc in DOCS {
        for (name, path) in KINDS {
            let text = example(doc, name);
            let errors: Vec<String> = validator(name)
                .iter_errors(&instance(name, &text))
                .map(|e| format!("{}: {e}", e.instance_path()))
                .collect();
            assert!(errors.is_empty(), "{name}: {errors:?}");
            assert!(parses(path, &text), "{name}: {text}");
        }
    }
}

#[test]
fn every_published_schema_has_an_example() {
    let directory = format!(
        "{}/../../docs/reference/schemas",
        env!("CARGO_MANIFEST_DIR")
    );
    let published: BTreeSet<String> = std::fs::read_dir(directory)
        .unwrap()
        .map(|e| e.unwrap().file_name().into_string().unwrap())
        .collect();
    let covered = KINDS.map(|(name, _)| format!("{name}.schema.json"));
    assert_eq!(published, covered.into_iter().collect());
}

/// Each change breaks one rule that both the schema and the parser state.
#[test]
fn schema_and_parser_reject_the_same_mistakes() {
    let cases: &[(&str, &str, Value)] = &[
        ("mcp", "/extra", json!(1)),
        ("mcp", "/schemaVersion", json!(2)),
        ("mcp", "/servers/shadcn/url", json!("https://example.com")),
        ("mcp", "/servers/shadcn/cwd", json!("a/../..")),
        ("mcp", "/servers/shadcn/timeoutMs", json!(600_001)),
        (
            "mcp",
            "/servers/remote/url",
            json!("http://example.com/mcp"),
        ),
        ("mcp", "/servers/remote/auth/type", json!("env")),
        ("mcp", "/servers/UPPER", json!({})),
        ("capabilities", "/settings/theme", json!("dark")),
        (
            "capabilities.lock",
            "/entries/mcpServer:shadcn/source",
            json!("session"),
        ),
        (
            "capabilities.lock",
            "/entries/mcpServer:shadcn/package/name",
            json!("../shadcn"),
        ),
        (
            "capabilities.lock",
            "/entries/bundle:review/files",
            json!({ "../x.md": "sha256:0" }),
        ),
        (
            "capabilities.lock",
            "/entries/bundle:review/tools",
            json!({}),
        ),
        ("agent", "/scopes", json!(["admin"])),
        ("tool", "/tool", json!("custom__other")),
        ("tool", "/inputSchema/type", json!("string")),
        ("workflow", "/steps/0/tool", json!("subagent_start")),
        ("workflow", "/maxConcurrency", json!(5)),
        ("profile", "/include", json!(["a*b"])),
        ("bundle", "/files/0/path", json!("bundles/nested.json")),
        ("bundle", "/servers/docs/transport", json!("sse")),
        ("plugin", "/homepage", json!("file:///etc/passwd")),
        ("plugin", "/command", json!("run")),
    ];
    for (name, pointer, replacement) in cases {
        let mut value = instance(name, &example(DOCS[0], name));
        let (parent, key) = pointer.rsplit_once('/').unwrap();
        let target = value.pointer_mut(parent).unwrap();
        match target {
            Value::Array(items) => items[key.parse::<usize>().unwrap()] = replacement.clone(),
            _ => target[key] = replacement.clone(),
        }
        let path = KINDS.iter().find(|k| k.0 == *name).unwrap().1;
        assert!(
            !validator(name).is_valid(&value),
            "schema accepts {name}{pointer}"
        );
        assert!(
            !parses(path, &value.to_string()),
            "parser accepts {name}{pointer}"
        );
    }
}
