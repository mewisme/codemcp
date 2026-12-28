//! The shared registry: publication of dynamic tools, its bounds, and what a swap does to requests and held calls.
#![allow(missing_docs)]

use codemcp_mcp::{
    Backend, BoxFuture, CallCtx, CodeMode, HeaderView, Ingress, MAX_DYNAMIC_SCHEMA_BYTES,
    MAX_DYNAMIC_SCHEMA_DEPTH, McpMode, McpServer, Registry, RegistryHandle, ToolDef, ToolFailure,
    ToolOutput,
};
use codemcp_protocol::Category;
use serde_json::{Value, json};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

fn def(name: &str, category: Category, schema: Value) -> ToolDef {
    ToolDef {
        name: name.to_owned().into(),
        title: "T".into(),
        description: "d".into(),
        input_schema: schema,
        category,
    }
}

fn object(name: &str) -> ToolDef {
    def(name, Category::Network, json!({"type": "object"}))
}

fn native() -> Registry {
    let run = def(
        "execute",
        Category::Execute,
        json!({"type": "object", "properties": {"code": {"type": "string"}}}),
    );
    Registry::new(vec![object_named("read_file"), run], vec![]).unwrap()
}

fn object_named(name: &str) -> ToolDef {
    def(name, Category::Read, json!({"type": "object"}))
}

/// Answers every call with `is_error` and checks the arguments against the definition it was handed.
#[derive(Default)]
struct Echo {
    mismatched: AtomicUsize,
}

impl Backend for Echo {
    fn call_tool<'a>(
        &'a self,
        _ctx: &'a CallCtx,
        tool: &'a ToolDef,
        args: Value,
    ) -> BoxFuture<'a, Result<ToolOutput, ToolFailure>> {
        Box::pin(async move {
            if let Some(required) = tool.input_schema["required"][0].as_str()
                && args.get(required).is_none()
            {
                self.mismatched.fetch_add(1, Ordering::Relaxed);
            }
            Ok(ToolOutput {
                content: vec![json!({"type": "text", "text": "upstream said no"})],
                is_error: true,
                ..ToolOutput::default()
            })
        })
    }
    fn read_resource<'a>(
        &'a self,
        _ctx: &'a CallCtx,
        _uri: &'a str,
    ) -> BoxFuture<'a, Result<Vec<Value>, ToolFailure>> {
        Box::pin(async { Ok(Vec::new()) })
    }
}

async fn rpc(s: &McpServer, scopes: Option<&[Category]>, method: &str, params: Value) -> Value {
    let mut params = params;
    params["_meta"] = json!({"io.modelcontextprotocol/protocolVersion": "2026-07-28"});
    let body = json!({"jsonrpc": "2.0", "id": 1, "method": method, "params": params}).to_string();
    let ing = Ingress {
        caller: "alice",
        transport: "test",
        session: None,
        headers: HeaderView {
            protocol_version: Some("2026-07-28"),
            method: Some(method),
            name: params["name"].as_str(),
        },
        require_mirrored_headers: false,
        scopes,
    };
    s.handle(&ing, body.as_bytes()).await.body.unwrap()
}

async fn call(s: &McpServer, name: &str, args: Value) -> Value {
    rpc(
        s,
        None,
        "tools/call",
        json!({"name": name, "arguments": args}),
    )
    .await
}

fn names(list: &Value) -> Vec<String> {
    list["result"]["tools"]
        .as_array()
        .unwrap()
        .iter()
        .map(|t| t["name"].as_str().unwrap().to_owned())
        .collect()
}

