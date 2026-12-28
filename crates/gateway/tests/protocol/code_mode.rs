//! The two public modes through the real gateway: what is advertised and callable, that the facade changes no
//! privilege (approval, plan mode, subagents, credential scopes), and how a switch treats existing clients.
#![allow(missing_docs)]

use crate::common;
use crate::support::*;
use codemcp_protocol::Category;
use serde_json::{Value, json};
use std::sync::atomic::Ordering;

async fn set_mode(h: &Harness, mode: &str) -> Value {
    h.ipc("mcp.configure", json!({"mode": mode})).await
}

async fn tool_names(m: &Mcp) -> Vec<String> {
    let r = m.request("tools/list", json!({})).await;
    r["result"]["tools"]
        .as_array()
        .unwrap()
        .iter()
        .map(|t| t["name"].as_str().unwrap().to_owned())
        .collect()
}

fn run_call(tool: &str, args: Value) -> Value {
    json!({"action": "call", "tool": tool, "args": args})
}

async fn found(m: &Mcp, query: &str) -> Vec<String> {
    let r = m.call("search", json!({"query": query, "limit": 20})).await;
    assert!(!is_error(&r), "{}", text(&r));
    structured(&r)["results"]
        .as_array()
        .unwrap()
        .iter()
        .map(|t| t["name"].as_str().unwrap().to_owned())
        .collect()
}

