//! A **mock** of the Cloudflare Edge for deterministic tests.
//!
//! It speaks the tunnel protocol as this crate understands it (QUIC with the `argotunnel` ALPN, a Cap'n Proto
//! `RegistrationServer` on the first client stream, Edge-initiated data and RPC streams). Passing tests against it
//! prove the connector is self-consistent; they are NOT evidence of compatibility with the real Cloudflare Edge,
//! which needs a live run with an authorized test tunnel (see `docs/connections/cloudflare.md`).

use crate::client::EdgeOverride;
use crate::quic_metadata_protocol_capnp::{ConnectionType, connect_request};
use crate::stream::{DATA_SIGNATURE, RPC_SIGNATURE, read_message};
use crate::tunnelrpc_capnp::{configuration_manager, registration_server};
use capnp::message::ReaderOptions;
use capnp_rpc::{RpcSystem, rpc_twoparty_capnp, twoparty};
use std::net::SocketAddr;
use std::rc::Rc;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, PoisonError};
use std::time::Duration;
use tokio::task::LocalSet;
use tokio_util::compat::{TokioAsyncReadCompatExt, TokioAsyncWriteCompatExt};
use uuid::Uuid;

/// How the mock Edge treats registrations.
#[derive(Clone)]
pub struct MockEdgeOptions {
    /// Accepted account tag.
    pub account_tag: String,
    /// Accepted tunnel secret.
    pub secret: Vec<u8>,
    /// Accepted tunnel id.
    pub tunnel_id: Uuid,
    /// Reported `tunnelIsRemotelyManaged`.
    pub remotely_managed: bool,
    /// Data-center code reported on success.
    pub location: String,
    /// Refuse every registration with `(cause, should_retry)`.
    pub reject: Option<(String, bool)>,
}

impl MockEdgeOptions {
    /// Options accepting exactly these credentials.
    pub fn new(account_tag: &str, secret: &[u8], tunnel_id: Uuid) -> Self {
        Self {
            account_tag: account_tag.to_owned(),
            secret: secret.to_vec(),
            tunnel_id,
            remotely_managed: true,
            location: "TST".to_owned(),
            reject: None,
        }
    }
}

#[derive(Default)]
struct Shared {
    registrations: AtomicUsize,
    unregistered: AtomicBool,
    revoked: AtomicBool,
    conn: Mutex<Option<quinn::Connection>>,
    last_client_version: Mutex<Option<String>>,
    last_features: Mutex<Vec<String>>,
    local_config: Mutex<Option<Vec<u8>>>,
}

/// A request to send through the tunnel.
pub struct MockRequest {
    /// HTTP method.
    pub method: String,
    /// Host header / `HttpHost`.
    pub host: String,
    /// Path and query.
    pub path: String,
    /// Header pairs.
    pub headers: Vec<(String, String)>,
    /// Body.
    pub body: Vec<u8>,
    /// Connection type to announce (`http`, `websocket`, `tcp`).
    pub kind: String,
}

impl MockRequest {
    /// A bodiless GET.
    pub fn get(host: &str, path: &str) -> Self {
        Self {
            method: "GET".into(),
            host: host.into(),
            path: path.into(),
            headers: Vec::new(),
            body: Vec::new(),
            kind: "http".into(),
        }
    }

    /// A JSON POST with `Content-Length`.
    pub fn post_json(host: &str, path: &str, body: &str) -> Self {
        Self {
            method: "POST".into(),
            host: host.into(),
            path: path.into(),
            headers: vec![
                ("Content-Type".into(), "application/json".into()),
                ("Content-Length".into(), body.len().to_string()),
            ],
            body: body.as_bytes().to_vec(),
            kind: "http".into(),
        }
    }

    /// Adds a header.
    pub fn header(mut self, k: &str, v: &str) -> Self {
        self.headers.push((k.into(), v.into()));
        self
    }
}

/// Response read back from the tunnel.
#[derive(Debug)]
pub struct MockResponse {
    /// Status from the `HttpStatus` metadata (0 when the response carried an error instead).
    pub status: u16,
    /// Error text of a `ConnectResponse` error.
    pub error: Option<String>,
    /// Header pairs (lowercase names).
    pub headers: Vec<(String, String)>,
    /// Body.
    pub body: Vec<u8>,
}

