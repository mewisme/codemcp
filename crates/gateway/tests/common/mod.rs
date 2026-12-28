//! Test support: a minimal window client speaking the real IPC protocol over a real pipe/socket.
#![allow(dead_code, missing_docs)]

use codemcp_gateway::config::Config;
use codemcp_gateway::endpoint::EndpointFile;
use codemcp_gateway::frames::read_bounded_line;
use codemcp_gateway::run::{Running, StartError, StartOptions};
use codemcp_protocol::{
    Category, Envelope, ExecutionEnvelope, Kind, PROTOCOL_VERSION, ProtocolError, parse_envelope,
};
use interprocess::local_socket::tokio::{Stream, prelude::*};
use serde_json::{Value, json};
use std::cell::RefCell;
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, Once};
use std::time::Duration;
use tokio::io::{AsyncWriteExt, BufReader};
use tokio::sync::{mpsc, oneshot};

static N: AtomicU64 = AtomicU64::new(0);

/// The state folders made on this test's thread. They are removed when the thread ends, which is after the test body
/// has dropped its runtime and with it the gateway. A test that panics forgets them, so they stay to be looked at.
struct StateDirs(RefCell<Vec<PathBuf>>);

impl Drop for StateDirs {
    fn drop(&mut self) {
        for dir in self.0.get_mut().drain(..) {
            // Windows refuses to remove a file until whoever still has it open lets go.
            for _ in 0..10 {
                match std::fs::remove_dir_all(&dir) {
                    Err(e) if e.kind() != std::io::ErrorKind::NotFound => {
                        std::thread::sleep(Duration::from_millis(50));
                    }
                    _ => break,
                }
            }
        }
    }
}

thread_local! {
    static STATE_DIRS: StateDirs = const { StateDirs(RefCell::new(Vec::new())) };
}

fn keep_state_dirs_of_failed_tests() {
    static HOOK: Once = Once::new();
    HOOK.call_once(|| {
        let report = std::panic::take_hook();
        std::panic::set_hook(Box::new(move |info| {
            let _ = STATE_DIRS.try_with(|d| d.0.try_borrow_mut().map(|mut d| d.clear()));
            report(info);
        }));
    });
}

pub fn temp_state_dir(name: &str) -> PathBuf {
    let d = std::env::temp_dir().join(format!(
        "cm-gw-{name}-{}-{}",
        std::process::id(),
        N.fetch_add(1, Ordering::Relaxed)
    ));
    let _ = std::fs::remove_dir_all(&d);
    std::fs::create_dir_all(&d).unwrap();
    keep_state_dirs_of_failed_tests();
    STATE_DIRS.with(|dirs| dirs.0.borrow_mut().push(d.clone()));
    d
}

pub fn cfg(dir: &std::path::Path) -> Config {
    Config {
        // These suites drive the native tools one by one.
        mcp_mode: Some(codemcp_mcp::McpMode::Direct),
        state_dir: dir.to_path_buf(),
        transfer_deadline: Duration::from_millis(600),
        holder_grace: Duration::from_millis(400),
        mcp_port: 0,
        local_http_enabled: true,
        approval_inline: Duration::from_millis(400),
        approval_ticket_ttl: Duration::from_secs(20),
        run_inline: Duration::from_secs(45),
        approval_timeout: Duration::from_millis(600),
        openai_base_url: "https://api.openai.com".to_owned(),
        browser_headless: true,
        // The fixtures serve their pages from loopback; the default policy refuses it, so the fixture config says otherwise.
        browser_allow_private: true,
        tunnel_redial: codemcp_gateway::redial::Redial::default(),
    }
}

pub async fn start(cfg: Config) -> Result<Running, StartError> {
    start_with(cfg, StartOptions::default()).await
}

