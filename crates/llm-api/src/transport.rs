//! Shared HTTP plumbing: client construction, bounded reads and the streaming driver.

use std::pin::Pin;
use std::task::{Context, Poll};
use std::time::Duration;

use futures_util::{Stream, StreamExt};
use reqwest::header::{HeaderMap, HeaderName, HeaderValue};
use reqwest::{Client, RequestBuilder, Response, redirect};
use serde_json::Value;
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;
use url::Url;

use crate::config::{Config, DEFAULT_ANTHROPIC_VERSION, validate_base_url, validate_headers};
use crate::error::{ApiError, ErrorClass, Redactor};
use crate::sse::{SseEvent, SseLimits, SseParser};
use crate::types::StreamEvent;

const ERROR_BODY_CAP: usize = 64 * 1024;
const CHANNEL_DEPTH: usize = 64;

/// How the credential travels.
pub(crate) enum Auth {
    /// `Authorization: Bearer <key>`.
    Bearer,
    /// `x-api-key` for API keys or `Authorization: Bearer` for OAuth, plus `anthropic-version`.
    Anthropic { oauth: bool },
}

/// A validated, ready-to-use HTTP endpoint.
pub(crate) struct Transport {
    client: Client,
    base: Url,
    headers: HeaderMap,
    redactor: Redactor,
    timeout: Duration,
    stream: StreamLimits,
    max_json_bytes: usize,
}

#[derive(Clone, Copy)]
pub(crate) struct StreamLimits {
    sse: SseLimits,
    max_response_bytes: u64,
    max_events: usize,
    idle: Duration,
}

impl Transport {
    pub(crate) fn new(cfg: &Config, auth: Auth) -> Result<Self, ApiError> {
        let base = validate_base_url(&cfg.base_url)?;
        let custom = validate_headers(&cfg.headers)?;
        let mut headers = HeaderMap::new();
        if !cfg.api_key.is_empty() {
            let key = cfg.api_key.expose();
            let (name, value) = match auth {
                Auth::Bearer | Auth::Anthropic { oauth: true } => {
                    ("authorization", format!("Bearer {key}"))
                }
                Auth::Anthropic { oauth: false } => ("x-api-key", key.to_owned()),
            };
            let mut v = HeaderValue::from_str(&value).map_err(|_| {
                ApiError::invalid("api_key contains characters not allowed in a header")
            })?;
            v.set_sensitive(true);
            headers.insert(HeaderName::from_static(name), v);
        }
        if matches!(auth, Auth::Anthropic { .. }) {
            let version = cfg
                .api_version
                .as_deref()
                .unwrap_or(DEFAULT_ANTHROPIC_VERSION);
            let v = HeaderValue::from_str(version)
                .map_err(|_| ApiError::invalid("api_version is not a valid header value"))?;
            headers.insert(HeaderName::from_static("anthropic-version"), v);
        }
        for (n, v) in custom {
            headers.insert(n, v);
        }
        let mut builder = Client::builder()
            .redirect(redirect::Policy::none())
            .connect_timeout(cfg.connect_timeout)
            .user_agent(cfg.user_agent.clone());
        if !cfg.use_system_proxy {
            builder = builder.no_proxy();
        }
        let client = builder
            .build()
            .map_err(|e| ApiError::invalid(format!("cannot build the HTTP client: {e}")))?;
        let secrets =
            std::iter::once(cfg.api_key.expose()).chain(cfg.headers.values().map(|s| s.expose()));
        Ok(Self {
            client,
            base,
            headers,
            redactor: Redactor::new(secrets),
            timeout: cfg.timeout,
            stream: StreamLimits {
                sse: cfg.sse_limits(),
                max_response_bytes: cfg.max_response_bytes,
                max_events: cfg.max_events,
                idle: cfg.idle_timeout,
            },
            max_json_bytes: cfg.max_json_bytes,
        })
    }

    pub(crate) fn redactor(&self) -> &Redactor {
        &self.redactor
    }

    /// `base` + `suffix` (a path such as `/chat/completions`, optionally with a query).
    pub(crate) fn url(&self, suffix: &str) -> Url {
        let mut u = self.base.clone();
        let (path, query) = match suffix.split_once('?') {
            Some((p, q)) => (p, Some(q)),
            None => (suffix, None),
        };
        u.set_path(&format!(
            "{}{}",
            self.base.path().trim_end_matches('/'),
            path
        ));
        u.set_query(query);
        u
    }

    fn builder(&self, method: reqwest::Method, url: Url, accept: &'static str) -> RequestBuilder {
        self.client
            .request(method, url)
            .headers(self.headers.clone())
            .header(reqwest::header::ACCEPT, accept)
    }