impl MockResponse {
    /// First header value.
    pub fn header(&self, name: &str) -> Option<&str> {
        self.headers
            .iter()
            .find(|(k, _)| k == name)
            .map(|(_, v)| v.as_str())
    }
}

/// A running mock Edge.
pub struct MockEdge {
    addr: SocketAddr,
    roots_pem: Vec<u8>,
    shared: Arc<Shared>,
    endpoint: quinn::Endpoint,
    task: tokio::task::JoinHandle<()>,
}

fn server_config() -> (quinn::ServerConfig, Vec<u8>) {
    let cert = rcgen::generate_simple_self_signed(vec!["quic.cftunnel.com".to_owned()])
        .expect("self-signed cert");
    let pem = cert.cert.pem().into_bytes();
    let der = cert.cert.der().clone();
    let key = rustls_pki_types::PrivateKeyDer::Pkcs8(cert.signing_key.serialize_der().into());
    let provider = Arc::new(rustls::crypto::aws_lc_rs::default_provider());
    let mut tls = rustls::ServerConfig::builder_with_provider(provider)
        .with_protocol_versions(&[&rustls::version::TLS13])
        .expect("tls13")
        .with_no_client_auth()
        .with_single_cert(vec![der], key)
        .expect("cert");
    tls.alpn_protocols = vec![b"argotunnel".to_vec()];
    let quic = quinn::crypto::rustls::QuicServerConfig::try_from(tls).expect("quic tls");
    let mut cfg = quinn::ServerConfig::with_crypto(Arc::new(quic));
    let mut t = quinn::TransportConfig::default();
    t.max_concurrent_bidi_streams(quinn::VarInt::from_u32(64));
    cfg.transport_config(Arc::new(t));
    (cfg, pem)
}

impl MockEdge {
    /// Starts a mock Edge on a loopback UDP port.
    pub async fn start(opts: MockEdgeOptions) -> MockEdge {
        let (cfg, roots_pem) = server_config();
        let endpoint = quinn::Endpoint::server(cfg, SocketAddr::from(([127, 0, 0, 1], 0)))
            .expect("mock edge endpoint");
        let addr = endpoint.local_addr().expect("addr");
        let shared = Arc::new(Shared::default());
        let task = {
            let endpoint = endpoint.clone();
            let shared = Arc::clone(&shared);
            let opts = Arc::new(opts);
            tokio::spawn(async move {
                while let Some(incoming) = endpoint.accept().await {
                    let shared = Arc::clone(&shared);
                    let opts = Arc::clone(&opts);
                    tokio::spawn(async move {
                        let Ok(conn) = incoming.await else { return };
                        serve_connection(conn, opts, shared).await;
                    });
                }
            })
        };
        MockEdge {
            addr,
            roots_pem,
            shared,
            endpoint,
            task,
        }
    }

    /// Configuration that points a tunnel at this mock.
    pub fn edge_override(&self) -> EdgeOverride {
        EdgeOverride {
            addrs: vec![self.addr],
            server_name: "quic.cftunnel.com".to_owned(),
            roots_pem: self.roots_pem.clone(),
        }
    }

    /// Successful registrations so far.
    pub fn registrations(&self) -> usize {
        self.shared.registrations.load(Ordering::SeqCst)
    }

    /// Whether the connector called `unregisterConnection`.
    pub fn unregistered(&self) -> bool {
        self.shared.unregistered.load(Ordering::SeqCst)
    }

    /// Version string the connector reported.
    pub fn client_version(&self) -> Option<String> {
        self.shared
            .last_client_version
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .clone()
    }

    /// Features the connector reported.
    pub fn client_features(&self) -> Vec<String> {
        self.shared
            .last_features
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .clone()
    }

    /// Local configuration the connector pushed (non-managed tunnels).
    pub fn local_config(&self) -> Option<Vec<u8>> {
        self.shared
            .local_config
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .clone()
    }