/// The gateway's own start, retried while Windows still holds the pipe name of a gateway that was just stopped in this
/// process: its aborted accept and connection tasks, and its clients, drop their handles only when next scheduled.
pub async fn start_with(cfg: Config, options: StartOptions) -> Result<Running, StartError> {
    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    loop {
        match codemcp_gateway::run::start_with(cfg.clone(), options.clone()).await {
            Err(StartError::Bind(e))
                if e.kind() == std::io::ErrorKind::PermissionDenied
                    && tokio::time::Instant::now() < deadline =>
            {
                tokio::time::sleep(Duration::from_millis(25)).await;
            }
            done => return done,
        }
    }
}

pub fn endpoint(dir: &std::path::Path) -> EndpointFile {
    serde_json::from_slice(&std::fs::read(dir.join("endpoint.json")).unwrap()).unwrap()
}

pub async fn connect_raw(ep: &str) -> Stream {
    #[cfg(windows)]
    let name = {
        use interprocess::local_socket::GenericNamespaced;
        ep.to_ns_name::<GenericNamespaced>().unwrap()
    };
    #[cfg(unix)]
    let name = {
        use interprocess::local_socket::GenericFilePath;
        ep.to_fs_name::<GenericFilePath>().unwrap()
    };
    Stream::connect(name).await.unwrap()
}

pub type Responder = Arc<
    dyn Fn(&Envelope) -> Option<Result<Value, (codemcp_protocol::ErrorCode, String)>> + Send + Sync,
>;

/// A window as the UI extension would behave: authenticates, then serves `host.exec` via `responder`.
pub struct Client {
    pub window: String,
    tx: mpsc::UnboundedSender<String>,
    waiting: Arc<Mutex<HashMap<String, oneshot::Sender<Envelope>>>>,
    pub events: Arc<Mutex<Vec<Envelope>>>,
    pub exec_seen: Arc<AtomicU64>,
    seq: AtomicU64,
    tasks: Vec<tokio::task::JoinHandle<()>>,
}

impl Client {
    /// Connects without authenticating (for negative tests).
    pub async fn raw(
        dir: &std::path::Path,
    ) -> (
        mpsc::UnboundedSender<String>,
        mpsc::UnboundedReceiver<Envelope>,
        Vec<tokio::task::JoinHandle<()>>,
    ) {
        let ep = endpoint(dir);
        let stream = connect_raw(&ep.endpoint).await;
        let (r, mut w) = tokio::io::split(stream);
        let (tx, mut rx) = mpsc::unbounded_channel::<String>();
        let h1 = tokio::spawn(async move {
            while let Some(l) = rx.recv().await {
                if w.write_all(l.as_bytes()).await.is_err() || w.write_all(b"\n").await.is_err() {
                    break;
                }
            }
        });
        let (otx, orx) = mpsc::unbounded_channel();
        let h2 = tokio::spawn(async move {
            let mut r = BufReader::new(r);
            while let Ok(Some(Ok(b))) = read_bounded_line(&mut r).await {
                if let Ok(e) = parse_envelope(&b) {
                    let _ = otx.send(e);
                }
            }
        });
        (tx, orx, vec![h1, h2])
    }

    pub async fn connect(dir: &std::path::Path, window: &str, responder: Responder) -> Client {
        Self::connect_with(dir, window, responder, None, None)
            .await
            .expect("auth should succeed")
    }

    /// A window of the editor installation or profile `editor`.
    pub async fn connect_of(dir: &std::path::Path, window: &str, editor: &str) -> Client {
        Self::connect_from(dir, window, ok_responder(), None, None, Some(editor))
            .await
            .expect("auth should succeed")
    }

    /// Connects and authenticates; `token`/`version` can be overridden to test rejection. Returns the error code on refusal.
    pub async fn connect_with(
        dir: &std::path::Path,
        window: &str,
        responder: Responder,
        token: Option<&str>,
        version: Option<&str>,
    ) -> Result<Client, codemcp_protocol::ErrorCode> {
        Self::connect_from(dir, window, responder, token, version, None).await
    }

