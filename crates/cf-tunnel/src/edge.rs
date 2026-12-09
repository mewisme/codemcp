//! Edge discovery, TLS/QUIC dialing and the per-connection session loop.

use crate::client::TunnelConfig;
use crate::handler::TunnelHttpHandler;
use crate::ingress::RouteStore;
use crate::rpc::{self, ConnectionDetails, RegisterError, RegisterParams};
use crate::stream::{Counters, DATA_SIGNATURE, DataContext, Limits, RPC_SIGNATURE, serve_data};
use crate::token::Credentials;
use quinn::crypto::rustls::QuicClientConfig;
use rustls_pki_types::{CertificateDer, pem::PemObject};
use std::net::SocketAddr;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::{Duration, Instant};
use tokio::sync::{Notify, Semaphore};
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

/// ALPN the Edge expects.
const ALPN: &[u8] = b"argotunnel";
/// TLS server name of the QUIC listeners.
pub(crate) const EDGE_SERVER_NAME: &str = "quic.cftunnel.com";
const SRV_NAME: &str = "_v2-origintunneld._tcp.argotunnel.com";
const DOH_ENDPOINT: &str = "https://1.1.1.1/dns-query";
/// Used when SRV discovery is unavailable; both resolve to the same fleet.
const FALLBACK_HOSTS: [&str; 2] = ["region1.v2.argotunnel.com", "region2.v2.argotunnel.com"];
const EDGE_PORT: u16 = 7844;
/// Concurrent in-flight requests per connection. Further streams wait in QUIC flow control.
const MAX_INFLIGHT: usize = 256;
const CLOUDFLARE_ROOTS: &[u8] = include_bytes!("../cloudflare-edge-roots.pem");
const FEATURES: [&str; 3] = [
    "allow_remote_config",
    "serialized_headers",
    "support_quic_eof",
];

/// Builds the rustls trust store from PEM text.
pub(crate) fn root_store(pem: &[u8]) -> Result<rustls::RootCertStore, String> {
    let mut store = rustls::RootCertStore::empty();
    let mut n = 0;
    for cert in CertificateDer::pem_slice_iter(pem) {
        let cert = cert.map_err(|_| "invalid certificate PEM".to_owned())?;
        store
            .add(cert)
            .map_err(|_| "unusable root certificate".to_owned())?;
        n += 1;
    }
    if n == 0 {
        return Err("no root certificates".to_owned());
    }
    Ok(store)
}

/// QUIC client configuration trusting only `roots_pem` (the Cloudflare tunnel roots unless overridden).
pub(crate) fn client_config(roots_pem: Option<&[u8]>) -> Result<quinn::ClientConfig, String> {
    let roots = root_store(roots_pem.unwrap_or(CLOUDFLARE_ROOTS))?;
    let provider = Arc::new(rustls::crypto::aws_lc_rs::default_provider());
    let mut tls = rustls::ClientConfig::builder_with_provider(provider)
        .with_protocol_versions(&[&rustls::version::TLS13])
        .map_err(|_| "tls provider rejected TLS 1.3".to_owned())?
        .with_root_certificates(roots)
        .with_no_client_auth();
    tls.alpn_protocols = vec![ALPN.to_vec()];
    let quic = QuicClientConfig::try_from(tls)
        .map_err(|_| "tls configuration is not QUIC capable".to_owned())?;
    let mut cfg = quinn::ClientConfig::new(Arc::new(quic));
    let mut t = quinn::TransportConfig::default();
    t.max_idle_timeout(Some(
        quinn::IdleTimeout::try_from(Duration::from_secs(10))
            .map_err(|_| "bad idle timeout".to_owned())?,
    ));
    t.keep_alive_interval(Some(Duration::from_secs(1)));
    t.max_concurrent_bidi_streams(quinn::VarInt::from_u32(MAX_INFLIGHT as u32));
    t.max_concurrent_uni_streams(quinn::VarInt::from_u32(0));
    t.datagram_receive_buffer_size(None);
    t.stream_receive_window(quinn::VarInt::from_u32(6 << 20));
    t.receive_window(quinn::VarInt::from_u32(30 << 20));
    cfg.transport_config(Arc::new(t));
    Ok(cfg)
}

