//! TEST DOUBLE: a tiny HTTP/1.1 server on a loopback port that replays canned response shapes
//! (documented SSE streams, JSON bodies, error statuses, slow or broken streams) and records
//! every request it receives. It is test infrastructure only and is never linked into the crate.

#![allow(dead_code)]

use std::collections::VecDeque;
use std::net::SocketAddr;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::Value;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};

/// One request as received.
#[derive(Debug, Clone)]
pub struct Captured {
    pub method: String,
    pub path: String,
    pub headers: Vec<(String, String)>,
    pub body: Vec<u8>,
}

impl Captured {
    pub fn header(&self, name: &str) -> Option<&str> {
        self.headers
            .iter()
            .find(|(k, _)| k.eq_ignore_ascii_case(name))
            .map(|(_, v)| v.as_str())
    }

    pub fn json(&self) -> Value {
        serde_json::from_slice(&self.body).expect("request body is JSON")
    }
}

/// A piece of a streamed (chunked) reply.
#[derive(Debug, Clone)]
pub enum Part {
    /// One HTTP chunk.
    Data(Vec<u8>),
    /// Stay silent (ends early when the client hangs up).
    Pause(Duration),
    /// Drop the connection without the terminating chunk.
    Abort,
}

#[derive(Debug, Clone)]
enum Body {
    Stream(Vec<Part>),
    Json(String),
}

/// A canned reply.
#[derive(Debug, Clone)]
pub struct Reply {
    status: u16,
    headers: Vec<(String, String)>,
    body: Body,
}

impl Reply {
    /// A 200 SSE reply sent as one chunk.
    pub fn sse(text: &str) -> Self {
        Self::parts(vec![Part::Data(text.as_bytes().to_vec())])
    }

    /// A 200 SSE reply sent as the given parts.
    pub fn parts(parts: Vec<Part>) -> Self {
        Self {
            status: 200,
            headers: Vec::new(),
            body: Body::Stream(parts),
        }
    }

    /// A 200 SSE reply cut into `size`-byte HTTP chunks.
    pub fn sse_split(text: &str, size: usize) -> Self {
        Self::parts(
            text.as_bytes()
                .chunks(size)
                .map(|c| Part::Data(c.to_vec()))
                .collect(),
        )
    }

    /// A JSON reply with `status`.
    pub fn json(status: u16, body: &str) -> Self {
        Self {
            status,
            headers: Vec::new(),
            body: Body::Json(body.to_owned()),
        }
    }

    pub fn header(mut self, k: &str, v: &str) -> Self {
        self.headers.push((k.to_owned(), v.to_owned()));
        self
    }
}

/// Build an SSE payload from `(event name, json data)` pairs.
pub fn sse_events(events: &[(&str, &str)]) -> String {
    events
        .iter()
        .map(|(e, d)| format!("event: {e}\ndata: {d}\n\n"))
        .collect()
}

/// Build a data-only SSE payload.
pub fn sse_data(lines: &[&str]) -> String {
    lines.iter().map(|d| format!("data: {d}\n\n")).collect()
}

pub struct Server {
    addr: SocketAddr,
    captured: Arc<Mutex<Vec<Captured>>>,
    client_gone: Arc<AtomicBool>,
    task: tokio::task::JoinHandle<()>,
}

impl Drop for Server {
    fn drop(&mut self) {
        self.task.abort();
    }
}

