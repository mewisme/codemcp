//! Error type and the mapping from HTTP statuses, provider error bodies and rate-limit headers.

use std::fmt;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use reqwest::header::HeaderMap;
use serde_json::Value;

/// Longest message kept in an [`ApiError`], in characters.
pub const MAX_MESSAGE_CHARS: usize = 512;

/// What went wrong, coarse enough to drive failover and retry decisions.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ErrorClass {
    /// Rate or quota limit. `retry_after` comes from `Retry-After` or the provider's reset headers.
    RateLimited {
        /// How long to wait, when the provider said.
        retry_after: Option<Duration>,
    },
    /// Missing, malformed or revoked credential (HTTP 401).
    Auth,
    /// The credential is valid but not allowed (HTTP 403, billing).
    PermissionDenied,
    /// Unknown resource or model (HTTP 404).
    NotFound,
    /// The prompt does not fit the model's context window.
    ContextLength,
    /// The request itself is wrong (HTTP 400/413/422 and the like), or the configuration is.
    InvalidRequest,
    /// The provider is overloaded (HTTP 529, `overloaded_error`).
    Overloaded,
    /// Provider-side failure (HTTP 5xx).
    Server,
    /// Connection failure or a connection that dropped mid-stream.
    Network,
    /// A timeout (connect, headers or stream idle).
    Timeout,
    /// The caller cancelled.
    Cancelled,
    /// The provider answered something this client cannot interpret (including redirects).
    Protocol,
}

/// A failed API interaction. The message never contains credentials, headers or raw bodies.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ApiError {
    /// Coarse class.
    pub class: ErrorClass,
    /// HTTP status, when there was a response.
    pub status: Option<u16>,
    /// Sanitized, truncated description.
    pub message: String,
    /// Whether repeating the same request may succeed.
    pub retryable: bool,
    /// Provider request id (`request-id` / `x-request-id`), when sent.
    pub request_id: Option<String>,
}

impl fmt::Display for ApiError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{:?}", self.class)?;
        if let Some(s) = self.status {
            write!(f, " (HTTP {s})")?;
        }
        write!(f, ": {}", self.message)
    }
}

impl std::error::Error for ApiError {}

impl ApiError {
    /// An error with the default retryability of `class`.
    pub fn new(class: ErrorClass, message: impl Into<String>) -> Self {
        let retryable = default_retryable(&class);
        Self {
            class,
            status: None,
            message: truncate(&message.into()),
            retryable,
            request_id: None,
        }
    }

    pub(crate) fn invalid(message: impl Into<String>) -> Self {
        Self::new(ErrorClass::InvalidRequest, message)
    }

    pub(crate) fn protocol(message: impl Into<String>) -> Self {
        Self::new(ErrorClass::Protocol, message)
    }

    pub(crate) fn cancelled() -> Self {
        Self::new(ErrorClass::Cancelled, "cancelled by the caller")
    }

    pub(crate) fn timeout(message: impl Into<String>) -> Self {
        Self::new(ErrorClass::Timeout, message)
    }

    pub(crate) fn from_reqwest(e: &reqwest::Error, secrets: &Redactor) -> Self {
        let msg = secrets.clean(&describe_reqwest(e));
        if e.is_timeout() {
            Self::new(ErrorClass::Timeout, msg)
        } else if e.is_redirect() {
            Self::protocol(msg)
        } else {
            Self::new(ErrorClass::Network, msg)
        }
    }