/// SRV records of the Edge fleet via DNS-over-HTTPS (JSON), resolved to socket addresses.
async fn discover_srv(http: &reqwest::Client) -> Option<Vec<SocketAddr>> {
    let resp = http
        .get(format!("{DOH_ENDPOINT}?name={SRV_NAME}&type=SRV"))
        .header("accept", "application/dns-json")
        .send()
        .await
        .ok()?;
    if !resp.status().is_success() {
        return None;
    }
    let body = resp.bytes().await.ok()?;
    if body.len() > 64 * 1024 {
        return None;
    }
    let doc: serde_json::Value = serde_json::from_slice(&body).ok()?;
    let mut out = Vec::new();
    for answer in doc.get("Answer")?.as_array()? {
        if answer.get("type")?.as_u64()? != 33 {
            continue;
        }
        let mut parts = answer.get("data")?.as_str()?.split_whitespace();
        let (_prio, _weight, port, target) =
            (parts.next()?, parts.next()?, parts.next()?, parts.next()?);
        let port: u16 = port.parse().ok()?;
        let target = target.trim_end_matches('.');
        if !target.ends_with(".argotunnel.com") {
            continue;
        }
        if let Ok(addrs) = tokio::net::lookup_host((target, port)).await {
            out.extend(addrs);
        }
    }
    (!out.is_empty()).then_some(out)
}

/// Edge QUIC addresses: SRV discovery first, the two regional hostnames otherwise. IPv4 first.
pub(crate) async fn discover(http: &reqwest::Client) -> Vec<SocketAddr> {
    let mut addrs = match discover_srv(http).await {
        Some(a) => a,
        None => {
            let mut v = Vec::new();
            for h in FALLBACK_HOSTS {
                if let Ok(a) = tokio::net::lookup_host((h, EDGE_PORT)).await {
                    v.extend(a);
                }
            }
            v
        }
    };
    // Shuffle first, then a stable sort puts IPv4 ahead while keeping the random order inside each family.
    rand::seq::SliceRandom::shuffle(addrs.as_mut_slice(), &mut rand::thread_rng());
    addrs.sort_by_key(|a| a.is_ipv6());
    addrs.dedup();
    addrs
}

/// Counts in-flight requests so shutdown can wait for them.
#[derive(Default)]
pub(crate) struct InFlight {
    n: AtomicUsize,
    idle: Notify,
}

pub(crate) struct InFlightGuard(Arc<InFlight>);

impl InFlight {
    fn enter(self: &Arc<Self>) -> InFlightGuard {
        self.n.fetch_add(1, Ordering::SeqCst);
        InFlightGuard(Arc::clone(self))
    }

    async fn drained(&self, within: Duration) {
        let _ = tokio::time::timeout(within, async {
            loop {
                let notified = self.idle.notified();
                if self.n.load(Ordering::SeqCst) == 0 {
                    return;
                }
                notified.await;
            }
        })
        .await;
    }
}

impl Drop for InFlightGuard {
    fn drop(&mut self) {
        if self.0.n.fetch_sub(1, Ordering::SeqCst) == 1 {
            self.0.idle.notify_waiters();
        }
    }
}

/// How a session ended.
#[derive(Debug)]
pub(crate) enum SessionEnd {
    /// Shutdown was requested and completed.
    Cancelled,
    /// The connection ended or never came up; retry.
    Closed {
        registered: bool,
        reason: String,
        retry_after: Option<Duration>,
        lived: Duration,
    },
    /// The Edge refused this connector for good.
    Refused { reason: String },
}

/// Progress a session reports to its owner.
pub(crate) trait SessionEvents: Send + Sync {
    fn registered(&self, location: &str);
}

/// Everything one session needs.
pub(crate) struct Session<'a> {
    pub(crate) creds: &'a Credentials,
    pub(crate) connector_id: [u8; 16],
    pub(crate) managed: bool,
    pub(crate) tunnel_id: Option<Uuid>,
    pub(crate) session: u64,
    pub(crate) routes: Arc<RouteStore>,
    pub(crate) handler: Arc<dyn TunnelHttpHandler>,
    pub(crate) counters: Arc<Counters>,
    pub(crate) limits: Limits,
    pub(crate) cfg: &'a TunnelConfig,
    pub(crate) quic: quinn::ClientConfig,
    pub(crate) server_name: String,
    pub(crate) addr: SocketAddr,
    pub(crate) previous_attempts: u8,
    pub(crate) events: &'a dyn SessionEvents,
    pub(crate) cancel: CancellationToken,
}

fn local_config_for_quick() -> Vec<u8> {
    // Informational only: tells the Edge this connector serves everything in memory. Failure to deliver is ignored.
    br#"{"RemoteConfig":{"Ingress":{"ingress":[{"service":"in-memory"}]},"WarpRouting":{}}}"#
        .to_vec()
}

