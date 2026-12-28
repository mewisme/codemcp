//! File-defined MCP servers end to end: the gateway, its dispatcher, permission modes, approvals and journal are the
//! production code; the window is the IPC test double and the servers are the upstream crate's scripted HTTP fake (and
//! one small server with a shadcn-shaped tool).
#![allow(missing_docs, clippy::await_holding_lock)]

use crate::common::*;
use codemcp_gateway::run::Running;
use codemcp_upstream::testing::{FakeHttp, Scenario};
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
            if e.payload["tool"] == "skill_list" {
                return Some(Ok(
                    json!({"content": [], "structuredContent": {"count": 2, "skills": [
                    {"name": "doc-a", "scope": "project", "location": "a", "description": "A"},
                    {"name": "deploy", "scope": "project", "location": "b", "description": "B"}]}}),
                ));
            }
            let text = "native ok";
            Some(Ok(json!({"content": [{"type": "text", "text": text}]})))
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
    rig_with(name, Duration::from_secs(10)).await
}

async fn rig_with(name: &str, transfer_deadline: Duration) -> Rig {
    rig_cfg(name, |c| c.transfer_deadline = transfer_deadline).await
}

async fn rig_cfg(name: &str, change: impl FnOnce(&mut codemcp_gateway::config::Config)) -> Rig {
    let dir = temp_state_dir(name);
    let root = temp_state_dir(&format!("{name}-root"));
    let mut config = cfg(&dir);
    config.approval_timeout = Duration::from_secs(10);
    config.approval_inline = Duration::from_secs(10);
    change(&mut config);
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
    serving(Arc::new(Mutex::new(tools))).await
}

/// A server listing whatever `tools` holds when asked. Its tool `patient` answers after a while.
async fn serving(tools: Arc<Mutex<Value>>) -> String {
    offering(tools, json!([])).await
}