    /// Map a non-2xx HTTP response.
    pub(crate) fn from_response(
        status: u16,
        headers: &HeaderMap,
        body: &[u8],
        secrets: &Redactor,
    ) -> Self {
        let parsed: Option<Value> = serde_json::from_slice(body).ok();
        let detail = parsed
            .as_ref()
            .map(ErrorDetail::from_body)
            .unwrap_or_default();
        let mut class = class_from_status(status);
        if status == 429 || matches!(class, ErrorClass::RateLimited { .. }) {
            class = ErrorClass::RateLimited {
                retry_after: retry_after(headers),
            };
        } else if matches!(
            class,
            ErrorClass::InvalidRequest | ErrorClass::Server | ErrorClass::Protocol
        ) && let Some(c) = class_from_detail(&detail, retry_after(headers))
        {
            class = c;
        }
        if is_context_length(&detail) {
            class = ErrorClass::ContextLength;
        }
        // Gemini answers 400, not 401, for a bad key.
        if status == 400
            && detail
                .message
                .as_deref()
                .is_some_and(|m| m.contains("pass a valid API key"))
        {
            class = ErrorClass::Auth;
        }
        let message = match (detail.text(secrets), parsed.is_some()) {
            (Some(m), _) => m,
            (None, true) => format!("HTTP {status} without an error message"),
            (None, false) => format!("HTTP {status} with a non-JSON body"),
        };
        let mut retryable = default_retryable(&class);
        if matches!(class, ErrorClass::RateLimited { .. }) && is_hard_limit(&detail) {
            retryable = false;
        }
        if let Some(v) = headers.get("x-should-retry").and_then(|v| v.to_str().ok()) {
            match v.trim() {
                "true" => retryable = true,
                "false" => retryable = false,
                _ => {}
            }
        }
        Self {
            class,
            status: Some(status),
            message: truncate(&message),
            retryable,
            request_id: request_id(headers, parsed.as_ref()),
        }
    }

    /// Map an error object received inside a stream (HTTP 200 already sent).
    pub(crate) fn from_stream_error(error: &Value, secrets: &Redactor) -> Self {
        let wrapper = serde_json::json!({ "error": error });
        let detail = ErrorDetail::from_body(&wrapper);
        let mut class = class_from_detail(&detail, None).unwrap_or(ErrorClass::Server);
        if is_context_length(&detail) {
            class = ErrorClass::ContextLength;
        }
        let message = detail
            .text(secrets)
            .unwrap_or_else(|| "error event without a message".to_owned());
        let mut retryable = default_retryable(&class);
        if matches!(class, ErrorClass::RateLimited { .. }) && is_hard_limit(&detail) {
            retryable = false;
        }
        Self {
            class,
            status: None,
            message: truncate(&message),
            retryable,
            request_id: None,
        }
    }
}

fn default_retryable(class: &ErrorClass) -> bool {
    matches!(
        class,
        ErrorClass::RateLimited { .. }
            | ErrorClass::Overloaded
            | ErrorClass::Server
            | ErrorClass::Network
            | ErrorClass::Timeout
    )
}

fn class_from_status(status: u16) -> ErrorClass {
    match status {
        401 => ErrorClass::Auth,
        402 | 403 => ErrorClass::PermissionDenied,
        404 => ErrorClass::NotFound,
        408 => ErrorClass::Timeout,
        429 => ErrorClass::RateLimited { retry_after: None },
        529 => ErrorClass::Overloaded,
        300..=399 => ErrorClass::Protocol,
        400..=499 => ErrorClass::InvalidRequest,
        500..=599 => ErrorClass::Server,
        _ => ErrorClass::Protocol,
    }
}

#[derive(Default)]
struct ErrorDetail {
    kind: Option<String>,
    code: Option<String>,
    message: Option<String>,
}

