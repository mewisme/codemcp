//! The Code Mode facade: the `search` and `execute` tools. It owns no capability of its own. `execute` with
//! `action: "call"` is rewritten into a call of the canonical tool before any scope check, validation or dispatch, and
//! `search` only reads definitions of the canonical registry that the caller may discover.

use crate::registry::ToolDef;
use codemcp_protocol::Category;
use serde_json::{Map, Value, json};
use std::fmt::Write as _;

/// The discovery tool (public in code mode only).
pub const SEARCH_TOOL: &str = "search";
/// The execution tool: the canonical runtime tool, extended with `action: "call"`.
pub const EXECUTE_TOOL: &str = "execute";

const DEFAULT_LIMIT: usize = 5;
const MAX_LIMIT: usize = 20;
const MAX_QUERY_BYTES: usize = 256;
const SUMMARY_CHARS: usize = 200;
const SIGNATURE_PARAMS: usize = 8;
/// Room for the input schemas of one ranked answer. The one tool of an exact name always brings its own.
const SCHEMA_BUDGET: usize = 64 * 1024;

/// The input schema of `search`.
pub fn search_schema() -> Value {
    json!({
        "type": "object",
        "properties": {
            "query": {"type": "string", "minLength": 1, "maxLength": MAX_QUERY_BYTES, "description": "What you want to do, or an exact tool name."},
            "limit": {"type": "integer", "minimum": 1, "maximum": MAX_LIMIT, "description": "Most results. Default 5."},
            "category": {"type": "string", "enum": ["read", "write", "execute", "network", "control"]},
            "detail": {"type": "string", "enum": ["summary", "schema"], "description": "`schema` adds each result's input schema. Default summary; an exact tool name always includes it."}
        },
        "required": ["query"],
        "additionalProperties": false
    })
}

/// The public input schema of `execute`: the canonical run arguments plus `action`, `tool` and `args`.
pub fn execute_schema(run: &Value) -> Value {
    let mut schema = run.clone();
    if let Some(o) = schema.as_object_mut() {
        o.remove("required");
    }
    if let Some(p) = schema.get_mut("properties").and_then(Value::as_object_mut) {
        p.insert(
            "action".into(),
            json!({"type": "string", "enum": ["run", "call"], "description": "`run` (default) runs code; `call` invokes one tool without starting a runtime."}),
        );
        p.insert(
            "tool".into(),
            json!({"type": "string", "minLength": 1, "maxLength": 64, "description": "With `call`: the tool's name."}),
        );
        p.insert(
            "args".into(),
            json!({"type": "object", "description": "With `call`: the tool's arguments."}),
        );
    }
    schema
}

/// What an `execute` request asks for.
#[derive(Debug, Clone, PartialEq)]
pub enum Execute {
    /// Run code: the canonical runtime tool with these arguments.
    Run(Value),
    /// Call one canonical tool.
    Call {
        /// Tool name.
        tool: String,
        /// Its arguments.
        args: Value,
    },
}

/// Splits `execute` arguments by action. Payloads that mix both shapes are refused rather than guessed at.
pub fn resolve_execute(args: Value) -> Result<Execute, String> {
    let Value::Object(mut o) = args else {
        return Err("arguments must be an object".into());
    };
    let action = match o.remove("action") {
        None => "run".to_owned(),
        Some(Value::String(s)) => s,
        Some(_) => return Err("action must be \"run\" or \"call\"".into()),
    };
    match action.as_str() {
        "run" => {
            if o.contains_key("tool") || o.contains_key("args") {
                return Err("tool and args belong to action \"call\"".into());
            }
            Ok(Execute::Run(Value::Object(o)))
        }
        "call" => {
            let Some(Value::String(tool)) = o.remove("tool") else {
                return Err("action \"call\" needs a tool name".into());
            };
            let args = o.remove("args").unwrap_or_else(|| json!({}));
            if !args.is_object() {
                return Err("args must be an object".into());
            }
            if let Some(extra) = o.keys().next() {
                return Err(format!(
                    "{extra:?} is not used by action \"call\"; put tool arguments in args"
                ));
            }
            if tool == EXECUTE_TOOL || tool == SEARCH_TOOL {
                return Err(format!(
                    "{tool} cannot be called through action \"call\"; use it directly (code runs with action \"run\")"
                ));
            }
            Ok(Execute::Call { tool, args })
        }
        _ => Err("action must be \"run\" or \"call\"".into()),
    }
}

/// A parsed `search` request (already schema-validated).
#[derive(Debug, Clone)]
pub struct SearchQuery<'a> {
    query: &'a str,
    limit: usize,
    category: Option<&'a str>,
    schema: bool,
}