#[tokio::test(flavor = "multi_thread")]
async fn code_mode_offers_two_tools_and_reaches_the_native_ones_through_execute() {
    let h = harness("code-surface").await;
    let m = h.local_mcp();
    assert!(tool_names(&m).await.len() > 100);
    let direct = m.initialize_instructions().await;

    let status = set_mode(&h, "code").await;
    assert_eq!(status["mode"], "code");
    assert_eq!(status["publicToolCount"], 2);
    assert!(status["toolCount"].as_u64().unwrap() > 100);
    assert_eq!(tool_names(&m).await, ["search", "execute"]);
    let code = m.initialize_instructions().await;
    assert_ne!(code, direct);
    assert!(code.len() < 4096, "{}", code.len());
    let discovered = m.request("server/discover", json!({})).await;
    assert_eq!(discovered["result"]["instructions"], code.as_str());

    // Hidden native tools are not callable by name, nor is the old runtime name.
    for hidden in ["read_file", "eval"] {
        let r = m.call(hidden, json!({"path": "a.txt"})).await;
        assert_eq!(r["error"]["code"], -32602, "{r}");
    }
    assert_eq!(h.log.count("read_file"), 0);
    let r = m
        .call("execute", run_call("read_file", json!({"path": "a.txt"})))
        .await;
    assert!(!is_error(&r), "{}", text(&r));
    assert_eq!(h.log.tools(), ["read_file"], "no runtime was started");

    // The target's own schema, not the facade's, judges the arguments.
    for bad in [
        run_call("read_file", json!({})),
        run_call("no_such_tool", json!({})),
        run_call("execute", json!({"language": "py", "code": "1"})),
        run_call("search", json!({"query": "x"})),
        json!({"action": "call", "tool": "read_file", "args": {"path": "a"}, "code": "1"}),
        json!({"action": "call", "args": {}}),
        json!({"action": "run", "tool": "read_file"}),
        json!({"action": "other"}),
        json!({"action": "run"}),
    ] {
        let r = m.call("execute", bad.clone()).await;
        assert_eq!(r["error"]["code"], -32602, "{bad}: {r}");
    }
    assert_eq!(h.log.exec.lock().unwrap().len(), 1);
    h.shutdown().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn search_is_ranked_bounded_and_returns_schemas_only_when_asked() {
    let h = harness("code-search").await;
    set_mode(&h, "code").await;
    let m = h.local_mcp();

    assert_eq!(
        found(&m, "read TypeScript diagnostics").await[0],
        "get_diagnostics"
    );
    assert!(
        found(&m, "find files by glob")
            .await
            .contains(&"list_files".to_owned())
    );
    assert!(
        found(&m, "run a terminal command")
            .await
            .contains(&"run_command".to_owned())
    );
    assert!(
        found(&m, "interrupt an execution session")
            .await
            .contains(&"execute_interrupt".to_owned())
    );
    assert!(
        found(&m, "captured runtime error context")
            .await
            .contains(&"problem_trace".to_owned())
    );
    assert!(found(&m, "zzqqxx").await.is_empty());
    // One file or many: the default answer names the tool that lists them.
    let r = m.call("search", json!({"query": "find file"})).await;
    let results = structured(&r)["results"].as_array().unwrap();
    assert!(results.iter().any(|t| t["name"] == "list_files"), "{r}");

    let r = m.call("search", json!({"query": "file"})).await;
    let results = structured(&r)["results"].as_array().unwrap();
    assert_eq!(results.len(), 5);
    assert!(results.iter().all(|t| t.get("inputSchema").is_none()));
    assert!(serde_json::to_vec(&r).unwrap().len() < 8 * 1024);
    let again = m.call("search", json!({"query": "file"})).await;
    assert_eq!(structured(&r), structured(&again), "deterministic");

    let r = m.call("search", json!({"query": "read_file"})).await;
    let results = structured(&r)["results"].as_array().unwrap();
    assert_eq!(results.len(), 1);
    assert_eq!(results[0]["inputSchema"]["required"][0], "path");
    let r = m
        .call(
            "search",
            json!({"query": "file", "detail": "schema", "category": "write", "limit": 2}),
        )
        .await;
    let results = structured(&r)["results"].as_array().unwrap();
    assert_eq!(results.len(), 2);
    assert!(
        results
            .iter()
            .all(|t| t["category"] == "write" && t["inputSchema"].is_object())
    );
    // The documented keys and no others.
    for t in results {
        let mut keys: Vec<&str> = t.as_object().unwrap().keys().map(String::as_str).collect();
        keys.sort_unstable();
        let documented = [
            "category",
            "inputSchema",
            "name",
            "signature",
            "summary",
            "title",
        ];
        assert_eq!(keys, documented);
    }
    assert!(
        h.log.exec.lock().unwrap().is_empty(),
        "discovery runs nothing"
    );
    h.shutdown().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn hints_describe_what_a_tool_does_where_its_category_does_not() {
    let h = harness("tool-hints").await;
    set_mode(&h, "direct").await;
    let list = h.local_mcp().request("tools/list", json!({})).await;
    let hint = |tool: &str, hint: &str| {
        let all = list["result"]["tools"].as_array().unwrap();
        let t = all.iter().find(|t| t["name"] == tool);
        t.unwrap_or_else(|| panic!("{tool} is listed"))["annotations"][hint]
            .as_bool()
            .unwrap()
    };
    for (tool, name, value) in [
        ("execute", "openWorldHint", true),
        ("run_command", "openWorldHint", true),
        ("process_start", "openWorldHint", true),
        ("test_run", "openWorldHint", true),
        ("subagent_start", "openWorldHint", true),
        ("browser_click", "openWorldHint", true),
        ("read_file", "openWorldHint", false),
        ("write_file", "openWorldHint", false),
        ("review_diff", "readOnlyHint", false),
        ("review_import", "readOnlyHint", false),
        ("review_import", "idempotentHint", false),
        ("git_draft", "readOnlyHint", false),
        ("review_status", "readOnlyHint", true),
        ("read_file", "readOnlyHint", true),
        ("process_cancel", "destructiveHint", true),
        ("execute_reset", "destructiveHint", true),
        ("debug_adopt", "destructiveHint", false),
    ] {
        assert_eq!(hint(tool, name), value, "{tool} {name}");
    }
    h.shutdown().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn the_facade_grants_nothing_a_credential_does_not_have() {
    let h = harness("code-scopes").await;
    set_mode(&h, "code").await;
    let reader = h
        .ingress_scoped("tunnel:reader", "openai-tunnel", Some(vec![Category::Read]))
        .await;
    assert_eq!(tool_names(&reader).await, ["search", "execute"]);
    let writer = h
        .ingress_scoped(
            "tunnel:writer",
            "openai-tunnel",
            Some(vec![Category::Write]),
        )
        .await;
    assert_eq!(tool_names(&writer).await, ["search", "execute"]);
    assert!(
        !found(&reader, "write file")
            .await
            .contains(&"write_file".to_owned())
    );
    assert!(
        !found(&reader, "run code")
            .await
            .contains(&"execute".to_owned())
    );
    assert_eq!(
        found(&reader, "write_file")
            .await
            .iter()
            .filter(|n| *n == "write_file")
            .count(),
        0
    );
    let r = reader
        .call("execute", run_call("read_file", json!({"path": "a.txt"})))
        .await;
    assert!(!is_error(&r), "{}", text(&r));
    for args in [
        run_call("write_file", json!({"path": "a.txt", "content": "x"})),
        json!({"language": "py", "code": "1"}),
    ] {
        let r = reader.call("execute", args).await;
        assert!(is_error(&r) && text(&r).contains("Forbidden"), "{r}");
    }
    assert_eq!(h.log.tools(), ["read_file"]);

    // In direct mode the same credential still does not see the runtime tool.
    set_mode(&h, "direct").await;
    let names = tool_names(&reader).await;
    assert!(names.contains(&"read_file".to_owned()) && !names.contains(&"execute".to_owned()));
    h.shutdown().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn approvals_name_the_target_tool_and_its_arguments() {
    let h = harness("code-approval").await;
    set_mode(&h, "code").await;
    let m = h.local_mcp();
    h.allow.store(false, Ordering::SeqCst);
    let args = json!({"path": "a.txt", "content": "secret plan"});
    let r = m.call("execute", run_call("write_file", args)).await;
    assert!(is_error(&r) && text(&r).contains("ApprovalDenied"), "{r}");
    {
        let prompts = h.log.prompts.lock().unwrap();
        assert_eq!(prompts.len(), 1);
        assert_eq!(prompts[0]["tool"], "write_file");
        assert_eq!(prompts[0]["category"], "write");
    }
    assert_eq!(h.log.count("write_file"), 0);
    h.shutdown().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_switch_keeps_sessions_consistent_and_plan_mode_in_force() {
    let h = harness("code-switch").await;
    set_mode(&h, "code").await;
    let session = h.local_mcp().init().await;
    let r = session
        .call("execute", run_call("plan_mode_enter", json!({})))
        .await;
    assert!(!is_error(&r), "{}", text(&r));
    let write = json!({"path": "a.txt", "content": "x"});
    for args in [
        run_call("write_file", write.clone()),
        run_call("run_command", json!({"command": "echo"})),
        json!({"language": "py", "code": "1"}),
    ] {
        let r = session.call("execute", args).await;
        assert!(is_error(&r) && text(&r).contains("plan mode"), "{r}");
    }
    let r = session
        .call("execute", run_call("read_file", json!({"path": "a.txt"})))
        .await;
    assert!(!is_error(&r), "{}", text(&r));

    let status = set_mode(&h, "direct").await;
    assert_eq!(status["staleSessions"], 1);
    // The session keeps the surface its instructions describe, and its restriction.
    assert_eq!(tool_names(&session).await, ["search", "execute"]);
    let r = session.call("write_file", write.clone()).await;
    assert_eq!(r["error"]["code"], -32602, "{r}");
    let r = session
        .call("execute", run_call("write_file", write.clone()))
        .await;
    assert!(is_error(&r) && text(&r).contains("plan mode"), "{r}");
    // A new client gets direct mode, where the facade tool `search` does not exist.
    let fresh = h.local_mcp().init().await;
    assert!(tool_names(&fresh).await.contains(&"read_file".to_owned()));
    let r = fresh.call("search", json!({"query": "x"})).await;
    assert_eq!(r["error"]["code"], -32602, "{r}");
    assert_eq!(h.log.count("write_file"), 0);

    let r = h
        .win
        .request("mcp.configure", json!({"mode": "hybrid"}))
        .await;
    assert!(r.error.is_some());
    assert_eq!(
        h.ipc("gateway.info", json!({})).await["mcp"]["mode"],
        "direct"
    );
    assert_eq!(
        std::fs::read_to_string(h.dir.join("mcp-mode")).unwrap(),
        "direct"
    );
    h.shutdown().await;
}

#[test]
fn a_fresh_configuration_is_code_mode_and_the_saved_choice_wins_over_the_default() {
    let dir = common::temp_state_dir("code-default");
    let mut cfg = common::cfg(&dir);
    cfg.mcp_mode = None;
    assert_eq!(cfg.initial_mcp_mode(), codemcp_mcp::McpMode::Code);
    std::fs::write(cfg.mcp_mode_path(), "direct\n").unwrap();
    assert_eq!(cfg.initial_mcp_mode(), codemcp_mcp::McpMode::Direct);
    std::fs::write(cfg.mcp_mode_path(), "hybrid").unwrap();
    assert_eq!(cfg.initial_mcp_mode(), codemcp_mcp::McpMode::Code);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn runs_are_started_and_followed_through_execute_and_use_the_tools_by_name() {
    let api = Double::start(vec![
        tool_turn("c1", "read_file", &json!({"path": "src/a.rs"}), None),
        result_turn("a.rs is fine"),
        Reply::Hang,
    ])
    .await;
    let h = harness("code-subagent").await;
    enable_subagents(&h, &[("alpha", &api, KEY_A)], &["read", "execute"]).await;
    set_mode(&h, "code").await;
    let m = h.local_mcp();
    assert!(
        found(&m, "start a subagent")
            .await
            .contains(&"subagent_start".to_owned())
    );
    // The tool itself is not public, like every other native tool.
    let direct = m.call("subagent_start", json!({"task": "x"})).await;
    assert_eq!(direct["error"]["code"], -32602, "{direct}");
    // The scopes of a credential hold behind the facade too.
    let reader = h
        .ingress_scoped("tunnel:reader", "openai-tunnel", Some(vec![Category::Read]))
        .await;
    let args = json!({"task": "x"});
    let r = reader
        .call("execute", run_call("subagent_start", args))
        .await;
    assert!(is_error(&r) && text(&r).contains("Forbidden"), "{r}");
    assert!(h.log.prompts.lock().unwrap().is_empty());

    let start = json!({"task": "Read a.rs", "scopes": ["read", "execute"], "policy": {"paths": {"read": ["src/**"]}}});
    let r = m
        .call("execute", run_call("subagent_start", start.clone()))
        .await;
    assert!(!is_error(&r), "{}", text(&r));
    assert_eq!(h.log.prompts.lock().unwrap()[0]["tool"], "subagent_start");
    let id = structured(&r)["runId"].as_str().unwrap().to_owned();
    let r = m
        .call(
            "execute",
            run_call("subagent_wait", json!({"runIds": [id], "timeoutMs": 30000})),
        )
        .await;
    assert_eq!(
        structured(&r)["runs"][0]["result"]["text"],
        "a.rs is fine",
        "{r}"
    );
    assert_eq!(h.log.tools(), ["read_file"]);

    // The run is offered the native tools by name, not the facade, and none that its restrictions rule out.
    let tools = offered(&api.chats()[0]);
    assert!(tools.contains(&"read_file".to_owned()), "{tools:?}");
    for hidden in [
        "search",
        "execute",
        "run_command",
        "write_file",
        "subagent_start",
        "problem_trace",
    ] {
        assert!(!tools.contains(&hidden.to_owned()), "{hidden}");
    }

    let r = m.call("execute", run_call("subagent_start", start)).await;
    let id = structured(&r)["runId"].as_str().unwrap().to_owned();
    for (tool, args) in [
        ("subagent_get", json!({"runId": id})),
        ("subagent_list", json!({})),
        ("subagent_capacity", json!({})),
        ("subagent_cancel", json!({"runId": id})),
    ] {
        let r = m.call("execute", run_call(tool, args)).await;
        assert!(!is_error(&r), "{tool}: {}", text(&r));
    }
    assert_eq!(h.wait_end(&id).await["state"], "cancelled");
    h.shutdown().await;
}