impl ErrorDetail {
    /// The provider's message without credentials. A message of one word (some answer only
    /// "Error") says little, so the kind of the error goes with it.
    fn text(&self, secrets: &Redactor) -> Option<String> {
        let said = secrets.clean(self.message.as_deref()?);
        let kind = self.code.as_deref().or(self.kind.as_deref());
        Some(match kind {
            Some(k) if said.split_whitespace().nth(1).is_none() && said != k => {
                format!("{said} ({})", secrets.clean(k))
            }
            _ => said,
        })
    }
    /// Reads the shapes `{"error":{"message","type","code"}}` (OpenAI; Gemini wraps it in a
    /// one-element list), `{"type":"error","error":{"type","message","details":{"error_code"}}}`
    /// (Anthropic) and `{"detail": "..."}` or `{"detail":[{"msg"}]}` (Mistral).
    fn from_body(body: &Value) -> Self {
        let body = body.get(0).unwrap_or(body);
        let err = body.get("error").unwrap_or(body);
        let text = |v: Option<&Value>| v.and_then(Value::as_str).map(str::to_owned);
        let code = text(err.get("code"))
            .or_else(|| text(err.get("details").and_then(|d| d.get("error_code"))));
        Self {
            kind: text(err.get("type")).filter(|t| t != "error"),
            code,
            message: text(err.get("message"))
                .or_else(|| text(body.get("message")))
                .or_else(|| text(body.get("detail")))
                .or_else(|| text(body.pointer("/detail/0/msg"))),
        }
    }
}

fn class_from_detail(d: &ErrorDetail, retry: Option<Duration>) -> Option<ErrorClass> {
    let kind = d.kind.as_deref()?;
    Some(match kind {
        "overloaded_error" => ErrorClass::Overloaded,
        "rate_limit_error" | "insufficient_quota" | "rate_limit_exceeded" => {
            ErrorClass::RateLimited { retry_after: retry }
        }
        "authentication_error" | "invalid_api_key" => ErrorClass::Auth,
        "permission_error" | "billing_error" => ErrorClass::PermissionDenied,
        "not_found_error" => ErrorClass::NotFound,
        "timeout_error" => ErrorClass::Timeout,
        "api_error" | "server_error" => ErrorClass::Server,
        "invalid_request_error" | "request_too_large" => ErrorClass::InvalidRequest,
        _ => return None,
    })
}

/// Limits that keep failing until a human acts (quota, spend caps): rate-limited, not retryable.
fn is_hard_limit(d: &ErrorDetail) -> bool {
    let hay = [d.kind.as_deref(), d.code.as_deref()];
    hay.iter().flatten().any(|s| {
        s.contains("insufficient_quota")
            || s.contains("spend_limit")
            || s.contains("credit_balance")
            || s.contains("usage_limit")
    })
}

/// Heuristic: context overflow has no dedicated status. OpenAI documents the code
/// `context_length_exceeded`; the message phrases are UNVERIFIED best effort.
fn is_context_length(d: &ErrorDetail) -> bool {
    if d.code.as_deref() == Some("context_length_exceeded") {
        return true;
    }
    let Some(m) = d.message.as_deref() else {
        return false;
    };
    let m = m.to_ascii_lowercase();
    [
        "maximum context length",
        "context window",
        "prompt is too long",
        "context length",
    ]
    .iter()
    .any(|p| m.contains(p))
}

fn request_id(headers: &HeaderMap, body: Option<&Value>) -> Option<String> {
    let from_header = ["request-id", "x-request-id"]
        .iter()
        .find_map(|h| headers.get(*h).and_then(|v| v.to_str().ok()));
    let id = from_header.map(str::to_owned).or_else(|| {
        body.and_then(|b| b.get("request_id"))
            .and_then(Value::as_str)
            .map(str::to_owned)
    })?;
    Some(
        id.chars()
            .filter(|c| c.is_ascii_graphic())
            .take(128)
            .collect(),
    )
}

