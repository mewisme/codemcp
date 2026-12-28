//! IPC listener and per-connection protocol loop.

use crate::config::Config;
use crate::endpoint::{pipe_name, tokens_equal};
use crate::frames::read_bounded_line;
use crate::hub::Hub;
use codemcp_protocol::{
    Envelope, ErrorCode, Kind, PROTOCOL_VERSION, ProtocolError, parse_envelope,
};
use interprocess::local_socket::ListenerOptions;
use interprocess::local_socket::tokio::{Listener, Stream, prelude::*};
use std::sync::Arc;
use std::time::Duration;
use tokio::io::{AsyncWriteExt, BufReader};
use tokio::sync::{Notify, Semaphore, mpsc};
use tokio::task::{JoinHandle, JoinSet};

/// Unauthenticated connections must complete `auth` within this time.
const AUTH_TIMEOUT: Duration = Duration::from_secs(5);
/// Maximum simultaneously open connections.
const MAX_CONNECTIONS: usize = 64;
/// Maximum concurrently running requests per connection.
const MAX_INFLIGHT: usize = 32;
/// Outbound queue length; a consumer that falls this far behind is disconnected.
const OUTBOUND_QUEUE: usize = 256;
/// Pause after a failed accept: without a free descriptor or pipe instance the next one fails at once too.
const ACCEPT_PAUSE: Duration = Duration::from_millis(50);

/// Creates the listener: user-only named pipe (remote clients rejected) or `0600` Unix socket in a `0700` dir.
pub fn bind(cfg: &Config) -> std::io::Result<(Listener, String)> {
    #[cfg(windows)]
    {
        use interprocess::local_socket::GenericNamespaced;
        use interprocess::os::windows::local_socket::ListenerOptionsExt;
        let name = pipe_name(&cfg.state_dir);
        let opts = ListenerOptions::new()
            .name(name.clone().to_ns_name::<GenericNamespaced>()?)
            .security_descriptor(crate::winsec::user_only_descriptor()?);
        Ok((opts.create_tokio()?, name))
    }
    #[cfg(unix)]
    {
        use interprocess::local_socket::GenericFilePath;
        use std::os::unix::fs::PermissionsExt;
        let _ = pipe_name; // naming is only needed on Windows
        let path = cfg.state_dir.join("gateway.sock");
        let _ = std::fs::remove_file(&path); // safe: the owner lock is held
        let listener = ListenerOptions::new()
            .name(path.clone().to_fs_name::<GenericFilePath>()?)
            .create_tokio()?;
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600))?;
        Ok((listener, path.to_string_lossy().into_owned()))
    }
}

/// The next connection, however many attempts fail before it.
async fn next_stream<S, F>(mut accept: impl FnMut() -> F) -> S
where
    F: Future<Output = std::io::Result<S>>,
{
    loop {
        if let Ok(stream) = accept().await {
            return stream;
        }
        tokio::time::sleep(ACCEPT_PAUSE).await;
    }
}

/// Ends [`accept_loop`] in two steps, because a call that still runs needs the connection of its window.
#[derive(Default)]
pub struct Closing {
    /// No new connection is taken.
    pub accepting: Notify,
    /// The open ones end too.
    pub serving: Notify,
}

/// Accepts connections until it is told to end. Once it has returned, no connection changes the state any more: that
/// may belong to the next gateway then.
pub async fn accept_loop(hub: Arc<Hub>, listener: Listener, closing: Arc<Closing>) {
    let slots = Arc::new(Semaphore::new(MAX_CONNECTIONS));
    let mut open = JoinSet::new();
    loop {
        let stream = tokio::select! {
            stream = next_stream(|| listener.accept()) => stream,
            () = closing.accepting.notified() => break,
        };
        while open.try_join_next().is_some() {} // forget those that ended
        let Ok(permit) = Arc::clone(&slots).try_acquire_owned() else {
            drop(stream); // over the connection cap
            continue;
        };
        let hub = Arc::clone(&hub);
        open.spawn(async move {
            serve_conn(hub, stream).await;
            drop(permit);
        });
    }
    drop(listener);
    closing.serving.notified().await;
    open.shutdown().await;
}