    async fn connect_from(
        dir: &std::path::Path,
        window: &str,
        responder: Responder,
        token: Option<&str>,
        version: Option<&str>,
        editor: Option<&str>,
    ) -> Result<Client, codemcp_protocol::ErrorCode> {
        let ep = endpoint(dir);
        let (tx, mut orx, mut tasks) = Self::raw(dir).await;
        let auth = {
            let mut e = Envelope::request(
                "a1",
                "auth",
                json!({
                    "token": token.unwrap_or(&ep.token), "componentVersion": version.unwrap_or(&ep.version),
                    "protocolVersion": PROTOCOL_VERSION, "editor": "test", "editorId": editor
                }),
            );
            e.window_instance_id = Some(window.to_owned());
            e
        };
        tx.send(auth.encode().unwrap()).unwrap();
        let resp = tokio::time::timeout(Duration::from_secs(5), orx.recv())
            .await
            .expect("auth reply")
            .expect("open");
        if let Some(err) = resp.error {
            return Err(err.code);
        }
        let waiting: Arc<Mutex<HashMap<String, oneshot::Sender<Envelope>>>> = Arc::default();
        let events: Arc<Mutex<Vec<Envelope>>> = Arc::default();
        let exec_seen = Arc::new(AtomicU64::new(0));
        {
            let (waiting, events, tx, exec_seen) = (
                waiting.clone(),
                events.clone(),
                tx.clone(),
                exec_seen.clone(),
            );
            tasks.push(tokio::spawn(async move {
                while let Some(e) = orx.recv().await {
                    match e.kind {
                        Kind::Response => {
                            if let Some(c) = e.correlation_id.clone()
                                && let Some(w) = waiting.lock().unwrap().remove(&c)
                            {
                                let _ = w.send(e);
                            }
                        }
                        Kind::Event => events.lock().unwrap().push(e),
                        Kind::Request => {
                            if e.method.as_deref() == Some("host.exec") {
                                exec_seen.fetch_add(1, Ordering::Relaxed);
                            }
                            // Responders may block (they model a slow host): run them off the async workers, and answer
                            // each request on its own task so a hung one does not stop the host from hearing the next.
                            let (r, e2, tx2) = (responder.clone(), e.clone(), tx.clone());
                            tokio::spawn(async move {
                                let answer = tokio::task::spawn_blocking(move || r(&e2))
                                    .await
                                    .ok()
                                    .flatten();
                                let resp = match answer {
                                    Some(Ok(p)) => Envelope::ok_response(&e, "c-resp", p),
                                    Some(Err((code, msg))) => Envelope::error_response(
                                        Some(&e.id),
                                        "c-resp",
                                        codemcp_protocol::ProtocolError::new(code, msg),
                                    ),
                                    None => return, // never answer: simulates a hung host
                                };
                                let _ = tx2.send(resp.encode().unwrap());
                            });
                        }
                    }
                }
            }));
        }
        Ok(Client {
            window: window.to_owned(),
            tx,
            waiting,
            events,
            exec_seen,
            seq: AtomicU64::new(0),
            tasks,
        })
    }

    pub async fn request(&self, method: &str, payload: Value) -> Envelope {
        self.request_within(method, payload, Duration::from_secs(15))
            .await
    }

    /// Like [`Self::request`] for an operation that starts browsers and may take longer than an ordinary reply.
    pub async fn request_within(&self, method: &str, payload: Value, limit: Duration) -> Envelope {
        let id = format!(
            "{}-{}",
            self.window,
            self.seq.fetch_add(1, Ordering::Relaxed)
        );
        let mut e = Envelope::request(&id, method, payload);
        e.window_instance_id = Some(self.window.clone());
        let (otx, orx) = oneshot::channel();
        self.waiting.lock().unwrap().insert(id, otx);
        self.tx.send(e.encode().unwrap()).unwrap();
        tokio::time::timeout(limit, orx)
            .await
            .unwrap_or_else(|_| panic!("{method}: no response in time"))
            .expect("channel")
    }