fn connection_error_reason(e: &quinn::ConnectionError) -> String {
    use quinn::ConnectionError as E;
    match e {
        E::TimedOut => "edge connection timed out".to_owned(),
        // Locally generated (TLS verification, ALPN) or sent by the authenticated peer: control characters removed
        // and length bounded, never carrying credentials.
        E::ConnectionClosed(_) | E::ApplicationClosed(_) => {
            format!("edge closed the connection: {}", clip(&e.to_string()))
        }
        E::Reset => "edge connection reset".to_owned(),
        E::LocallyClosed => "connection closed locally".to_owned(),
        E::TransportError(_) => format!("edge transport error: {}", clip(&e.to_string())),
        E::VersionMismatch => "edge QUIC version mismatch".to_owned(),
        E::CidsExhausted => "edge connection ids exhausted".to_owned(),
    }
}

fn connect_error_reason(e: &quinn::ConnectError) -> String {
    format!(
        "cannot start edge connection: {}",
        match e {
            quinn::ConnectError::EndpointStopping => "endpoint stopping",
            quinn::ConnectError::CidsExhausted => "connection ids exhausted",
            quinn::ConnectError::InvalidServerName(_) => "invalid server name",
            quinn::ConnectError::InvalidRemoteAddress(_) => "invalid remote address",
            quinn::ConnectError::NoDefaultClientConfig => "no client configuration",
            quinn::ConnectError::UnsupportedVersion => "unsupported QUIC version",
        }
    )
}