#[cfg(unix)]
fn peer_is_owner(stream: &Stream, state_dir: &std::path::Path) -> bool {
    use std::os::unix::fs::MetadataExt;
    let Ok(meta) = std::fs::metadata(state_dir) else {
        return false;
    };
    stream
        .peer_creds()
        .ok()
        .and_then(|c| c.euid())
        .is_some_and(|uid| uid == meta.uid())
}

#[cfg(not(unix))]
fn peer_is_owner(_stream: &Stream, _state_dir: &std::path::Path) -> bool {
    true // enforced by the pipe's DACL (current user only) and PIPE_REJECT_REMOTE_CLIENTS
}

/// The task that writes to a peer. It holds half of the socket, so it ends with its connection however that ends.
struct Writer(JoinHandle<()>);

impl Drop for Writer {
    fn drop(&mut self) {
        self.0.abort();
    }
}

/// The outgoing side of one connection.
#[derive(Clone)]
struct Outbound {
    tx: mpsc::Sender<String>,
    /// Told when an answer did not fit in the queue.
    stuck: Arc<Notify>,
}

impl Outbound {
    /// A caller must not wait for an answer that was dropped: when the peer is this far behind, its connection ends.
    fn reply(&self, env: &Envelope) {
        if let Ok(line) = env.encode_response()
            && let Err(mpsc::error::TrySendError::Full(_)) = self.tx.try_send(line)
        {
            self.stuck.notify_one();
        }
    }
}

fn reject(req: Option<&Envelope>, code: ErrorCode, msg: &str) -> Envelope {
    Envelope::error_response(
        req.map(|r| r.id.as_str()),
        "g0",
        ProtocolError::new(code, msg),
    )
}