/// `Retry-After` (delta-seconds), else the provider reset headers of an exhausted limit.
/// The HTTP-date form of `Retry-After` is not parsed.
pub(crate) fn retry_after(headers: &HeaderMap) -> Option<Duration> {
    if let Some(v) = headers.get("retry-after").and_then(|v| v.to_str().ok())
        && let Ok(secs) = v.trim().parse::<f64>()
        && secs.is_finite()
        && secs >= 0.0
    {
        return Some(Duration::from_secs_f64(secs.min(86_400.0 * 7.0)));
    }
    let mut best: Option<Duration> = None;
    for (reset, remaining) in RESET_HEADERS {
        let Some(r) = headers.get(*reset).and_then(|v| v.to_str().ok()) else {
            continue;
        };
        let exhausted = headers
            .get(*remaining)
            .and_then(|v| v.to_str().ok())
            .is_none_or(|v| v.trim() == "0");
        if !exhausted {
            continue;
        }
        if let Some(d) = parse_reset(r) {
            best = Some(best.map_or(d, |b| b.max(d)));
        }
    }
    best
}

/// (reset header, matching remaining header): OpenAI durations and Anthropic RFC 3339 instants.
const RESET_HEADERS: &[(&str, &str)] = &[
    (
        "x-ratelimit-reset-requests",
        "x-ratelimit-remaining-requests",
    ),
    ("x-ratelimit-reset-tokens", "x-ratelimit-remaining-tokens"),
    (
        "anthropic-ratelimit-requests-reset",
        "anthropic-ratelimit-requests-remaining",
    ),
    (
        "anthropic-ratelimit-tokens-reset",
        "anthropic-ratelimit-tokens-remaining",
    ),
    (
        "anthropic-ratelimit-input-tokens-reset",
        "anthropic-ratelimit-input-tokens-remaining",
    ),
    (
        "anthropic-ratelimit-output-tokens-reset",
        "anthropic-ratelimit-output-tokens-remaining",
    ),
];

fn parse_reset(v: &str) -> Option<Duration> {
    let v = v.trim();
    parse_go_duration(v).or_else(|| {
        let at = parse_rfc3339(v)?;
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .ok()?
            .as_secs_f64();
        Some(Duration::from_secs_f64((at - now).max(0.0)))
    })
}

/// `1s`, `6m0s`, `20ms`, `1h2m3.5s`.
fn parse_go_duration(v: &str) -> Option<Duration> {
    if v.is_empty() {
        return None;
    }
    let mut total = 0.0f64;
    let mut rest = v;
    while !rest.is_empty() {
        let end = rest.find(|c: char| !(c.is_ascii_digit() || c == '.'))?;
        if end == 0 {
            return None;
        }
        let n: f64 = rest[..end].parse().ok()?;
        rest = &rest[end..];
        let (mult, len) = if rest.starts_with("ms") {
            (0.001, 2)
        } else if rest.starts_with('h') {
            (3600.0, 1)
        } else if rest.starts_with('m') {
            (60.0, 1)
        } else if rest.starts_with('s') {
            (1.0, 1)
        } else {
            return None;
        };
        total += n * mult;
        rest = &rest[len..];
    }
    Some(Duration::from_secs_f64(total.min(86_400.0 * 7.0)))
}