/// Like [`serving`], with resources as well.
async fn offering(tools: Arc<Mutex<Value>>, resources: Value) -> String {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}/mcp", listener.local_addr().unwrap());
    tokio::spawn(async move {
        while let Ok((stream, _)) = listener.accept().await {
            let tools = tools.lock().unwrap().clone();
            let resources = resources.clone();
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
                if message["params"]["name"] == "patient" {
                    tokio::time::sleep(Duration::from_millis(1500)).await;
                }
                let result = match message["method"].as_str() {
                    Some("server/discover") => json!({"resultType": "complete", "ttlMs": 0,
                        "cacheScope": "private", "supportedVersions": ["2026-07-28"],
                        "capabilities": {"tools": {}, "resources": {}}}),
                    Some("tools/list") => json!({"resultType": "complete", "ttlMs": 1,
                        "cacheScope": "private", "tools": tools}),
                    Some("resources/list") => json!({"resultType": "complete", "ttlMs": 1,
                        "cacheScope": "private", "resources": resources}),
                    Some("resources/templates/list") => json!({"resultType": "complete",
                        "ttlMs": 1, "cacheScope": "private", "resourceTemplates": []}),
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
async fn looking_at_a_server_that_was_never_started_creates_nothing() {
    let r = rig("cap-look").await;
    let command = if cfg!(windows) { "cmd" } else { "sh" };
    r.sync(vec![servers(
        json!({"idle": {"transport": "stdio", "command": command}}),
    )])
    .await;
    // Disconnected by the owner before it is trusted, so it is ready to start and is not started.
    ok(&r.w, "capabilities.disconnect", json!({"alias": "idle"})).await;
    r.trust("idle").await;
    let view = r.server("idle").await;
    assert_eq!(view["trust"], "trusted", "{view}");
    assert_eq!(view["health"], "stopped", "{view}");
    assert!(!r.dir.join("capability-servers").exists());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_project_server_starts_in_a_directory_created_after_the_sync() {
    let r = rig("cap-later").await;
    let (command, args) = if cfg!(windows) {
        ("cmd", ["/c", "echo x> started"])
    } else {
        ("sh", ["-c", "echo x > started"])
    };
    r.sync(vec![file(
        "project",
        ".agents/mcp.json",
        &json!({"schemaVersion": 1, "servers": {"late": {
            "transport": "stdio", "command": command, "args": args, "cwd": "later"}}}),
    )])
    .await;
    r.trust("late").await;
    let view = r.server("late").await;
    assert_eq!(view["health"], "failed", "{view}");
    assert_eq!(view["reason"], "the working directory does not exist");
    let refused =
        r.w.request("capabilities.connect", json!({"alias": "late"}))
            .await;
    assert_eq!(code(&refused), "InvalidRequest");

    std::fs::create_dir(r.root.join("later")).unwrap();
    r.connect("late").await;
    let marker = r.root.join("later").join("started");
    eventually(|| marker.exists(), "the server to start in its directory").await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_long_list_of_resources_is_read_page_by_page() {
    let r = rig("cap-pages").await;
    let resources: Vec<Value> = (0..512)
        .map(|i| {
            json!({"uri": format!("file:///{i}"), "name": format!("r{i}"),
                "description": "d".repeat(2000)})
        })
        .collect();
    let url = offering(Arc::new(Mutex::new(json!([]))), json!(resources)).await;
    r.ready("many", http(&url)).await;
    let mut found = std::collections::BTreeSet::new();
    let (mut pages, mut payload) = (0, json!({}));
    loop {
        let page = ok(&r.w, "capabilities.items", payload).await;
        pages += 1;
        assert!(page.to_string().len() < codemcp_protocol::MAX_FRAME_BYTES);
        for item in page["resources"].as_array().unwrap() {
            assert!(
                found.insert(item["original"].as_str().unwrap().to_owned()),
                "{item}"
            );
        }
        let Some(cursor) = page["nextCursor"].as_str() else {
            break;
        };
        payload = json!({"cursor": cursor});
    }
    assert_eq!(found.len(), 512);
    assert!(pages > 1);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn broken_settings_hide_tools_however_many_other_mistakes_there_are() {
    let r = rig("cap-noise").await;
    let mut noisy = json!({"transport": "stdio", "command": "x"});
    for i in 0..2000 {
        noisy[format!("x{i}")] = json!(1);
    }
    r.sync(vec![
        file(
            "project",
            ".agents/mcp.json",
            &json!({"schemaVersion": 1, "servers": {"a": noisy}}),
        ),
        text_file("capabilities.json", "{"),
    ])
    .await;
    let listed = r.listed().await;
    assert!(!listed.iter().any(|t| t == "read_file"), "{listed:?}");
    assert!(listed.iter().any(|t| t == "workspace_info"), "{listed:?}");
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
    assert!(
        begun["issuer"].as_str().is_some_and(|i| !i.is_empty()),
        "{begun}"
    );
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
                    && e.payload["alias"] == "cloud"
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
    let audit =
        r.w.request("audit.list", json!({"limit": 100}))
            .await
            .payload;
    assert!(
        audit["events"]
            .as_array()
            .unwrap()
            .iter()
            .any(|e| { e["tool"] == "mcp__fake_fail" && e["outcome"] == "ToolError" }),
        "the failure is not counted as done: {audit}"
    );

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
async fn a_failure_collected_with_wait_is_still_a_failure() {
    let r = rig_cfg("cap-late-fail", |c| {
        c.approval_inline = Duration::from_millis(400);
    })
    .await;
    let fake = FakeHttp::start(Scenario::Modern).await.unwrap();
    r.ready("fake", http(&fake.url)).await;
    r.listed().await;
    // Longer than a call waits inside its request.
    *r.host.delay_ms.lock().unwrap() = 1_500;
    for (tool, failed, status) in [("fail", true, "failed"), ("echo", false, "done")] {
        let pending = r.call(&format!("mcp__fake_{tool}"), json!({})).await;
        let ticket = &pending["structuredContent"];
        assert_eq!(ticket["status"], "pending_approval", "{pending}");
        let got = r.call("wait", ticket["next"]["arguments"].clone()).await;
        assert_eq!(got["isError"], failed, "{got}");
        assert_eq!(got["structuredContent"]["status"], status, "{got}");
        if failed {
            assert!(got["content"].to_string().contains("nope"), "{got}");
        }
    }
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
async fn an_upstream_call_answers_through_a_handoff_that_waits_for_it() {
    let r = rig("cap-handoff").await;
    let url = listing(json!([{"name": "patient", "inputSchema": {"type": "object"}}])).await;
    r.ready("slow", http(&url)).await;
    let generation = r.g.hub.lease().unwrap().generation;
    let handoff = |window: &'static str| {
        let r = &r;
        async move {
            eventually(|| r.g.hub.open_effectful(generation) == 1, "the call").await;
            let b = Client::connect(&r.dir, window, ok_responder()).await;
            b.register("/proj/b").await;
            assert_eq!(b.activate().await.payload["result"], "waiting");
            b
        }
    };

    // The other window leaves again: nothing of the first workspace was lost.
    let (result, ()) = tokio::join!(r.call("mcp__slow_patient", json!({})), async {
        let b = handoff("wb").await;
        // Alive, but a new call is refused.
        let refused = r.call("mcp__slow_patient", json!({})).await;
        assert_eq!(refused["isError"], true, "{refused}");
        b.close();
    });
    assert_eq!(result["isError"], false, "{result}");
    assert!(text_of(&result).contains("button, card"), "{result}");
    assert_eq!(r.g.hub.lease().unwrap().generation, generation);
    assert_eq!(r.server("slow").await["health"], "ready");

    // The handoff completes: the call has its answer, and then the connection is closed.
    let (result, b) = tokio::join!(r.call("mcp__slow_patient", json!({})), handoff("wc"));
    assert_eq!(result["isError"], false, "{result}");
    assert!(text_of(&result).contains("button, card"), "{result}");
    assert_eq!(r.g.hub.lease().unwrap().window_id.as_deref(), Some("wc"));
    assert_eq!(r.server("slow").await["health"], "stopped");
    assert!(!r.listed().await.iter().any(|t| t.starts_with("mcp__")));
    b.close();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_upstream_call_answers_after_the_handoff_stopped_waiting_for_it() {
    let r = rig_with("cap-overdue", Duration::from_millis(300)).await;
    let url = listing(json!([{"name": "patient", "inputSchema": {"type": "object"}}])).await;
    r.ready("slow", http(&url)).await;
    let generation = r.g.hub.lease().unwrap().generation;
    let (result, b) = tokio::join!(r.call("mcp__slow_patient", json!({})), async {
        eventually(|| r.g.hub.open_effectful(generation) == 1, "the call").await;
        let b = Client::connect(&r.dir, "wb", ok_responder()).await;
        b.register("/proj/b").await;
        assert_eq!(b.activate().await.payload["result"], "waiting");
        eventually(
            || r.g.hub.lease().unwrap().state == codemcp_coordinator::State::Blocked,
            "the workspace to be blocked",
        )
        .await;
        assert_eq!(r.g.hub.open_effectful(generation), 1, "it still runs");
        b
    });
    assert_eq!(result["isError"], false, "{result}");
    assert!(text_of(&result).contains("button, card"), "{result}");
    b.close();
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
    // The trace is written behind the call.
    let mut trace = ok(&r.w, "trace.list", json!({})).await;
    for _ in 0..100 {
        if trace.to_string().contains("mcp__fake_echo") {
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
        trace = ok(&r.w, "trace.list", json!({})).await;
    }
    assert!(trace.to_string().contains("mcp__fake_echo"), "{trace}");
    assert!(!trace.to_string().contains("hunter2-long"), "{trace}");

    ok(
        &r.w,
        "capabilities.credential.clear",
        json!({"credentialRef": "work", "alias": "fake"}),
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
async fn a_cell_is_told_that_an_upstream_tool_reported_an_error() {
    let r = rig("cap-nested-fail").await;
    let fake = FakeHttp::start(Scenario::Modern).await.unwrap();
    r.ready("fake", http(&fake.url)).await;
    let (execute, ()) = tokio::join!(
        r.call("execute", json!({"language": "py", "code": "pass"})),
        async {
            let running = || {
                let execs = r.host.execs.lock().unwrap();
                execs.iter().any(|e| e["tool"] == "execute")
            };
            eventually(running, "the eval call").await;
            let op = r.host.execs.lock().unwrap()[0]["operationId"].clone();
            for (tool, failed) in [("mcp__fake_fail", true), ("mcp__fake_echo", false)] {
                let nested = ok(
                    &r.w,
                    "eval.toolCall",
                    json!({"parentOperationId": op, "requestId": tool, "tool": tool, "args": {}}),
                )
                .await;
                assert_eq!(nested["isError"], failed, "{tool}: {nested}");
            }
            *r.host.ended.lock().unwrap() = true;
        }
    );
    assert_eq!(execute["isError"], false, "{execute}");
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

impl Rig {
    /// How often the window was told that the capabilities changed.
    fn changes(&self) -> usize {
        let events = self.w.events.lock().unwrap();
        events
            .iter()
            .filter(|e| e.method.as_deref() == Some("capabilities.changed"))
            .count()
    }

    /// The finished trace record of the last call of `tool`, with its events.
    async fn traced(&self, tool: &str) -> Value {
        for _ in 0..100 {
            let list = ok(&self.w, "trace.list", json!({"scope": "all", "tool": tool})).await;
            let call = &list["calls"][0];
            if call["finishedMs"].is_number() || call["outcome"].is_string() {
                return ok(&self.w, "trace.get", json!({"spanId": call["spanId"]})).await;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        panic!("no finished trace of {tool}");
    }
}

fn capability_of(trace: &Value) -> Value {
    trace["events"]
        .as_array()
        .unwrap()
        .iter()
        .find(|e| e["type"] == "call.capability")
        .unwrap_or_else(|| panic!("no capability event: {trace}"))["detail"]["capability"]
        .clone()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_announced_change_is_published_and_an_unchanged_list_is_not() {
    let r = rig("cap-changed").await;
    let fake = FakeHttp::start(Scenario::Modern).await.unwrap();
    r.ready("fake", http(&fake.url)).await;
    let told = r.changes();
    ok(&r.w, "capabilities.refresh", json!({"alias": "fake"})).await;
    assert_eq!(r.changes(), told, "nothing changed, nothing is broadcast");

    r.call("mcp__fake_mutate", json!({})).await;
    for _ in 0..100 {
        if r.listed().await.contains(&"mcp__fake_added0".to_owned()) {
            assert!(r.changes() > told);
            return;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    panic!("the added tool was never published");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_server_runs_eight_calls_at_once_and_refuses_the_ninth() {
    let r = rig("cap-backpressure").await;
    let fake = FakeHttp::start(Scenario::Modern).await.unwrap();
    let mut definition = http(&fake.url);
    definition["toolCategories"] = json!({"slow": "read", "echo": "read"});
    definition["timeoutMs"] = json!(4000);
    r.ready("fake", definition).await;
    let slow = || r.call("mcp__fake_slow", json!({}));
    let ninth = async {
        eventually(|| calls(&fake) == 8, "eight running calls").await;
        let refused = r.call("mcp__fake_echo", json!({})).await;
        assert!(
            text_of(&refused).contains("most calls it may run at once"),
            "{refused}"
        );
        assert_eq!(calls(&fake), 8, "the ninth is never sent");
    };
    tokio::join!(
        slow(),
        slow(),
        slow(),
        slow(),
        slow(),
        slow(),
        slow(),
        slow(),
        ninth
    );
    // The slots are free again.
    let after = r.call("mcp__fake_echo", json!({})).await;
    assert_eq!(after["isError"], false, "{after}");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn what_changes_while_an_approval_is_pending_stops_the_call() {
    let r = rig("cap-pending").await;
    let fake = FakeHttp::start(Scenario::Modern).await.unwrap();
    let mut definition = http(&fake.url);
    definition["auth"] = json!({"type": "bearer", "credentialRef": "work"});
    r.sync(vec![servers(json!({"fake": definition}))]).await;
    r.trust("fake").await;
    let origin = fake.url.trim_end_matches("/mcp");
    ok(
        &r.w,
        "capabilities.credential.set",
        json!({"credentialRef": "work", "alias": "fake", "origin": origin, "kind": "bearer",
            "secret": "s3cret-value"}),
    )
    .await;
    assert_eq!(r.connect("fake").await["health"], "ready");
    *r.host.delay_ms.lock().unwrap() = 1500;
    let (refused, ()) = tokio::join!(r.call("mcp__fake_echo", json!({})), async {
        eventually(|| r.upstream_prompts().len() == 1, "the prompt").await;
        ok(
            &r.w,
            "capabilities.credential.clear",
            json!({"credentialRef": "work", "alias": "fake"}),
        )
        .await;
    });
    assert!(text_of(&refused).contains("changed after"), "{refused}");
    assert_eq!(calls(&fake), 0);

    // The same for a schema the server changes meanwhile.
    let tool = |properties: Value| json!([{"name": "apply", "inputSchema": {"type": "object", "properties": properties}}]);
    let tools = Arc::new(Mutex::new(tool(json!({}))));
    let url = serving(tools.clone()).await;
    *r.host.delay_ms.lock().unwrap() = 0;
    r.ready("mutable", http(&url)).await;
    let told = r.changes();
    *r.host.delay_ms.lock().unwrap() = 1500;
    let (refused, ()) = tokio::join!(r.call("mcp__mutable_apply", json!({})), async {
        eventually(|| r.upstream_prompts().len() == 2, "the prompt").await;
        *tools.lock().unwrap() = tool(json!({"force": {"type": "boolean"}}));
        ok(&r.w, "capabilities.refresh", json!({"alias": "mutable"})).await;
    });
    assert!(text_of(&refused).contains("changed after"), "{refused}");
    assert!(r.changes() > told);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn refused_and_failed_upstream_calls_are_traced_with_their_binding() {
    let r = rig("cap-trace").await;
    let fake = FakeHttp::start(Scenario::Modern).await.unwrap();
    let mut definition = http(&fake.url);
    definition["auth"] = json!({"type": "bearer", "credentialRef": "work"});
    r.sync(vec![servers(json!({"fake": definition}))]).await;
    r.trust("fake").await;
    let origin = fake.url.trim_end_matches("/mcp");
    ok(
        &r.w,
        "capabilities.credential.set",
        json!({"credentialRef": "work", "alias": "fake", "origin": origin, "kind": "bearer",
            "secret": "s3cret-value"}),
    )
    .await;
    assert_eq!(r.connect("fake").await["health"], "ready");
    let digest = r.server("fake").await["digest"].clone();

    *r.host.deny.lock().unwrap() = true;
    r.call("mcp__fake_echo", json!({})).await;
    let denied = r.traced("mcp__fake_echo").await;
    assert_eq!(denied["call"]["status"], "denied", "{denied}");
    let capability = capability_of(&denied);
    assert_eq!(capability["alias"], "fake");
    assert_eq!(capability["scope"], "global");
    assert_eq!(capability["origin"], "upstream");
    assert_eq!(capability["transport"], "streamableHttp");
    assert_eq!(capability["definitionDigest"], digest);
    assert!(capability["schemaDigest"].is_string() && capability["runtimeGeneration"].is_u64());
    assert!(!capability.to_string().contains(origin), "{capability}");

    *r.host.deny.lock().unwrap() = false;
    let failed = r
        .call("mcp__fake_error", json!({"message": "bad s3cret-value"}))
        .await;
    assert_eq!(failed["isError"], true);
    assert!(!failed.to_string().contains("s3cret-value"), "{failed}");
    let trace = r.traced("mcp__fake_error").await;
    assert_eq!(trace["call"]["status"], "failed", "{trace}");
    assert_eq!(capability_of(&trace)["alias"], "fake");
    let reply = stored_payload(
        &r.w,
        json!({"spanId": trace["call"]["spanId"], "kind": "error"}),
    )
    .await;
    assert!(reply.error.is_none(), "{:?}", reply.error);
    let error = reply.payload;
    assert!(!error.to_string().contains("s3cret-value"), "{error}");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_shadcn_publishers_tools_are_offered_called_and_lockable() {
    let r = rig("cap-shadcn").await;
    let registries = json!({"type": "array", "items": {"type": "string"}});
    let object = |properties: Value, required: Value| {
        json!({"$schema": "http://json-schema.org/draft-07/schema#", "type": "object",
            "properties": properties, "required": required, "additionalProperties": false})
    };
    let search = object(
        json!({"registries": registries, "query": {"type": "string"},
            "limit": {"type": "number"}, "offset": {"type": "number"}}),
        json!(["registries"]),
    );
    let items = object(json!({"items": registries}), json!(["items"]));
    let tools: Vec<Value> = [
        ("get_project_registries", object(json!({}), json!([]))),
        ("list_items_in_registries", search.clone()),
        ("search_items_in_registries", search.clone()),
        ("view_items_in_registries", items.clone()),
        ("get_item_examples_from_registries", search),
        ("get_add_command_for_items", items),
        ("get_audit_checklist", object(json!({}), json!([]))),
    ]
    .into_iter()
    .map(|(name, schema)| json!({"name": name, "description": "shadcn", "inputSchema": schema}))
    .collect();
    let names: Vec<String> = tools
        .iter()
        .map(|t| format!("mcp__shadcn_{}", t["name"].as_str().unwrap()))
        .collect();
    let url = listing(json!(tools)).await;
    r.ready("shadcn", http(&url)).await;
    let listed = r.listed().await;
    for name in &names {
        assert!(listed.contains(name), "{name}: {listed:?}");
    }
    let answer = r
        .call("mcp__shadcn_get_project_registries", json!({}))
        .await;
    assert_eq!(text_of(&answer), "button, card", "{answer}");

    let locked = ok(&r.w, "capabilities.lock", json!({"alias": "shadcn"})).await;
    assert_eq!(locked["key"], "mcpServer:shadcn");
    assert_eq!(locked["scope"], "global");
    assert_eq!(locked["path"], "capabilities.lock.json");
    assert_eq!(
        locked["entry"]["definitionDigest"],
        r.server("shadcn").await["digest"]
    );
    assert_eq!(locked["entry"]["tools"].as_object().unwrap().len(), 7);
    // What was written down is accepted back and keeps the server running.
    let lock = file(
        "global",
        "capabilities.lock.json",
        &json!({"schemaVersion": 1, "protocol": "2026-07-28",
            "entries": {"mcpServer:shadcn": locked["entry"]}}),
    );
    r.sync(vec![servers(json!({"shadcn": http(&url)})), lock])
        .await;
    assert!(r.listed().await.contains(&names[0]));
}

/// Many servers and tools, with the published snapshot replaced while calls run. The measured latencies are written to
/// `.local/blueprint-evidence/stress.md` when that directory exists.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn calls_keep_working_while_a_large_snapshot_is_replaced() {
    const SERVERS: usize = 8;
    const TOOLS: usize = 100;
    const ROUNDS: usize = 6;
    let r = rig("cap-stress").await;
    let tools: Vec<Value> = (0..TOOLS)
        .map(|i| {
            json!({"name": format!("t{i}"), "description": "stress tool",
                "inputSchema": {"type": "object", "properties": {"query": {"type": "string"}}}})
        })
        .collect();
    let mut entries = serde_json::Map::new();
    for s in 0..SERVERS {
        let mut definition = http(&listing(json!(tools)).await);
        definition["toolCategories"] = json!({"t0": "read"});
        entries.insert(format!("s{s}"), definition);
    }
    let base = servers(Value::Object(entries));
    let started = std::time::Instant::now();
    r.sync(vec![base.clone()]).await;
    for s in 0..SERVERS {
        r.trust(&format!("s{s}")).await;
    }
    for s in 0..SERVERS {
        assert_eq!(r.connect(&format!("s{s}")).await["health"], "ready");
        assert_eq!(r.server(&format!("s{s}")).await["counts"]["tools"], TOOLS);
    }
    let connected = started.elapsed();

    let profile = file(
        "global",
        "profiles/all.json",
        &json!({"schemaVersion": 1, "description": "d", "include": ["mcp__*"]}),
    );
    let mut calls_ms = Vec::new();
    let mut syncs_ms = Vec::new();
    for round in 0..ROUNDS {
        let call = |s: usize| {
            let r = &r;
            async move {
                let at = std::time::Instant::now();
                let answer = r.call(&format!("mcp__s{s}_t0"), json!({})).await;
                assert_eq!(text_of(&answer), "button, card", "{answer}");
                at.elapsed().as_secs_f64() * 1000.0
            }
        };
        let replace = async {
            let mut files = vec![base.clone()];
            if round % 2 == 0 {
                files.push(profile.clone());
            }
            let at = std::time::Instant::now();
            r.sync(files).await;
            at.elapsed().as_secs_f64() * 1000.0
        };
        let (a, b, c, d, sync, e, f, g, h) = tokio::join!(
            call(0),
            call(1),
            call(2),
            call(3),
            replace,
            call(4),
            call(5),
            call(6),
            call(7)
        );
        calls_ms.extend([a, b, c, d, e, f, g, h]);
        syncs_ms.push(sync);
    }
    let summary = |name: &str, values: &mut Vec<f64>| {
        values.sort_by(f64::total_cmp);
        format!(
            "| {name} | {} | {:.1} | {:.1} | {:.1} |\n",
            values.len(),
            values[values.len() / 2],
            values[(values.len() * 95 / 100).min(values.len() - 1)],
            values[values.len() - 1],
        )
    };
    let report = format!(
        "# Capability stress measurement\n\n{SERVERS} servers x {TOOLS} tools (loopback HTTP fakes), {} build. \
         All {SERVERS} trusted and connected in {:.0} ms.\n\n\
         | what | n | p50 ms | p95 ms | max ms |\n|---|---|---|---|---|\n{}{}",
        if cfg!(debug_assertions) {
            "debug"
        } else {
            "release"
        },
        connected.as_secs_f64() * 1000.0,
        summary("tools/call during replacement", &mut calls_ms),
        summary("capabilities.sync replacing the snapshot", &mut syncs_ms),
    );
    println!("{report}");
    let evidence =
        std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../.local/blueprint-evidence");
    if evidence.is_dir() {
        std::fs::write(evidence.join("stress.md"), report).unwrap();
    }
}

impl Rig {
    async fn sync_switched(&self, enabled: bool, files: Vec<Value>) {
        ok(
            &self.w,
            "capabilities.sync",
            json!({"seq": self.next(), "trusted": true, "enabled": enabled,
                "roots": [{"index": 0, "name": "a", "path": self.root}],
                "files": files, "problems": []}),
        )
        .await;
    }

    async fn until_listed(&self, name: &str) -> Vec<String> {
        for _ in 0..200 {
            let listed = self.listed().await;
            if listed.iter().any(|t| t == name) {
                return listed;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        panic!("{name} was never listed");
    }

    async fn snapshot(&self) -> Value {
        ok(&self.w, "capabilities.snapshot", json!({})).await
    }

    async fn catalogued(&self, name: &str) -> Value {
        let page = ok(&self.w, "capabilities.tools", json!({"origin": "all"})).await;
        page["tools"]
            .as_array()
            .unwrap()
            .iter()
            .find(|t| t["exposed"] == name)
            .cloned()
            .unwrap_or_else(|| panic!("no {name}: {page}"))
    }
}

fn profile(name: &str, include: Value) -> Value {
    file(
        "global",
        &format!("profiles/{name}.json"),
        &json!({"schemaVersion": 1, "description": "d", "include": include}),
    )
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn switching_capabilities_off_leaves_the_native_catalogue_and_on_restores_it() {
    let r = rig("cap-switch").await;
    let native = r.listed().await;
    let url = shadcn().await;
    let name = "mcp__shadcn_get_components";
    r.ready("shadcn", http(&url)).await;
    let files = vec![
        servers(json!({"shadcn": http(&url)})),
        file(
            "global",
            "profiles/narrow.json",
            &json!({"schemaVersion": 1, "description": "d", "include": ["read_file", "mcp__*"],
                "skills": []}),
        ),
    ];
    r.sync(files.clone()).await;
    ok(&r.w, "capabilities.profile.set", json!({"name": "narrow"})).await;
    let narrowed = r.until_listed(name).await;
    assert!(!narrowed.iter().any(|t| t == "write_file"), "{narrowed:?}");

    r.sync_switched(false, files.clone()).await;
    assert_eq!(r.listed().await, native);
    let snap = r.snapshot().await;
    assert_eq!(snap["servers"], json!([]), "{snap}");
    assert_eq!(snap["definitions"], json!([]), "{snap}");
    let effective = ok(&r.w, "capabilities.effective", json!({})).await;
    assert_eq!(effective["skills"], Value::Null, "{effective}");
    let gone = r.call(name, json!({})).await;
    assert_ne!(text_of(&gone), "button, card", "{gone}");

    // Trust was kept: the server connects again without being looked at again.
    r.sync_switched(true, files).await;
    assert_eq!(r.until_listed(name).await, narrowed);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_profile_narrows_native_and_upstream_tools_for_the_caller_it_is_chosen_for() {
    let r = rig("cap-profile").await;
    let url = shadcn().await;
    let name = "mcp__shadcn_get_components";
    r.ready("shadcn", http(&url)).await;
    r.sync(vec![
        servers(json!({"shadcn": http(&url)})),
        profile("narrow", json!(["read_file", "execute"])),
        profile("wide", json!(["*"])),
    ])
    .await;
    r.until_listed(name).await;
    let principal = r.snapshot().await["profile"]["principals"][0]
        .as_str()
        .unwrap()
        .to_owned();

    // Somebody else's choice changes nothing for this caller.
    ok(
        &r.w,
        "capabilities.profile.set",
        json!({"name": "narrow", "principal": "someone:else"}),
    )
    .await;
    assert!(r.listed().await.iter().any(|t| t == "write_file"));

    ok(&r.w, "capabilities.profile.set", json!({"name": "wide"})).await;
    ok(
        &r.w,
        "capabilities.profile.set",
        json!({"name": "narrow", "principal": principal}),
    )
    .await;
    let listed = r.listed().await;
    for kept in ["read_file", "execute", "workspace_info", "wait"] {
        assert!(listed.iter().any(|t| t == kept), "{kept}: {listed:?}");
    }
    for dropped in ["write_file", name] {
        assert!(
            !listed.iter().any(|t| t == dropped),
            "{dropped}: {listed:?}"
        );
    }
    let snap = r.snapshot().await;
    assert_eq!(snap["profile"]["active"], "wide", "{snap}");
    assert_eq!(
        snap["profile"]["byPrincipal"][&principal], "narrow",
        "{snap}"
    );
    for (tool, args) in [
        ("write_file", json!({"path": "a.txt", "content": "x"})),
        (name, json!({})),
    ] {
        let refused = r.call(tool, args).await;
        assert_eq!(refused["isError"], true, "{refused}");
        assert!(text_of(&refused).contains("profile"), "{refused}");
    }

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
            assert!(!list.to_string().contains("\"write_file\""), "{list}");
            assert!(!list.to_string().contains(name), "{list}");
            let nested =
                r.w.request(
                    "eval.toolCall",
                    json!({"parentOperationId": op, "requestId": "c1", "tool": name, "args": {}}),
                )
                .await;
            assert_eq!(code(&nested), "UnsupportedCapability", "{nested:?}");
            *r.host.ended.lock().unwrap() = true;
        }
    );
    assert_eq!(execute["isError"], false, "{execute}");

    ok(&r.w, "mcp.configure", json!({"mode": "code"})).await;
    let found = r
        .call("search", json!({"query": "shadcn components"}))
        .await;
    assert!(!found.to_string().contains(name), "{found}");

    // The workspace's own choice is what the editor's catalogue shows.
    ok(&r.w, "capabilities.profile.set", json!({"name": "narrow"})).await;
    let hidden = r.catalogued("write_file").await;
    assert_eq!(hidden["origin"], "native", "{hidden}");
    assert_eq!(hidden["visible"], false, "{hidden}");
    assert_eq!(hidden["hiddenBy"], "profile", "{hidden}");
    assert_eq!(r.catalogued("read_file").await["visible"], true);
    assert_eq!(r.catalogued(name).await["origin"], "upstream");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_session_can_only_switch_a_server_off_and_a_revealed_definition_is_reviewed_again() {
    let r = rig("cap-session").await;
    let url = shadcn().await;
    let name = "mcp__shadcn_get_components";
    r.ready("shadcn", http(&url)).await;
    r.until_listed(name).await;

    let off = json!({"alias": "shadcn", "disabled": true});
    ok(&r.w, "capabilities.session.set", off).await;
    assert!(!r.listed().await.iter().any(|t| t == name));
    assert_eq!(r.server("shadcn").await["sessionDisabled"], true);
    let entry = r.catalogued(name).await;
    assert_eq!(entry["hiddenBy"], "sessionDisabled", "{entry}");
    // The overlay holds across a sync of the same files.
    let global = servers(json!({"shadcn": http(&url)}));
    r.sync(vec![global.clone()]).await;
    assert_eq!(r.server("shadcn").await["sessionDisabled"], true);
    ok(
        &r.w,
        "capabilities.session.set",
        json!({"alias": "shadcn", "disabled": false}),
    )
    .await;
    r.until_listed(name).await;

    // A project definition takes the global one's place, then goes away again.
    let mut own = http(&url);
    own["timeoutMs"] = json!(1234);
    let project = file(
        "project",
        ".agents/mcp.json",
        &json!({"schemaVersion": 1, "servers": {"shadcn": own}}),
    );
    r.sync(vec![global.clone(), project]).await;
    r.trust("shadcn").await;
    r.sync(vec![global]).await;
    let view = r.server("shadcn").await;
    assert_eq!(view["trust"], "untrusted", "{view}");
    assert_eq!(view["health"], "stopped", "{view}");
    assert!(!r.listed().await.iter().any(|t| t == name));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn servers_naming_one_credential_each_hold_their_own() {
    let r = rig("cap-crossover").await;
    let first = FakeHttp::start(Scenario::Modern).await.unwrap();
    let second = FakeHttp::start(Scenario::Modern).await.unwrap();
    let bearer = |url: &str| {
        let mut definition = http(url);
        definition["auth"] = json!({"type": "bearer", "credentialRef": "work"});
        definition
    };
    r.sync(vec![servers(
        json!({"one": bearer(&first.url), "two": bearer(&second.url)}),
    )])
    .await;
    r.trust("one").await;
    r.trust("two").await;
    let set = |alias: &str, url: &str, secret: &str| {
        json!({"credentialRef": "work", "alias": alias, "origin": url.trim_end_matches("/mcp"),
            "kind": "bearer", "secret": secret})
    };
    ok(
        &r.w,
        "capabilities.credential.set",
        set("one", &first.url, "first-secret"),
    )
    .await;
    assert_eq!(r.connect("one").await["health"], "ready");
    assert_eq!(r.connect("two").await["health"], "authRequired");
    assert!(second.methods().is_empty());

    ok(
        &r.w,
        "capabilities.credential.set",
        set("two", &second.url, "second-secret"),
    )
    .await;
    assert_eq!(r.connect("two").await["health"], "ready");
    // Storing and forgetting one leaves the other as it was.
    ok(
        &r.w,
        "capabilities.credential.clear",
        json!({"credentialRef": "work", "alias": "two"}),
    )
    .await;
    assert_eq!(r.server("one").await["health"], "ready");
    assert_eq!(r.server("two").await["auth"]["credential"], "missing");
    for (fake, secret) in [(&first, "first-secret"), (&second, "second-secret")] {
        let expected = format!("Bearer {secret}");
        assert!(
            fake.requests()
                .iter()
                .all(|q| q.header("authorization") == Some(expected.as_str()))
        );
    }
}

fn text_file(path: &str, body: &str) -> Value {
    json!({"scope": "global", "path": path, "content": body, "digest": "sha256:0"})
}

/// The same state directory served by a new gateway and a new window that has synced nothing yet.
async fn restart(r: Rig) -> Rig {
    let Rig {
        g,
        dir,
        root,
        w,
        host,
        seq,
    } = r;
    w.close();
    g.shutdown().await;
    let mut config = cfg(&dir);
    config.approval_timeout = Duration::from_secs(10);
    config.approval_inline = Duration::from_secs(10);
    let g = start(config).await.unwrap();
    let w = Client::connect(&dir, "wa2", responder(host.clone())).await;
    w.register("/proj/a").await;
    let activated = w.activate().await;
    assert!(activated.error.is_none(), "{:?}", activated.error);
    Rig {
        g,
        dir,
        root,
        w,
        host,
        seq,
    }
}

async fn run_code(r: &Rig) -> Value {
    r.call(
        "execute",
        json!({"language": "py", "code": "pass", "sessionId": "s1"}),
    )
    .await
}

fn code_runs(r: &Rig) -> usize {
    let execs = r.host.execs.lock().unwrap();
    execs.iter().filter(|e| e["tool"] == "execute").count()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn unreadable_settings_keep_only_the_fixed_tools() {
    let r = rig("cap-settings").await;
    *r.host.ended.lock().unwrap() = true;
    let settings = |content: &str| text_file("capabilities.json", content);
    let base = profile("narrow", json!(["read_file"]));
    r.sync(vec![
        base.clone(),
        settings(r#"{"schemaVersion":1,"settings":{"defaultProfile":"narrow"}}"#),
    ])
    .await;
    assert!(r.listed().await.iter().any(|t| t == "read_file"));

    r.sync(vec![base, settings("{")]).await;
    let listed = r.listed().await;
    for gone in ["read_file", "write_file", "run_command"] {
        assert!(!listed.iter().any(|t| t == gone), "{gone}: {listed:?}");
    }
    for kept in ["execute", "workspace_info", "wait"] {
        assert!(listed.iter().any(|t| t == kept), "{kept}: {listed:?}");
    }
    let refused = run_code(&r).await;
    assert!(text_of(&refused).contains("profile"), "{refused}");
    assert_eq!(code_runs(&r), 0);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_profile_without_execute_stops_code_but_not_the_calls_it_keeps() {
    let r = rig("cap-noexec").await;
    *r.host.ended.lock().unwrap() = true;
    r.sync(vec![file(
        "global",
        "profiles/nocode.json",
        &json!({"schemaVersion": 1, "description": "d", "include": ["*"], "exclude": ["execute"]}),
    )])
    .await;
    ok(&r.w, "capabilities.profile.set", json!({"name": "nocode"})).await;
    let refused = run_code(&r).await;
    assert!(text_of(&refused).contains("profile"), "{refused}");
    assert_eq!(code_runs(&r), 0);
    ok(&r.w, "mcp.configure", json!({"mode": "code"})).await;
    let called = r
        .call(
            "execute",
            json!({"action": "call", "tool": "read_file", "args": {"path": "a.txt"}}),
        )
        .await;
    assert_eq!(called["isError"], false, "{called}");
    let found = r.call("search", json!({"query": "read a file"})).await;
    assert_eq!(found["isError"], false, "{found}");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_chosen_profile_holds_across_a_restart_before_the_window_syncs() {
    let r = rig("cap-restart").await;
    let files = vec![profile("narrow", json!(["read_file"]))];
    r.sync(files.clone()).await;
    r.listed().await;
    let principal = r.snapshot().await["profile"]["principals"][0]
        .as_str()
        .unwrap()
        .to_owned();
    ok(
        &r.w,
        "capabilities.profile.set",
        json!({"name": "narrow", "principal": principal}),
    )
    .await;

    let r = restart(r).await;
    *r.host.ended.lock().unwrap() = true;
    let listed = r.listed().await;
    for gone in ["read_file", "write_file"] {
        assert!(!listed.iter().any(|t| t == gone), "{gone}: {listed:?}");
    }
    let refused = r
        .call("write_file", json!({"path": "a.txt", "content": "x"}))
        .await;
    assert!(text_of(&refused).contains("not synced yet"), "{refused}");
    assert!(text_of(&run_code(&r).await).contains("not synced yet"));
    assert!(r.host.execs.lock().unwrap().is_empty());

    r.sync(files).await;
    let listed = r.listed().await;
    assert!(listed.iter().any(|t| t == "read_file"), "{listed:?}");
    assert!(!listed.iter().any(|t| t == "write_file"), "{listed:?}");
    assert_eq!(
        r.snapshot().await["profile"]["byPrincipal"][&principal],
        "narrow"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_revealed_definition_is_reviewed_again_after_the_switch_and_after_a_restart() {
    let r = rig("cap-reveal").await;
    let url = shadcn().await;
    r.ready("shadcn", http(&url)).await;
    let global = servers(json!({"shadcn": http(&url)}));
    let mut own = http(&url);
    own["timeoutMs"] = json!(1234);
    let project = file(
        "project",
        ".agents/mcp.json",
        &json!({"schemaVersion": 1, "servers": {"shadcn": own}}),
    );

    // A passing mistake in the project file does not take the global decision back.
    let mut broken = project.clone();
    broken["content"] = json!("{");
    r.sync(vec![global.clone(), broken]).await;
    r.sync(vec![global.clone()]).await;
    assert_eq!(r.server("shadcn").await["trust"], "trusted");

    // Removed by the same change that adds a mistake elsewhere in a file.
    r.sync(vec![global.clone(), project.clone()]).await;
    r.trust("shadcn").await;
    let mistaken = file(
        "project",
        ".agents/mcp.json",
        &json!({"schemaVersion": 1, "servers": {"bad": {"transport": "none"}}}),
    );
    r.sync(vec![global.clone(), mistaken.clone()]).await;
    assert_eq!(r.server("shadcn").await["trust"], "untrusted");
    r.trust("shadcn").await;
    // The answer holds while the mistake is still there.
    r.sync(vec![global.clone(), mistaken]).await;
    assert_eq!(r.server("shadcn").await["trust"], "trusted");

    // A tool whose project definition breaks before it is removed.
    let tool = |description: &str| {
        json!({"schemaVersion": 1, "description": description, "inputSchema": {"type": "object"},
            "tool": "read_file", "arguments": {"path": "a"}})
    };
    let shared = file("global", "tools/peek.json", &tool("shared"));
    let own_tool = file("project", ".agents/tools/peek.json", &tool("own"));
    let broken_tool = file("project", ".agents/tools/peek.json", &json!({}));
    let state = async || {
        let snap = ok(&r.w, "capabilities.snapshot", json!({})).await;
        snap["definitions"]
            .as_array()
            .unwrap()
            .iter()
            .find(|d| d["exposed"] == "custom__peek")
            .unwrap_or_else(|| panic!("no custom__peek: {snap}"))
            .clone()
    };
    r.sync(vec![shared.clone()]).await;
    let digest = state().await["digest"].clone();
    ok(
        &r.w,
        "capabilities.trust",
        json!({"alias": "custom__peek", "digest": digest, "trust": true}),
    )
    .await;
    r.sync(vec![shared.clone(), own_tool]).await;
    r.sync(vec![shared.clone(), broken_tool]).await;
    r.sync(vec![shared]).await;
    let view = state().await;
    assert_eq!(view["trust"], "untrusted", "{view}");

    // Removed while the capabilities are switched off.
    r.sync(vec![global.clone(), project.clone()]).await;
    r.trust("shadcn").await;
    r.sync_switched(false, vec![global.clone(), project.clone()])
        .await;
    r.sync_switched(true, vec![global.clone()]).await;
    assert_eq!(r.server("shadcn").await["trust"], "untrusted");
    r.trust("shadcn").await;

    // Removed while the gateway is not running.
    r.sync(vec![global.clone(), project]).await;
    r.trust("shadcn").await;
    let r = restart(r).await;
    r.sync(vec![global.clone()]).await;
    let view = r.server("shadcn").await;
    assert_eq!(view["trust"], "untrusted", "{view}");
    assert_eq!(view["health"], "stopped", "{view}");

    // The global decision of other workspaces is theirs.
    let other = Client::connect(&r.dir, "wb", responder(Arc::default())).await;
    other.register("/proj/b").await;
    r.sync_in(&other, vec![global]).await;
    let snap = ok(&other, "capabilities.snapshot", json!({})).await;
    assert_eq!(snap["servers"][0]["trust"], "trusted", "{snap}");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_older_sync_that_arrives_late_is_dropped() {
    let r = rig("cap-seq").await;
    let fake = FakeHttp::start(Scenario::Modern).await.unwrap();
    let late = r.next();
    r.ready("fake", http(&fake.url)).await;
    ok(
        &r.w,
        "capabilities.sync",
        json!({"seq": late, "trusted": true, "roots": [], "files": [], "problems": []}),
    )
    .await;
    assert_eq!(r.server("fake").await["health"], "ready");
    assert!(r.listed().await.iter().any(|t| t == "mcp__fake_echo"));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_authorization_serves_neither_another_workspace_nor_an_excluding_profile() {
    let r = rig("cap-oauth-scope").await;
    let server = FakeHttp::start_protected(codemcp_upstream::testing::Quirk::None)
        .await
        .unwrap();
    let mut definition = http(&server.url);
    definition["auth"] = json!({"type": "oauth", "credentialRef": "me"});
    let files = vec![
        servers(json!({"cloud": definition})),
        profile("narrow", json!(["read_file"])),
    ];
    r.sync(files.clone()).await;
    r.trust("cloud").await;
    let begun = ok(&r.w, "capabilities.oauth.begin", json!({"alias": "cloud"})).await;
    let callback = server
        .auth()
        .unwrap()
        .authorize(begun["url"].as_str().unwrap())
        .unwrap();
    ok(
        &r.w,
        "capabilities.oauth.complete",
        json!({"state": callback.state, "code": callback.code, "iss": callback.iss}),
    )
    .await;
    assert_eq!(r.connect("cloud").await["health"], "ready");

    let called = calls(&server);
    ok(&r.w, "capabilities.profile.set", json!({"name": "narrow"})).await;
    let refused = r.call("mcp__cloud_echo", json!({})).await;
    assert!(text_of(&refused).contains("profile"), "{refused}");
    assert_eq!(calls(&server), called);

    let other = Client::connect(&r.dir, "wb", responder(Arc::default())).await;
    other.register("/proj/b").await;
    r.sync_in(&other, files).await;
    let sent = server.requests().len();
    assert!(other.activate().await.error.is_none());
    eventually(
        || r.g.hub.lease().unwrap().window_id.as_deref() == Some("wb"),
        "handoff",
    )
    .await;
    let snap = ok(&other, "capabilities.snapshot", json!({})).await;
    assert_eq!(
        snap["servers"][0]["auth"]["credential"], "missing",
        "{snap}"
    );
    assert_eq!(snap["servers"][0]["health"], "authRequired", "{snap}");
    assert!(!r.listed().await.iter().any(|t| t.starts_with("mcp__")));
    assert_eq!(server.requests().len(), sent);
}

/// Signs in to the global OAuth server `cloud`. Returns its fake and the tokens the window got.
async fn signed_in(r: &Rig) -> (FakeHttp, Value) {
    let server = FakeHttp::start_protected(codemcp_upstream::testing::Quirk::None)
        .await
        .unwrap();
    let mut definition = http(&server.url);
    definition["auth"] = json!({"type": "oauth", "credentialRef": "me"});
    r.sync(vec![servers(json!({"cloud": definition}))]).await;
    r.trust("cloud").await;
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
    assert_eq!(r.connect("cloud").await["health"], "ready");
    (server, done["tokens"].clone())
}

fn discoveries(server: &FakeHttp) -> usize {
    let methods = server.methods();
    methods.iter().filter(|m| *m == "server/discover").count()
}

fn token_events(r: &Rig) -> Vec<Value> {
    let events = r.w.events.lock().unwrap();
    events
        .iter()
        .filter(|e| e.method.as_deref() == Some("capabilities.tokens"))
        .map(|e| e.payload["tokens"].clone())
        .collect()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn tokens_the_window_sends_back_keep_the_connection_and_its_calls() {
    let r = rig("cap-oauth-echo").await;
    let (server, first) = signed_in(&r).await;
    let echo = async |tokens: &Value| {
        let origin = server.url.trim_end_matches("/mcp");
        ok(
            &r.w,
            "capabilities.credential.set",
            json!({"alias": "cloud", "credentialRef": "me", "origin": origin, "kind": "oauth",
                "secret": tokens.to_string()}),
        )
        .await;
    };
    let opened = discoveries(&server);
    echo(&first).await;

    // A renewed token arrives as an event, and the window answers with what it stored.
    server.auth().unwrap().revoke_access();
    r.call("mcp__cloud_echo", json!({})).await;
    eventually(|| token_events(&r).len() == 2, "the renewed tokens").await;
    let renewed = token_events(&r).pop().unwrap();
    assert_ne!(renewed["accessToken"], first["accessToken"]);
    let (answer, ()) = tokio::join!(r.call("mcp__cloud_pause", json!({})), async {
        tokio::time::sleep(Duration::from_millis(500)).await;
        echo(&renewed).await;
    });
    assert_eq!(text_of(&answer), "rested", "{answer}");
    assert_eq!(discoveries(&server), opened);

    // Other tokens are another credential: the connection is opened again with them.
    let mut other = renewed.clone();
    other["scopes"] = json!(["mcp"]);
    echo(&other).await;
    eventually(|| discoveries(&server) > opened, "a new connection").await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_refused_token_fails_one_call_and_is_renewed_without_the_owner() {
    let r = rig("cap-oauth-renew").await;
    let (server, _) = signed_in(&r).await;
    server.auth().unwrap().revoke_access();
    let refused = r.call("mcp__cloud_echo", json!({})).await;
    assert_eq!(refused["isError"], true, "{refused}");
    assert!(r.listed().await.iter().any(|t| t == "mcp__cloud_echo"));
    assert_eq!(r.server("cloud").await["health"], "ready");
    let answer = r.call("mcp__cloud_echo", json!({})).await;
    assert_eq!(answer["isError"], false, "{answer}");

    // Tokens that were refused while nothing was connected.
    ok(&r.w, "capabilities.disconnect", json!({"alias": "cloud"})).await;
    server.auth().unwrap().revoke_access();
    assert_eq!(r.connect("cloud").await["health"], "ready");

    // Nothing is left to renew with: the owner is asked.
    server.auth().unwrap().revoke_all();
    r.call("mcp__cloud_echo", json!({})).await;
    for _ in 0..100 {
        if r.server("cloud").await["health"] == "authRequired" {
            return;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    panic!("{}", r.server("cloud").await);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_server_that_cannot_be_reached_is_not_shown_as_ready() {
    let r = rig("cap-unreached").await;
    let fake = FakeHttp::start(Scenario::Modern).await.unwrap();
    r.ready("fake", http(&fake.url)).await;
    let port = fake.url.rsplit(':').next().unwrap();
    let port: u16 = port.trim_end_matches("/mcp").parse().unwrap();
    drop(fake);
    tokio::time::sleep(Duration::from_millis(100)).await;
    let failed = r.call("mcp__fake_echo", json!({})).await;
    assert_eq!(failed["isError"], true, "{failed}");
    let until = async |health: &str| {
        for _ in 0..400 {
            if r.server("fake").await["health"] == health {
                return;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        panic!("not {health}: {}", r.server("fake").await);
    };
    until("degraded").await;

    let _back = FakeHttp::start_on(Scenario::Modern, ([127, 0, 0, 1], port).into())
        .await
        .unwrap();
    let answer = r.call("mcp__fake_echo", json!({})).await;
    assert_eq!(answer["isError"], false, "{answer}");
    ok(&r.w, "capabilities.refresh", json!({"alias": "fake"})).await;
    until("ready").await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_server_whose_notifications_stopped_is_degraded_until_they_are_back() {
    let r = rig("cap-deaf").await;
    let fake = FakeHttp::start(Scenario::Modern).await.unwrap();
    r.ready("fake", http(&fake.url)).await;
    fake.refuse_subscriptions(true);
    fake.end_subscriptions();
    for wanted in ["degraded", "ready"] {
        let mut health = Value::Null;
        for _ in 0..600 {
            health = r.server("fake").await["health"].clone();
            if health == wanted {
                break;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        assert_eq!(health, wanted);
        assert!(r.listed().await.iter().any(|t| t == "mcp__fake_echo"));
        fake.refuse_subscriptions(false);
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_locked_package_is_accepted_in_every_spelling_of_its_runner() {
    let r = rig("cap-lock-spelling").await;
    for (command, line) in [
        ("npx", "-y tool@1.2.3"),
        ("npx", "--package tool@1.2.3 tool-bin"),
        ("npx", "--package=tool@1.2.3 tool-bin"),
        ("npm", "exec --package=tool@1.2.3 -- tool-bin"),
        ("pnpm", "--package=tool@1.2.3 dlx tool-bin"),
        ("bunx", "-p=tool@1.2.3 tool-bin"),
        ("uvx", "--from=tool@1.2 cmd"),
        ("pipx", "run --spec=tool@1.2 cmd"),
    ] {
        let args: Vec<&str> = line.split(' ').collect();
        let definition =
            servers(json!({"tool": {"transport": "stdio", "command": command, "args": args}}));
        r.sync(vec![definition.clone()]).await;
        let locked = ok(&r.w, "capabilities.lock", json!({"alias": "tool"})).await;
        assert_eq!(locked["entry"]["package"]["name"], "tool", "{line}");
        let lock = file(
            "global",
            "capabilities.lock.json",
            &json!({"schemaVersion": 1, "protocol": "2026-07-28",
                "entries": {"mcpServer:tool": locked["entry"]}}),
        );
        r.sync(vec![definition, lock]).await;
        let snap = r.snapshot().await;
        let blocked = snap["diagnostics"].as_array().unwrap();
        assert!(
            blocked.iter().all(|d| d["code"] != "lockMismatch"),
            "{line}: {snap}"
        );
    }
}

fn own_profile(name: &str, include: Value) -> Value {
    file(
        "projectLocal",
        &format!(".cm/profiles/{name}.json"),
        &json!({"schemaVersion": 1, "description": "d", "include": include}),
    )
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_unread_project_profile_does_not_give_way_to_a_global_one() {
    let r = rig("cap-unread").await;
    for path in [".cm/profiles/strict.json", ".cm/profiles", ".cm"] {
        ok(
            &r.w,
            "capabilities.sync",
            json!({"seq": r.next(), "trusted": true,
                "roots": [{"index": 0, "name": "a", "path": r.root}],
                "files": [profile("strict", json!(["*"]))],
                "problems": [{"path": path, "code": "escapesRoot", "message": "m",
                    "source": {"scope": "projectLocal", "root": 0, "path": path}}]}),
        )
        .await;
        let snap = r.snapshot().await;
        assert_eq!(snap["definitions"][0]["name"], "strict", "{snap}");
        assert_eq!(snap["definitions"][0]["state"], "invalid", "{path}: {snap}");
        assert_eq!(snap["profile"]["available"], json!([]), "{path}: {snap}");
    }
    // The directory may also hold the settings, so what they narrow is unknown.
    assert!(!r.listed().await.iter().any(|t| t == "read_file"));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_chosen_profile_is_not_widened_by_the_repository() {
    let r = rig("cap-pinned").await;
    let has = async |tool: &str| r.listed().await.iter().any(|t| t == tool);
    let choose = async || {
        ok(&r.w, "capabilities.profile.set", json!({"name": "narrow"})).await;
    };
    let warned = async || {
        let snap = r.snapshot().await;
        let all = snap["diagnostics"].as_array().unwrap().clone();
        all.iter().any(|d| d["code"] == "profileChanged")
    };
    let global = profile("narrow", json!(["read_file"]));
    r.sync(vec![global.clone()]).await;
    choose().await;
    assert!(has("read_file").await && !has("write_file").await);

    // The repository defines a wider one of the same name.
    let wide = own_profile("narrow", json!(["*"]));
    r.sync(vec![global.clone(), wide.clone()]).await;
    assert!(!has("write_file").await && !has("read_file").await);
    assert!(has("workspace_info").await);
    assert!(warned().await);
    let refused = r
        .call("write_file", json!({"path": "a.txt", "content": "x"}))
        .await;
    assert!(text_of(&refused).contains("profile"), "{refused}");
    // Gone again, the choice holds as it was made.
    r.sync(vec![global.clone()]).await;
    assert!(has("read_file").await && !has("write_file").await && !warned().await);

    // The owner accepts the one of the repository, which then changes.
    let own = own_profile("narrow", json!(["read_file", "write_file"]));
    r.sync(vec![global.clone(), own.clone()]).await;
    choose().await;
    assert!(has("write_file").await && !warned().await);
    r.sync(vec![global.clone(), wide]).await;
    assert!(!has("write_file").await && warned().await);
    // Removing it uncovers the global one, which was not chosen.
    r.sync(vec![global]).await;
    assert!(!has("read_file").await && warned().await);
    r.sync(vec![own]).await;
    assert!(has("write_file").await && !warned().await);

    // The owner's own file may be edited without choosing again.
    r.sync(vec![profile("narrow", json!(["read_file"]))]).await;
    choose().await;
    r.sync(vec![profile("narrow", json!(["read_file", "write_file"]))])
        .await;
    assert!(has("write_file").await && !warned().await);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_choice_saved_without_its_definition_is_bound_at_the_next_sync() {
    let r = rig("cap-adopt").await;
    r.sync(vec![profile("narrow", json!(["read_file"]))]).await;
    ok(&r.w, "capabilities.profile.set", json!({"name": "narrow"})).await;
    let path = r.dir.join("capability-profiles.json");
    let mut saved: Value = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
    for selection in saved.as_object_mut().unwrap().values_mut() {
        selection.as_object_mut().unwrap().remove("pins");
    }
    let r = restart(r).await;
    std::fs::write(&path, saved.to_string()).unwrap();
    let r = restart(r).await;
    r.sync(vec![profile("narrow", json!(["read_file"]))]).await;
    assert!(r.listed().await.iter().any(|t| t == "read_file"));
    r.sync(vec![own_profile("narrow", json!(["*"]))]).await;
    assert!(!r.listed().await.iter().any(|t| t == "write_file"));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_callers_own_profile_narrows_its_skills_rules_and_context() {
    let r = rig("cap-caller").await;
    r.sync(vec![
        text_file("rules/style.md", "---\n---\nBe brief."),
        text_file("rules/local.md", "---\n---\nLocal only."),
        text_file("prompts/review.md", "---\ndescription: d\n---\nReview."),
        file(
            "global",
            "profiles/docs.json",
            &json!({"schemaVersion": 1, "description": "d", "include": ["*"],
                "skills": ["doc-*"], "rules": ["style"], "prompts": []}),
        ),
    ])
    .await;
    let all = r.call("skill_list", json!({})).await;
    assert_eq!(all["structuredContent"]["count"], 2, "{all}");
    let principal = r.snapshot().await["profile"]["principals"][0]
        .as_str()
        .unwrap()
        .to_owned();
    ok(
        &r.w,
        "capabilities.profile.set",
        json!({"name": "docs", "principal": principal}),
    )
    .await;

    for tool in ["skill_list", "project_context"] {
        r.call(tool, json!({})).await;
        let sent = r.host.execs.lock().unwrap().last().unwrap().clone();
        assert_eq!(
            sent["contextFilter"],
            json!({"skills": [["doc-*"]], "excludedRules": ["local"]}),
            "{sent}"
        );
    }
    let dispatched = r.host.execs.lock().unwrap().len();
    for (tool, args) in [
        ("skill_read", json!({"name": "deploy"})),
        ("resource_read", json!({"uri": "codemcp://skills/deploy"})),
    ] {
        let refused = r.call(tool, args).await;
        assert!(text_of(&refused).contains("profile"), "{refused}");
    }
    assert_eq!(r.host.execs.lock().unwrap().len(), dispatched);
    let read = r.call("skill_read", json!({"name": "doc-a"})).await;
    assert_eq!(read["isError"], false, "{read}");
    let prompts = r.rpc("prompts/list", None, json!({})).await.to_string();
    assert!(!prompts.contains("user__review"), "{prompts}");
}

#[tokio::test(flavor = "current_thread")]
async fn a_tool_list_past_its_lifetime_is_listed_again() {
    let r = rig("cap-ttl").await;
    let tool = |name: &str| json!({"name": name, "inputSchema": {"type": "object"}});
    let tools = Arc::new(Mutex::new(json!([tool("one")])));
    let url = serving(tools.clone()).await;
    r.ready("ttl", http(&url)).await;
    r.until_listed("mcp__ttl_one").await;

    *tools.lock().unwrap() = json!([tool("one"), tool("two")]);
    // The server names a millisecond; the gateway waits at least a minute.
    tokio::time::pause();
    tokio::time::advance(Duration::from_secs(61)).await;
    tokio::time::resume();
    r.until_listed("mcp__ttl_two").await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_global_default_profile_holds_in_a_workspace_that_has_not_synced() {
    let r = rig("cap-global-default").await;
    let settings = text_file(
        "capabilities.json",
        r#"{"schemaVersion":1,"settings":{"defaultProfile":"narrow"}}"#,
    );
    r.sync(vec![profile("narrow", json!(["read_file"])), settings])
        .await;

    // Another workspace, which the gateway has never had sources for.
    let w = Client::connect(&r.dir, "wb", responder(r.host.clone())).await;
    w.register("/proj/b").await;
    r.w.close();
    let activated = w.activate().await;
    assert!(activated.error.is_none(), "{:?}", activated.error);
    let r = Rig { w, ..r };
    let refused = r
        .call("write_file", json!({"path": "a.txt", "content": "x"}))
        .await;
    assert!(text_of(&refused).contains("not synced yet"), "{refused}");
    assert!(r.host.execs.lock().unwrap().is_empty());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn unreadable_profile_choices_keep_only_the_fixed_tools() {
    let r = rig("cap-corrupt").await;
    std::fs::write(r.dir.join("capability-profiles.json"), "{").unwrap();
    let r = restart(r).await;
    r.sync(Vec::new()).await;
    let listed = r.listed().await;
    assert!(!listed.iter().any(|t| t == "read_file"), "{listed:?}");
    assert!(listed.iter().any(|t| t == "workspace_info"), "{listed:?}");
    let refused = r
        .call("write_file", json!({"path": "a.txt", "content": "x"}))
        .await;
    assert!(text_of(&refused).contains("cannot be read"), "{refused}");
    assert_eq!(
        std::fs::read_to_string(r.dir.join("capability-profiles.json")).unwrap(),
        "{"
    );
}
