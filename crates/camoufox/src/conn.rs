//! Juggler wire connection: NUL-delimited JSON frames over a pair of pipes.

use crate::error::{Error, Result};
use serde_json::{Value, json};
use std::collections::HashMap;
use std::sync::Mutex as StdMutex;
use std::sync::atomic::{AtomicI64, Ordering};
use std::time::Duration;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::sync::{Mutex, broadcast, oneshot};

/// An unsolicited protocol message.
#[derive(Debug, Clone)]
pub struct Event {
    /// Session the event belongs to; empty for the browser session.
    pub session_id: String,
    /// Event name, e.g. `Page.navigationCommitted`.
    pub method: String,
    /// Event payload.
    pub params: Value,
}

type Pending = StdMutex<Option<HashMap<i64, oneshot::Sender<Result<Value>>>>>;

/// Request/response correlation and event fan-out for one browser.
pub struct Connection {
    writer: Mutex<Box<dyn AsyncWrite + Send + Unpin>>,
    pending: std::sync::Arc<Pending>,
    next_id: AtomicI64,
    events: broadcast::Sender<Event>,
}

/// Largest accepted frame; a larger one means a broken peer.
const MAX_FRAME: usize = 64 * 1024 * 1024;

impl Connection {
    /// Starts the reader task on `read` and keeps `write` for requests.
    pub fn new(
        write: impl AsyncWrite + Send + Unpin + 'static,
        read: impl AsyncRead + Send + Unpin + 'static,
    ) -> Self {
        let pending: std::sync::Arc<Pending> =
            std::sync::Arc::new(StdMutex::new(Some(HashMap::new())));
        let (events, _) = broadcast::channel(4096);
        tokio::spawn(read_loop(read, pending.clone(), events.clone()));
        Self {
            writer: Mutex::new(Box::new(write)),
            pending,
            next_id: AtomicI64::new(1),
            events,
        }
    }

    /// Subscribes to events; lagging receivers see `RecvError::Lagged`.
    pub fn subscribe(&self) -> broadcast::Receiver<Event> {
        self.events.subscribe()
    }

    /// Sends one command and waits for its result.
    pub async fn call(
        &self,
        session_id: Option<&str>,
        method: &str,
        params: Value,
        timeout: Duration,
    ) -> Result<Value> {
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let (tx, rx) = oneshot::channel();
        {
            let mut guard = self.pending.lock().unwrap_or_else(|e| e.into_inner());
            match guard.as_mut() {
                Some(map) => {
                    map.insert(id, tx);
                }
                None => return Err(Error::Closed("the pipe is closed".into())),
            }
        }
        let mut frame = json!({"id": id, "method": method, "params": params});
        if let Some(session) = session_id.filter(|s| !s.is_empty()) {
            frame["sessionId"] = Value::String(session.to_owned());
        }
        let mut bytes = serde_json::to_vec(&frame).map_err(|e| Error::Protocol(e.to_string()))?;
        bytes.push(0);
        let written = {
            let mut writer = self.writer.lock().await;
            match writer.write_all(&bytes).await {
                Ok(()) => writer.flush().await,
                Err(error) => Err(error),
            }
        };
        if let Err(error) = written {
            self.forget(id);
            return Err(Error::Closed(error.to_string()));
        }
        match tokio::time::timeout(timeout, rx).await {
            Ok(Ok(result)) => result,
            Ok(Err(_)) => Err(Error::Closed("the pipe closed before the reply".into())),
            Err(_) => {
                self.forget(id);
                Err(Error::Timeout(method.to_owned()))
            }
        }
    }

    /// Fire-and-forget `Browser.close`, which the browser never answers.
    pub async fn send_close(&self) {
        let frame = json!({"id": -9999, "method": "Browser.close", "params": {}});
        if let Ok(mut bytes) = serde_json::to_vec(&frame) {
            bytes.push(0);
            let mut writer = self.writer.lock().await;
            let _ = writer.write_all(&bytes).await;
            let _ = writer.flush().await;
        }
    }

    fn forget(&self, id: i64) {
        if let Some(map) = self
            .pending
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .as_mut()
        {
            map.remove(&id);
        }
    }
}

async fn read_loop(
    mut read: impl AsyncRead + Unpin,
    pending: std::sync::Arc<Pending>,
    events: broadcast::Sender<Event>,
) {
    let mut buffer: Vec<u8> = Vec::new();
    let mut chunk = vec![0u8; 64 * 1024];
    loop {
        let n = match read.read(&mut chunk).await {
            Ok(0) | Err(_) => break,
            Ok(n) => n,
        };
        buffer.extend_from_slice(&chunk[..n]);
        while let Some(end) = buffer.iter().position(|b| *b == 0) {
            let frame: Vec<u8> = buffer.drain(..=end).collect();
            dispatch(&frame[..frame.len() - 1], &pending, &events);
        }
        if buffer.len() > MAX_FRAME {
            break;
        }
    }
    let waiting = pending.lock().unwrap_or_else(|e| e.into_inner()).take();
    for (_, tx) in waiting.into_iter().flatten() {
        let _ = tx.send(Err(Error::Closed("the pipe closed".into())));
    }
}

fn dispatch(frame: &[u8], pending: &Pending, events: &broadcast::Sender<Event>) {
    let Ok(message) = serde_json::from_slice::<Value>(frame) else {
        return;
    };
    if let Some(id) = message.get("id").and_then(Value::as_i64) {
        let tx = pending
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .as_mut()
            .and_then(|map| map.remove(&id));
        if let Some(tx) = tx {
            let reply = match message.get("error") {
                Some(error) => {
                    let text = error
                        .get("message")
                        .and_then(Value::as_str)
                        .unwrap_or("unknown error");
                    Err(Error::Protocol(text.to_owned()))
                }
                None => Ok(message.get("result").cloned().unwrap_or(Value::Null)),
            };
            let _ = tx.send(reply);
        }
        return;
    }
    if let Some(method) = message.get("method").and_then(Value::as_str) {
        let _ = events.send(Event {
            session_id: message
                .get("sessionId")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_owned(),
            method: method.to_owned(),
            params: message.get("params").cloned().unwrap_or(Value::Null),
        });
    }
}
