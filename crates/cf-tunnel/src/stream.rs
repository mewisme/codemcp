//! Edge-initiated data streams: framing, request construction and response encoding.
//!
//! Every HTTP request the Edge routes to this tunnel arrives on its own bidirectional QUIC stream:
//! `signature(6) | version "01" | ConnectRequest (Cap'n Proto, framed) | request body bytes`. The answer is
//! `signature | version | ConnectResponse (status + headers as metadata) | response body bytes`, then the stream
//! finishes. Streams that start with the RPC signature carry the connector's `ConfigurationManager` instead.

use crate::handler::{RequestContext, TunnelHttpHandler};
use crate::ingress::RouteStore;
use crate::quic_metadata_protocol_capnp::{ConnectionType, connect_request, connect_response};
use bytes::Bytes;
use futures::future::BoxFuture;
use http::{HeaderMap, HeaderName, HeaderValue, Method, StatusCode};
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

/// Stream starts a data (HTTP/TCP) exchange.
pub(crate) const DATA_SIGNATURE: [u8; 6] = [0x0A, 0x36, 0xCD, 0x12, 0xA1, 0x3E];
/// Stream starts a Cap'n Proto RPC session.
pub(crate) const RPC_SIGNATURE: [u8; 6] = [0x52, 0xBB, 0x82, 0x5C, 0xDB, 0x65];
const VERSION: &[u8; 2] = b"01";

const META_METHOD: &str = "HttpMethod";
const META_HOST: &str = "HttpHost";
const META_STATUS: &str = "HttpStatus";
const META_HEADER: &str = "HttpHeader";

const MAX_SEGMENTS: usize = 16;
const MAX_METADATA: u32 = 512;
const MAX_HEADER_FIELD: usize = 16 * 1024;

/// Per-tunnel limits.
#[derive(Debug, Clone)]
pub(crate) struct Limits {
    pub(crate) max_request_header_bytes: usize,
    pub(crate) max_request_body: usize,
    pub(crate) max_response_body: usize,
    pub(crate) body_timeout: Duration,
    pub(crate) handler_timeout: Duration,
}

impl Default for Limits {
    fn default() -> Self {
        Self {
            max_request_header_bytes: 128 * 1024,
            max_request_body: 1 << 20,
            max_response_body: 16 << 20,
            body_timeout: Duration::from_secs(60),
            handler_timeout: Duration::from_secs(300),
        }
    }
}

/// Counters exposed in status. Counts only, never content.
#[derive(Debug, Default)]
pub(crate) struct Counters {
    pub(crate) requests: AtomicU64,
    pub(crate) answered_locally: AtomicU64,
    pub(crate) rejected_unsupported: AtomicU64,
    pub(crate) rejected_malformed: AtomicU64,
    pub(crate) abandoned: AtomicU64,
}

impl Counters {
    fn bump(c: &AtomicU64) {
        c.fetch_add(1, Ordering::Relaxed);
    }
}

/// What a data stream needs to be served.
pub(crate) struct DataContext {
    pub(crate) routes: Arc<RouteStore>,
    pub(crate) handler: Arc<dyn TunnelHttpHandler>,
    pub(crate) limits: Limits,
    pub(crate) tunnel_id: Option<Uuid>,
    pub(crate) session: u64,
    pub(crate) cancel: CancellationToken,
    pub(crate) counters: Arc<Counters>,
}

/// The write half of a stream, as the data path needs it.
pub(crate) trait ResponseSink: AsyncWrite + Unpin + Send {
    /// Resolves when the peer no longer wants the response (stream reset or stop-sending).
    fn abandoned(&mut self) -> BoxFuture<'_, ()>;
}

impl ResponseSink for quinn::SendStream {
    fn abandoned(&mut self) -> BoxFuture<'_, ()> {
        Box::pin(async move {
            let _ = self.stopped().await;
        })
    }
}

