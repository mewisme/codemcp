//! Cap'n Proto control plane of one Edge connection.
//!
//! `capnp-rpc` objects are not `Send`, so each connection runs its RPC work on a dedicated thread with a
//! current-thread runtime. The async side hands it the control stream and the Edge-initiated RPC streams over
//! channels and learns the outcome over oneshot channels. Nothing here touches HTTP.

use crate::ingress::{MAX_CONFIG_BYTES, RouteStore};
use crate::tunnelrpc_capnp::{
    cloudflared_server, configuration_manager, registration_server, session_manager,
};
use capnp::message::ReaderOptions;
use capnp_rpc::{RpcSystem, rpc_twoparty_capnp, twoparty};
use futures::FutureExt;
use quinn::{RecvStream, SendStream};
use std::net::IpAddr;
use std::rc::Rc;
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::{mpsc, oneshot, watch};
use tokio::task::LocalSet;
use tokio_util::compat::{TokioAsyncReadCompatExt, TokioAsyncWriteCompatExt};

/// Largest RPC message the Edge may send (the remote configuration is the only large one).
const MAX_RPC_WORDS: u64 = (2 * MAX_CONFIG_BYTES as u64) / 8;
/// Lifetime of one Edge-initiated RPC stream.
const RPC_STREAM_TIMEOUT: Duration = Duration::from_secs(10);

fn reader_options() -> ReaderOptions {
    let mut o = ReaderOptions::new();
    o.traversal_limit_in_words(Some(usize::try_from(MAX_RPC_WORDS).unwrap_or(usize::MAX)));
    o.nesting_limit(16);
    o
}

/// What the Edge told us on successful registration.
#[derive(Debug, Clone)]
pub(crate) struct ConnectionDetails {
    pub(crate) location: String,
    pub(crate) remotely_managed: bool,
}

/// A refused or failed registration.
#[derive(Debug, Clone)]
pub(crate) enum RegisterError {
    /// The Edge answered with an error.
    Rejected {
        cause: String,
        retry_after: Option<Duration>,
        should_retry: bool,
    },
    /// The exchange itself failed (transport, timeout, malformed answer).
    Transport(String),
}

/// Inputs of the registration call.
pub(crate) struct RegisterParams {
    pub(crate) account_tag: String,
    pub(crate) secret: Vec<u8>,
    pub(crate) tunnel_id: [u8; 16],
    pub(crate) connector_id: [u8; 16],
    pub(crate) local_ip: Option<IpAddr>,
    pub(crate) features: Vec<String>,
    pub(crate) version: String,
    pub(crate) arch: String,
    pub(crate) previous_attempts: u8,
    pub(crate) timeout: Duration,
    /// For tunnels that are not remotely managed (Quick): informational local configuration sent after
    /// registration. Failure to send it is not an error.
    pub(crate) local_config: Option<Vec<u8>>,
}

/// Handle to the RPC thread of one connection.
pub(crate) struct RpcHandle {
    pub(crate) registered: oneshot::Receiver<Result<ConnectionDetails, RegisterError>>,
    /// Resolves when the control channel ends (cleanly or not); the text is a sanitized reason.
    pub(crate) ended: oneshot::Receiver<String>,
    streams: mpsc::Sender<(SendStream, RecvStream)>,
    shutdown: watch::Sender<bool>,
    thread: Option<std::thread::JoinHandle<()>>,
}

impl RpcHandle {
    /// Channel over which Edge-initiated RPC streams (protocol signature already consumed) reach the RPC thread.
    pub(crate) fn stream_sender(&self) -> mpsc::Sender<(SendStream, RecvStream)> {
        self.streams.clone()
    }

    /// Asks the Edge to stop sending new requests (`unregisterConnection`).
    pub(crate) fn begin_shutdown(&self) {
        self.shutdown.send_replace(true);
    }

    /// Waits (blocking) for the RPC thread to exit. Call from a blocking context only.
    pub(crate) fn join(&mut self) {
        if let Some(t) = self.thread.take() {
            let _ = t.join();
        }
    }
}

impl Drop for RpcHandle {
    fn drop(&mut self) {
        self.shutdown.send_replace(true);
        // The thread owns only channel ends and the QUIC streams; dropping the senders ends it. It is joined
        // explicitly by `join` on the orderly path and detached here as a last resort.
    }
}