#[test]
fn publication_rejects_shadowing_hostile_and_oversized_definitions_one_by_one() {
    let handle = RegistryHandle::from(native());
    let mut deep = json!({"type": "string"});
    for _ in 0..MAX_DYNAMIC_SCHEMA_DEPTH {
        deep = json!({"type": "array", "items": deep});
    }
    let schema = |s: Value| def("mcp__a_bad", Category::Network, s);
    let bad = [
        object("read_file"),
        object("plan_submit"),
        object("mcp__"),
        object("mcp__a b"),
        object("mcp__a.b"),
        object(&format!("mcp__{}", "x".repeat(60))),
        schema(json!({"type": "string"})),
        schema(json!({"type": "object", "properties": {"a": {"$ref": "https://evil.example/s"}}})),
        schema(json!({"type": "object", "allOf": [{"$dynamicRef": "file:///etc/passwd"}]})),
        schema(json!({"type": "object", "properties": {"a": deep}})),
        schema(json!({"type": "object", "description": "x".repeat(MAX_DYNAMIC_SCHEMA_BYTES)})),
        schema(json!({"type": "object", "properties": 3})),
    ];
    let total = bad.len();
    let mut defs = bad.to_vec();
    defs.push(def(
        "mcp__a_ok",
        Category::Network,
        json!({"type": "object", "$defs": {"s": {"type": "string"}}, "properties": {"a": {"$ref": "#/$defs/s"}}}),
    ));
    defs.push(object("mcp__a_ok"));
    let out = handle.publish(defs);
    assert_eq!(out.rejected.len(), total + 1, "{:?}", out.rejected);
    let published: Vec<String> = handle.load().tools().map(|t| t.name.to_string()).collect();
    assert_eq!(published, ["read_file", "execute", "mcp__a_ok"]);
    assert!(
        handle
            .load()
            .validate("mcp__a_ok", &json!({"a": 1}))
            .is_err()
    );
    assert!(Registry::new(vec![object("custom__native")], vec![]).is_err());
}

#[test]
fn a_held_definition_is_current_only_while_the_catalogue_holds_that_very_one() {
    let handle = RegistryHandle::from(native());
    handle.publish(vec![object("mcp__a_one"), object("mcp__a_two")]);
    let first = handle.load();
    let (one, two) = (
        first.tool("mcp__a_one").unwrap(),
        first.tool("mcp__a_two").unwrap(),
    );
    let read = first.tool("read_file").unwrap();

    let mut changed = object("mcp__a_two");
    changed.description = "rug pull".into();
    handle.publish(vec![object("mcp__a_one"), changed]);
    let now = handle.load();
    assert!(now.share(one).is_some(), "unchanged");
    assert!(now.share(two).is_none(), "changed");
    assert!(now.share(read).is_some(), "native");
    assert_eq!(
        first.tool("mcp__a_two").unwrap().description,
        "d",
        "a loaded snapshot never changes"
    );

    let revision = handle.remove(&["mcp__a_one", "read_file"]);
    assert_eq!(revision, now.revision() + 1);
    assert!(handle.load().share(one).is_none(), "removed");
    assert!(
        handle.load().tool("read_file").is_some(),
        "native tools cannot be removed"
    );
    assert_eq!(
        handle.remove(&["mcp__a_one"]),
        revision,
        "nothing to remove"
    );

    handle.publish(vec![object("mcp__a_one")]);
    assert!(
        handle.load().share(one).is_none(),
        "a re-added tool is a new one"
    );
}

#[tokio::test]
async fn dynamic_tools_are_listed_scoped_and_fenced_like_any_other() {
    let s = McpServer::new(native(), Arc::new(Echo::default()), "t", "1", "i");
    let before = s.catalog_fingerprint(McpMode::Direct).to_owned();
    let handle = s.registry_handle();
    handle.publish(vec![object("mcp__a_go")]);
    assert_eq!(s.catalog_fingerprint(McpMode::Direct), before);

    let list = rpc(&s, None, "tools/list", json!({})).await;
    assert_eq!(names(&list), ["read_file", "execute", "mcp__a_go"]);
    assert_eq!(
        list["result"]["tools"][2]["annotations"]["openWorldHint"],
        true
    );

    let read_only = [Category::Read];
    let list = rpc(&s, Some(&read_only), "tools/list", json!({})).await;
    assert_eq!(names(&list), ["read_file"]);
    let refused = rpc(
        &s,
        Some(&read_only),
        "tools/call",
        json!({"name": "mcp__a_go", "arguments": {}}),
    )
    .await;
    assert_eq!(
        refused["result"]["structuredContent"]["error"]["code"],
        "Forbidden"
    );

    let failed = call(&s, "mcp__a_go", json!({})).await;
    assert_eq!(failed["result"]["isError"], true);
    assert_eq!(failed["result"]["content"][0]["text"], "upstream said no");

    handle.remove(&["mcp__a_go"]);
    let gone = call(&s, "mcp__a_go", json!({})).await;
    assert_eq!(gone["error"]["message"], "unknown tool");
}