impl Session<'_> {
    /// Dials one Edge address, registers, serves streams until the connection ends or shutdown is requested.
    pub(crate) async fn run(self) -> SessionEnd {
        let started = Instant::now();
        let closed =
            |registered: bool, reason: String, retry_after: Option<Duration>| SessionEnd::Closed {
                registered,
                reason,
                retry_after,
                lived: started.elapsed(),
            };
        let bind: SocketAddr = if self.addr.is_ipv4() {
            SocketAddr::from(([0, 0, 0, 0], 0))
        } else {
            SocketAddr::from(([0u16; 8], 0))
        };
        let mut endpoint = match quinn::Endpoint::client(bind) {
            Ok(e) => e,
            Err(_) => return closed(false, "cannot open a UDP socket".to_owned(), None),
        };
        endpoint.set_default_client_config(self.quic.clone());
        let local_ip = endpoint.local_addr().ok().map(|a| a.ip());
        let connecting = match endpoint.connect(self.addr, &self.server_name) {
            Ok(c) => c,
            Err(e) => return closed(false, connect_error_reason(&e), None),
        };
        let conn = tokio::select! {
            () = self.cancel.cancelled() => return SessionEnd::Cancelled,
            r = tokio::time::timeout(self.cfg.handshake_timeout, connecting) => match r {
                Ok(Ok(c)) => c,
                Ok(Err(e)) => return closed(false, format!("edge handshake failed: {}", connection_error_reason(&e)), None),
                Err(_) => return closed(false, "edge handshake timed out (UDP may be blocked)".to_owned(), None),
            },
        };

        // The Edge treats the first stream we open as the control plane.
        let control = match conn.open_bi().await {
            Ok(c) => c,
            Err(e) => return closed(false, connection_error_reason(&e), None),
        };
        let params = RegisterParams {
            account_tag: self.creds.account_tag.clone(),
            secret: self.creds.secret.clone(),
            tunnel_id: *self.creds.tunnel_id.as_bytes(),
            connector_id: self.connector_id,
            local_ip,
            features: FEATURES.iter().map(|s| (*s).to_owned()).collect(),
            version: format!("codemcp-cf-tunnel.v{}", env!("CARGO_PKG_VERSION")),
            arch: format!("{}_{}", std::env::consts::OS, std::env::consts::ARCH),
            previous_attempts: self.previous_attempts,
            timeout: self.cfg.register_timeout,
            local_config: (!self.managed).then(local_config_for_quick),
        };
        let mut rpc = match rpc::spawn(control, params, Arc::clone(&self.routes)) {
            Ok(r) => r,
            Err(_) => {
                conn.close(quinn::VarInt::from_u32(0), b"");
                return closed(false, "cannot start the control channel".to_owned(), None);
            }
        };
        let registration = tokio::select! {
            () = self.cancel.cancelled() => {
                conn.close(quinn::VarInt::from_u32(0), b"");
                join_rpc(rpc).await;
                return SessionEnd::Cancelled;
            }
            r = &mut rpc.registered => r,
        };
        let details: ConnectionDetails = match registration {
            Ok(Ok(d)) => d,
            Ok(Err(e)) => {
                conn.close(quinn::VarInt::from_u32(0), b"");
                join_rpc(rpc).await;
                return match e {
                    RegisterError::Rejected {
                        should_retry: false,
                        cause,
                        ..
                    } => SessionEnd::Refused {
                        reason: format!(
                            "the Edge permanently refused this connector: {}",
                            clip(&cause)
                        ),
                    },
                    RegisterError::Rejected {
                        cause, retry_after, ..
                    } => closed(
                        false,
                        format!("the Edge refused registration: {}", clip(&cause)),
                        retry_after,
                    ),
                    RegisterError::Transport(m) => {
                        closed(false, format!("registration failed: {m}"), None)
                    }
                };
            }
            Err(_) => {
                conn.close(quinn::VarInt::from_u32(0), b"");
                join_rpc(rpc).await;
                return closed(
                    false,
                    "control channel ended before registration".to_owned(),
                    None,
                );
            }
        };
        if self.managed && !details.remotely_managed {
            conn.close(quinn::VarInt::from_u32(0), b"");
            join_rpc(rpc).await;
            return SessionEnd::Refused {
                reason: "this tunnel is not remotely managed; only remotely managed tunnels can be served".to_owned(),
            };
        }
        self.events.registered(&details.location);

        let session_token = self.cancel.child_token();
        let inflight = Arc::new(InFlight::default());
        let permits = Arc::new(Semaphore::new(MAX_INFLIGHT));
        let rpc_streams = rpc.stream_sender();
        let ctx = Arc::new(DataContext {
            routes: Arc::clone(&self.routes),
            handler: Arc::clone(&self.handler),
            limits: self.limits.clone(),
            tunnel_id: self.tunnel_id,
            session: self.session,
            cancel: session_token.clone(),
            counters: Arc::clone(&self.counters),
        });
        let end = loop {
            let permit = tokio::select! {
                biased;
                () = self.cancel.cancelled() => {
                    rpc.begin_shutdown();
                    break Some(SessionEnd::Cancelled);
                }
                reason = &mut rpc.ended => {
                    break Some(closed(true, format!("control channel ended: {}", reason.unwrap_or_default()), None));
                }
                p = permits.clone().acquire_owned() => p.ok(),
            };
            let Some(permit) = permit else {
                break Some(closed(true, "internal stop".to_owned(), None));
            };
            let accepted = tokio::select! {
                biased;
                () = self.cancel.cancelled() => {
                    rpc.begin_shutdown();
                    break Some(SessionEnd::Cancelled);
                }
                reason = &mut rpc.ended => {
                    break Some(closed(true, format!("control channel ended: {}", reason.unwrap_or_default()), None));
                }
                a = conn.accept_bi() => a,
            };
            match accepted {
                Ok((send, recv)) => {
                    let guard = inflight.enter();
                    let ctx = Arc::clone(&ctx);
                    let rpc_streams = rpc_streams.clone();
                    tokio::spawn(async move {
                        stream_task(send, recv, &ctx, &rpc_streams).await;
                        drop(guard);
                        drop(permit);
                    });
                }
                Err(e) => break Some(closed(true, connection_error_reason(&e), None)),
            }
        };
        let end = end.unwrap_or(SessionEnd::Cancelled);
        if matches!(end, SessionEnd::Cancelled) {
            // Orderly shutdown: the Edge was told to stop routing here; let in-flight requests finish briefly.
            let _ = tokio::time::timeout(Duration::from_secs(5), &mut rpc.ended).await;
            inflight.drained(self.cfg.shutdown_grace).await;
        }
        session_token.cancel();
        conn.close(quinn::VarInt::from_u32(0), b"");
        let _ = tokio::time::timeout(Duration::from_secs(1), endpoint.wait_idle()).await;
        join_rpc(rpc).await;
        end
    }
}

fn clip(s: &str) -> String {
    s.chars().filter(|c| !c.is_control()).take(120).collect()
}

async fn join_rpc(mut rpc: rpc::RpcHandle) {
    rpc.begin_shutdown();
    let _ = tokio::task::spawn_blocking(move || rpc.join()).await;
}

async fn stream_task(
    send: quinn::SendStream,
    mut recv: quinn::RecvStream,
    ctx: &DataContext,
    rpc_streams: &tokio::sync::mpsc::Sender<(quinn::SendStream, quinn::RecvStream)>,
) {
    let mut send = send;
    let mut sig = [0u8; 6];
    let read = tokio::time::timeout(Duration::from_secs(10), recv.read_exact(&mut sig)).await;
    if !matches!(read, Ok(Ok(_))) {
        let _ = send.reset(quinn::VarInt::from_u32(1));
        return;
    }
    if sig == DATA_SIGNATURE {
        serve_data(recv, send, ctx).await;
    } else if sig == RPC_SIGNATURE {
        if rpc_streams.try_send((send, recv)).is_err() {
            // Dropping both halves resets the stream; the Edge retries its RPC.
        }
    } else {
        let _ = send.reset(quinn::VarInt::from_u32(1));
    }
}