#[derive(Debug, thiserror::Error)]
pub(crate) enum StreamError {
    #[error("stream i/o failed")]
    Io,
    #[error("message exceeds the size limit")]
    TooLarge,
    #[error("malformed message")]
    Malformed,
    #[error("timed out")]
    Timeout,
}

impl From<std::io::Error> for StreamError {
    fn from(_: std::io::Error) -> Self {
        StreamError::Io
    }
}

/// Reads one standard-framed Cap'n Proto message, refusing anything larger than `max_bytes` *before* allocating.
pub(crate) async fn read_message<R: AsyncRead + Unpin>(
    r: &mut R,
    max_bytes: usize,
) -> Result<capnp::message::Reader<capnp::serialize::OwnedSegments>, StreamError> {
    let mut first = [0u8; 4];
    r.read_exact(&mut first).await?;
    let count = usize::try_from(u32::from_le_bytes(first)).map_err(|_| StreamError::Malformed)? + 1;
    if count > MAX_SEGMENTS {
        return Err(StreamError::TooLarge);
    }
    // Table = 4-byte count + 4 bytes per segment, padded to a word boundary.
    let sizes_len = count * 4;
    let pad = if count % 2 == 0 { 4 } else { 0 };
    let mut table = vec![0u8; sizes_len + pad];
    r.read_exact(&mut table).await?;
    let mut words: usize = 0;
    for i in 0..count {
        let w = u32::from_le_bytes([
            table[i * 4],
            table[i * 4 + 1],
            table[i * 4 + 2],
            table[i * 4 + 3],
        ]);
        words = words
            .checked_add(usize::try_from(w).map_err(|_| StreamError::TooLarge)?)
            .ok_or(StreamError::TooLarge)?;
    }
    let body = words.checked_mul(8).ok_or(StreamError::TooLarge)?;
    if body.saturating_add(4 + table.len()) > max_bytes {
        return Err(StreamError::TooLarge);
    }
    let mut buf = Vec::with_capacity(4 + table.len() + body);
    buf.extend_from_slice(&first);
    buf.extend_from_slice(&table);
    buf.resize(4 + table.len() + body, 0);
    r.read_exact(&mut buf[4 + table.len()..]).await?;
    let mut opts = capnp::message::ReaderOptions::new();
    opts.traversal_limit_in_words(Some(max_bytes / 8 + 1));
    opts.nesting_limit(16);
    capnp::serialize::read_message(&mut &buf[..], opts).map_err(|_| StreamError::Malformed)
}

/// A decoded `ConnectRequest`.
#[derive(Debug)]
pub(crate) struct ConnectReq {
    pub(crate) dest: String,
    pub(crate) kind: Kind,
    pub(crate) metadata: Vec<(String, String)>,
}

#[derive(Debug, PartialEq, Eq, Clone, Copy)]
pub(crate) enum Kind {
    Http,
    Websocket,
    Tcp,
    Unknown,
}

pub(crate) fn decode_connect_request(
    msg: &capnp::message::Reader<capnp::serialize::OwnedSegments>,
) -> Result<ConnectReq, StreamError> {
    let bad = |_| StreamError::Malformed;
    let root = msg.get_root::<connect_request::Reader>().map_err(bad)?;
    let dest = root
        .get_dest()
        .map_err(bad)?
        .to_string()
        .map_err(|_| StreamError::Malformed)?;
    let kind = match root.get_type() {
        Ok(ConnectionType::Http) => Kind::Http,
        Ok(ConnectionType::Websocket) => Kind::Websocket,
        Ok(ConnectionType::Tcp) => Kind::Tcp,
        Err(_) => Kind::Unknown,
    };
    let list = root.get_metadata().map_err(bad)?;
    if list.len() > MAX_METADATA {
        return Err(StreamError::TooLarge);
    }
    let mut metadata = Vec::with_capacity(list.len() as usize);
    let mut total = 0usize;
    for m in list {
        let k = m
            .get_key()
            .map_err(bad)?
            .to_string()
            .map_err(|_| StreamError::Malformed)?;
        let v = m
            .get_val()
            .map_err(bad)?
            .to_string()
            .map_err(|_| StreamError::Malformed)?;
        if k.len() > MAX_HEADER_FIELD || v.len() > MAX_HEADER_FIELD {
            return Err(StreamError::TooLarge);
        }
        total += k.len() + v.len();
        metadata.push((k, v));
    }
    let _ = total;
    Ok(ConnectReq {
        dest,
        kind,
        metadata,
    })
}

