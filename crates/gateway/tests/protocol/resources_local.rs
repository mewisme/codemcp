//! The gateway's own resources (`codemcp://tools`): scope filtering, paging and revision rules, with no workspace.
#![allow(missing_docs)]

use codemcp_gateway::resources::read_local;
use codemcp_mcp::{CallCtx, Era, Registry};
use codemcp_protocol::Category;
use serde_json::{Value, json};

fn ctx(scopes: Option<Vec<Category>>) -> CallCtx {
    CallCtx {
        caller: "alice".into(),
        transport: "test".into(),
        era: Era::Modern,
        request_id: "1".into(),
        scopes,
        session: None,
        tasks: false,
        mode: codemcp_mcp::McpMode::Direct,
    }
}

fn registry() -> Registry {
    Registry::new(codemcp_gateway::tools::tools(), Vec::new()).unwrap()
}

fn read(c: &CallCtx, args: Value) -> Result<Value, codemcp_protocol::ProtocolError> {
    read_local(c, &args, &registry(), &|_| true).expect("a gateway-local reference")
}

fn names(v: &Value) -> Vec<String> {
    let text = v["content"][0]["text"].as_str().unwrap();
    let body = text.split("\n\n[more:").next().unwrap();
    // the first page of a long list is cut mid-document; names are extracted textually
    body.lines()
        .filter_map(|l| l.trim().strip_prefix("\"name\": \""))
        .map(|n| n.trim_end_matches("\",").to_owned())
        .collect()
}

#[test]
fn only_the_gateways_own_references_are_answered_here() {
    let c = ctx(None);
    for uri in [
        "codemcp://git/diff",
        "codemcp://tools/a/b",
        "codemcp://help/index",
        "codemcp://",
        "file:///x",
        "codemcp://tools?x=1",
        "codemcp://tools/%2e",
    ] {
        assert!(
            read_local(&c, &json!({"uri": uri}), &registry(), &|_| true).is_none(),
            "{uri}"
        );
    }
}

#[test]
fn the_list_and_one_tool_are_filtered_by_scope_like_tools_list() {
    let all = ctx(None);
    let read_only = ctx(Some(vec![Category::Read]));
    let full = read(&all, json!({"uri": "codemcp://tools", "maxBytes": 262_144})).unwrap();
    let mine = read(
        &read_only,
        json!({"uri": "codemcp://tools", "maxBytes": 262_144}),
    )
    .unwrap();
    let (a, b) = (names(&full), names(&mine));
    assert!(a.contains(&"write_file".to_owned()) && a.contains(&"resource_read".to_owned()));
    assert!(!b.contains(&"write_file".to_owned()) && !b.contains(&"run_command".to_owned()));
    assert!(b.contains(&"resource_read".to_owned()));
    assert_eq!(full["structuredContent"]["mimeType"], "application/json");

    let one = read(&read_only, json!({"uri": "codemcp://tools/resource_read"})).unwrap();
    let text = one["content"][0]["text"].as_str().unwrap();
    let doc: Value = serde_json::from_str(text).unwrap();
    assert_eq!(doc["category"], "read");
    assert_eq!(doc["inputSchema"]["type"], "object");

    // a tool outside the scope and a tool that does not exist fail identically
    let denied = read(&read_only, json!({"uri": "codemcp://tools/write_file"})).unwrap_err();
    let unknown = read(&read_only, json!({"uri": "codemcp://tools/no_such_tool"})).unwrap_err();
    assert_eq!(denied.to_string(), unknown.to_string());
    assert_eq!(denied.code.to_string(), "InvalidRequest");
}

#[test]
fn pages_are_byte_exact_and_a_changed_revision_returns_no_page() {
    let c = ctx(None);
    let first = read(&c, json!({"uri": "codemcp://tools", "maxBytes": 1000})).unwrap();
    let sc = &first["structuredContent"];
    let total = sc["totalBytes"].as_u64().unwrap();
    assert!(total > 1000 && sc["complete"] == false);
    let checksum = sc["checksum"].as_str().unwrap().to_owned();
    let mut got = String::new();
    let mut next = Some(0u64);
    while let Some(off) = next {
        let r = read(&c, json!({"uri": "codemcp://tools", "offset": off, "maxBytes": 1000, "expectedChecksum": checksum})).unwrap();
        let sc = &r["structuredContent"];
        assert_eq!(sc["offset"], off);
        let text = r["content"][0]["text"].as_str().unwrap();
        next = sc["nextOffset"].as_u64();
        let footer = next.map(|n| format!("\n\n[more: offset={n} of {total} bytes]"));
        got.push_str(
            footer
                .as_deref()
                .map_or(text, |f| text.strip_suffix(f).unwrap()),
        );
    }
    assert_eq!(got.len() as u64, total);
    assert!(
        serde_json::from_str::<Value>(&got).is_ok(),
        "the pages join into the whole document"
    );
    let stale = read(
        &c,
        json!({"uri": "codemcp://tools", "expectedChecksum": format!("sha256:{}", "0".repeat(64))}),
    )
    .unwrap_err();
    assert_eq!(stale.code.to_string(), "Conflict");
    let beyond = read(&c, json!({"uri": "codemcp://tools", "offset": total + 1})).unwrap_err();
    assert_eq!(beyond.code.to_string(), "InvalidRequest");
}