    pub(crate) async fn post_stream(
        &self,
        url: Url,
        body: &Value,
        cancel: &CancellationToken,
    ) -> Result<Response, ApiError> {
        let rb = self.post(url, body, "text/event-stream")?;
        self.send(rb, cancel).await
    }

    pub(crate) async fn post_json(
        &self,
        url: Url,
        body: &Value,
        cancel: &CancellationToken,
    ) -> Result<Value, ApiError> {
        let rb = self.post(url, body, "application/json")?;
        self.read_json(rb, cancel).await
    }

    pub(crate) async fn get_json(
        &self,
        url: Url,
        cancel: &CancellationToken,
    ) -> Result<Value, ApiError> {
        let rb = self.builder(reqwest::Method::GET, url, "application/json");
        self.read_json(rb, cancel).await
    }

    /// [`Transport::get_json`] for a list that takes the `x-api-key` key as a bearer token.
    pub(crate) async fn get_json_as_bearer(
        &self,
        url: Url,
        cancel: &CancellationToken,
    ) -> Result<Value, ApiError> {
        let mut headers = self.headers.clone();
        if let Some(key) = headers.remove("x-api-key") {
            let mut v =
                HeaderValue::from_bytes(&[b"Bearer ", key.as_bytes()].concat()).map_err(|_| {
                    ApiError::invalid("api_key contains characters not allowed in a header")
                })?;
            v.set_sensitive(true);
            headers.insert(reqwest::header::AUTHORIZATION, v);
        }
        let rb = self
            .client
            .get(url)
            .headers(headers)
            .header(reqwest::header::ACCEPT, "application/json");
        self.read_json(rb, cancel).await
    }

    fn post(
        &self,
        url: Url,
        body: &Value,
        accept: &'static str,
    ) -> Result<RequestBuilder, ApiError> {
        let bytes = serde_json::to_vec(body)
            .map_err(|e| ApiError::invalid(format!("request is not serializable: {e}")))?;
        Ok(self
            .builder(reqwest::Method::POST, url, accept)
            .header(reqwest::header::CONTENT_TYPE, "application/json")
            .body(bytes))
    }

    /// Whole non-streaming exchange, bounded by `timeout` and the JSON size cap.
    async fn read_json(
        &self,
        rb: RequestBuilder,
        cancel: &CancellationToken,
    ) -> Result<Value, ApiError> {
        let work = async {
            let resp = self.send(rb, cancel).await?;
            let bytes = self.read_capped(resp, self.max_json_bytes).await?;
            serde_json::from_slice::<Value>(&bytes)
                .map_err(|e| ApiError::protocol(format!("response is not valid JSON: {e}")))
        };
        tokio::select! {
            biased;
            _ = cancel.cancelled() => Err(ApiError::cancelled()),
            r = tokio::time::timeout(self.timeout, work) => {
                r.unwrap_or_else(|_| Err(ApiError::timeout("request timed out")))
            }
        }
    }

    /// Send and map every non-2xx answer (redirects are refused, never followed).
    async fn send(
        &self,
        rb: RequestBuilder,
        cancel: &CancellationToken,
    ) -> Result<Response, ApiError> {
        let sent = tokio::select! {
            biased;
            _ = cancel.cancelled() => return Err(ApiError::cancelled()),
            r = tokio::time::timeout(self.timeout, rb.send()) => r,
        };
        let resp = match sent {
            Err(_) => {
                return Err(ApiError::timeout(
                    "timed out waiting for the response headers",
                ));
            }
            Ok(Err(e)) => return Err(ApiError::from_reqwest(&e, &self.redactor)),
            Ok(Ok(r)) => r,
        };
        let status = resp.status();
        if status.is_success() {
            return Ok(resp);
        }
        if status.is_redirection() {
            let mut e = ApiError::protocol(format!("redirect refused (HTTP {})", status.as_u16()));
            e.status = Some(status.as_u16());
            return Err(e);
        }
        let headers = resp.headers().clone();
        let body = tokio::time::timeout(self.timeout, self.read_capped(resp, ERROR_BODY_CAP))
            .await
            .ok()
            .and_then(Result::ok)
            .unwrap_or_default();
        Err(ApiError::from_response(
            status.as_u16(),
            &headers,
            &body,
            &self.redactor,
        ))
    }

    /// Read at most `cap` bytes; a longer body is a protocol error.
    async fn read_capped(&self, resp: Response, cap: usize) -> Result<Vec<u8>, ApiError> {
        let mut out = Vec::new();
        let mut body = resp.bytes_stream();
        while let Some(chunk) = body.next().await {
            let chunk = chunk.map_err(|e| ApiError::from_reqwest(&e, &self.redactor))?;
            if out.len() + chunk.len() > cap {
                if cap == ERROR_BODY_CAP {
                    out.extend_from_slice(&chunk[..cap.saturating_sub(out.len()).min(chunk.len())]);
                    return Ok(out);
                }
                return Err(ApiError::protocol(format!(
                    "response exceeds the {cap} byte cap"
                )));
            }
            out.extend_from_slice(&chunk);
        }
        Ok(out)
    }