/// Starts the RPC thread for `control` (the first stream we opened).
pub(crate) fn spawn(
    control: (SendStream, RecvStream),
    params: RegisterParams,
    routes: Arc<RouteStore>,
) -> std::io::Result<RpcHandle> {
    let (reg_tx, registered) = oneshot::channel();
    let (end_tx, ended) = oneshot::channel();
    let (streams, stream_rx) = mpsc::channel(16);
    let (shutdown, shutdown_rx) = watch::channel(false);
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()?;
    let thread = std::thread::Builder::new()
        .name("cf-tunnel-rpc".to_owned())
        .spawn(move || {
            let local = LocalSet::new();
            rt.block_on(local.run_until(run(
                control,
                params,
                routes,
                reg_tx,
                end_tx,
                stream_rx,
                shutdown_rx,
            )));
        })?;
    Ok(RpcHandle {
        registered,
        ended,
        streams,
        shutdown,
        thread: Some(thread),
    })
}

type Registration = Result<ConnectionDetails, RegisterError>;

async fn run(
    control: (SendStream, RecvStream),
    params: RegisterParams,
    routes: Arc<RouteStore>,
    reg_tx: oneshot::Sender<Registration>,
    end_tx: oneshot::Sender<String>,
    mut streams: mpsc::Receiver<(SendStream, RecvStream)>,
    mut shutdown: watch::Receiver<bool>,
) {
    let (send, recv) = control;
    let network = twoparty::VatNetwork::new(
        recv.compat(),
        send.compat_write(),
        rpc_twoparty_capnp::Side::Client,
        reader_options(),
    );
    let mut rpc = RpcSystem::new(Box::new(network), None);
    let registration: registration_server::Client = rpc.bootstrap(rpc_twoparty_capnp::Side::Server);
    let mut rpc_done = tokio::task::spawn_local(rpc).fuse();

    let timeout = params.timeout;
    let local_config = params.local_config.clone();
    let result = match tokio::time::timeout(timeout, register(&registration, &params)).await {
        Ok(r) => r,
        Err(_) => Err(RegisterError::Transport(
            "registration timed out".to_owned(),
        )),
    };
    let ok = result.is_ok();
    let remotely_managed = result.as_ref().is_ok_and(|d| d.remotely_managed);
    if reg_tx.send(result).is_err() {
        return;
    }
    if !ok {
        let _ = end_tx.send("registration failed".to_owned());
        return;
    }
    if !remotely_managed && let Some(cfg) = local_config {
        let mut req = registration.update_local_configuration_request();
        req.get().set_config(&cfg);
        let _ = tokio::time::timeout(timeout, req.send().promise).await;
    }

    let reason = loop {
        tokio::select! {
            biased;
            changed = shutdown.changed() => {
                if changed.is_err() || *shutdown.borrow() {
                    // Tell the Edge to stop routing new requests to this connection, then end.
                    let req = registration.unregister_connection_request();
                    let _ = tokio::time::timeout(Duration::from_secs(5), req.send().promise).await;
                    break "unregistered".to_owned();
                }
            }
            done = &mut rpc_done => {
                break match done {
                    Ok(Ok(())) => "control stream closed".to_owned(),
                    Ok(Err(_)) => "control stream failed".to_owned(),
                    Err(_) => "control task aborted".to_owned(),
                };
            }
            next = streams.recv() => {
                match next {
                    Some((send, recv)) => {
                        tokio::task::spawn_local(serve_rpc_stream(send, recv, Arc::clone(&routes)));
                    }
                    None => break "rpc stream channel closed".to_owned(),
                }
            }
        }
    };
    let _ = end_tx.send(reason);
}