impl<'a> SearchQuery<'a> {
    /// Reads validated `search` arguments.
    pub fn new(args: &'a Map<String, Value>) -> Self {
        Self {
            query: args
                .get("query")
                .and_then(Value::as_str)
                .unwrap_or_default(),
            limit: args
                .get("limit")
                .and_then(Value::as_u64)
                .and_then(|n| usize::try_from(n).ok())
                .unwrap_or(DEFAULT_LIMIT)
                .clamp(1, MAX_LIMIT),
            category: args.get("category").and_then(Value::as_str),
            schema: args.get("detail").and_then(Value::as_str) == Some("schema"),
        }
    }
}

const STOP_WORDS: [&str; 17] = [
    "a", "an", "and", "the", "to", "of", "in", "on", "by", "for", "with", "or", "my", "this",
    "that", "is", "me",
];

/// Words that agents use for one another. A synonym counts for less than the word itself.
const SYNONYMS: [&[&str]; 9] = [
    &["terminal", "shell", "command", "process"],
    &["find", "search", "list", "locate"],
    &["read", "show", "view", "open", "get"],
    &["edit", "modify", "change", "write", "replace"],
    &["error", "diagnostic", "problem", "warning", "failure"],
    &["stop", "cancel", "interrupt", "kill", "abort"],
    &["delete", "remove"],
    &["run", "execute", "launch", "start"],
    &["definition", "declaration", "symbol"],
];

/// The common part of a word's forms: the plural ending goes first, then `ing` or a final `e`, so that `file` and
/// `files` meet. At least three letters stay.
fn stem(w: &str) -> &str {
    let cut = |w: &str, n: usize| w.len().checked_sub(n).filter(|left| *left >= 3);
    let plural = if ["sses", "xes", "ches", "shes"]
        .iter()
        .any(|e| w.ends_with(e))
    {
        2
    } else {
        usize::from(w.ends_with('s') && !w.ends_with("ss"))
    };
    let w = cut(w, plural).map_or(w, |n| &w[..n]);
    let ending = if w.ends_with("ing") {
        3
    } else {
        usize::from(w.ends_with('e'))
    };
    cut(w, ending).map_or(w, |n| &w[..n])
}

fn words(text: &str) -> impl Iterator<Item = String> + '_ {
    text.split(|c: char| !c.is_ascii_alphanumeric())
        .filter(|w| !w.is_empty())
        .map(str::to_ascii_lowercase)
}

fn stems(text: &str) -> Vec<String> {
    words(text).map(|w| stem(&w).to_owned()).collect()
}

/// True when `a` and `b` differ by at most one insertion, deletion or substitution.
fn near(a: &str, b: &str) -> bool {
    let (a, b) = (a.as_bytes(), b.as_bytes());
    if a.len().abs_diff(b.len()) > 1 {
        return false;
    }
    let same = a.iter().zip(b).take_while(|(x, y)| x == y).count();
    let (ra, rb) = (&a[same..], &b[same..]);
    match a.len().cmp(&b.len()) {
        std::cmp::Ordering::Equal => ra.len() <= 1 || ra[1..] == rb[1..],
        std::cmp::Ordering::Greater => ra[1..] == *rb,
        std::cmp::Ordering::Less => *ra == rb[1..],
    }
}

struct Index {
    name: Vec<String>,
    title: Vec<String>,
    params: Vec<String>,
    description: Vec<String>,
}

impl Index {
    fn new(t: &ToolDef) -> Self {
        let params = t
            .input_schema
            .get("properties")
            .and_then(Value::as_object)
            .map(|p| p.keys().flat_map(|k| stems(k)).collect())
            .unwrap_or_default();
        Self {
            name: stems(&t.name),
            title: stems(&t.title),
            params,
            description: stems(&t.description),
        }
    }

    /// Weight of one query word against this tool.
    fn weight(&self, term: &str) -> u32 {
        let has = |v: &[String]| v.iter().any(|w| w == term);
        let mut score = 0;
        if has(&self.name) {
            score += 12;
        } else if term.len() >= 3 && self.name.iter().any(|w| w.starts_with(term)) {
            score += 6;
        } else if term.len() >= 5 && self.name.iter().any(|w| near(w, term)) {
            score += 4;
        }
        if has(&self.title) {
            score += 6;
        }
        if has(&self.params) {
            score += 2;
        }
        if has(&self.description) {
            score += 3;
        }
        score
    }

    fn score(&self, terms: &[String]) -> u32 {
        let mut total = 0;
        let mut matched = 0;
        for term in terms {
            let mut best = self.weight(term);
            for group in SYNONYMS {
                if group.iter().any(|w| stem(w) == term) {
                    for other in group {
                        best = best.max(self.weight(stem(other)) / 3);
                    }
                }
            }
            if best > 0 {
                matched += 1;
                total += best;
            }
        }
        // A tool that answers more of the query beats one that matches a single word strongly.
        total * matched
    }
}