    /// Start the background reader that turns the SSE body into [`StreamEvent`]s.
    pub(crate) fn drive<D: Decoder>(
        &self,
        resp: Response,
        decoder: D,
        cancel: &CancellationToken,
    ) -> EventStream {
        let (tx, rx) = mpsc::channel(CHANNEL_DEPTH);
        tokio::spawn(run_stream(
            resp,
            decoder,
            self.stream,
            self.redactor.clone(),
            cancel.clone(),
            tx,
        ));
        EventStream { rx }
    }
}

/// Family-specific SSE interpretation.
pub(crate) trait Decoder: Send + 'static {
    /// Handle one SSE event.
    fn on_event(&mut self, ev: &SseEvent, out: &mut Vec<StreamEvent>);
    /// The body ended cleanly. Must emit `Done` or `Error` if the decoder is not finished.
    fn on_eof(&mut self, out: &mut Vec<StreamEvent>);
    /// True once a `Done` or fatal `Error` was emitted.
    fn finished(&self) -> bool;
}

/// A streamed response. Dropping it closes the HTTP connection.
#[derive(Debug)]
pub struct EventStream {
    rx: mpsc::Receiver<StreamEvent>,
}

impl EventStream {
    /// Wrap a channel receiver as an event stream, for alternative clients and test doubles.
    pub fn from_receiver(rx: mpsc::Receiver<StreamEvent>) -> Self {
        Self { rx }
    }

    /// The next event; `None` after the last one (`Done` or `Error`).
    pub async fn next(&mut self) -> Option<StreamEvent> {
        self.rx.recv().await
    }
}

impl Stream for EventStream {
    type Item = StreamEvent;

    fn poll_next(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Option<StreamEvent>> {
        self.rx.poll_recv(cx)
    }
}

async fn flush(
    tx: &mpsc::Sender<StreamEvent>,
    out: &mut Vec<StreamEvent>,
    cancel: &CancellationToken,
) -> bool {
    for ev in out.drain(..) {
        tokio::select! {
            biased;
            _ = cancel.cancelled() => return false,
            r = tx.send(ev) => if r.is_err() { return false },
        }
    }
    true
}

async fn run_stream<D: Decoder>(
    resp: Response,
    mut dec: D,
    lim: StreamLimits,
    redactor: Redactor,
    cancel: CancellationToken,
    tx: mpsc::Sender<StreamEvent>,
) {
    let mut body = resp.bytes_stream();
    let mut parser = SseParser::new(lim.sse);
    let (mut total, mut events) = (0u64, 0usize);
    let (mut sse, mut out) = (Vec::new(), Vec::new());
    let fail = |e: ApiError| StreamEvent::Error(e);
    loop {
        let next = tokio::select! {
            biased;
            _ = tx.closed() => return,
            _ = cancel.cancelled() => {
                let _ = tx.send(fail(ApiError::cancelled())).await;
                return;
            }
            r = tokio::time::timeout(lim.idle, body.next()) => r,
        };
        let chunk = match next {
            Err(_) => {
                let _ = tx
                    .send(fail(ApiError::timeout("stream idle timeout")))
                    .await;
                return;
            }
            Ok(None) => {
                dec.on_eof(&mut out);
                flush(&tx, &mut out, &cancel).await;
                return;
            }
            Ok(Some(Err(e))) => {
                let mut err = ApiError::from_reqwest(&e, &redactor);
                if !matches!(err.class, ErrorClass::Timeout) {
                    err.message = format!("stream interrupted: {}", err.message);
                }
                let _ = tx.send(fail(err)).await;
                return;
            }
            Ok(Some(Ok(c))) => c,
        };
        total += chunk.len() as u64;
        if total > lim.max_response_bytes {
            let msg = format!("response exceeds the {} byte cap", lim.max_response_bytes);
            let _ = tx.send(fail(ApiError::protocol(msg))).await;
            return;
        }
        sse.clear();
        if let Err(e) = parser.push(&chunk, &mut sse) {
            let _ = tx.send(fail(ApiError::protocol(e.to_string()))).await;
            return;
        }
        for ev in &sse {
            events += 1;
            if events > lim.max_events {
                let msg = format!("more than {} events in one response", lim.max_events);
                let _ = tx.send(fail(ApiError::protocol(msg))).await;
                return;
            }
            dec.on_event(ev, &mut out);
            if dec.finished() {
                break;
            }
        }
        if !flush(&tx, &mut out, &cancel).await || dec.finished() {
            return;
        }
    }
}
