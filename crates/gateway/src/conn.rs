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
use tokio::sync::{Semaphore, mpsc};

/// Unauthenticated connections must complete `auth` within this time.
const AUTH_TIMEOUT: Duration = Duration::from_secs(5);
/// Maximum simultaneously open connections.
const MAX_CONNECTIONS: usize = 64;
/// Maximum concurrently running requests per connection.
const MAX_INFLIGHT: usize = 32;
/// Outbound queue length; a consumer that falls this far behind is disconnected.
const OUTBOUND_QUEUE: usize = 256;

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

/// Accepts connections until the task is aborted.
pub async fn accept_loop(hub: Arc<Hub>, listener: Listener) {
    let slots = Arc::new(Semaphore::new(MAX_CONNECTIONS));
    loop {
        let Ok(stream) = listener.accept().await else {
            continue;
        };
        let Ok(permit) = Arc::clone(&slots).try_acquire_owned() else {
            drop(stream); // over the connection cap
            continue;
        };
        let hub = Arc::clone(&hub);
        tokio::spawn(async move {
            serve_conn(hub, stream).await;
            drop(permit);
        });
    }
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

fn reply(tx: &mpsc::Sender<String>, env: &Envelope) {
    if let Ok(line) = env.encode_response() {
        let _ = tx.try_send(line);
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
    let writer = tokio::spawn(async move {
        while let Some(line) = rx.recv().await {
            if send.write_all(line.as_bytes()).await.is_err()
                || send.write_all(b"\n").await.is_err()
            {
                break;
            }
        }
    });

    // --- authentication: first frame must be a valid `auth` request carrying the per-run token
    let first = match tokio::time::timeout(AUTH_TIMEOUT, read_bounded_line(&mut reader)).await {
        Ok(Ok(Some(Ok(bytes)))) => bytes,
        _ => return finish(writer, tx).await,
    };
    let Ok(auth) = parse_envelope(&first) else {
        reply(
            &tx,
            &reject(None, ErrorCode::InvalidRequest, "authentication required"),
        );
        return finish(writer, tx).await;
    };
    let token_ok = auth
        .payload
        .get("token")
        .and_then(|t| t.as_str())
        .is_some_and(|t| tokens_equal(t, &hub.token));
    if auth.kind != Kind::Request || auth.method.as_deref() != Some("auth") || !token_ok {
        reply(
            &tx,
            &reject(
                Some(&auth),
                ErrorCode::InvalidRequest,
                "authentication failed",
            ),
        );
        return finish(writer, tx).await;
    }
    let Some(window) = auth.window_instance_id.clone() else {
        reply(
            &tx,
            &reject(
                Some(&auth),
                ErrorCode::InvalidRequest,
                "windowInstanceId required",
            ),
        );
        return finish(writer, tx).await;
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
        reply(
            &tx,
            &reject(
                Some(&auth),
                ErrorCode::ProtocolMismatch,
                &format!(
                    "gateway {} (protocol {PROTOCOL_VERSION}) does not match client {their_version}",
                    crate::VERSION
                ),
            ),
        );
        return finish(writer, tx).await;
    }
    // The installation and profile the window belongs to: the one gateway serves several, with settings of their own.
    let editor = auth
        .payload
        .get("editorId")
        .and_then(|v| v.as_str())
        .filter(|e| !e.is_empty() && e.len() <= 128)
        .map(str::to_owned);
    let Some((conn_id, mut dropped)) = hub.attach(&window, editor, tx.clone()) else {
        reply(
            &tx,
            &reject(
                Some(&auth),
                ErrorCode::InvalidRequest,
                "this window is already connected",
            ),
        );
        return finish(writer, tx).await;
    };
    reply(&tx, &Envelope::ok_response(&auth, "g0", hub.auth_payload()));

    // --- request loop
    let inflight = Arc::new(Semaphore::new(MAX_INFLIGHT));
    loop {
        let line = tokio::select! {
            _ = &mut dropped => break,
            line = read_bounded_line(&mut reader) => match line {
                Ok(Some(l)) => l,
                _ => break,
            },
        };
        let env = match line {
            Err(()) => {
                reply(
                    &tx,
                    &reject(
                        None,
                        ErrorCode::PayloadTooLarge,
                        "frame exceeds the size limit",
                    ),
                );
                continue;
            }
            Ok(bytes) => match parse_envelope(&bytes) {
                Ok(e) => e,
                Err(e) => {
                    reply(&tx, &Envelope::error_response(None, "g0", e));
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
                    reply(
                        &tx,
                        &reject(
                            Some(&env),
                            ErrorCode::InvalidRequest,
                            "window id does not match this connection",
                        ),
                    );
                    continue;
                }
                let Ok(permit) = Arc::clone(&inflight).try_acquire_owned() else {
                    reply(
                        &tx,
                        &reject(
                            Some(&env),
                            ErrorCode::InvalidRequest,
                            "too many concurrent requests",
                        ),
                    );
                    continue;
                };
                let (hub, tx, window) = (Arc::clone(&hub), tx.clone(), window.clone());
                tokio::spawn(async move {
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
                    reply(&tx, &resp);
                    drop(permit);
                });
            }
        }
    }
    hub.detach(&window, conn_id);
    finish(writer, tx).await;
}

async fn finish(mut writer: tokio::task::JoinHandle<()>, tx: mpsc::Sender<String>) {
    drop(tx);
    if tokio::time::timeout(Duration::from_secs(2), &mut writer)
        .await
        .is_err()
    {
        writer.abort(); // a peer that does not read would keep its half of the socket open for good
    }
}