async fn register(client: &registration_server::Client, p: &RegisterParams) -> Registration {
    let transport = |e: capnp::Error| RegisterError::Transport(sanitize_rpc_error(&e));
    let mut req = client.register_connection_request();
    {
        let mut params = req.get();
        {
            let mut auth = params.reborrow().init_auth();
            auth.set_account_tag(&p.account_tag);
            auth.set_tunnel_secret(&p.secret);
        }
        params.set_tunnel_id(&p.tunnel_id);
        params.set_conn_index(0);
        let mut options = params.init_options();
        {
            let mut client_info = options.reborrow().init_client();
            client_info.set_client_id(&p.connector_id);
            client_info.set_version(&p.version);
            client_info.set_arch(&p.arch);
            let mut feats = client_info.init_features(u32::try_from(p.features.len()).unwrap_or(0));
            for (i, f) in p.features.iter().enumerate() {
                feats.set(u32::try_from(i).unwrap_or(0), f.as_str());
            }
        }
        match p.local_ip {
            Some(IpAddr::V4(ip)) => options.set_origin_local_ip(&ip.octets()),
            Some(IpAddr::V6(ip)) => options.set_origin_local_ip(&ip.octets()),
            None => {}
        }
        options.set_replace_existing(false);
        options.set_compression_quality(0);
        options.set_num_previous_attempts(p.previous_attempts);
    }
    let response = req.send().promise.await.map_err(transport)?;
    let result = response
        .get()
        .map_err(transport)?
        .get_result()
        .map_err(transport)?
        .get_result();
    match result
        .which()
        .map_err(|e| RegisterError::Transport(format!("unknown response variant {e:?}")))?
    {
        crate::tunnelrpc_capnp::connection_response::result::Which::Error(e) => {
            let e = e.map_err(transport)?;
            let cause = e
                .get_cause()
                .map_err(transport)?
                .to_str()
                .map_or_else(|_| "invalid error text".to_owned(), str::to_owned);
            let retry_ns = e.get_retry_after();
            Err(RegisterError::Rejected {
                cause,
                retry_after: u64::try_from(retry_ns)
                    .ok()
                    .filter(|n| *n > 0)
                    .map(Duration::from_nanos),
                should_retry: e.get_should_retry(),
            })
        }
        crate::tunnelrpc_capnp::connection_response::result::Which::ConnectionDetails(d) => {
            let d = d.map_err(transport)?;
            let location = d
                .get_location_name()
                .map_err(transport)?
                .to_str()
                .map_or_else(|_| String::new(), str::to_owned);
            Ok(ConnectionDetails {
                location,
                remotely_managed: d.get_tunnel_is_remotely_managed(),
            })
        }
    }
}

/// Error text safe to show: the kind plus a short, control-character-free excerpt of the (possibly remote) description.
fn sanitize_rpc_error(e: &capnp::Error) -> String {
    let detail: String = e
        .to_string()
        .chars()
        .filter(|c| !c.is_control())
        .take(120)
        .collect();
    format!("rpc error ({:?}): {detail}", e.kind)
}

/// Server side of an Edge-initiated RPC stream: the connector's `SessionManager` and `ConfigurationManager`.
async fn serve_rpc_stream(send: SendStream, recv: RecvStream, routes: Arc<RouteStore>) {
    let network = twoparty::VatNetwork::new(
        recv.compat(),
        send.compat_write(),
        rpc_twoparty_capnp::Side::Server,
        reader_options(),
    );
    let client: cloudflared_server::Client = capnp_rpc::new_client(ConnectorServer { routes });
    let rpc = RpcSystem::new(Box::new(network), Some(client.client));
    let _ = tokio::time::timeout(RPC_STREAM_TIMEOUT, rpc).await;
}

struct ConnectorServer {
    routes: Arc<RouteStore>,
}

impl session_manager::Server for ConnectorServer {
    fn register_udp_session(
        self: Rc<Self>,
        _: session_manager::RegisterUdpSessionParams,
        mut results: session_manager::RegisterUdpSessionResults,
    ) -> impl std::future::Future<Output = Result<(), capnp::Error>> + 'static {
        // UDP and ICMP proxying are outside this connector: say so instead of silently dropping.
        results
            .get()
            .init_result()
            .set_err("udp sessions are not supported");
        async { Ok(()) }
    }

    async fn unregister_udp_session(
        self: Rc<Self>,
        _: session_manager::UnregisterUdpSessionParams,
        _: session_manager::UnregisterUdpSessionResults,
    ) -> Result<(), capnp::Error> {
        Ok(())
    }
}

impl configuration_manager::Server for ConnectorServer {
    fn update_configuration(
        self: Rc<Self>,
        params: configuration_manager::UpdateConfigurationParams,
        mut results: configuration_manager::UpdateConfigurationResults,
    ) -> impl std::future::Future<Output = Result<(), capnp::Error>> + 'static {
        let outcome = (|| {
            let p = params.get()?;
            let version = p.get_version();
            let config = p.get_config()?;
            Ok::<_, capnp::Error>(self.routes.apply(version, config))
        })();
        let reply = match outcome {
            Ok(applied) => {
                let mut r = results.get().init_result();
                r.set_latest_applied_version(applied.latest_version);
                if let Some(e) = &applied.error {
                    r.set_err(e);
                }
                Ok(())
            }
            Err(e) => Err(e),
        };
        async move { reply }
    }
}

impl cloudflared_server::Server for ConnectorServer {}
