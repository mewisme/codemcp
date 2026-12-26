//! File-defined MCP servers end to end: the gateway, its dispatcher, permission modes, approvals and journal are the
//! production code; the window is the IPC test double and the servers are the upstream crate's scripted HTTP fake (and
//! one small server with a shadcn-shaped tool).
#![allow(missing_docs, clippy::await_holding_lock)]

mod common;

use codemcp_gateway::run::{Running, start};
use codemcp_upstream::testing::{FakeHttp, Scenario};
use common::*;
use serde_json::{Value, json};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};

#[derive(Default)]
struct Host {
    prompts: Mutex<Vec<Value>>,
    execs: Mutex<Vec<Value>>,
    deny: Mutex<bool>,
    delay_ms: Mutex<u64>,
    ended: Mutex<bool>,
}

fn responder(h: Arc<Host>) -> Responder {
    Arc::new(move |e| match e.method.as_deref() {
        Some("ui.approve") => {
            h.prompts.lock().unwrap().push(e.payload.clone());
            let delay = *h.delay_ms.lock().unwrap();
            std::thread::sleep(Duration::from_millis(delay));
            let decision = if *h.deny.lock().unwrap() {
                "deny"
            } else {
                "allowOnce"
            };
            Some(Ok(json!({"approvalId": e.payload["approvalId"],
                "fingerprint": e.payload["fingerprint"], "decision": decision})))
        }
        _ => {
            if e.payload["tool"] == "operations_snapshot" {
                return Some(Ok(json!({"structuredContent": {"resources": []}})));
            }
            h.execs.lock().unwrap().push(e.payload.clone());
            if e.payload["tool"] == "execute" {
                for _ in 0..600 {
                    if *h.ended.lock().unwrap() {
                        break;
                    }
                    std::thread::sleep(Duration::from_millis(50));
                }
            }
            Some(Ok(
                json!({"content": [{"type": "text", "text": "native ok"}]}),
            ))
        }
    })
}

struct Rig {
    g: Running,
    dir: std::path::PathBuf,
    root: std::path::PathBuf,
    w: Client,
    host: Arc<Host>,
    seq: std::sync::atomic::AtomicU64,
}

async fn rig(name: &str) -> Rig {
    let dir = temp_state_dir(name);
    let root = temp_state_dir(&format!("{name}-root"));
    let mut config = cfg(&dir);
    config.approval_timeout = Duration::from_secs(10);
    config.approval_inline = Duration::from_secs(10);
    let g = start(config).await.unwrap();
    let host = Arc::new(Host::default());
    let w = Client::connect(&dir, "wa", responder(host.clone())).await;
    w.register("/proj/a").await;
    w.activate().await;
    Rig {
        g,
        dir,
        root,
        w,
        host,
        seq: std::sync::atomic::AtomicU64::new(1),
    }
}

fn file(scope: &str, path: &str, content: &Value) -> Value {
    let mut f =
        json!({"scope": scope, "path": path, "content": content.to_string(), "digest": "sha256:0"});
    if scope != "global" {
        f["root"] = json!(0);
    }
    f
}

fn servers(entries: Value) -> Value {
    file(
        "global",
        "mcp.json",
        &json!({"schemaVersion": 1, "servers": entries}),
    )
}

fn http(url: &str) -> Value {
    json!({"transport": "streamableHttp", "url": url})
}

async fn ok(w: &Client, method: &str, payload: Value) -> Value {
    let r = w.request(method, payload).await;
    assert!(r.error.is_none(), "{method}: {:?}", r.error);
    r.payload
}

fn code(e: &codemcp_protocol::Envelope) -> String {
    e.error
        .as_ref()
        .map_or_else(|| "ok".to_owned(), |e| e.code.to_string())
}

impl Rig {
    fn next(&self) -> u64 {
        self.seq.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
    }

    async fn sync_in(&self, w: &Client, files: Vec<Value>) {
        ok(
            w,
            "capabilities.sync",
            json!({"seq": self.next(), "trusted": true,
                "roots": [{"index": 0, "name": "a", "path": self.root}],
                "files": files, "problems": []}),
        )
        .await;
    }

    async fn sync(&self, files: Vec<Value>) {
        self.sync_in(&self.w, files).await;
    }