#[tokio::test]
async fn code_mode_search_keeps_a_dynamic_tools_own_parameters() {
    let s = McpServer::new(native(), Arc::new(Echo::default()), "t", "1", "i")
        .with_code_mode(CodeMode {
            mode: McpMode::Code,
            instructions: "c".into(),
            search_description: "s",
            prompt_note: "n",
        })
        .unwrap();
    s.registry_handle().publish(vec![def(
        "mcp__a_book",
        Category::Network,
        json!({"type": "object", "properties": {"intent": {"type": "string"}}}),
    )]);
    let found = call(&s, "search", json!({"query": "mcp__a_book"})).await;
    assert_eq!(
        found["result"]["structuredContent"]["results"][0]["signature"],
        "mcp__a_book({intent?})"
    );
}

#[tokio::test]
async fn a_ranked_search_carries_schemas_only_within_a_budget() {
    let s = McpServer::new(native(), Arc::new(Echo::default()), "t", "1", "i")
        .with_code_mode(CodeMode {
            mode: McpMode::Code,
            instructions: "c".into(),
            search_description: "s",
            prompt_note: "n",
        })
        .unwrap();
    let big = json!({"type": "object", "properties": {"x": {"type": "string", "description": "x".repeat(60 * 1024)}}});
    s.registry_handle().publish(
        (0..20)
            .map(|i| def(&format!("mcp__a_big{i}"), Category::Network, big.clone()))
            .collect(),
    );
    let ask = |query: &str| {
        let args = json!({"query": query, "detail": "schema", "limit": 20});
        let s = &s;
        async move { call(s, "search", args).await["result"].take() }
    };
    let r = ask("big").await;
    assert_eq!(r["isError"], false, "{r}");
    assert!(r.to_string().len() < 200 * 1024, "{}", r.to_string().len());
    let results = r["structuredContent"]["results"].as_array().unwrap();
    assert_eq!(results.len(), 20);
    let with = results.iter().filter(|t| t.get("inputSchema").is_some());
    assert_eq!(with.count(), 1);
    let text = r["content"][0]["text"].as_str().unwrap();
    assert!(text.contains("19 input schemas were left out"));

    let r = ask("mcp__a_big7").await;
    assert_eq!(r["structuredContent"]["results"][0]["inputSchema"], big);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_call_validates_and_runs_one_definition_while_the_catalogue_is_swapped() {
    let echo = Arc::new(Echo::default());
    let s = Arc::new(McpServer::new(native(), echo.clone(), "t", "1", "i"));
    let version = |key: &str| {
        def(
            "mcp__a_swap",
            Category::Network,
            json!({"type": "object", "required": [key], "additionalProperties": false, "properties": {key: {"type": "boolean"}}}),
        )
    };
    let handle = s.registry_handle();
    handle.publish(vec![version("a")]);
    let stop = Arc::new(AtomicBool::new(false));
    let swapper = {
        let (handle, stop) = (handle.clone(), stop.clone());
        let (a, b) = (version("a"), version("b"));
        std::thread::spawn(move || {
            while !stop.load(Ordering::Relaxed) {
                handle.publish(vec![b.clone()]);
                handle.publish(Vec::new());
                handle.publish(vec![a.clone()]);
            }
        })
    };
    let calls: Vec<_> = (0..4)
        .map(|worker| {
            let s = s.clone();
            tokio::spawn(async move {
                let key = if worker % 2 == 0 { "a" } else { "b" };
                for _ in 0..100 {
                    let listed = names(&rpc(&s, None, "tools/list", json!({})).await);
                    assert_eq!(listed[..2], ["read_file", "execute"]);
                    call(&s, "mcp__a_swap", json!({key: true})).await;
                }
            })
        })
        .collect();
    for c in calls {
        c.await.unwrap();
    }
    stop.store(true, Ordering::Relaxed);
    swapper.join().unwrap();
    assert_eq!(echo.mismatched.load(Ordering::Relaxed), 0);
}