fn summary(description: &str) -> String {
    let line = description.lines().find(|l| !l.trim().is_empty());
    let text = line.unwrap_or_default().trim();
    let sentence = text
        .match_indices(". ")
        .next()
        .map_or(text, |(i, _)| &text[..=i]);
    if sentence.chars().count() <= SUMMARY_CHARS {
        sentence.to_owned()
    } else {
        let mut cut: String = sentence.chars().take(SUMMARY_CHARS).collect();
        cut.push('…');
        cut
    }
}

/// `name({required, optional?})`, the shape of a call.
fn signature(t: &ToolDef) -> String {
    let empty = Map::new();
    let props = t
        .input_schema
        .get("properties")
        .and_then(Value::as_object)
        .unwrap_or(&empty);
    let required: Vec<&str> = t
        .input_schema
        .get("required")
        .and_then(Value::as_array)
        .map(|r| r.iter().filter_map(Value::as_str).collect())
        .unwrap_or_default();
    let mut names: Vec<String> = required.iter().map(|n| (*n).to_owned()).collect();
    // Call metadata of native tools; a dynamic tool's parameters of the same name are its own.
    let dynamic = t.is_dynamic();
    names.extend(
        props
            .keys()
            .filter(|k| {
                !required.contains(&k.as_str())
                    && (dynamic || (*k != "intent" && *k != "idempotencyKey"))
            })
            .map(|k| format!("{k}?")),
    );
    let more = names.len() > SIGNATURE_PARAMS.max(required.len());
    names.truncate(SIGNATURE_PARAMS.max(required.len()));
    if more {
        names.push("…".into());
    }
    format!("{}({{{}}})", t.name, names.join(", "))
}

fn how(t: &ToolDef) -> &'static str {
    if t.name == EXECUTE_TOOL {
        "execute {action:\"run\", language, code}"
    } else {
        "execute {action:\"call\", tool, args}"
    }
}

/// Ranks `tools` (already filtered to what the caller may discover) and renders the bounded answer: the text content
/// and the structured result. Ordering is deterministic: score, then name.
pub fn search<'a>(
    q: &SearchQuery<'_>,
    tools: impl Iterator<Item = &'a ToolDef>,
) -> (String, Value) {
    let tools: Vec<&ToolDef> = tools
        .filter(|t| q.category.is_none_or(|c| Category::as_str(t.category) == c))
        .collect();
    let exact = tools.iter().find(|t| t.name == q.query.trim()).copied();
    let (hits, total): (Vec<&ToolDef>, usize) = match exact {
        Some(t) => (vec![t], 1),
        None => {
            let mut terms: Vec<String> = words(q.query)
                .filter(|w| !STOP_WORDS.contains(&w.as_str()))
                .map(|w| stem(&w).to_owned())
                .collect();
            terms.sort();
            terms.dedup();
            let mut scored: Vec<(u32, &ToolDef)> = tools
                .iter()
                .map(|t| (Index::new(t).score(&terms), *t))
                .filter(|(s, _)| *s > 0)
                .collect();
            scored.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| a.1.name.cmp(&b.1.name)));
            let total = scored.len();
            (
                scored.into_iter().take(q.limit).map(|(_, t)| t).collect(),
                total,
            )
        }
    };
    let mut text = String::new();
    let mut room = SCHEMA_BUDGET;
    let mut left_out = 0;
    let results: Vec<Value> = hits
        .iter()
        .map(|t| {
            let signature = signature(t);
            let summary = summary(&t.description);
            let _ = writeln!(text, "{signature} [{}] {summary}", t.category.as_str());
            let mut r = json!({
                "name": t.name,
                "title": t.title,
                "category": t.category.as_str(),
                "summary": summary,
                "signature": signature,
            });
            if exact.is_some() {
                r["description"] = json!(t.description);
                let _ = writeln!(text, "\n{}\n", t.description);
            }
            if exact.is_some() || q.schema {
                let schema = t.input_schema.to_string();
                if exact.is_some() || schema.len() <= room {
                    room = room.saturating_sub(schema.len());
                    r["inputSchema"] = t.input_schema.clone();
                    let _ = writeln!(text, "inputSchema: {schema}");
                } else {
                    left_out += 1;
                }
            }
            r
        })
        .collect();
    match hits.first() {
        None => text.push_str(
            "No tool matched. Try other words (for example: read file, search text, diagnostics, edit, terminal).",
        ),
        Some(t) => {
            let _ = write!(text, "Invoke with {}.", how(t));
            if total > hits.len() {
                let _ = write!(text, " {} more matched.", total - hits.len());
            }
            if left_out > 0 {
                let _ = write!(
                    text,
                    " {left_out} input schemas were left out for size; search for the exact tool name to get one."
                );
            }
        }
    }
    (text, json!({"results": results, "total": total}))
}