/// Encodes `signature-less` response framing: version, then the framed `ConnectResponse`.
pub(crate) fn encode_response(error: Option<&str>, metadata: &[(String, String)]) -> Vec<u8> {
    let mut msg = capnp::message::Builder::new_default();
    {
        let mut r = msg.init_root::<connect_response::Builder>();
        if let Some(e) = error {
            r.set_error(e);
        }
        let mut md = r.init_metadata(u32::try_from(metadata.len()).unwrap_or(0));
        for (i, (k, v)) in metadata.iter().enumerate() {
            let mut item = md.reborrow().get(u32::try_from(i).unwrap_or(0));
            item.set_key(k);
            item.set_val(v);
        }
    }
    let mut out = Vec::with_capacity(64);
    out.extend_from_slice(&DATA_SIGNATURE);
    out.extend_from_slice(VERSION);
    out.extend_from_slice(&capnp::serialize::write_message_to_words(&msg));
    out
}

/// Why a request could not be turned into an HTTP request.
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum RequestError {
    BadRequest,
    PayloadTooLarge,
}

/// Path and query of `dest`: either already `/path?query` or an absolute URL whose authority is ignored.
fn path_and_query(dest: &str) -> Option<String> {
    if dest.starts_with('/') && !dest.starts_with("//") {
        return Some(dest.to_owned());
    }
    let url = url::Url::parse(dest).ok()?;
    if !matches!(url.scheme(), "http" | "https" | "ws" | "wss") {
        return None;
    }
    Some(match url.query() {
        Some(q) => format!("{}?{q}", url.path()),
        None => url.path().to_owned(),
    })
}

/// Percent-decoded path for rule matching. Rejects control bytes, bad escapes, non-UTF-8 and dot segments so an
/// encoded `..` cannot steer a request into a different rule than the handler will see.
pub(crate) fn match_path(path_and_query: &str) -> Option<String> {
    let raw = path_and_query.split('?').next().unwrap_or("");
    let mut out = Vec::with_capacity(raw.len());
    let b = raw.as_bytes();
    let mut i = 0;
    while i < b.len() {
        match b[i] {
            b'%' => {
                let hex = b.get(i + 1..i + 3)?;
                let v = u8::from_str_radix(std::str::from_utf8(hex).ok()?, 16).ok()?;
                out.push(v);
                i += 3;
            }
            c => {
                out.push(c);
                i += 1;
            }
        }
    }
    let s = String::from_utf8(out).ok()?;
    if s.bytes().any(|c| c < 0x20 || c == 0x7f || c == b'\\') {
        return None;
    }
    if s.split('/').any(|seg| seg == "." || seg == "..") {
        return None;
    }
    Some(s)
}

fn host_without_port(host: &str) -> &str {
    if host.starts_with('[') {
        return host;
    }
    host.rsplit_once(':')
        .filter(|(_, p)| !p.is_empty() && p.bytes().all(|c| c.is_ascii_digit()))
        .map_or(host, |(h, _)| h)
}

const DROPPED_REQUEST_HEADERS: [&str; 5] = [
    "connection",
    "upgrade",
    "transfer-encoding",
    "keep-alive",
    "te",
];

/// The parsed, still body-less request.
pub(crate) struct Head {
    pub(crate) method: Method,
    pub(crate) host: String,
    pub(crate) path_and_query: String,
    pub(crate) decoded_path: String,
    pub(crate) headers: HeaderMap,
    pub(crate) content_length: Option<usize>,
    pub(crate) chunked: bool,
}

