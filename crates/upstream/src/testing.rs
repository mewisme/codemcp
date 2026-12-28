//! A scripted fake upstream server (feature `test-support`), deliberately independent of `rmcp`.
//!
//! STDIO: run [`run_stdio`] in a binary (this crate ships `codemcp-fake-mcp <scenario> [log]`). Streamable HTTP:
//! [`FakeHttp::start`] serves in process. Both record every JSON-RPC method they receive, so a test can prove that no
//! legacy or repeated request was sent.
//!
//! Tools of the modern server: `echo`, `sse` (answer over SSE), `fail` (`isError`), `media`, `env`, `slow` (never
//! answers), `pause` (answers after a second and a half), `big {bytes}`, `mutate` (adds a tool and announces it), `crash`, `drop` (cuts the stream), `badtype`,
//! `inputreq`, `error` (JSON-RPC error echoing `message`).

mod oauth;

pub use oauth::{Callback, FakeAuth, Quirk};

use std::io::Write as _;
use std::net::SocketAddr;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, PoisonError};

use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{broadcast, mpsc};

use crate::PROTOCOL_VERSION;

/// What kind of server to pretend to be.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Scenario {
    /// A conforming 2026-07-28 server.
    Modern,
    /// An earlier server: `server/discover` is unknown, `initialize` would succeed.
    Legacy,
    /// Rejects `server/discover` with a bare HTTP 400 (STDIO: `-32600`).
    Legacy400,
    /// Discovers, but only offers an older version.
    OldVersion,
    /// Answers discover with `-32022`.
    RejectVersion,
    /// Never answers.
    Silent,
    /// A discover result missing required fields.
    BrokenDiscover,
    /// Three pages of tools.
    Paginated,
    /// A tool list whose cursor repeats.
    CursorLoop,
    /// A tool list that never ends.
    EndlessPages,
    /// One tool with an enormous description.
    HugeDescriptor,
    /// Spawns a long-lived grandchild (STDIO only) writing a heartbeat next to the log.
    SpawnChild,
    /// Writes a lot of stderr, including its environment, then serves normally.
    Noisy,
    /// HTTP 401 with a challenge.
    Unauthorized,
    /// HTTP 307 to another origin.
    Redirect,
}

impl Scenario {
    /// Parses the binary's argument.
    pub fn parse(name: &str) -> Option<Self> {
        Some(match name {
            "modern" => Self::Modern,
            "legacy" => Self::Legacy,
            "legacy400" => Self::Legacy400,
            "old-version" => Self::OldVersion,
            "reject-version" => Self::RejectVersion,
            "silent" => Self::Silent,
            "broken-discover" => Self::BrokenDiscover,
            "paginated" => Self::Paginated,
            "cursor-loop" => Self::CursorLoop,
            "endless-pages" => Self::EndlessPages,
            "huge-descriptor" => Self::HugeDescriptor,
            "spawn-child" => Self::SpawnChild,
            "noisy" => Self::Noisy,
            _ => return None,
        })
    }
}

const PAUSE: std::time::Duration = std::time::Duration::from_millis(1500);

enum Action {
    /// Nothing to send.
    None,
    Reply(Value),
    /// Reply after [`PAUSE`].
    ReplyLate(Value),
    /// Reply on an SSE stream over HTTP.
    ReplySse(Value),
    Listen {
        id: Value,
        filter: Value,
    },
    Hang,
    Crash,
    Drop,
}

struct Server {
    scenario: Scenario,
    added: AtomicUsize,
    changed: broadcast::Sender<()>,
    /// Ends the open subscriptions.
    ended: broadcast::Sender<()>,
    refusing: AtomicBool,
}

impl Server {
    fn new(scenario: Scenario) -> Arc<Self> {
        Arc::new(Self {
            scenario,
            added: AtomicUsize::new(0),
            changed: broadcast::channel(16).0,
            ended: broadcast::channel(16).0,
            refusing: AtomicBool::new(false),
        })
    }