    /// Waits until at least `n` registrations happened.
    pub async fn wait_registrations(&self, n: usize, timeout: Duration) -> bool {
        tokio::time::timeout(timeout, async {
            while self.registrations() < n {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .is_ok()
    }

    fn conn(&self) -> Result<quinn::Connection, String> {
        self.shared
            .conn
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .clone()
            .ok_or_else(|| "no connector connected".to_owned())
    }

    /// While set, every registration is refused for good ("invalid tunnel credentials"), as when the tunnel's secret
    /// was rotated or revoked; clearing it makes the same credentials valid again.
    pub fn set_revoked(&self, revoked: bool) {
        self.shared.revoked.store(revoked, Ordering::SeqCst);
    }

    /// Drops the current connection abruptly (an Edge restart or network loss).
    pub fn drop_connection(&self) {
        if let Some(c) = self
            .shared
            .conn
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .take()
        {
            c.close(
                quinn::VarInt::from_u32(7),
                b"mock edge dropped the connection",
            );
        }
    }

    /// Pushes a remote configuration over a fresh RPC stream; returns `(latestAppliedVersion, err)`.
    pub async fn push_config(
        &self,
        version: i32,
        json: &str,
    ) -> Result<(i32, Option<String>), String> {
        let conn = self.conn()?;
        let (mut send, recv) = conn.open_bi().await.map_err(|e| e.to_string())?;
        tokio::io::AsyncWriteExt::write_all(&mut send, &RPC_SIGNATURE)
            .await
            .map_err(|e| e.to_string())?;
        let json = json.as_bytes().to_vec();
        let (tx, rx) = tokio::sync::oneshot::channel();
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .map_err(|e| e.to_string())?;
        std::thread::spawn(move || {
            let local = LocalSet::new();
            let out = rt.block_on(local.run_until(async move {
                let network = twoparty::VatNetwork::new(
                    recv.compat(),
                    send.compat_write(),
                    rpc_twoparty_capnp::Side::Client,
                    ReaderOptions::new(),
                );
                let mut rpc = RpcSystem::new(Box::new(network), None);
                let cm: configuration_manager::Client =
                    rpc.bootstrap(rpc_twoparty_capnp::Side::Server);
                tokio::task::spawn_local(rpc);
                let mut req = cm.update_configuration_request();
                req.get().set_version(version);
                req.get().set_config(&json);
                let resp = tokio::time::timeout(Duration::from_secs(10), req.send().promise)
                    .await
                    .map_err(|_| "update timed out".to_owned())?
                    .map_err(|e| e.to_string())?;
                let r = resp
                    .get()
                    .map_err(|e| e.to_string())?
                    .get_result()
                    .map_err(|e| e.to_string())?;
                let err = r
                    .get_err()
                    .map_err(|e| e.to_string())?
                    .to_str()
                    .map_err(|e| e.to_string())?;
                Ok::<_, String>((
                    r.get_latest_applied_version(),
                    (!err.is_empty()).then(|| err.to_owned()),
                ))
            }));
            let _ = tx.send(out);
        });
        rx.await.map_err(|_| "rpc thread died".to_owned())?
    }

    /// Sends one request through the tunnel and reads the full answer.
    pub async fn request(&self, req: MockRequest) -> Result<MockResponse, String> {
        self.request_raw(request_wire(&req)?).await
    }

    /// Sends arbitrary bytes on a fresh stream, finishes it, and parses whatever comes back.
    pub async fn request_raw(&self, wire: Vec<u8>) -> Result<MockResponse, String> {
        let conn = self.conn()?;
        let (mut send, mut recv) = conn.open_bi().await.map_err(|e| e.to_string())?;
        tokio::io::AsyncWriteExt::write_all(&mut send, &wire)
            .await
            .map_err(|e| e.to_string())?;
        send.finish().map_err(|e| e.to_string())?;
        let mut all = Vec::new();
        tokio::time::timeout(
            Duration::from_secs(20),
            recv.read_to_end(usize::MAX).await_into(&mut all),
        )
        .await
        .map_err(|_| "response timed out".to_owned())??;
        parse_response(&all).await
    }

    /// Sends a request and abandons it right away (the caller went away): resets the stream before any answer.
    pub async fn request_and_abandon(&self, req: MockRequest) -> Result<(), String> {
        let conn = self.conn()?;
        let wire = request_wire(&req)?;
        let (mut send, mut recv) = conn.open_bi().await.map_err(|e| e.to_string())?;
        tokio::io::AsyncWriteExt::write_all(&mut send, &wire)
            .await
            .map_err(|e| e.to_string())?;
        // Give the connector time to read the request and start the handler, then walk away.
        tokio::time::sleep(Duration::from_millis(200)).await;
        let _ = send.reset(quinn::VarInt::from_u32(0));
        let _ = recv.stop(quinn::VarInt::from_u32(0));
        Ok(())
    }

    /// Closes the endpoint.
    pub fn shutdown(self) {
        self.task.abort();
        self.endpoint.close(quinn::VarInt::from_u32(0), b"");
    }
}

fn request_wire(req: &MockRequest) -> Result<Vec<u8>, String> {
    let mut msg = capnp::message::Builder::new_default();
    {
        let mut r = msg.init_root::<connect_request::Builder>();
        r.set_dest(&req.path);
        r.set_type(match req.kind.as_str() {
            "websocket" => ConnectionType::Websocket,
            "tcp" => ConnectionType::Tcp,
            _ => ConnectionType::Http,
        });
        let mut md =
            r.init_metadata(u32::try_from(req.headers.len() + 2).map_err(|e| e.to_string())?);
        {
            let mut m = md.reborrow().get(0);
            m.set_key("HttpMethod");
            m.set_val(&req.method);
            let mut m = md.reborrow().get(1);
            m.set_key("HttpHost");
            m.set_val(&req.host);
        }
        for (i, (k, v)) in req.headers.iter().enumerate() {
            let mut m = md
                .reborrow()
                .get(u32::try_from(i + 2).map_err(|e| e.to_string())?);
            m.set_key(format!("HttpHeader:{k}"));
            m.set_val(v);
        }
    }
    let mut wire = Vec::new();
    wire.extend_from_slice(&DATA_SIGNATURE);
    wire.extend_from_slice(b"01");
    wire.extend_from_slice(&capnp::serialize::write_message_to_words(&msg));
    wire.extend_from_slice(&req.body);
    Ok(wire)
}

trait AwaitInto {
    fn await_into(self, out: &mut Vec<u8>)
    -> impl std::future::Future<Output = Result<(), String>>;
}

impl<F> AwaitInto for F
where
    F: std::future::Future<Output = Result<Vec<u8>, quinn::ReadToEndError>>,
{
    async fn await_into(self, out: &mut Vec<u8>) -> Result<(), String> {
        *out = self.await.map_err(|e| e.to_string())?;
        Ok(())
    }
}

async fn parse_response(all: &[u8]) -> Result<MockResponse, String> {
    if all.len() < 8 || all[..6] != DATA_SIGNATURE || &all[6..8] != b"01" {
        return Err(format!(
            "unexpected response preamble ({} bytes)",
            all.len()
        ));
    }
    let mut rest = &all[8..];
    let before = rest.len();
    let msg = read_message(&mut rest, 1 << 20)
        .await
        .map_err(|e| e.to_string())?;
    let consumed = before - rest.len();
    let body = all[8 + consumed..].to_vec();
    let r = msg
        .get_root::<crate::quic_metadata_protocol_capnp::connect_response::Reader>()
        .map_err(|e| e.to_string())?;
    let error = r
        .get_error()
        .map_err(|e| e.to_string())?
        .to_str()
        .map_err(|e| e.to_string())?;
    let mut status = 0u16;
    let mut headers = Vec::new();
    for m in r.get_metadata().map_err(|e| e.to_string())? {
        let k = m
            .get_key()
            .map_err(|e| e.to_string())?
            .to_str()
            .map_err(|e| e.to_string())?;
        let v = m
            .get_val()
            .map_err(|e| e.to_string())?
            .to_str()
            .map_err(|e| e.to_string())?;
        if k == "HttpStatus" {
            status = v.parse().map_err(|_| "bad status".to_owned())?;
        } else if let Some(name) = k.strip_prefix("HttpHeader:") {
            headers.push((name.to_ascii_lowercase(), v.to_owned()));
        }
    }
    Ok(MockResponse {
        status,
        error: (!error.is_empty()).then(|| error.to_owned()),
        headers,
        body,
    })
}

async fn serve_connection(
    conn: quinn::Connection,
    opts: Arc<MockEdgeOptions>,
    shared: Arc<Shared>,
) {
    // First client-opened stream is the control stream.
    let Ok((send, recv)) = conn.accept_bi().await else {
        return;
    };
    let (done_tx, done_rx) = tokio::sync::oneshot::channel::<()>();
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("rt");
    let thread_shared = Arc::clone(&shared);
    let thread_conn = conn.clone();
    std::thread::spawn(move || {
        let local = LocalSet::new();
        rt.block_on(local.run_until(async move {
            let network = twoparty::VatNetwork::new(
                recv.compat(),
                send.compat_write(),
                rpc_twoparty_capnp::Side::Server,
                ReaderOptions::new(),
            );
            let client: registration_server::Client = capnp_rpc::new_client(RegistrationImpl {
                opts,
                shared: thread_shared,
                conn: thread_conn,
            });
            let rpc = RpcSystem::new(Box::new(network), Some(client.client));
            let _ = tokio::select! {
                r = rpc => r.map_err(|_| ()),
                _ = done_rx => Ok(()),
            };
        }));
    });
    conn.closed().await;
    {
        let mut cur = shared.conn.lock().unwrap_or_else(PoisonError::into_inner);
        if cur
            .as_ref()
            .is_some_and(|c| c.stable_id() == conn.stable_id())
        {
            *cur = None;
        }
    }
    let _ = done_tx.send(());
}

struct RegistrationImpl {
    opts: Arc<MockEdgeOptions>,
    shared: Arc<Shared>,
    conn: quinn::Connection,
}

impl registration_server::Server for RegistrationImpl {
    fn register_connection(
        self: Rc<Self>,
        params: registration_server::RegisterConnectionParams,
        mut results: registration_server::RegisterConnectionResults,
    ) -> impl std::future::Future<Output = Result<(), capnp::Error>> + 'static {
        let r = (|| -> Result<(), capnp::Error> {
            let p = params.get()?;
            let auth = p.get_auth()?;
            let ok = auth.get_account_tag()?.to_str()? == self.opts.account_tag
                && auth.get_tunnel_secret()? == self.opts.secret.as_slice()
                && p.get_tunnel_id()? == self.opts.tunnel_id.as_bytes()
                && !self.shared.revoked.load(Ordering::SeqCst);
            let client = p.get_options()?.get_client()?;
            *self
                .shared
                .last_client_version
                .lock()
                .unwrap_or_else(PoisonError::into_inner) =
                Some(client.get_version()?.to_str()?.to_owned());
            let mut feats = Vec::new();
            for f in client.get_features()? {
                feats.push(f?.to_str()?.to_owned());
            }
            *self
                .shared
                .last_features
                .lock()
                .unwrap_or_else(PoisonError::into_inner) = feats;
            let resp = results.get().init_result().init_result();
            match (&self.opts.reject, ok) {
                (Some((cause, retry)), _) => {
                    let mut e = resp.init_error();
                    e.set_cause(cause);
                    e.set_should_retry(*retry);
                    e.set_retry_after(0);
                }
                (None, false) => {
                    let mut e = resp.init_error();
                    e.set_cause("invalid tunnel credentials");
                    e.set_should_retry(false);
                }
                (None, true) => {
                    let mut d = resp.init_connection_details();
                    d.set_uuid(&[7u8; 16]);
                    d.set_location_name(&self.opts.location);
                    d.set_tunnel_is_remotely_managed(self.opts.remotely_managed);
                    // Only a registered connector is reachable for requests and configuration pushes.
                    *self
                        .shared
                        .conn
                        .lock()
                        .unwrap_or_else(PoisonError::into_inner) = Some(self.conn.clone());
                    self.shared.registrations.fetch_add(1, Ordering::SeqCst);
                }
            }
            Ok(())
        })();
        async move { r }
    }

    fn unregister_connection(
        self: Rc<Self>,
        _: registration_server::UnregisterConnectionParams,
        _: registration_server::UnregisterConnectionResults,
    ) -> impl std::future::Future<Output = Result<(), capnp::Error>> + 'static {
        self.shared.unregistered.store(true, Ordering::SeqCst);
        async { Ok(()) }
    }

    fn update_local_configuration(
        self: Rc<Self>,
        params: registration_server::UpdateLocalConfigurationParams,
        _: registration_server::UpdateLocalConfigurationResults,
    ) -> impl std::future::Future<Output = Result<(), capnp::Error>> + 'static {
        let r = params
            .get()
            .and_then(|p| p.get_config().map(<[u8]>::to_vec));
        let r = r.map(|c| {
            *self
                .shared
                .local_config
                .lock()
                .unwrap_or_else(PoisonError::into_inner) = Some(c);
        });
        async move { r }
    }
}
