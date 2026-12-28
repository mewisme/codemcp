//! What the schemas publish, what the review refuses and what the editor's prompt takes are the same limits: a call at the
//! published maximum of every argument can be asked about, and its prompt names what the call acts on.
#![allow(missing_docs)]

use codemcp_gateway::governance::{self, SubagentReview, needs_approval, shown};
use codemcp_gateway::tools::{resources, tools};
use codemcp_mcp::Registry;
use serde_json::{Map, Value, json};

/// A model takes every task.
struct Routed;

impl SubagentReview for Routed {
    fn review_lines(&self, _: &Value) -> Option<Vec<String>> {
        Some(vec!["Runs on a model API.".to_owned()])
    }
}

fn review(tool: &str, args: &Value) -> Result<(), String> {
    governance::review(tool, args, &Routed)
}

fn summary(tool: &str, args: &Value) -> Vec<String> {
    governance::summary(tool, args, &Routed)
}

/// The longest text a string schema takes, made of `fill` where the schema leaves the characters open.
fn longest(schema: &Value, fill: &str) -> String {
    let max = || {
        usize::try_from(
            schema["maxLength"]
                .as_u64()
                .unwrap_or_else(|| panic!("a string without a limit: {schema}")),
        )
        .unwrap()
    };
    match schema["pattern"].as_str() {
        None => fill.repeat(max()),
        Some("^[A-Za-z0-9._:-]{1,64}$") => "s".repeat(64),
        Some("^sha256:[0-9a-f]{64}$") => format!("sha256:{}", "a".repeat(64)),
        Some("^[0-9a-f]{16}$") => "a".repeat(16),
        Some("^[0-9]+#[0-9a-f]{4}$") => "10000000#abcd".to_owned(),
        Some("^e[0-9]{1,6}$") => "e999999".to_owned(),
        Some("^r1:[0-9a-f]{32}$") => format!("r1:{}", "a".repeat(32)),
        Some("^t1:[0-9a-f]{32}$") => format!("t1:{}", "a".repeat(32)),
        Some("^plan-[0-9a-f]{12}$") => format!("plan-{}", "a".repeat(12)),
        Some("^[A-Za-z0-9._-]+$" | "^[A-Za-z0-9._:-]+$" | "^[a-z0-9][a-z0-9-]*$") => {
            "f".repeat(max())
        }
        Some(other) => panic!("no sample for the pattern {other}"),
    }
}

/// An instance of `schema` with every property present and at its maximum.
fn biggest(schema: &Value, fill: &str) -> Value {
    if let Some(c) = schema.get("const") {
        return c.clone();
    }
    let largest = |all: Vec<Value>| {
        all.into_iter()
            .max_by_key(|v| v.to_string().len())
            .expect("a choice")
    };
    if let Some(all) = schema["enum"].as_array() {
        return largest(all.clone());
    }
    if let Some(all) = schema["oneOf"].as_array() {
        return largest(all.iter().map(|s| biggest(s, fill)).collect());
    }
    match schema["type"].as_str().unwrap() {
        "string" => json!(longest(schema, fill)),
        "integer" | "number" => schema.get("maximum").cloned().unwrap_or(json!(1_000_000)),
        "boolean" => json!(true),
        "array" => {
            let n = usize::try_from(schema["maxItems"].as_u64().unwrap()).unwrap();
            json!(vec![biggest(&schema["items"], fill); n])
        }
        "object" => Value::Object(
            schema["properties"]
                .as_object()
                .into_iter()
                .flatten()
                .map(|(k, s)| (k.clone(), biggest(s, fill)))
                .collect::<Map<_, _>>(),
        ),
        other => panic!("{other}"),
    }
}

/// The largest calls of a tool: arguments that exclude each other make several.
fn largest_calls(tool: &str, schema: &Value, fill: &str) -> Vec<Value> {
    let mut open = schema.clone();
    let props = open["properties"].as_object_mut().unwrap();
    // The policy has a limit of its own for the text it is shown as; server ids are part of it.
    if tool == "subagent_start" {
        props.remove("policy");
        props.remove("capabilities");
    }
    // Two hundred values of a quarter MiB on twenty sites: the review counts the items, the values are never shown.
    if tool == "browser_import_local_storage" {
        props.remove("origins");
    }
    let all = biggest(&open, fill);
    let without = |keys: &[&str]| {
        let mut a = all.clone();
        for k in keys {
            a.as_object_mut().unwrap().remove(*k);
        }
        a
    };
    match tool {
        "browser_navigate" => vec![without(&["macro", "query"]), without(&["url"])],
        "browser_import_local_storage" => {
            let mut a = all;
            let items = vec![json!({"name": fill.repeat(1000), "value": "v"}); 20];
            a["origins"] = json!(vec![
                json!({"origin": fill.repeat(200), "localStorage": items});
                20
            ]);
            vec![a]
        }
        t if t.starts_with("browser_") => vec![without(&[]), without(&["ref"])],
        _ => vec![all],
    }
}