    fn handle(&self, message: &Value) -> Action {
        let id = &message["id"];
        let params = &message["params"];
        let Some(method) = message["method"].as_str() else {
            return Action::None;
        };
        if id.is_null() {
            return Action::None;
        }
        if self.scenario == Scenario::Silent {
            return Action::Hang;
        }
        let ok = |result: Value| Action::Reply(json!({"jsonrpc":"2.0","id":id,"result":result}));
        let err = |code: i64, message: &str, data: Value| {
            Action::Reply(
                json!({"jsonrpc":"2.0","id":id,"error":{"code":code,"message":message,"data":data}}),
            )
        };
        if method == "server/discover" {
            return match self.scenario {
                Scenario::Legacy => err(-32601, "Method not found", Value::Null),
                Scenario::Legacy400 => err(-32600, "Invalid request", Value::Null),
                Scenario::RejectVersion => err(
                    -32022,
                    "Unsupported protocol version",
                    json!({"supported":["2025-11-25"],"requested":PROTOCOL_VERSION}),
                ),
                Scenario::BrokenDiscover => ok(json!({"supportedVersions":[PROTOCOL_VERSION]})),
                scenario => ok(json!({
                    "resultType":"complete","ttlMs":0,"cacheScope":"private",
                    "supportedVersions": if scenario == Scenario::OldVersion {
                        vec!["2025-11-25"]
                    } else {
                        vec![PROTOCOL_VERSION]
                    },
                    "capabilities":{"tools":{"listChanged":true},"resources":{},"prompts":{}}
                })),
            };
        }
        // Only a client that fell back would get here on a legacy server.
        if method == "initialize" {
            return ok(
                json!({"protocolVersion":"2025-11-25","capabilities":{},"serverInfo":{"name":"old","version":"1"}}),
            );
        }
        if params["_meta"]["io.modelcontextprotocol/protocolVersion"] != PROTOCOL_VERSION {
            return err(-32602, "missing protocol version", Value::Null);
        }
        let page = |mut result: Value| {
            result["resultType"] = json!("complete");
            result["ttlMs"] = json!(1500);
            result["cacheScope"] = json!("private");
            result
        };
        match method {
            "tools/list" => ok(page(self.tools(params["cursor"].as_str()))),
            "tools/call" => self.call(id, params),
            "resources/list" => ok(page(
                json!({"resources":[{"uri":"file:///a","name":"a","mimeType":"text/plain","size":1}]}),
            )),
            "resources/templates/list" => ok(page(
                json!({"resourceTemplates":[{"uriTemplate":"file:///{path}","name":"files"}]}),
            )),
            "resources/read" => ok(page(
                json!({"contents":[{"uri":params["uri"],"mimeType":"text/plain","text":"hello"}]}),
            )),
            "prompts/list" => ok(page(
                json!({"prompts":[{"name":"greet","arguments":[{"name":"who","required":true}]}]}),
            )),
            "prompts/get" => ok(
                json!({"resultType":"complete","messages":[{"role":"user","content":{
                "type":"text","text":format!("hi {}", params["arguments"]["who"].as_str().unwrap_or(""))}}]}),
            ),
            "subscriptions/listen" if self.refusing.load(Ordering::SeqCst) => {
                err(-32603, "no subscriptions now", Value::Null)
            }
            "subscriptions/listen" => Action::Listen {
                id: id.clone(),
                filter: params["notifications"].clone(),
            },
            _ => err(-32601, "Method not found", Value::Null),
        }
    }

    fn tools(&self, cursor: Option<&str>) -> Value {
        let tool = |name: String| {
            json!({"name":name,"description":"fake","inputSchema":{"type":"object"},
                   "annotations":{"readOnlyHint":true}})
        };
        match self.scenario {
            Scenario::Paginated => match cursor {
                None => json!({"tools":[tool("a".into())],"nextCursor":""}),
                Some("") => json!({"tools":[tool("b".into())],"nextCursor":"3"}),
                _ => json!({"tools":[tool("c".into())]}),
            },
            Scenario::CursorLoop => json!({"tools":[tool("a".into())],"nextCursor":"again"}),
            Scenario::EndlessPages => {
                let n: usize = cursor.and_then(|c| c.parse().ok()).unwrap_or(0);
                json!({"tools":[tool(format!("t{n}"))],"nextCursor":(n + 1).to_string()})
            }
            Scenario::HugeDescriptor => {
                json!({"tools":[{"name":"huge","inputSchema":{"type":"object"},
                "description":"x".repeat(200 * 1024)}]})
            }
            _ => {
                let mut tools: Vec<Value> = [
                    "echo", "sse", "fail", "media", "env", "slow", "pause", "big", "mutate",
                    "crash", "drop", "badtype", "inputreq", "error",
                ]
                .into_iter()
                .map(|n| tool(n.into()))
                .collect();
                tools.extend(
                    (0..self.added.load(Ordering::SeqCst)).map(|i| tool(format!("added{i}"))),
                );
                json!({ "tools": tools })
            }
        }
    }