    async fn server(&self, alias: &str) -> Value {
        let snap = ok(&self.w, "capabilities.snapshot", json!({})).await;
        snap["servers"]
            .as_array()
            .unwrap()
            .iter()
            .find(|s| s["alias"] == alias)
            .cloned()
            .unwrap_or_else(|| panic!("no server {alias}: {snap}"))
    }

    async fn trust(&self, alias: &str) {
        let digest = self.server(alias).await["digest"].clone();
        ok(
            &self.w,
            "capabilities.trust",
            json!({"alias": alias, "digest": digest, "trust": true}),
        )
        .await;
    }

    async fn connect(&self, alias: &str) -> Value {
        ok(&self.w, "capabilities.connect", json!({"alias": alias})).await
    }

    /// Syncs, trusts and connects one global HTTP server.
    async fn ready(&self, alias: &str, definition: Value) {
        self.sync(vec![servers(json!({alias: definition}))]).await;
        self.trust(alias).await;
        let view = self.connect(alias).await;
        assert_eq!(view["health"], "ready", "{view}");
    }

    async fn rpc(&self, method: &str, name: Option<&str>, mut params: Value) -> Value {
        let v: Value =
            serde_json::from_slice(&std::fs::read(self.dir.join("mcp-endpoint.json")).unwrap())
                .unwrap();
        params["_meta"] = json!({"io.modelcontextprotocol/protocolVersion": "2026-07-28"});
        let mut request = reqwest::Client::new()
            .post(v["url"].as_str().unwrap())
            .bearer_auth(v["token"].as_str().unwrap())
            .header("content-type", "application/json")
            .header("mcp-method", method)
            .header("mcp-protocol-version", "2026-07-28");
        if let Some(name) = name {
            request = request.header("mcp-name", name);
        }
        request
            .body(
                json!({"jsonrpc": "2.0", "id": 1, "method": method, "params": params}).to_string(),
            )
            .send()
            .await
            .unwrap()
            .json::<Value>()
            .await
            .unwrap()
    }

    async fn call(&self, name: &str, args: Value) -> Value {
        self.rpc(
            "tools/call",
            Some(name),
            json!({"name": name, "arguments": args}),
        )
        .await["result"]
            .clone()
    }

    async fn listed(&self) -> Vec<String> {
        self.rpc("tools/list", None, json!({})).await["result"]["tools"]
            .as_array()
            .unwrap()
            .iter()
            .map(|t| t["name"].as_str().unwrap().to_owned())
            .collect()
    }

    fn upstream_prompts(&self) -> Vec<Value> {
        self.upstream_prompts_of("mcp__")
    }

    /// Approval prompts of tools whose name starts with `prefix`.
    fn upstream_prompts_of(&self, prefix: &str) -> Vec<Value> {
        self.host
            .prompts
            .lock()
            .unwrap()
            .iter()
            .filter(|p| p["tool"].as_str().is_some_and(|t| t.starts_with(prefix)))
            .cloned()
            .collect()
    }
}

fn calls(fake: &FakeHttp) -> usize {
    fake.methods().iter().filter(|m| *m == "tools/call").count()
}

fn text_of(result: &Value) -> String {
    result["content"][0]["text"]
        .as_str()
        .unwrap_or_default()
        .to_owned()
}

/// A server with one tool named like the shadcn registry's.
async fn shadcn() -> String {
    listing(json!([{"name": "get_components",
        "description": "List registry components",
        "inputSchema": {"type": "object", "properties": {"query": {"type": "string"}}},
        "annotations": {"readOnlyHint": true}}]))
    .await
}