pub(crate) fn build_head(req: &ConnectReq, max_body: usize) -> Result<Head, RequestError> {
    let mut method = None;
    let mut host = None;
    let mut headers = HeaderMap::new();
    let mut chunked = false;
    for (k, v) in &req.metadata {
        if k == META_METHOD {
            method = Some(Method::from_bytes(v.as_bytes()).map_err(|_| RequestError::BadRequest)?);
        } else if k == META_HOST {
            host = Some(v.clone());
        } else if let Some(name) = k
            .strip_prefix(META_HEADER)
            .and_then(|r| r.strip_prefix(':'))
        {
            let name =
                HeaderName::from_bytes(name.as_bytes()).map_err(|_| RequestError::BadRequest)?;
            let value =
                HeaderValue::from_bytes(v.as_bytes()).map_err(|_| RequestError::BadRequest)?;
            if name == http::header::TRANSFER_ENCODING && v.to_ascii_lowercase().contains("chunked")
            {
                chunked = true;
            }
            if DROPPED_REQUEST_HEADERS.contains(&name.as_str()) {
                continue;
            }
            // The Edge's own Host header is replaced below by the authoritative metadata value.
            if name == http::header::HOST {
                continue;
            }
            headers.append(name, value);
        } else if k.contains(META_HEADER) {
            // Matches the reference: a malformed header key aborts the request.
            return Err(RequestError::BadRequest);
        }
    }
    let method = method.ok_or(RequestError::BadRequest)?;
    let host = host
        .filter(|h| !h.is_empty())
        .ok_or(RequestError::BadRequest)?;
    let host_value = HeaderValue::from_str(&host).map_err(|_| RequestError::BadRequest)?;
    headers.insert(http::header::HOST, host_value);
    let path_and_query = path_and_query(&req.dest).ok_or(RequestError::BadRequest)?;
    http::Uri::try_from(path_and_query.as_str()).map_err(|_| RequestError::BadRequest)?;
    let decoded_path = match_path(&path_and_query).ok_or(RequestError::BadRequest)?;
    let content_length = match headers.get(http::header::CONTENT_LENGTH) {
        None => None,
        Some(v) => Some(
            v.to_str()
                .ok()
                .and_then(|s| s.trim().parse::<usize>().ok())
                .ok_or(RequestError::BadRequest)?,
        ),
    };
    if content_length.is_some_and(|n| n > max_body) {
        return Err(RequestError::PayloadTooLarge);
    }
    Ok(Head {
        method,
        host,
        path_and_query,
        decoded_path,
        headers,
        content_length,
        chunked,
    })
}

const DROPPED_RESPONSE_HEADERS: [&str; 6] = [
    "connection",
    "keep-alive",
    "transfer-encoding",
    "upgrade",
    "proxy-connection",
    "content-length",
];

fn response_metadata(
    status: StatusCode,
    headers: &HeaderMap,
    body_len: usize,
) -> Vec<(String, String)> {
    let mut md = Vec::with_capacity(headers.len() + 2);
    md.push((META_STATUS.to_owned(), status.as_u16().to_string()));
    for (name, value) in headers {
        if DROPPED_RESPONSE_HEADERS.contains(&name.as_str()) {
            continue;
        }
        if let Ok(v) = value.to_str() {
            md.push((format!("{META_HEADER}:{name}"), v.to_owned()));
        }
    }
    if !(status.is_informational()
        || status == StatusCode::NO_CONTENT
        || status == StatusCode::NOT_MODIFIED)
    {
        md.push((
            format!("{META_HEADER}:content-length"),
            body_len.to_string(),
        ));
    }
    md
}

async fn write_response<W: AsyncWrite + Unpin>(
    w: &mut W,
    status: StatusCode,
    headers: &HeaderMap,
    body: &[u8],
) -> std::io::Result<()> {
    let md = response_metadata(status, headers, body.len());
    w.write_all(&encode_response(None, &md)).await?;
    if !body.is_empty() {
        w.write_all(body).await?;
    }
    w.shutdown().await
}