    fn call(&self, id: &Value, params: &Value) -> Action {
        let args = &params["arguments"];
        let result = |mut body: Value| {
            body["resultType"] = json!("complete");
            json!({"jsonrpc":"2.0","id":id,"result":body})
        };
        let text = |text: String| result(json!({"content":[{"type":"text","text":text}]}));
        match params["name"].as_str().unwrap_or_default() {
            "sse" => Action::ReplySse(text("sse".into())),
            "fail" => Action::Reply(result(
                json!({"content":[{"type":"text","text":"nope"}],"isError":true}),
            )),
            "media" => Action::Reply(result(json!({"content":[
                {"type":"image","data":"AA==","mimeType":"image/png"},
                {"type":"resource","resource":{"uri":"file:///a","text":"r"}},
                {"type":"resource_link","uri":"file:///b","name":"b"}],
                "structuredContent":{"n":1}}))),
            "env" => {
                let env: serde_json::Map<String, Value> = std::env::vars()
                    .map(|(k, v)| (k, Value::String(v)))
                    .collect();
                Action::Reply(result(json!({"content":[],"structuredContent":{
                    "env":env,"args":std::env::args().skip(1).collect::<Vec<_>>()}})))
            }
            "slow" => Action::Hang,
            "pause" => Action::ReplyLate(text("rested".into())),
            "big" => Action::Reply(text(
                "x".repeat(args["bytes"].as_u64().unwrap_or(0) as usize),
            )),
            "mutate" => {
                self.added.fetch_add(1, Ordering::SeqCst);
                let _ = self.changed.send(());
                Action::Reply(text("added".into()))
            }
            "crash" => Action::Crash,
            "drop" => Action::Drop,
            "badtype" => Action::Reply(
                json!({"jsonrpc":"2.0","id":id,"result":{"resultType":"weird","content":[]}}),
            ),
            "inputreq" => Action::Reply(json!({"jsonrpc":"2.0","id":id,"result":{
                "resultType":"input_required","requestState":"s",
                "inputRequests":{"q":{"method":"elicitation/create","params":{
                    "message":"?","requestedSchema":{"type":"object","properties":{}}}}}}})),
            "error" => Action::Reply(json!({"jsonrpc":"2.0","id":id,"error":{
                "code":-32603,"message":args["message"].as_str().unwrap_or("boom")}})),
            _ => Action::Reply(result(json!({
                "content":[{"type":"text","text":args.to_string()}],
                "structuredContent":args}))),
        }
    }
}

fn subscription_message(method: &str, id: &Value, mut params: Value) -> Value {
    params["_meta"] = json!({"io.modelcontextprotocol/subscriptionId": id});
    json!({"jsonrpc":"2.0","method":method,"params":params})
}

fn acknowledged(id: &Value, filter: &Value) -> Value {
    subscription_message(
        "notifications/subscriptions/acknowledged",
        id,
        json!({ "notifications": filter }),
    )
}

fn list_changed(id: &Value) -> Value {
    subscription_message("notifications/tools/list_changed", id, json!({}))
}

fn heartbeat(path: PathBuf) -> ! {
    loop {
        if let Ok(mut file) = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(&path)
        {
            let _ = file.write_all(b".");
        }
        std::thread::sleep(std::time::Duration::from_millis(20));
    }
}