impl Server {
    /// Start serving `replies`, one per request in order; further requests get a 500.
    pub async fn start(replies: Vec<Reply>) -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let addr = listener.local_addr().expect("addr");
        let queue = Arc::new(Mutex::new(VecDeque::from(replies)));
        let captured = Arc::new(Mutex::new(Vec::new()));
        let client_gone = Arc::new(AtomicBool::new(false));
        let (q, c, g) = (queue.clone(), captured.clone(), client_gone.clone());
        let task = tokio::spawn(async move {
            loop {
                let Ok((sock, _)) = listener.accept().await else {
                    return;
                };
                let (q, c, g) = (q.clone(), c.clone(), g.clone());
                tokio::spawn(async move {
                    let _ = serve(sock, q, c, g).await;
                });
            }
        });
        Self {
            addr,
            captured,
            client_gone,
            task,
        }
    }

    /// `http://127.0.0.1:port`
    pub fn base(&self) -> String {
        format!("http://{}", self.addr)
    }

    pub fn requests(&self) -> Vec<Captured> {
        self.captured.lock().unwrap().clone()
    }

    /// True once a client hung up during a `Part::Pause`.
    pub fn client_gone(&self) -> bool {
        self.client_gone.load(Ordering::SeqCst)
    }

    /// Wait (bounded) until the client hung up.
    pub async fn wait_client_gone(&self) -> bool {
        for _ in 0..100 {
            if self.client_gone() {
                return true;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        false
    }
}

async fn serve(
    mut sock: TcpStream,
    queue: Arc<Mutex<VecDeque<Reply>>>,
    captured: Arc<Mutex<Vec<Captured>>>,
    gone: Arc<AtomicBool>,
) -> std::io::Result<()> {
    let mut buf = Vec::new();
    let head_end = loop {
        let mut tmp = [0u8; 4096];
        let n = sock.read(&mut tmp).await?;
        if n == 0 {
            return Ok(());
        }
        buf.extend_from_slice(&tmp[..n]);
        if let Some(p) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
            break p + 4;
        }
    };
    let head = String::from_utf8_lossy(&buf[..head_end]).into_owned();
    let mut lines = head.lines();
    let mut first = lines.next().unwrap_or_default().split(' ');
    let method = first.next().unwrap_or_default().to_owned();
    let path = first.next().unwrap_or_default().to_owned();
    let headers: Vec<(String, String)> = lines
        .filter_map(|l| l.split_once(':'))
        .map(|(k, v)| (k.trim().to_owned(), v.trim().to_owned()))
        .collect();
    let len: usize = headers
        .iter()
        .find(|(k, _)| k.eq_ignore_ascii_case("content-length"))
        .and_then(|(_, v)| v.parse().ok())
        .unwrap_or(0);
    let mut body = buf[head_end..].to_vec();
    while body.len() < len {
        let mut tmp = [0u8; 4096];
        let n = sock.read(&mut tmp).await?;
        if n == 0 {
            break;
        }
        body.extend_from_slice(&tmp[..n]);
    }
    captured.lock().unwrap().push(Captured {
        method,
        path,
        headers,
        body,
    });

    let reply = queue
        .lock()
        .unwrap()
        .pop_front()
        .unwrap_or_else(|| Reply::json(500, "{}"));
    let reason = match reply.status {
        200 => "OK",
        _ => "Status",
    };
    let mut head = format!(
        "HTTP/1.1 {} {}\r\nconnection: close\r\n",
        reply.status, reason
    );
    for (k, v) in &reply.headers {
        head.push_str(&format!("{k}: {v}\r\n"));
    }
    match reply.body {
        Body::Json(text) => {
            head.push_str(&format!(
                "content-type: application/json\r\ncontent-length: {}\r\n\r\n",
                text.len()
            ));
            sock.write_all(head.as_bytes()).await?;
            sock.write_all(text.as_bytes()).await?;
            sock.shutdown().await
        }
        Body::Stream(parts) => {
            head.push_str("content-type: text/event-stream\r\ntransfer-encoding: chunked\r\n\r\n");
            sock.write_all(head.as_bytes()).await?;
            sock.flush().await?;
            for part in parts {
                match part {
                    Part::Data(d) => {
                        sock.write_all(format!("{:x}\r\n", d.len()).as_bytes())
                            .await?;
                        sock.write_all(&d).await?;
                        sock.write_all(b"\r\n").await?;
                        sock.flush().await?;
                    }
                    Part::Pause(d) => {
                        let mut tmp = [0u8; 64];
                        tokio::select! {
                            () = tokio::time::sleep(d) => {}
                            r = sock.read(&mut tmp) => {
                                if matches!(r, Ok(0) | Err(_)) {
                                    gone.store(true, Ordering::SeqCst);
                                    return Ok(());
                                }
                            }
                        }
                    }
                    Part::Abort => return Ok(()),
                }
            }
            sock.write_all(b"0\r\n\r\n").await?;
            sock.shutdown().await
        }
    }
}