async fn serve_conn(hub: Arc<Hub>, stream: Stream) {
    if !peer_is_owner(&stream, &hub.cfg.state_dir) {
        return;
    }
    let (recv, mut send) = tokio::io::split(stream);
    let mut reader = BufReader::new(recv);
    let (tx, mut rx) = mpsc::channel::<String>(OUTBOUND_QUEUE);
    let out = Outbound {
        tx,
        stuck: Arc::default(),
    };
    let writer = Writer(tokio::spawn(async move {
        while let Some(line) = rx.recv().await {
            if send.write_all(line.as_bytes()).await.is_err()
                || send.write_all(b"\n").await.is_err()
            {
                break;
            }
        }
    }));

    // --- authentication: first frame must be a valid `auth` request carrying the per-run token
    let first = match tokio::time::timeout(AUTH_TIMEOUT, read_bounded_line(&mut reader)).await {
        Ok(Ok(Some(Ok(bytes)))) => bytes,
        _ => return finish(writer, out).await,
    };
    let Ok(auth) = parse_envelope(&first) else {
        out.reply(&reject(
            None,
            ErrorCode::InvalidRequest,
            "authentication required",
        ));
        return finish(writer, out).await;
    };
    let token_ok = auth
        .payload
        .get("token")
        .and_then(|t| t.as_str())
        .is_some_and(|t| tokens_equal(t, &hub.token));
    if auth.kind != Kind::Request || auth.method.as_deref() != Some("auth") || !token_ok {
        out.reply(&reject(
            Some(&auth),
            ErrorCode::InvalidRequest,
            "authentication failed",
        ));
        return finish(writer, out).await;
    }
    let Some(window) = auth.window_instance_id.clone() else {
        out.reply(&reject(
            Some(&auth),
            ErrorCode::InvalidRequest,
            "windowInstanceId required",
        ));
        return finish(writer, out).await;
    };
    let their_version = auth
        .payload
        .get("componentVersion")
        .and_then(|v| v.as_str())
        .unwrap_or("");
    let their_protocol = auth
        .payload
        .get("protocolVersion")
        .and_then(serde_json::Value::as_u64);
    if their_version != crate::VERSION || their_protocol != Some(u64::from(PROTOCOL_VERSION)) {
        out.reply(&reject(
            Some(&auth),
            ErrorCode::ProtocolMismatch,
            &format!(
                "gateway {} (protocol {PROTOCOL_VERSION}) does not match client {their_version}",
                crate::VERSION
            ),
        ));
        return finish(writer, out).await;
    }
    // The installation and profile the window belongs to: the one gateway serves several, with settings of their own.
    let editor = auth
        .payload
        .get("editorId")
        .and_then(|v| v.as_str())
        .filter(|e| !e.is_empty() && e.len() <= 128)
        .map(str::to_owned);
    let Some((conn_id, mut dropped)) = hub.attach(&window, editor, out.tx.clone()) else {
        out.reply(&reject(
            Some(&auth),
            ErrorCode::InvalidRequest,
            "this window is already connected",
        ));
        return finish(writer, out).await;
    };
    out.reply(&Envelope::ok_response(&auth, "g0", hub.auth_payload()));

    // --- request loop
    let inflight = Arc::new(Semaphore::new(MAX_INFLIGHT));
    loop {
        let line = tokio::select! {
            _ = &mut dropped => break,
            () = out.stuck.notified() => break,
            line = read_bounded_line(&mut reader) => match line {
                Ok(Some(l)) => l,
                _ => break,
            },
        };
        let env = match line {
            Err(()) => {
                out.reply(&reject(
                    None,
                    ErrorCode::PayloadTooLarge,
                    "frame exceeds the size limit",
                ));
                continue;
            }
            Ok(bytes) => match parse_envelope(&bytes) {
                Ok(e) => e,
                Err(e) => {
                    out.reply(&Envelope::error_response(None, "g0", e));
                    continue;
                }
            },
        };
        match env.kind {
            Kind::Response => hub.on_response(&window, &env),
            Kind::Event => {}
            Kind::Request => {
                // A window may only act as itself: an envelope naming another window is a forgery attempt.
                if env
                    .window_instance_id
                    .as_deref()
                    .is_some_and(|w| w != window)
                {
                    out.reply(&reject(
                        Some(&env),
                        ErrorCode::InvalidRequest,
                        "window id does not match this connection",
                    ));
                    continue;
                }
                let Ok(permit) = Arc::clone(&inflight).try_acquire_owned() else {
                    out.reply(&reject(
                        Some(&env),
                        ErrorCode::InvalidRequest,
                        "too many concurrent requests",
                    ));
                    continue;
                };
                // These two answer without waiting, and apply in the order they were sent and before the connection ends.
                let ordered = matches!(
                    env.method.as_deref(),
                    Some("workspace.update" | "workspace.hostState")
                );
                let (hub, out, window) = (Arc::clone(&hub), out.clone(), window.clone());
                let answer = async move {
                    let resp = if env.deadline_unix_ms.is_some_and(|d| {
                        d < std::time::SystemTime::now()
                            .duration_since(std::time::UNIX_EPOCH)
                            .map_or(0, |t| u64::try_from(t.as_millis()).unwrap_or(u64::MAX))
                    }) {
                        reject(
                            Some(&env),
                            ErrorCode::DeadlineExceeded,
                            "deadline passed before execution",
                        )
                    } else {
                        hub.handle(&window, &env).await
                    };
                    out.reply(&resp);
                    drop(permit);
                };
                if ordered {
                    answer.await;
                } else {
                    tokio::spawn(answer);
                }
            }
        }
    }
    hub.detach(&window, conn_id);
    finish(writer, out).await;
}

/// Lets the peer have what is queued. One that does not read would keep its half of the socket open for good.
async fn finish(mut writer: Writer, out: Outbound) {
    drop(out);
    let _ = tokio::time::timeout(Duration::from_secs(2), &mut writer.0).await;
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test(start_paused = true)]
    async fn an_accept_that_keeps_failing_is_not_retried_without_a_pause() {
        let tries = std::cell::Cell::new(0);
        let never = next_stream(|| {
            tries.set(tries.get() + 1);
            std::future::ready(Err::<(), _>(std::io::Error::other("no descriptor")))
        });
        assert!(
            tokio::time::timeout(Duration::from_secs(1), never)
                .await
                .is_err()
        );
        assert!((2..=21).contains(&tries.get()), "{} tries", tries.get());
    }
}