/// Serves one client on stdin/stdout until it closes. `args` are `<scenario> [log-file]`; the log gets one received
/// method per line.
pub async fn run_stdio(args: &[String]) {
    let name = args.first().map(String::as_str).unwrap_or("modern");
    let log = args.get(1).map(PathBuf::from);
    if name == "heartbeat" {
        heartbeat(PathBuf::from(args.get(1).cloned().unwrap_or_default()));
    }
    let scenario = Scenario::parse(name).unwrap_or(Scenario::Modern);
    if scenario == Scenario::SpawnChild
        && let (Some(log), Ok(exe)) = (&log, std::env::current_exe())
    {
        // Inherits stdout, as a careless server's worker would.
        let _ = std::process::Command::new(exe)
            .arg("heartbeat")
            .arg(log.with_extension("beat"))
            .stdin(std::process::Stdio::null())
            .spawn();
    }
    if scenario == Scenario::Noisy {
        for (key, value) in std::env::vars() {
            eprintln!("{key}={value}");
        }
        for i in 0..4000 {
            eprintln!("noise line {i} ----------------------------------------");
        }
        eprintln!(
            "TOKEN is {}",
            std::env::var("API_TOKEN").unwrap_or_default()
        );
    }
    let server = Server::new(scenario);
    let (out, mut outbox) = mpsc::unbounded_channel::<Value>();
    let writer = tokio::spawn(async move {
        let mut stdout = tokio::io::stdout();
        while let Some(message) = outbox.recv().await {
            let line = format!("{message}\n");
            if stdout.write_all(line.as_bytes()).await.is_err() || stdout.flush().await.is_err() {
                break;
            }
        }
    });
    let mut lines = BufReader::new(tokio::io::stdin()).lines();
    while let Ok(Some(line)) = lines.next_line().await {
        let Ok(message) = serde_json::from_str::<Value>(&line) else {
            continue;
        };
        if let Some(log) = &log
            && let Ok(mut file) = std::fs::OpenOptions::new()
                .create(true)
                .append(true)
                .open(log)
        {
            let _ = writeln!(file, "{}", message["method"].as_str().unwrap_or("?"));
        }
        match server.handle(&message) {
            Action::Reply(reply) | Action::ReplySse(reply) => {
                let _ = out.send(reply);
            }
            Action::ReplyLate(reply) => {
                let out = out.clone();
                tokio::spawn(async move {
                    tokio::time::sleep(PAUSE).await;
                    let _ = out.send(reply);
                });
            }
            Action::Listen { id, filter } => {
                let mut changed = server.changed.subscribe();
                let out = out.clone();
                let _ = out.send(acknowledged(&id, &filter));
                tokio::spawn(async move {
                    while changed.recv().await.is_ok() {
                        let _ = out.send(list_changed(&id));
                    }
                });
            }
            Action::Crash | Action::Drop => std::process::exit(3),
            Action::None | Action::Hang => {}
        }
    }
    writer.abort();
}

/// One HTTP request the fake received.
#[derive(Debug, Clone)]
pub struct Recorded {
    /// HTTP method.
    pub verb: String,
    /// Request path.
    pub path: String,
    /// Raw body.
    pub raw: String,
    /// Header names (lower case) and values.
    pub headers: Vec<(String, String)>,
    /// JSON body (`null` if none).
    pub body: Value,
}

impl Recorded {
    /// JSON-RPC method, or empty.
    pub fn rpc(&self) -> &str {
        self.body["method"].as_str().unwrap_or_default()
    }

    /// A header value.
    pub fn header(&self, name: &str) -> Option<&str> {
        self.headers
            .iter()
            .find(|(n, _)| n == name)
            .map(|(_, v)| v.as_str())
    }
}

#[derive(Default)]
struct Log {
    requests: Vec<Recorded>,
    closed_streams: usize,
}

/// An in-process Streamable HTTP fake on `127.0.0.1`.
pub struct FakeHttp {
    /// Endpoint URL.
    pub url: String,
    auth: Option<Arc<FakeAuth>>,
    log: Arc<Mutex<Log>>,
    server: Arc<Server>,
    task: tokio::task::JoinHandle<()>,
}

impl Drop for FakeHttp {
    fn drop(&mut self) {
        self.task.abort();
    }
}