async fn write_status<W: AsyncWrite + Unpin>(w: &mut W, status: u16) -> std::io::Result<()> {
    let status = StatusCode::from_u16(status).unwrap_or(StatusCode::BAD_GATEWAY);
    write_response(w, status, &HeaderMap::new(), &[]).await
}

async fn write_error<W: AsyncWrite + Unpin>(w: &mut W, message: &str) -> std::io::Result<()> {
    w.write_all(&encode_response(Some(message), &[])).await?;
    w.shutdown().await
}

/// Serves one data stream whose signature has been consumed. Never panics on peer input.
pub(crate) async fn serve_data<R, W>(mut recv: R, mut send: W, cx: &DataContext)
where
    R: AsyncRead + Unpin + Send,
    W: ResponseSink,
{
    let _ = serve_data_inner(&mut recv, &mut send, cx).await;
}

async fn serve_data_inner<R, W>(
    recv: &mut R,
    send: &mut W,
    cx: &DataContext,
) -> Result<(), StreamError>
where
    R: AsyncRead + Unpin + Send,
    W: ResponseSink,
{
    Counters::bump(&cx.counters.requests);
    let mut version = [0u8; 2];
    tokio::time::timeout(cx.limits.body_timeout, recv.read_exact(&mut version))
        .await
        .map_err(|_| StreamError::Timeout)??;
    if &version != VERSION {
        Counters::bump(&cx.counters.rejected_malformed);
        let _ = write_error(send, "unsupported stream version").await;
        return Err(StreamError::Malformed);
    }
    let msg = match tokio::time::timeout(
        cx.limits.body_timeout,
        read_message(recv, cx.limits.max_request_header_bytes),
    )
    .await
    {
        Ok(Ok(m)) => m,
        Ok(Err(e)) => {
            Counters::bump(&cx.counters.rejected_malformed);
            let _ = write_error(send, "malformed request").await;
            return Err(e);
        }
        Err(_) => return Err(StreamError::Timeout),
    };
    let req = match decode_connect_request(&msg) {
        Ok(r) => r,
        Err(e) => {
            Counters::bump(&cx.counters.rejected_malformed);
            let _ = write_error(send, "malformed request").await;
            return Err(e);
        }
    };
    if req.kind != Kind::Http {
        // WebSocket upgrades and raw TCP are not served: there is no MCP route that needs them and an in-memory
        // handler has nothing to upgrade to.
        Counters::bump(&cx.counters.rejected_unsupported);
        let _ = if req.kind == Kind::Websocket {
            write_status(send, 501).await
        } else {
            write_error(send, "this tunnel only serves HTTP requests").await
        };
        return Ok(());
    }
    let head = match build_head(&req, cx.limits.max_request_body) {
        Ok(h) => h,
        Err(e) => {
            Counters::bump(&cx.counters.rejected_malformed);
            let _ = write_status(
                send,
                if e == RequestError::PayloadTooLarge {
                    413
                } else {
                    400
                },
            )
            .await;
            return Ok(());
        }
    };
    let matched = cx
        .routes
        .current()
        .find(host_without_port(&head.host), &head.decoded_path);
    if let Some(status) = matched.status {
        Counters::bump(&cx.counters.answered_locally);
        let _ = write_status(send, status).await;
        return Ok(());
    }
    let body = match read_body(
        recv,
        &head,
        cx.limits.max_request_body,
        cx.limits.body_timeout,
    )
    .await
    {
        Ok(b) => b,
        Err(BodyError::TooLarge) => {
            Counters::bump(&cx.counters.rejected_malformed);
            let _ = write_status(send, 413).await;
            return Ok(());
        }
        Err(BodyError::Broken) => {
            Counters::bump(&cx.counters.rejected_malformed);
            return Err(StreamError::Io);
        }
    };
    let mut request = http::Request::new(body);
    *request.method_mut() = head.method;
    *request.uri_mut() = head
        .path_and_query
        .parse()
        .map_err(|_| StreamError::Malformed)?;
    *request.headers_mut() = head.headers;
    let body_len = request.body().len();
    request
        .headers_mut()
        .insert(http::header::CONTENT_LENGTH, HeaderValue::from(body_len));

    let cancel = cx.cancel.child_token();
    let ctx = RequestContext {
        tunnel_id: cx.tunnel_id,
        route_index: matched.index,
        route: matched.route,
        session: cx.session,
        cancel: cancel.clone(),
    };
    let fut = cx.handler.handle(request, ctx);
    let outcome = tokio::select! {
        r = tokio::time::timeout(cx.limits.handler_timeout, fut) => Some(r),
        () = send.abandoned() => None,
        () = cx.cancel.cancelled() => None,
    };
    let Some(outcome) = outcome else {
        // The handler future is already dropped; tell any work it detached that nobody wants the answer.
        cancel.cancel();
        Counters::bump(&cx.counters.abandoned);
        return Err(StreamError::Io);
    };
    let response = match outcome {
        Ok(r) => r,
        Err(_) => {
            let _ = write_status(send, 504).await;
            return Ok(());
        }
    };
    let (parts, body) = response.into_parts();
    if body.len() > cx.limits.max_response_body {
        let _ = write_status(send, 502).await;
        return Ok(());
    }
    write_response(send, parts.status, &parts.headers, &body).await?;
    Ok(())
}