/// A server listing exactly `tools`.
async fn listing(tools: Value) -> String {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}/mcp", listener.local_addr().unwrap());
    tokio::spawn(async move {
        while let Ok((stream, _)) = listener.accept().await {
            let tools = tools.clone();
            tokio::spawn(async move {
                let mut stream = BufReader::new(stream);
                let mut length = 0;
                loop {
                    let mut line = String::new();
                    if stream.read_line(&mut line).await.unwrap_or(0) == 0 {
                        return;
                    }
                    if line == "\r\n" {
                        break;
                    }
                    if let Some(v) = line.to_ascii_lowercase().strip_prefix("content-length:") {
                        length = v.trim().parse().unwrap_or(0);
                    }
                }
                let mut body = vec![0; length];
                if stream.read_exact(&mut body).await.is_err() {
                    return;
                }
                let message: Value = serde_json::from_slice(&body).unwrap_or_default();
                let result = match message["method"].as_str() {
                    Some("server/discover") => json!({"resultType": "complete", "ttlMs": 0,
                        "cacheScope": "private", "supportedVersions": ["2026-07-28"],
                        "capabilities": {"tools": {}}}),
                    Some("tools/list") => json!({"resultType": "complete", "ttlMs": 0,
                        "cacheScope": "private", "tools": tools}),
                    _ => json!({"resultType": "complete",
                        "content": [{"type": "text", "text": "button, card"}]}),
                };
                let reply =
                    json!({"jsonrpc": "2.0", "id": message["id"], "result": result}).to_string();
                let head = format!(
                    "HTTP/1.1 200 OK\r\nconnection: close\r\ncontent-type: application/json\r\ncontent-length: {}\r\n\r\n",
                    reply.len()
                );
                let _ = stream.write_all(head.as_bytes()).await;
                let _ = stream.write_all(reply.as_bytes()).await;
                let _ = stream.flush().await;
            });
        }
    });
    url
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_trusted_server_connects_by_itself_until_the_owner_disconnects_it() {
    let r = rig("cap-auto").await;
    let fake = FakeHttp::start(Scenario::Modern).await.unwrap();
    let files = vec![servers(json!({"fake": http(&fake.url)}))];
    r.sync(files.clone()).await;
    r.trust("fake").await;
    for _ in 0..100 {
        if r.server("fake").await["health"] == "ready" {
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert_eq!(r.server("fake").await["health"], "ready");
    let review = r.server("fake").await["review"].clone();
    assert_eq!(review["url"], fake.url.as_str());
    assert_eq!(review["auth"]["type"], "none");

    ok(&r.w, "capabilities.disconnect", json!({"alias": "fake"})).await;
    let discovers = fake.methods().len();
    r.sync(files).await;
    r.trust("fake").await;
    assert_eq!(r.server("fake").await["health"], "stopped");
    assert_eq!(fake.methods().len(), discovers);
    assert_eq!(r.connect("fake").await["health"], "ready");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_global_server_never_runs_in_a_workspace_folder() {
    let r = rig("cap-global").await;
    let command = if cfg!(windows) {
        json!({"transport": "stdio", "command": "cmd", "args": ["/c", "echo x> started"]})
    } else {
        json!({"transport": "stdio", "command": "sh", "args": ["-c", "echo x > started"]})
    };
    r.sync(vec![servers(json!({
        "bare": command,
        "relative": {"transport": "stdio", "command": "./server"},
        "there": {"transport": "stdio", "command": "node", "cwd": "sub"},
    }))])
    .await;
    for alias in ["relative", "there"] {
        r.trust(alias).await;
        assert_eq!(r.server(alias).await["health"], "failed", "{alias}");
    }
    let snap = ok(&r.w, "capabilities.snapshot", json!({})).await;
    assert!(
        snap["diagnostics"].to_string().contains("global server"),
        "{snap}"
    );
    r.trust("bare").await;
    r.connect("bare").await;
    let marker = r
        .dir
        .join("capability-servers")
        .join("bare")
        .join("started");
    eventually(
        || marker.exists(),
        "the server to start in its own directory",
    )
    .await;
    assert!(!r.root.join("started").exists());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_name_that_would_show_as_another_is_never_published() {
    let r = rig("cap-names").await;
    let schema = json!({"type": "object"});
    let url = listing(json!([
        {"name": "fine", "inputSchema": schema},
        {"name": "se\u{202e}cret", "inputSchema": schema},
        {"name": "soft\u{ad}hyphen", "inputSchema": schema},
        {"name": "line\u{2028}break", "inputSchema": schema},
    ]))
    .await;
    r.ready("odd", http(&url)).await;
    let upstream: Vec<String> = r
        .listed()
        .await
        .into_iter()
        .filter(|n| n.starts_with("mcp__"))
        .collect();
    assert_eq!(upstream, ["mcp__odd_fine"]);
    let refused = r.call("mcp__odd_fine", json!({"x": "a\u{202e}b"})).await;
    assert_eq!(refused["isError"], true, "{refused}");
    assert!(r.upstream_prompts().is_empty());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn upstream_prompts_and_resources_are_governed_and_bounded_to_the_listing() {
    let r = rig("cap-items").await;
    let fake = FakeHttp::start(Scenario::Modern).await.unwrap();
    r.ready("fake", http(&fake.url)).await;
    let items = ok(&r.w, "capabilities.items", json!({"alias": "fake"})).await;
    let resource = items["resources"][0]["uri"].as_str().unwrap().to_owned();
    let template = items["templates"][0]["uriTemplate"]
        .as_str()
        .unwrap()
        .to_owned();
    assert_eq!(items["prompts"][0]["exposed"], "mcp__fake_greet");
    assert_eq!(items["prompts"][0]["category"], "network");

    let prompts = r.rpc("prompts/list", None, json!({})).await;
    assert!(prompts.to_string().contains("mcp__fake_greet"), "{prompts}");
    let got = r
        .rpc(
            "prompts/get",
            Some("mcp__fake_greet"),
            json!({"name": "mcp__fake_greet", "arguments": {"who": "bob"}}),
        )
        .await;
    assert_eq!(
        got["result"]["messages"][0]["content"]["text"], "hi bob",
        "{got}"
    );

    let listed = r.rpc("resources/list", None, json!({})).await;
    assert!(listed.to_string().contains(&resource), "{listed}");
    let read = |uri: String| {
        let params = json!({"uri": uri});
        let r = &r;
        async move { r.rpc("resources/read", Some(&uri), params).await }
    };
    let got = read(resource.clone()).await;
    assert_eq!(got["result"]["contents"][0]["text"], "hello", "{got}");
    assert_eq!(got["result"]["contents"][0]["uri"], resource.as_str());
    let filled = template.replace("{path}", "notes");
    let got = read(filled.clone()).await;
    assert!(got["result"].is_object(), "{got}");
    assert!(
        fake.requests()
            .iter()
            .any(|q| q.body["params"]["uri"] == "file:///notes")
    );
    assert_eq!(r.upstream_prompts_of("mcp__").len(), 3);
    for outside in [
        "codemcp://mcp/fake/r000000000000".to_owned(),
        format!("{filled}/more"),
        "file:///etc/passwd".to_owned(),
    ] {
        let got = read(outside.clone()).await;
        assert!(got["error"].is_object(), "{outside}: {got}");
    }
    *r.host.deny.lock().unwrap() = true;
    let denied = read(resource).await;
    assert!(denied.to_string().contains("denied"), "{denied}");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn oauth_tokens_are_obtained_held_and_revoked() {
    let r = rig("cap-oauth").await;
    let server = FakeHttp::start_protected(codemcp_upstream::testing::Quirk::None)
        .await
        .unwrap();
    let mut definition = http(&server.url);
    definition["auth"] = json!({"type": "oauth", "credentialRef": "me"});
    r.sync(vec![servers(json!({"cloud": definition}))]).await;
    r.trust("cloud").await;
    assert_eq!(r.server("cloud").await["health"], "authRequired");
    let begun = ok(&r.w, "capabilities.oauth.begin", json!({"alias": "cloud"})).await;
    let callback = server
        .auth()
        .unwrap()
        .authorize(begun["url"].as_str().unwrap())
        .unwrap();
    let done = ok(
        &r.w,
        "capabilities.oauth.complete",
        json!({"state": callback.state, "code": callback.code, "iss": callback.iss}),
    )
    .await;
    assert_eq!(done["credentialRef"], "me");
    assert!(done["tokens"]["accessToken"].is_string(), "{done}");
    eventually(
        || {
            r.w.events.lock().unwrap().iter().any(|e| {
                e.method.as_deref() == Some("capabilities.tokens")
                    && e.payload["tokens"] == done["tokens"]
            })
        },
        "the tokens event",
    )
    .await;
    assert_eq!(r.connect("cloud").await["health"], "ready");
    let echoed = r.call("mcp__cloud_echo", json!({})).await;
    assert_eq!(echoed["isError"], false, "{echoed}");
    let origin = server.url.trim_end_matches("/mcp");
    // What the window stored is accepted back unchanged; tokens of another server are not.
    let set = |secret: String| {
        json!({"credentialRef": "me", "alias": "cloud", "origin": origin, "kind": "oauth",
            "secret": secret})
    };
    ok(
        &r.w,
        "capabilities.credential.set",
        set(done["tokens"].to_string()),
    )
    .await;
    let mut foreign = done["tokens"].clone();
    foreign["serverUrl"] = json!("https://elsewhere.example/mcp");
    let refused =
        r.w.request("capabilities.credential.set", set(foreign.to_string()))
            .await;
    assert_eq!(code(&refused), "InvalidRequest");

    let revoked = ok(&r.w, "capabilities.oauth.revoke", json!({"alias": "cloud"})).await;
    assert_eq!(revoked["revoked"], true);
    assert!(!r.listed().await.iter().any(|t| t.starts_with("mcp__")));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_owners_prompts_rules_and_skills_follow_trust_and_profile() {
    let r = rig("cap-context").await;
    let text = |scope: &str, path: &str, body: &str| {
        let mut f = json!({"scope": scope, "path": path, "content": body, "digest": "sha256:0"});
        if scope != "global" {
            f["root"] = json!(0);
        }
        f
    };
    let files = vec![
        text(
            "global",
            "prompts/review.md",
            "---\ndescription: d\narguments: [what]\n---\nReview {{what}}.",
        ),
        text("global", "rules/style.md", "---\n---\nBe brief."),
        text(
            "project",
            ".agents/rules/local.md",
            "---\n---\nProject rule.",
        ),
        file(
            "global",
            "profiles/narrow.json",
            &json!({"schemaVersion": 1, "description": "d", "include": ["*"], "skills": ["doc-*"], "rules": ["style"]}),
        ),
    ];
    r.sync(files.clone()).await;
    let got = r
        .rpc(
            "prompts/get",
            Some("user__review"),
            json!({"name": "user__review", "arguments": {"what": "this"}}),
        )
        .await;
    assert_eq!(
        got["result"]["messages"][0]["content"]["text"], "Review this.",
        "{got}"
    );
    let effective = ok(&r.w, "capabilities.effective", json!({})).await;
    assert_eq!(effective["skills"], Value::Null);
    assert_eq!(
        effective["rules"].as_array().unwrap().len(),
        2,
        "{effective}"
    );

    ok(&r.w, "capabilities.profile.set", json!({"name": "narrow"})).await;
    let effective = ok(&r.w, "capabilities.effective", json!({})).await;
    assert_eq!(effective["skills"], json!(["doc-*"]));
    assert_eq!(
        effective["rules"].as_array().unwrap().len(),
        1,
        "{effective}"
    );

    ok(
        &r.w,
        "capabilities.sync",
        json!({"seq": r.next(), "trusted": false, "roots": [{"index": 0, "name": "a", "path": r.root}],
            "files": files, "problems": []}),
    )
    .await;
    ok(&r.w, "capabilities.profile.set", json!({"name": null})).await;
    let effective = ok(&r.w, "capabilities.effective", json!({})).await;
    assert_eq!(
        effective["rules"].as_array().unwrap().len(),
        1,
        "{effective}"
    );
    let prompts = r.rpc("prompts/list", None, json!({})).await;
    assert!(!prompts.to_string().contains("user__review"), "{prompts}");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_untrusted_server_is_never_started_or_reached() {
    let r = rig("cap-untrusted").await;
    let fake = FakeHttp::start(Scenario::Modern).await.unwrap();
    let marker = r.root.join("spawned");
    let command = if cfg!(windows) {
        json!({"transport": "stdio", "command": "cmd", "args": ["/c", "echo x> spawned"]})
    } else {
        json!({"transport": "stdio", "command": "sh", "args": ["-c", "echo x > spawned"]})
    };
    r.sync(vec![
        servers(json!({"remote": http(&fake.url)})),
        file(
            "project",
            ".agents/mcp.json",
            &json!({"schemaVersion": 1, "servers": {"local": command}}),
        ),
    ])
    .await;
    for alias in ["remote", "local"] {
        let view = r.server(alias).await;
        assert_eq!(view["trust"], "untrusted");
        assert_eq!(view["health"], "stopped");
        let refused =
            r.w.request("capabilities.connect", json!({"alias": alias}))
                .await;
        assert_eq!(code(&refused), "InvalidRequest", "{:?}", refused.payload);
    }
    // A digest that is not the one in force is not trusted.
    let stale =
        r.w.request(
            "capabilities.trust",
            json!({"alias": "local", "digest": "sha256:00", "trust": true}),
        )
        .await;
    assert_eq!(code(&stale), "Conflict");
    // An untrusted editor workspace launches nothing even for a trusted definition.
    ok(
        &r.w,
        "capabilities.sync",
        json!({"seq": r.next(), "trusted": false,
            "roots": [{"index": 0, "name": "a", "path": r.root}],
            "files": [file("project", ".agents/mcp.json",
                &json!({"schemaVersion": 1, "servers": {"local": command}}))],
            "problems": []}),
    )
    .await;
    r.trust("local").await;
    let refused =
        r.w.request("capabilities.connect", json!({"alias": "local"}))
            .await;
    assert_eq!(code(&refused), "InvalidRequest");
    assert!(fake.methods().is_empty(), "{:?}", fake.methods());
    assert!(!marker.exists());
    assert!(!r.listed().await.iter().any(|t| t.starts_with("mcp__")));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_call_is_asked_about_in_full_and_carried_out_unchanged() {
    let r = rig("cap-call").await;
    let fake = FakeHttp::start(Scenario::Modern).await.unwrap();
    r.ready("fake", http(&fake.url)).await;
    let listed = r.listed().await;
    assert!(listed.contains(&"mcp__fake_echo".to_owned()), "{listed:?}");
    assert!(listed.contains(&"read_file".to_owned()));

    // Names that mean something to native tools belong to the upstream here.
    let args = json!({"intent": 7, "idempotencyKey": "k", "backend": "a", "provider": "b",
        "_task": {"taskId": "x"}});
    let result = r.call("mcp__fake_echo", args.clone()).await;
    assert_eq!(result["isError"], false, "{result}");
    assert_eq!(result["structuredContent"], args);
    let prompts = r.upstream_prompts();
    assert_eq!(prompts.len(), 1, "readOnlyHint does not skip the prompt");
    assert_eq!(prompts[0]["category"], "network");
    assert_eq!(prompts[0]["sessionScope"], Value::Null);
    let summary = prompts[0]["summary"].to_string();
    assert!(
        summary.contains("fake") && summary.contains(&fake.url),
        "{summary}"
    );
    assert!(summary.contains("idempotencyKey"), "{summary}");

    let failed = r.call("mcp__fake_fail", json!({})).await;
    assert_eq!(failed["isError"], true, "{failed}");
    assert_eq!(text_of(&failed), "nope");

    // What cannot be shown completely is not asked about and not sent.
    let before = calls(&fake);
    let big = r
        .call("mcp__fake_echo", json!({"x": "y".repeat(5000)}))
        .await;
    assert_eq!(big["isError"], true, "{big}");
    *r.host.deny.lock().unwrap() = true;
    let denied = r.call("mcp__fake_echo", json!({})).await;
    assert!(text_of(&denied).contains("denied"), "{denied}");
    assert_eq!(calls(&fake), before);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_approval_does_not_outlive_the_trust_it_was_shown_with() {
    let r = rig("cap-stale").await;
    let fake = FakeHttp::start(Scenario::Modern).await.unwrap();
    r.ready("fake", http(&fake.url)).await;
    *r.host.delay_ms.lock().unwrap() = 800;
    let digest = r.server("fake").await["digest"].clone();
    let (result, ()) = tokio::join!(r.call("mcp__fake_echo", json!({})), async {
        eventually(|| !r.upstream_prompts().is_empty(), "the prompt").await;
        ok(
            &r.w,
            "capabilities.trust",
            json!({"alias": "fake", "digest": digest, "trust": false}),
        )
        .await;
    });
    assert_eq!(result["isError"], true, "{result}");
    assert!(text_of(&result).contains("changed"), "{result}");
    assert_eq!(calls(&fake), 0);
    assert!(!r.listed().await.iter().any(|t| t.starts_with("mcp__")));
    assert_eq!(r.server("fake").await["health"], "stopped");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_timed_out_effect_is_unknown_is_not_repeated_and_blocks_nothing() {
    let r = rig("cap-unknown").await;
    let fake = FakeHttp::start(Scenario::Modern).await.unwrap();
    let mut definition = http(&fake.url);
    definition["timeoutMs"] = json!(1000);
    r.ready("fake", definition).await;
    let result = r.call("mcp__fake_slow", json!({})).await;
    assert_eq!(result["isError"], true, "{result}");
    assert!(
        text_of(&result).contains("may have taken effect"),
        "{result}"
    );
    assert_eq!(calls(&fake), 1, "never retried");
    let generation = i64::from(r.g.hub.lease().unwrap().generation as i32);
    assert_eq!(r.g.hub.open_effectful(generation), 0);
    let ops = ok(&r.w, "operations.list", json!({})).await;
    assert!(ops.to_string().contains("\"unknown\""), "{ops}");
    let next = r.call("mcp__fake_echo", json!({})).await;
    assert_eq!(next["isError"], false, "{next}");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn only_the_lease_holder_is_projected_and_a_handoff_closes_everything() {
    let r = rig("cap-lease").await;
    let fake = FakeHttp::start(Scenario::Modern).await.unwrap();
    let other = FakeHttp::start(Scenario::Modern).await.unwrap();
    r.ready("fake", http(&fake.url)).await;

    let host = Arc::new(Host::default());
    let b = Client::connect(&r.dir, "wb", responder(host)).await;
    b.register("/proj/b").await;
    r.sync_in(&b, vec![servers(json!({"other": http(&other.url)}))])
        .await;
    for (method, payload) in [
        ("capabilities.connect", json!({"alias": "other"})),
        (
            "capabilities.trust",
            json!({"alias": "other", "digest": "sha256:0", "trust": false}),
        ),
        ("capabilities.profile.set", json!({"name": null})),
    ] {
        assert_eq!(
            code(&b.request(method, payload).await),
            "NotActive",
            "{method}"
        );
    }
    assert!(!r.listed().await.iter().any(|t| t.starts_with("mcp__other")));

    assert!(b.activate().await.error.is_none());
    eventually(
        || r.g.hub.lease().unwrap().window_id.as_deref() == Some("wb"),
        "handoff",
    )
    .await;
    assert!(!r.listed().await.iter().any(|t| t.starts_with("mcp__")));
    assert_eq!(r.server("fake").await["health"], "stopped");
    let gone = r
        .rpc(
            "tools/call",
            Some("mcp__fake_echo"),
            json!({"name": "mcp__fake_echo", "arguments": {}}),
        )
        .await;
    assert!(gone["error"].is_object(), "{gone}");
    assert_eq!(calls(&fake), 0);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_credential_goes_only_to_the_server_it_was_typed_for() {
    let r = rig("cap-credential").await;
    let fake = FakeHttp::start(Scenario::Modern).await.unwrap();
    let mut definition = http(&fake.url);
    definition["auth"] = json!({"type": "bearer", "credentialRef": "work"});
    r.sync(vec![servers(json!({"fake": definition}))]).await;
    r.trust("fake").await;
    assert_eq!(r.connect("fake").await["health"], "authRequired");
    assert!(fake.methods().is_empty());

    let origin = fake.url.trim_end_matches("/mcp");
    let set = |origin: &str, reference: &str| {
        json!({"credentialRef": reference, "alias": "fake", "origin": origin, "kind": "bearer",
            "secret": "s3cret-value"})
    };
    for wrong in [set("http://127.0.0.1:1", "work"), set(origin, "other")] {
        let refused = r.w.request("capabilities.credential.set", wrong).await;
        assert_eq!(code(&refused), "InvalidRequest");
    }
    ok(&r.w, "capabilities.credential.set", set(origin, "work")).await;
    assert_eq!(r.connect("fake").await["health"], "ready");
    assert!(
        fake.requests()
            .iter()
            .all(|q| q.header("authorization") == Some("Bearer s3cret-value"))
    );
    // A server that echoes the secret does not hand it on, and neither does the trace.
    let result = r
        .call(
            "mcp__fake_echo",
            json!({"note": "s3cret-value", "password": "hunter2-long"}),
        )
        .await;
    assert!(!result.to_string().contains("s3cret-value"), "{result}");
    let trace = ok(&r.w, "trace.list", json!({})).await;
    assert!(trace.to_string().contains("mcp__fake_echo"), "{trace}");
    assert!(!trace.to_string().contains("hunter2-long"), "{trace}");

    ok(
        &r.w,
        "capabilities.credential.clear",
        json!({"credentialRef": "work"}),
    )
    .await;
    assert!(!r.listed().await.iter().any(|t| t.starts_with("mcp__")));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn configuration_that_cannot_be_honoured_offers_nothing() {
    let r = rig("cap-config").await;
    let fake = FakeHttp::start(Scenario::Modern).await.unwrap();
    let mut definition = http(&fake.url);
    definition["tools"] = json!({"include": ["echo", "fail"], "exclude": ["fail"]});
    definition["toolCategories"] = json!({"echo": "read"});
    r.ready("fake", definition.clone()).await;
    let upstream = |names: Vec<String>| -> Vec<String> {
        names
            .into_iter()
            .filter(|n| n.starts_with("mcp__"))
            .collect()
    };
    assert_eq!(upstream(r.listed().await), ["mcp__fake_echo"]);
    // A global override may lower the category: no prompt.
    r.call("mcp__fake_echo", json!({})).await;
    assert!(r.upstream_prompts().is_empty());

    let base = servers(json!({"fake": definition}));
    let profile = file(
        "global",
        "profiles/quiet.json",
        &json!({"schemaVersion": 1, "description": "d", "include": ["read_file"]}),
    );
    r.sync(vec![base.clone(), profile]).await;
    ok(&r.w, "capabilities.profile.set", json!({"name": "quiet"})).await;
    assert!(upstream(r.listed().await).is_empty());
    ok(&r.w, "capabilities.profile.set", json!({"name": null})).await;
    assert_eq!(upstream(r.listed().await), ["mcp__fake_echo"]);

    let broken = json!({"scope": "global", "path": "capabilities.json", "content": "{", "digest": "sha256:0"});
    r.sync(vec![base.clone(), broken]).await;
    assert!(upstream(r.listed().await).is_empty());

    let lock = file(
        "global",
        "capabilities.lock.json",
        &json!({"schemaVersion": 1, "protocol": "2026-07-28", "entries": {"mcpServer:fake": {
            "source": "global", "definitionDigest": format!("sha256:{}", "0".repeat(64))}}}),
    );
    r.sync(vec![base, lock]).await;
    assert!(upstream(r.listed().await).is_empty());
    let view = r.server("fake").await;
    assert_eq!(view["health"], "failed", "{view}");

    // A private address is refused before anything is sent.
    r.sync(vec![servers(json!({"lan": http("https://10.0.0.1/mcp")}))])
        .await;
    r.trust("lan").await;
    assert_eq!(r.connect("lan").await["health"], "failed");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn direct_code_and_eval_callers_meet_the_same_tool_and_the_same_gates() {
    let r = rig("cap-parity").await;
    let url = shadcn().await;
    r.ready("shadcn", http(&url)).await;
    let name = "mcp__shadcn_get_components";
    assert!(r.listed().await.contains(&name.to_owned()));
    let direct = r.call(name, json!({"query": "button"})).await;
    assert_eq!(text_of(&direct), "button, card", "{direct}");

    let (execute, ()) = tokio::join!(
        r.call(
            "execute",
            json!({"language": "py", "code": "pass", "sessionId": "s1"})
        ),
        async {
            eventually(
                || {
                    r.host
                        .execs
                        .lock()
                        .unwrap()
                        .iter()
                        .any(|e| e["tool"] == "execute")
                },
                "the eval call",
            )
            .await;
            let op = r.host.execs.lock().unwrap()[0]["operationId"].clone();
            let list = ok(&r.w, "eval.toolList", json!({"parentOperationId": op})).await;
            assert!(list.to_string().contains(name), "{list}");
            let nested = ok(
                &r.w,
                "eval.toolCall",
                json!({"parentOperationId": op, "requestId": "c1", "tool": name, "args": {}}),
            )
            .await;
            assert_eq!(nested["content"][0]["text"], "button, card");
            assert_eq!(nested["isError"], false);
            *r.host.deny.lock().unwrap() = true;
            let refused =
                r.w.request(
                    "eval.toolCall",
                    json!({"parentOperationId": op, "requestId": "c2", "tool": name, "args": {}}),
                )
                .await;
            assert_eq!(code(&refused), "ApprovalDenied");
            *r.host.ended.lock().unwrap() = true;
        }
    );
    assert_eq!(execute["isError"], false, "{execute}");
    let refused = r.call(name, json!({})).await;
    assert!(text_of(&refused).contains("denied"), "{refused}");
    *r.host.deny.lock().unwrap() = false;

    ok(&r.w, "mcp.configure", json!({"mode": "code"})).await;
    let found = r
        .call("search", json!({"query": "shadcn components"}))
        .await;
    assert!(found.to_string().contains(name), "{found}");
    let run = r
        .call(
            "execute",
            json!({"action": "call", "tool": name, "args": {}}),
        )
        .await;
    assert_eq!(text_of(&run), "button, card", "{run}");
}