impl FakeHttp {
    /// Starts serving.
    pub async fn start(scenario: Scenario) -> std::io::Result<Self> {
        Self::start_on(scenario, ([127, 0, 0, 1], 0).into()).await
    }

    /// [`FakeHttp::start`] on an address of the caller's.
    pub async fn start_on(scenario: Scenario, address: SocketAddr) -> std::io::Result<Self> {
        Self::bind(scenario, None, address).await
    }

    /// Starts a modern server that requires a token from its own mock authorization server.
    pub async fn start_protected(quirk: Quirk) -> std::io::Result<Self> {
        Self::bind(Scenario::Modern, Some(quirk), ([127, 0, 0, 1], 0).into()).await
    }

    async fn bind(
        scenario: Scenario,
        quirk: Option<Quirk>,
        address: SocketAddr,
    ) -> std::io::Result<Self> {
        let listener = TcpListener::bind(address).await?;
        let base = format!("http://{}", listener.local_addr()?);
        let url = format!("{base}/mcp");
        let auth = quirk.map(|quirk| Arc::new(FakeAuth::new(base, quirk)));
        let log = Arc::new(Mutex::new(Log::default()));
        let server = Server::new(scenario);
        let (shared, protection, serving) = (log.clone(), auth.clone(), server.clone());
        let task = tokio::spawn(async move {
            while let Ok((stream, _)) = listener.accept().await {
                let served = serve(stream, serving.clone(), protection.clone(), shared.clone());
                tokio::spawn(served);
            }
        });
        Ok(Self {
            url,
            auth,
            log,
            server,
            task,
        })
    }

    /// Cuts the open subscriptions, as a proxy does with idle streams.
    pub fn end_subscriptions(&self) {
        let _ = self.server.ended.send(());
    }

    /// Whether new subscriptions are refused from now on.
    pub fn refuse_subscriptions(&self, refuse: bool) {
        self.server.refusing.store(refuse, Ordering::SeqCst);
    }

    /// Adds a tool and announces it.
    pub fn add_tool(&self) {
        self.server.added.fetch_add(1, Ordering::SeqCst);
        let _ = self.server.changed.send(());
    }

    /// The authorization server of a protected fake.
    pub fn auth(&self) -> Option<&FakeAuth> {
        self.auth.as_deref()
    }

    /// Everything received so far.
    pub fn requests(&self) -> Vec<Recorded> {
        self.log
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .requests
            .clone()
    }

    /// Received JSON-RPC methods in order.
    pub fn methods(&self) -> Vec<String> {
        self.requests().iter().map(|r| r.rpc().to_owned()).collect()
    }

    /// Response streams the client closed while the server was still holding them.
    pub fn closed_streams(&self) -> usize {
        self.log
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .closed_streams
    }
}

async fn read_request(stream: &mut BufReader<TcpStream>) -> Option<Recorded> {
    let mut line = String::new();
    stream.read_line(&mut line).await.ok()?;
    let mut start = line.split(' ');
    let verb = start.next()?.to_owned();
    let path = start.next()?.to_owned();
    let mut headers = Vec::new();
    let mut length = 0usize;
    loop {
        line.clear();
        if stream.read_line(&mut line).await.ok()? == 0 {
            return None;
        }
        let Some((name, value)) = line.trim_end().split_once(':') else {
            break;
        };
        let name = name.to_ascii_lowercase();
        let value = value.trim().to_owned();
        if name == "content-length" {
            length = value.parse().ok()?;
        }
        headers.push((name, value));
    }
    let mut body = vec![0; length.min(1024 * 1024)];
    stream.read_exact(&mut body).await.ok()?;
    Some(Recorded {
        verb,
        path,
        headers,
        body: serde_json::from_slice(&body).unwrap_or(Value::Null),
        raw: String::from_utf8_lossy(&body).into_owned(),
    })
}

async fn respond(stream: &mut BufReader<TcpStream>, status: &str, headers: &str, body: &str) {
    let response = format!(
        "HTTP/1.1 {status}\r\nconnection: close\r\ncontent-length: {}\r\n{headers}\r\n{body}",
        body.len()
    );
    let _ = stream.write_all(response.as_bytes()).await;
    let _ = stream.flush().await;
}