#[test]
fn a_call_at_every_published_maximum_can_be_asked_about() {
    let registry = Registry::new(tools(), resources()).unwrap();
    let mut checked = 0;
    for t in tools() {
        if !needs_approval(t.category, &t.name) {
            continue;
        }
        // Characters outside the basic plane are two units in the editor.
        for fill in ["x", "\u{1F600}"] {
            for args in largest_calls(&t.name, &t.input_schema, fill) {
                registry
                    .validate(&t.name, &args)
                    .unwrap_or_else(|e| panic!("{}: {}", t.name, &e[..e.len().min(300)]));
                review(&t.name, &args).unwrap_or_else(|e| panic!("{}: {e}", t.name));
                let lines = summary(&t.name, &args);
                assert!(
                    lines.len() + shown::CONTEXT_LINES <= shown::PROMPT_LINES,
                    "{}: {} lines",
                    t.name,
                    lines.len()
                );
                for l in &lines {
                    let units = l.encode_utf16().count();
                    assert!(units <= shown::PROMPT_LINE_UNITS, "{}: {units}", t.name);
                }
                checked += 1;
            }
        }
    }
    assert!(checked > 60, "{checked}");
}

#[test]
fn the_editor_takes_the_prompts_the_gateway_makes() {
    let fixture: Value = serde_json::from_slice(
        &std::fs::read(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/tests/fixtures/approval-limits.json"
        ))
        .unwrap(),
    )
    .unwrap();
    assert_eq!(
        fixture,
        json!({"lines": shown::PROMPT_LINES, "lineUnits": shown::PROMPT_LINE_UNITS})
    );
}

#[test]
fn a_prompt_the_editor_would_not_take_is_refused_by_the_review() {
    let sites = |n: usize| json!({"sessionId": "s1", "origins": vec![json!({"origin": "https://a.example", "localStorage": []}); n]});
    review("browser_import_local_storage", &sites(20)).unwrap();
    let e = review("browser_import_local_storage", &sites(22)).unwrap_err();
    assert!(e.contains("cannot") || e.contains("too large"), "{e}");
    // Invisible characters are written out, eight characters for each.
    let hidden = json!({"sessionId": "s1", "expression": "\u{200B}".repeat(3000)});
    review("browser_evaluate", &hidden).unwrap();
    let hidden = json!({"id": "m", "sessionId": "s1", "expression": "\u{200B}".repeat(5000)});
    assert!(review("browser_evaluate", &hidden).is_err());
}

#[test]
fn a_schema_refusal_names_the_argument_and_its_limit_without_repeating_it() {
    let registry = Registry::new(tools(), resources()).unwrap();
    let long = "z".repeat(5000);
    let e = registry
        .validate("run_command", &json!({"command": long}))
        .unwrap_err();
    assert!(
        e.contains("/command") && e.contains("1500") && e.len() < 200,
        "{e}"
    );
    let e = registry
        .validate(
            "edit_lines",
            &json!({"path": "a", "edits": [{"op": "insertAfter", "at": "1#0000", "lines": [long]}]}),
        )
        .unwrap_err();
    assert!(
        e.contains("/edits/0/lines/0") && e.contains("400") && e.len() < 200,
        "{e}"
    );
}

/// Every way to name what a page input acts on is in the prompt of every tool that takes it.
#[test]
fn a_page_input_is_shown_with_its_target() {
    let selector = format!("form[action='/{}'] > button.buy", "p".repeat(300));
    let element = [
        (json!({"ref": "e7"}), "e7".to_owned()),
        (json!({"selector": selector}), selector.clone()),
    ];
    let point = (
        json!({"coordinates": {"x": 12.5, "y": 340}}),
        "(12.5, 340)".to_owned(),
    );
    let wheel = (json!({"x": 12.5, "y": 340}), "(12.5, 340)".to_owned());
    let cases = [
        ("browser_click", json!({}), Some(point)),
        ("browser_type", json!({"text": "hello"}), None),
        (
            "browser_mouse_wheel",
            json!({"deltaX": 3, "deltaY": -120}),
            Some(wheel),
        ),
        ("browser_select", json!({"option": "Blue"}), None),
        ("browser_upload", json!({"files": ["a.png"]}), None),
    ];
    for (tool, base, extra) in cases {
        for (target, needle) in element.iter().cloned().chain(extra) {
            let mut args = base.clone();
            args["sessionId"] = json!("s1");
            args["tabId"] = json!("t4");
            args.as_object_mut()
                .unwrap()
                .extend(target.as_object().unwrap().clone());
            let shown = summary(tool, &args).join("\n");
            for n in [needle.as_str(), "s1", "t4"] {
                assert!(shown.contains(n), "{tool} {n}: {shown}");
            }
        }
    }
    let click = summary(
        "browser_click",
        &json!({"sessionId": "s1", "ref": "e7", "expectedRole": "button", "expectedName": "Buy now"}),
    )
    .join("\n");
    assert!(
        click.contains("button") && click.contains("Buy now"),
        "{click}"
    );
    let wheel = summary(
        "browser_mouse_wheel",
        &json!({"sessionId": "s1", "ref": "e7", "deltaX": 3, "deltaY": -120}),
    )
    .join("\n");
    assert!(wheel.contains("(3, -120)"), "{wheel}");
    let typed = summary(
        "browser_type",
        &json!({"sessionId": "s1", "ref": "e7", "text": "hello", "submit": true}),
    )
    .join("\n");
    assert!(
        typed.contains("Text: hello") && typed.contains("Enter"),
        "{typed}"
    );
    let drag = summary(
        "browser_drag",
        &json!({"sessionId": "s1", "tabId": "t4", "start": {"x": 1, "y": 2}, "end": {"x": 3, "y": 4}, "button": "right"}),
    )
    .join("\n");
    for n in ["(1, 2)", "(3, 4)", "right", "t4"] {
        assert!(drag.contains(n), "{drag}");
    }
}