/// RFC 3339 instant to Unix seconds.
fn parse_rfc3339(v: &str) -> Option<f64> {
    let b = v.as_bytes();
    if b.len() < 20 || b[4] != b'-' || b[7] != b'-' || !(b[10] == b'T' || b[10] == b't') {
        return None;
    }
    let num = |a: usize, z: usize| v.get(a..z)?.parse::<i64>().ok();
    let (y, mo, d) = (num(0, 4)?, num(5, 7)?, num(8, 10)?);
    let (h, mi, s) = (num(11, 13)?, num(14, 16)?, num(17, 19)?);
    let mut idx = 19;
    let mut frac = 0.0;
    if b.get(idx) == Some(&b'.') {
        let start = idx;
        idx += 1;
        while b.get(idx).is_some_and(u8::is_ascii_digit) {
            idx += 1;
        }
        frac = v.get(start..idx)?.parse::<f64>().ok()?;
    }
    let offset = match b.get(idx)? {
        b'Z' | b'z' => 0,
        sign @ (b'+' | b'-') => {
            let oh = num(idx + 1, idx + 3)?;
            let om = num(idx + 4, idx + 6)?;
            let o = oh * 3600 + om * 60;
            if *sign == b'+' { o } else { -o }
        }
        _ => return None,
    };
    // Days from civil (Howard Hinnant).
    let y2 = if mo <= 2 { y - 1 } else { y };
    let era = y2.div_euclid(400);
    let yoe = y2 - era * 400;
    let mp = (mo + 9) % 12;
    let doy = (153 * mp + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146_097 + doe - 719_468;
    Some((days * 86_400 + h * 3600 + mi * 60 + s - offset) as f64 + frac)
}

fn describe_reqwest(e: &reqwest::Error) -> String {
    let mut s = String::new();
    if e.is_timeout() {
        s.push_str("request timed out");
    } else if e.is_connect() {
        s.push_str("connection failed");
    } else if e.is_body() || e.is_decode() {
        s.push_str("response body failed");
    } else {
        s.push_str("request failed");
    }
    let mut src = std::error::Error::source(e);
    let mut depth = 0;
    while let Some(inner) = src {
        if depth < 3 {
            s.push_str(": ");
            s.push_str(&inner.to_string());
        }
        depth += 1;
        src = inner.source();
    }
    s
}

pub(crate) fn truncate(s: &str) -> String {
    let cleaned: String = s
        .chars()
        .map(|c| if c.is_control() { ' ' } else { c })
        .collect();
    let mut it = cleaned.chars();
    let mut out: String = it.by_ref().take(MAX_MESSAGE_CHARS).collect();
    if it.next().is_some() {
        out.push('…');
    }
    out
}

/// Masks the configured credentials (and anything key-shaped) in text that may reach a message.
#[derive(Debug, Clone, Default)]
pub(crate) struct Redactor {
    secrets: Vec<String>,
}

impl Redactor {
    pub(crate) fn new<'a>(values: impl IntoIterator<Item = &'a str>) -> Self {
        let mut secrets: Vec<String> = values
            .into_iter()
            .filter(|s| s.len() >= 4)
            .map(str::to_owned)
            .collect();
        secrets.sort_by_key(|s| std::cmp::Reverse(s.len()));
        Self { secrets }
    }

    pub(crate) fn clean(&self, text: &str) -> String {
        let mut out = text.to_owned();
        for s in &self.secrets {
            out = out.replace(s.as_str(), "[redacted]");
        }
        // Key-shaped tokens the provider may echo back (`sk-...`, `Bearer xxx`).
        let mut cleaned = String::with_capacity(out.len());
        let mut prev_bearer = false;
        for (i, word) in out.split(' ').enumerate() {
            if i > 0 {
                cleaned.push(' ');
            }
            let w = word.trim_matches(|c: char| !c.is_ascii_alphanumeric() && c != '-' && c != '_');
            let keyish = w.starts_with("sk-") || w.starts_with("sk_") || prev_bearer;
            if keyish && w.len() >= 6 {
                cleaned.push_str("[redacted]");
            } else {
                cleaned.push_str(word);
            }
            prev_bearer = word.eq_ignore_ascii_case("bearer");
        }
        cleaned
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use reqwest::header::HeaderValue;

    fn hm(pairs: &[(&'static str, &str)]) -> HeaderMap {
        let mut h = HeaderMap::new();
        for (k, v) in pairs {
            h.insert(*k, HeaderValue::from_str(v).unwrap());
        }
        h
    }

    #[test]
    fn go_durations() {
        assert_eq!(parse_go_duration("1s"), Some(Duration::from_secs(1)));
        assert_eq!(parse_go_duration("6m0s"), Some(Duration::from_secs(360)));
        assert_eq!(parse_go_duration("20ms"), Some(Duration::from_millis(20)));
        assert_eq!(
            parse_go_duration("1h2m3.5s"),
            Some(Duration::from_secs_f64(3723.5))
        );
        assert_eq!(parse_go_duration("soon"), None);
        assert_eq!(parse_go_duration("5"), None);
    }

    #[test]
    fn rfc3339() {
        assert_eq!(parse_rfc3339("1970-01-01T00:00:00Z"), Some(0.0));
        assert_eq!(parse_rfc3339("2000-03-01T00:00:00Z"), Some(951_868_800.0));
        assert_eq!(
            parse_rfc3339("2000-03-01T01:00:00+01:00"),
            Some(951_868_800.0)
        );
        assert_eq!(parse_rfc3339("2000-03-01T00:00:00.5Z"), Some(951_868_800.5));
        assert_eq!(parse_rfc3339("nope"), None);
    }

    #[test]
    fn retry_after_prefers_header_then_exhausted_reset() {
        let h = hm(&[("retry-after", "7")]);
        assert_eq!(retry_after(&h), Some(Duration::from_secs(7)));
        let h = hm(&[
            ("x-ratelimit-reset-requests", "1s"),
            ("x-ratelimit-remaining-requests", "5"),
            ("x-ratelimit-reset-tokens", "6m0s"),
            ("x-ratelimit-remaining-tokens", "0"),
        ]);
        assert_eq!(retry_after(&h), Some(Duration::from_secs(360)));
        assert_eq!(retry_after(&HeaderMap::new()), None);
    }

    #[test]
    fn maps_both_error_shapes() {
        let r = Redactor::default();
        let a = br#"{"type":"error","error":{"type":"overloaded_error","message":"Overloaded"},"request_id":"req_1"}"#;
        let e = ApiError::from_response(529, &HeaderMap::new(), a, &r);
        assert_eq!(e.class, ErrorClass::Overloaded);
        assert!(e.retryable);
        assert_eq!(e.request_id.as_deref(), Some("req_1"));
        let o = br#"{"error":{"message":"too long","type":"invalid_request_error","code":"context_length_exceeded"}}"#;
        let e = ApiError::from_response(400, &HeaderMap::new(), o, &r);
        assert_eq!(e.class, ErrorClass::ContextLength);
        assert!(!e.retryable);
        let q = br#"{"error":{"message":"quota","type":"insufficient_quota","code":"insufficient_quota"}}"#;
        let e = ApiError::from_response(429, &HeaderMap::new(), q, &r);
        assert!(matches!(e.class, ErrorClass::RateLimited { .. }));
        assert!(!e.retryable);
    }

    #[test]
    fn a_message_of_one_word_goes_with_the_kind_of_the_error() {
        let r = Redactor::default();
        let said = |body: &str| {
            ApiError::from_response(429, &HeaderMap::new(), body.as_bytes(), &r).message
        };
        let kind = r#""type":"rate_limit_error""#;
        let e = said(&format!(r#"{{"error":{{"message":"Error",{kind}}}}}"#));
        assert_eq!(e, "Error (rate_limit_error)");
        let e = said(&format!(r#"{{"error":{{"message":"Slow down",{kind}}}}}"#));
        assert_eq!(e, "Slow down");
        assert_eq!(said(r#"{"error":{"message":"Error"}}"#), "Error");
        let e = ApiError::from_stream_error(
            &serde_json::json!({"type": "overloaded_error", "message": "Error"}),
            &r,
        );
        assert_eq!(e.message, "Error (overloaded_error)");
    }

    #[test]
    fn redacts_and_truncates() {
        let r = Redactor::new(["supersecretvalue"]);
        let m = r.clean("bad key supersecretvalue and sk-abc123456 and Bearer tok_123456");
        assert!(!m.contains("supersecretvalue"));
        assert!(!m.contains("sk-abc123456"));
        assert!(!m.contains("tok_123456"));
        let long = "x".repeat(5000);
        assert!(truncate(&long).chars().count() <= MAX_MESSAGE_CHARS + 1);
    }
}