    pub async fn register(&self, folder: &str) -> Value {
        let r = self
            .request(
                "workspace.update",
                json!({"label": self.window, "environment": "local", "editor": "test",
                "folders": [{"scheme": "file", "authority": "", "path": folder}]}),
            )
            .await;
        assert!(r.error.is_none(), "{:?}", r.error);
        r.payload
    }

    pub async fn activate(&self) -> Envelope {
        self.request("coordinator.activate", json!({})).await
    }

    pub fn last_state(&self) -> Option<Value> {
        self.events
            .lock()
            .unwrap()
            .iter()
            .rev()
            .find(|e| e.method.as_deref() == Some("state.changed"))
            .map(|e| e.payload.clone())
    }

    pub fn close(self) {
        for t in &self.tasks {
            t.abort(); // dropping both halves closes the pipe
        }
    }
}

pub fn ok_responder() -> Responder {
    Arc::new(|e| Some(Ok(json!({"handled": e.method, "tool": e.payload["tool"]}))))
}

pub async fn eventually<F: FnMut() -> bool>(mut f: F, what: &str) {
    for _ in 0..200 {
        if f() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    panic!("timed out waiting for {what}");
}

/// `trace.payload` of a finished call. Payloads live in an attached database and a WAL commit is not atomic across
/// the two, so the call can be visible a moment before its payload is.
pub async fn stored_payload(w: &Client, args: Value) -> Envelope {
    let mut r = w.request("trace.payload", args.clone()).await;
    for _ in 0..100 {
        if r.error.is_none() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
        r = w.request("trace.payload", args.clone()).await;
    }
    r
}

pub fn exec_env(
    window: &str,
    ws: &str,
    generation: u64,
    op: &str,
    category: Category,
) -> ExecutionEnvelope {
    ExecutionEnvelope {
        request_id: format!("req-{op}"),
        operation_id: op.to_owned(),
        caller_id: "test-caller".into(),
        window_instance_id: window.to_owned(),
        workspace_identity: ws.to_owned(),
        activation_generation: generation,
        task_id: None,
        tool: "t".into(),
        category,
        args: json!({}),
        deadline_unix_ms: std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_millis() as u64
            + 20_000,
        cancellation_id: None,
        agent_id: None,
        attempt_generation: None,
        execution_workspace_id: None,
        source_revision: None,
        intent: None,
        idempotency_key: None,
        parent_operation_id: None,
        path_policy: None,
        context_filter: None,
        roots: None,
    }
}

/// An effectful call of the active workspace that runs until it is notified, so that a handoff has to wait for it.
pub async fn open_call(
    hub: &Arc<codemcp_gateway::hub::Hub>,
    op: &str,
    tool: &str,
) -> (
    Arc<tokio::sync::Notify>,
    tokio::task::JoinHandle<Result<Value, ProtocolError>>,
) {
    let lease = hub.lease().unwrap();
    let mut env = exec_env(
        lease.window_id.as_deref().unwrap(),
        lease.workspace_identity.as_deref().unwrap(),
        lease.generation as u64,
        op,
        Category::Network,
    );
    env.tool = tool.to_owned();
    env.deadline_unix_ms += 600_000; // ends when it is told to, also under a clock a test moves
    let finish = Arc::new(tokio::sync::Notify::new());
    let (hub2, wait) = (hub.clone(), finish.clone());
    let call = tokio::spawn(async move {
        hub2.execute_local(env, |_| async move {
            wait.notified().await;
            Ok(json!({"done": true}))
        })
        .await
    });
    eventually(
        || hub.open_effectful(lease.generation) == 1,
        "the call to be in flight",
    )
    .await;
    (finish, call)
}