async fn event(stream: &mut BufReader<TcpStream>, message: &Value) -> std::io::Result<()> {
    stream
        .write_all(format!("data: {message}\n\n").as_bytes())
        .await?;
    stream.flush().await
}

/// Opens an SSE response; the body is delimited by closing the connection.
async fn open_stream(stream: &mut BufReader<TcpStream>) -> std::io::Result<()> {
    stream
        .write_all(
            b"HTTP/1.1 200 OK\r\nconnection: close\r\ncontent-type: text/event-stream\r\n\r\n: hi\n\n",
        )
        .await?;
    stream.flush().await
}

async fn serve(
    stream: TcpStream,
    server: Arc<Server>,
    auth: Option<Arc<FakeAuth>>,
    log: Arc<Mutex<Log>>,
) {
    let mut stream = BufReader::new(stream);
    let Some(request) = read_request(&mut stream).await else {
        return;
    };
    let message = request.body.clone();
    let refusal = auth.as_deref().and_then(|auth| {
        if request.path != "/mcp" {
            return Some(auth.serve(&request.verb, &request.path, &request.raw));
        }
        let authorized = auth.accepts(request.header("authorization"));
        (!authorized).then(|| ("401 Unauthorized", auth.challenge(), String::new()))
    });
    log.lock()
        .unwrap_or_else(PoisonError::into_inner)
        .requests
        .push(request);
    let closed = |log: &Mutex<Log>| {
        log.lock()
            .unwrap_or_else(PoisonError::into_inner)
            .closed_streams += 1;
    };
    if let Some((status, headers, body)) = refusal {
        return respond(&mut stream, status, &headers, &body).await;
    }
    match server.scenario {
        Scenario::Unauthorized => {
            let challenge =
                "www-authenticate: Bearer resource_metadata=\"https://a.example/m\"\r\n";
            return respond(&mut stream, "401 Unauthorized", challenge, "").await;
        }
        Scenario::Redirect => {
            let location = "location: http://127.0.0.2:9/mcp\r\n";
            return respond(&mut stream, "307 Temporary Redirect", location, "").await;
        }
        Scenario::Legacy400 => return respond(&mut stream, "400 Bad Request", "", "").await,
        _ => {}
    }
    let mut probe = [0u8; 1];
    match server.handle(&message) {
        Action::Reply(reply) => {
            let status = if reply["error"]["code"] == -32601 {
                "404 Not Found"
            } else {
                "200 OK"
            };
            let json = "content-type: application/json\r\n";
            respond(&mut stream, status, json, &reply.to_string()).await;
        }
        Action::ReplyLate(reply) => {
            tokio::time::sleep(PAUSE).await;
            let json = "content-type: application/json\r\n";
            respond(&mut stream, "200 OK", json, &reply.to_string()).await;
        }
        Action::ReplySse(reply) => {
            if open_stream(&mut stream).await.is_ok() {
                let _ = event(&mut stream, &reply).await;
            }
        }
        Action::Listen { id, filter } => {
            let mut changed = server.changed.subscribe();
            let mut ended = server.ended.subscribe();
            if open_stream(&mut stream).await.is_err()
                || event(&mut stream, &acknowledged(&id, &filter))
                    .await
                    .is_err()
            {
                return;
            }
            loop {
                tokio::select! {
                    change = changed.recv() => {
                        if change.is_err() || event(&mut stream, &list_changed(&id)).await.is_err() {
                            break;
                        }
                    }
                    _ = ended.recv() => return,
                    _ = stream.read(&mut probe) => break,
                }
            }
            closed(&log);
        }
        Action::Hang => {
            if open_stream(&mut stream).await.is_ok() {
                let _ = stream.read(&mut probe).await;
                closed(&log);
            }
        }
        // The stream ends without a response; the event id would invite a legacy resume.
        Action::Crash | Action::Drop => {
            if open_stream(&mut stream).await.is_ok() {
                let _ = stream.write_all(b"id: 7\nretry: 1\ndata: \n\n").await;
                let _ = stream.flush().await;
            }
        }
        Action::None => respond(&mut stream, "202 Accepted", "", "").await,
    }
}