enum BodyError {
    TooLarge,
    Broken,
}

async fn read_body<R: AsyncRead + Unpin>(
    recv: &mut R,
    head: &Head,
    max: usize,
    timeout: Duration,
) -> Result<Bytes, BodyError> {
    let work = async {
        if let Some(n) = head.content_length {
            let mut buf = vec![0u8; n];
            recv.read_exact(&mut buf)
                .await
                .map_err(|_| BodyError::Broken)?;
            return Ok(Bytes::from(buf));
        }
        if head.chunked {
            // The Edge has already de-chunked: read until the stream ends, bounded.
            let mut buf = Vec::new();
            let mut limited = recv.take(u64::try_from(max).unwrap_or(u64::MAX) + 1);
            limited
                .read_to_end(&mut buf)
                .await
                .map_err(|_| BodyError::Broken)?;
            if buf.len() > max {
                return Err(BodyError::TooLarge);
            }
            return Ok(Bytes::from(buf));
        }
        Ok(Bytes::new())
    };
    tokio::time::timeout(timeout, work)
        .await
        .map_err(|_| BodyError::Broken)?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn match_path_decodes_and_refuses_confusion() {
        assert_eq!(match_path("/mcp?x=1").as_deref(), Some("/mcp"));
        assert_eq!(match_path("/a%2Fb").as_deref(), Some("/a/b"));
        assert_eq!(match_path("/a%20b").as_deref(), Some("/a b"));
        for bad in [
            "/a/../b",
            "/%2e%2e/b",
            "/%2E/b",
            "/a%zz",
            "/a%0",
            "/a%00b",
            "/a%5Cb",
            "/a%ff",
        ] {
            assert_eq!(match_path(bad), None, "{bad}");
        }
    }

    #[test]
    fn dest_accepts_paths_and_absolute_urls_only() {
        assert_eq!(path_and_query("/mcp?a=b").as_deref(), Some("/mcp?a=b"));
        assert_eq!(
            path_and_query("https://x.example.com/mcp?a=b").as_deref(),
            Some("/mcp?a=b")
        );
        assert_eq!(path_and_query("//evil.example.com/x"), None);
        assert_eq!(path_and_query("ftp://x/y"), None);
        assert_eq!(path_and_query("mcp"), None);
    }

    fn req(meta: &[(&str, &str)]) -> ConnectReq {
        ConnectReq {
            dest: "/mcp".into(),
            kind: Kind::Http,
            metadata: meta
                .iter()
                .map(|(k, v)| ((*k).to_owned(), (*v).to_owned()))
                .collect(),
        }
    }

    #[test]
    fn head_requires_method_and_host_and_validates_headers() {
        let ok = build_head(
            &req(&[
                ("HttpMethod", "POST"),
                ("HttpHost", "mcp.example.com"),
                ("HttpHeader:Content-Type", "application/json"),
                ("HttpHeader:Content-Length", "12"),
                ("HttpHeader:Connection", "keep-alive"),
                ("HttpHeader:Host", "attacker.example"),
            ]),
            100,
        )
        .unwrap();
        assert_eq!(ok.method, Method::POST);
        assert_eq!(ok.content_length, Some(12));
        assert!(ok.headers.get("connection").is_none());
        assert_eq!(ok.headers.get("host").unwrap(), "mcp.example.com");

        for (meta, want) in [
            (vec![("HttpHost", "h")], RequestError::BadRequest),
            (vec![("HttpMethod", "GET")], RequestError::BadRequest),
            (
                vec![("HttpMethod", "G ET"), ("HttpHost", "h")],
                RequestError::BadRequest,
            ),
            (
                vec![("HttpMethod", "GET"), ("HttpHost", "h\r\nx: y")],
                RequestError::BadRequest,
            ),
            (
                vec![
                    ("HttpMethod", "GET"),
                    ("HttpHost", "h"),
                    ("HttpHeader:Bad Name", "v"),
                ],
                RequestError::BadRequest,
            ),
            (
                vec![
                    ("HttpMethod", "GET"),
                    ("HttpHost", "h"),
                    ("HttpHeader:X", "a\nb"),
                ],
                RequestError::BadRequest,
            ),
            (
                vec![
                    ("HttpMethod", "GET"),
                    ("HttpHost", "h"),
                    ("HttpHeaderX", "v"),
                ],
                RequestError::BadRequest,
            ),
            (
                vec![
                    ("HttpMethod", "POST"),
                    ("HttpHost", "h"),
                    ("HttpHeader:Content-Length", "-1"),
                ],
                RequestError::BadRequest,
            ),
            (
                vec![
                    ("HttpMethod", "POST"),
                    ("HttpHost", "h"),
                    ("HttpHeader:Content-Length", "101"),
                ],
                RequestError::PayloadTooLarge,
            ),
        ] {
            assert_eq!(build_head(&req(&meta), 100).err(), Some(want), "{meta:?}");
        }
    }

    #[test]
    fn framed_messages_roundtrip_and_respect_limits() {
        let framed = encode_response(Some("boom"), &[("HttpStatus".into(), "200".into())]);
        let body = &framed[8..];
        let rt = tokio::runtime::Builder::new_current_thread()
            .build()
            .unwrap();
        rt.block_on(async {
            let msg = read_message(&mut &body[..], 4096).await.unwrap();
            let r = msg.get_root::<connect_response::Reader>().unwrap();
            assert_eq!(r.get_error().unwrap().to_str().unwrap(), "boom");
            assert_eq!(r.get_metadata().unwrap().len(), 1);
            // Too small a cap is refused without reading the payload.
            assert!(matches!(
                read_message(&mut &body[..], 16).await,
                Err(StreamError::TooLarge)
            ));
            // Truncated input fails instead of hanging or panicking.
            assert!(
                read_message(&mut &body[..body.len() - 3], 4096)
                    .await
                    .is_err()
            );
            // Absurd segment counts and sizes are refused.
            let mut evil = vec![0xff, 0xff, 0xff, 0x7f];
            evil.extend_from_slice(&[0u8; 16]);
            assert!(matches!(
                read_message(&mut &evil[..], 1 << 20).await,
                Err(StreamError::TooLarge)
            ));
            let huge = [0u8, 0, 0, 0, 0xff, 0xff, 0xff, 0xff];
            assert!(matches!(
                read_message(&mut &huge[..], 1 << 20).await,
                Err(StreamError::TooLarge)
            ));
        });
    }
}
