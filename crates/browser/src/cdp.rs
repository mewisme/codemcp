//! Minimal DevTools-protocol client over one WebSocket.

use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::sync::{broadcast, mpsc, oneshot};
use tokio_tungstenite::tungstenite::Message;

type Pending = Arc<Mutex<HashMap<u64, oneshot::Sender<Result<Value, String>>>>>;

/// Largest DevTools message accepted (screenshots are the biggest legitimate payload).
const MAX_MESSAGE: usize = 24 * 1024 * 1024;
/// Requests that may be waiting for an answer at once.
const MAX_PENDING: usize = 64;

/// Only a loopback endpoint may be used: a DevTools socket is full control of the browser.
pub fn is_loopback_ws(url: &str) -> bool {
    let Some(rest) = url.strip_prefix("ws://") else {
        return false;
    };
    let authority = rest.split(['/', '?', '#']).next().unwrap_or("");
    let host = if let Some(v6) = authority.strip_prefix('[') {
        v6.split(']').next().unwrap_or("")
    } else {
        authority.split(':').next().unwrap_or("")
    };
    host == "127.0.0.1" || host == "::1" || host.eq_ignore_ascii_case("localhost")
}

/// A connection to the browser's DevTools endpoint.
pub struct Cdp {
    out: mpsc::UnboundedSender<Message>,
    pending: Pending,
    events: broadcast::Sender<Value>,
    next: AtomicU64,
    closed: Arc<AtomicBool>,
}

impl Cdp {
    /// Connects to `ws://127.0.0.1:<port>/devtools/browser/<id>`.
    pub async fn connect(url: &str) -> Result<Self, String> {
        if !is_loopback_ws(url) {
            return Err("only a loopback DevTools endpoint may be used".to_owned());
        }
        let config = tokio_tungstenite::tungstenite::protocol::WebSocketConfig::default()
            .max_message_size(Some(MAX_MESSAGE))
            .max_frame_size(Some(MAX_MESSAGE));
        let (ws, _) = tokio::time::timeout(
            Duration::from_secs(10),
            tokio_tungstenite::connect_async_with_config(url, Some(config), false),
        )
        .await
        .map_err(|_| "timed out connecting to the browser".to_owned())?
        .map_err(|e| format!("could not connect to the browser: {e}"))?;
        let (mut sink, mut stream) = ws.split();
        let (out, mut rx) = mpsc::unbounded_channel::<Message>();
        let pending: Pending = Arc::default();
        let (events, _) = broadcast::channel(256);
        let closed = Arc::new(AtomicBool::new(false));
        tokio::spawn(async move {
            while let Some(m) = rx.recv().await {
                if sink.send(m).await.is_err() {
                    break;
                }
            }
        });
        let (p, ev, cl) = (pending.clone(), events.clone(), closed.clone());
        tokio::spawn(async move {
            while let Some(Ok(msg)) = stream.next().await {
                let Message::Text(t) = msg else { continue };
                let Ok(v) = serde_json::from_str::<Value>(t.as_str()) else {
                    continue;
                };
                if let Some(id) = v["id"].as_u64() {
                    let tx = p.lock().ok().and_then(|mut m| m.remove(&id));
                    if let Some(tx) = tx {
                        let r = match v.get("error") {
                            Some(e) => {
                                Err(e["message"].as_str().unwrap_or("browser error").to_owned())
                            }
                            None => Ok(v["result"].clone()),
                        };
                        let _ = tx.send(r);
                    }
                } else {
                    let _ = ev.send(v);
                }
            }
            cl.store(true, Ordering::SeqCst);
            // Fail everything still waiting: the browser is gone.
            if let Ok(mut m) = p.lock() {
                for (_, tx) in m.drain() {
                    let _ = tx.send(Err("the browser closed the connection".to_owned()));
                }
            }
        });
        Ok(Self {
            out,
            pending,
            events,
            next: AtomicU64::new(1),
            closed,
        })
    }

    /// Whether the connection ended (browser exited or crashed).
    pub fn is_closed(&self) -> bool {
        self.closed.load(Ordering::SeqCst)
    }

    /// Event stream (messages without an id).
    pub fn subscribe(&self) -> broadcast::Receiver<Value> {
        self.events.subscribe()
    }

    /// Closes the connection without touching the browser.
    pub fn disconnect(&self) {
        let _ = self.out.send(Message::Close(None));
    }

    /// Calls a protocol method, optionally on an attached target session.
    pub async fn call(
        &self,
        method: &str,
        params: Value,
        session: Option<&str>,
        timeout: Duration,
    ) -> Result<Value, String> {
        if self.is_closed() {
            return Err("the browser closed the connection".to_owned());
        }
        let id = self.next.fetch_add(1, Ordering::SeqCst);
        let (tx, rx) = oneshot::channel();
        {
            let mut pending = self
                .pending
                .lock()
                .map_err(|_| "client poisoned".to_owned())?;
            if pending.len() >= MAX_PENDING {
                return Err("too many browser requests in flight".to_owned());
            }
            pending.insert(id, tx);
        }
        let mut msg = json!({"id": id, "method": method, "params": params});
        if let Some(s) = session {
            msg["sessionId"] = json!(s);
        }
        if self.out.send(Message::text(msg.to_string())).is_err() {
            return Err("the browser closed the connection".to_owned());
        }
        match tokio::time::timeout(timeout, rx).await {
            Ok(Ok(r)) => r,
            Ok(Err(_)) => Err("the browser closed the connection".to_owned()),
            Err(_) => {
                if let Ok(mut m) = self.pending.lock() {
                    m.remove(&id);
                }
                Err(format!("{method} timed out"))
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::is_loopback_ws;

    #[test]
    fn only_loopback_websocket_endpoints_are_accepted() {
        for ok in [
            "ws://127.0.0.1:9222/x",
            "ws://localhost:1/x",
            "ws://[::1]:5/x",
        ] {
            assert!(is_loopback_ws(ok), "{ok}");
        }
        for bad in [
            "wss://127.0.0.1/x",
            "ws://0.0.0.0:1/x",
            "ws://192.168.1.2:1/x",
            "ws://example.com/x",
            "ws://127.0.0.1.evil.test/x",
            "http://127.0.0.1/x",
            "ws://user@evil.test/x",
        ] {
            assert!(!is_loopback_ws(bad), "{bad}");
        }
    }
}
