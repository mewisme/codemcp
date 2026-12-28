//! Classification and redaction applied BEFORE anything is queued, indexed or written.
//!
//! Layers: (1) schema-aware: JSON keys that name credentials, binary image blocks; (2) pattern: PEM blocks, bearer
//! tokens, JWTs, well-known token prefixes, URL user-info, `name=value` secrets and credential headers, also inside text
//! that is itself JSON (escaped quotes and line breaks); (3) path-based: files that hold credentials are never captured. These are heuristics: a secret in a format none of them knows, inside free text,
//! is NOT detected. Nothing here claims otherwise.

use regex::Regex;
use serde_json::{Map, Value};
use std::sync::LazyLock;

/// Replacement text for a masked value.
pub const MASK: &str = "[redacted]";

/// Where a token may start: a word boundary, or right after an escape sequence whose last character is a letter (`\n`,
/// `\u001b`, an ANSI colour), which a word boundary does not see.
const START: &str = r"(\\+(?:[abfnrtv0]|u[0-9A-Fa-f]{4}|x[0-9A-Fa-f]{2})|\[[0-9;]*m|\b)";

static PATTERNS: LazyLock<Vec<(Regex, &'static str)>> = LazyLock::new(|| {
    let mk = |s: &str, r: &'static str| (Regex::new(s).expect("static pattern"), r);
    let token = |s: &str, r: &'static str| mk(&format!("{START}(?:{s})"), r);
    vec![
        mk(
            r"(?s)-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----.*?(?:-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----|$)",
            "[redacted private key]",
        ),
        token(
            r"(?i:Bearer)\s+[A-Za-z0-9._~+/=-]{8,}",
            "${1}Bearer [redacted]",
        ),
        token(
            r"eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*",
            "${1}[redacted jwt]",
        ),
        token(
            r"(?:sk|pk|rk)-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AKIA[0-9A-Z]{16}\b|xox[baprs]-[A-Za-z0-9-]{10,}|AIza[0-9A-Za-z_-]{30,}|npm_[A-Za-z0-9]{30,}",
            "${1}[redacted token]",
        ),
        mk(
            r"(?i)([a-z][a-z0-9+.-]*://)[^\s/@:]+:[^\s/@]+@",
            "${1}[redacted]@",
        ),
    ]
});

/// A name that holds a credential, the quote that closes it when it is quoted, and the separator before its value.
static KEYED: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"(?i)([A-Za-z0-9_.-]*(?:password|passwd|pwd|secret|token|api[_-]?key|apikey|authorization|credential|cookie|private[_-]?key|access[_-]?key)[A-Za-z0-9_.-]*)((?:\\*["'`])?)\s*([:=])\s*"#)
        .expect("static pattern")
});

/// How deep in nested JSON strings a quote after `run` backslashes is: 0 for `"`, 1 for `\"`, 2 for `\\\"`. Every level
/// doubles the backslashes, so an escaped backslash in front of the quote does not change the answer.
fn quote_level(run: usize) -> u32 {
    (run + 1).trailing_zeros()
}

/// The `"` strings open at a position, by level. Text is read forward only, and a line break ends every string.
#[derive(Default)]
struct OpenStrings {
    at: usize,
    run: usize,
    open: Vec<u32>,
}

impl OpenStrings {
    /// Reads on to `to`; returns the innermost string open there.
    fn advance(&mut self, b: &[u8], to: usize) -> Option<u32> {
        while self.at < to {
            match b[self.at] {
                b'\\' => {
                    self.run += 1;
                    self.at += 1;
                    continue;
                }
                b'"' => {
                    let level = quote_level(self.run);
                    while self.open.last().is_some_and(|top| *top > level) {
                        self.open.pop();
                    }
                    if self.open.last() == Some(&level) {
                        self.open.pop();
                    } else {
                        self.open.push(level);
                    }
                }
                b'\n' | b'\r' => self.open.clear(),
                _ => {}
            }
            self.run = 0;
            self.at += 1;
        }
        self.open.last().copied()
    }
}

/// What ends a value besides its own rules: the quotes that close the text around it.
#[derive(Clone, Copy)]
struct Around {
    /// Level of the `"` string the value is in.
    string: Option<u32>,
    /// Level of the `'` right before the name, as in `-H 'Cookie: a=b'`.
    single: Option<u32>,
}

impl Around {
    fn closed_by(self, quote: u8, level: u32) -> bool {
        match quote {
            b'"' => self.string.is_some_and(|l| level <= l),
            b'\'' => self.single.is_some_and(|l| level <= l),
            _ => false,
        }
    }
}

/// The first position from `from` where `stop` holds for `(byte, backslashes before it)`, moved back over the backslashes
/// that belong to the escape; the end of `b` when there is none.
fn scan(b: &[u8], from: usize, stop: impl Fn(u8, usize) -> Option<usize>) -> usize {
    let mut run = 0;
    for (i, c) in b.iter().enumerate().skip(from) {
        if *c == b'\\' {
            run += 1;
            continue;
        }
        if let Some(back) = stop(*c, run) {
            return i - back.min(run);
        }
        run = 0;
    }
    b.len()
}

/// Backslashes that belong to a quote of `level`.
fn escapes(level: u32) -> usize {
    (1 << level) - 1
}

/// Backslashes of an escaped line break or tab that ends a value in `around`; `None` when this is not one.
fn escaped_break(c: u8, run: usize, around: Around) -> Option<usize> {
    if run == 0 || !matches!(c, b'n' | b'r' | b't') {
        return None;
    }
    let level = run.trailing_zeros();
    around
        .string
        .is_some_and(|l| level <= l)
        .then_some(1 << level)
}

fn quote_end(c: u8, run: usize, around: Around) -> Option<usize> {
    let level = quote_level(run);
    around.closed_by(c, level).then(|| escapes(level))
}

/// End of a header value: the line, or the text the header is quoted in. Its own quotes and separators do not end it.
fn header_end(b: &[u8], from: usize, around: Around) -> usize {
    scan(b, from, |c, run| match c {
        b'\n' | b'\r' => Some(0),
        b'"' | b'\'' => quote_end(c, run, around),
        b't' => None,
        _ => escaped_break(c, run, around),
    })
}

/// End of an unquoted value.
fn word_end(b: &[u8], from: usize, around: Around) -> usize {
    scan(b, from, |c, run| match c {
        b'"' | b'\'' => Some(escapes(quote_level(run))),
        b',' | b';' | b'&' | b'}' | b']' => Some(0),
        _ if c.is_ascii_whitespace() => Some(0),
        _ => escaped_break(c, run, around),
    })
}

/// The quote a value starts with: where its text starts, the quote and its level.
fn opening(b: &[u8], from: usize, around: Around) -> Option<(usize, u8, u32)> {
    let run = b[from..].iter().take_while(|c| **c == b'\\').count();
    let quote = *b.get(from + run)?;
    let level = quote_level(run);
    (matches!(quote, b'"' | b'\'' | b'`') && !around.closed_by(quote, level)).then_some((
        from + run + 1,
        quote,
        level,
    ))
}

/// End of the text of a quoted value: its closing quote, the end of the text around it, or the line.
fn quoted_end(b: &[u8], from: usize, quote: u8, level: u32, around: Around) -> usize {
    scan(b, from, |c, run| match c {
        b'\n' | b'\r' => Some(0),
        _ if c == quote && quote_level(run) <= level => Some(escapes(quote_level(run))),
        _ => quote_end(c, run, around),
    })
}

/// Copies text while masking parts of it.
struct Masker<'a> {
    text: &'a str,
    copied: usize,
    out: String,
    masked: u32,
}

impl Masker<'_> {
    /// Masks `from..to`, unless nothing is there or it is masked already.
    fn mask(&mut self, from: usize, to: usize) {
        let value = &self.text[from..to];
        if value.is_empty() || value == MASK {
            return;
        }
        self.out.push_str(&self.text[self.copied..from]);
        self.out.push_str(MASK);
        self.copied = to;
        self.masked = self.masked.saturating_add(1);
    }

    /// Masks every string value of the JSON array or object at `from`, as `mask_all` does for parsed JSON. Returns its end,
    /// and whether it was closed.
    fn mask_strings(&mut self, from: usize, around: Around) -> (usize, bool) {
        let b = self.text.as_bytes();
        let (mut i, mut depth) = (from, 0usize);
        while i < b.len() {
            if let Some((start, quote, level)) = opening(b, i, around) {
                let end = quoted_end(b, start, quote, level, around);
                let mut after = end;
                while b.get(after) == Some(&b'\\') {
                    after += 1;
                }
                if b.get(after) != Some(&quote) {
                    self.mask(start, end);
                    return (end, false);
                }
                after += 1;
                let next = b[after..].iter().find(|c| !c.is_ascii_whitespace());
                if next != Some(&b':') {
                    self.mask(start, end);
                }
                i = after;
                continue;
            }
            match b[i] {
                b'[' | b'{' => depth += 1,
                b']' | b'}' => {
                    depth -= 1;
                    if depth == 0 {
                        return (i + 1, true);
                    }
                }
                // The text around the value ends here.
                b'"' | b'\'' => return (i, false),
                _ => {}
            }
            i += 1;
        }
        (i, false)
    }
}

/// Masks the values of names that hold a credential. The value of an `Authorization` or `Cookie` header is everything up
/// to the end of the header: its schemes, parameters and further cookies are part of the credential.
fn redact_keyed(s: &str) -> Option<(String, u32)> {
    let b = s.as_bytes();
    let mut m = Masker {
        text: s,
        copied: 0,
        out: String::new(),
        masked: 0,
    };
    let mut strings = OpenStrings::default();
    let mut at = 0;
    while let Some(found) = KEYED.captures_at(s, at) {
        let (Some(all), Some(name), Some(sep)) = (found.get(0), found.get(1), found.get(3)) else {
            break;
        };
        let quoted_name = found.get(2).is_some_and(|q| !q.is_empty());
        let from = all.end();
        let single =
            (!quoted_name && name.start() > 0 && b[name.start() - 1] == b'\'').then(|| {
                quote_level(
                    b[..name.start() - 1]
                        .iter()
                        .rev()
                        .take_while(|c| **c == b'\\')
                        .count(),
                )
            });
        let around = Around {
            string: strings.advance(b, from),
            single,
        };
        let first = b.get(from).copied();
        let lower = name.as_str().to_ascii_lowercase();
        // `==`, `=>` and `::` are code, and a value on the next line is not a header's.
        let header = ["authorization", "cookie", "cookie2"]
            .iter()
            .any(|h| lower.ends_with(h))
            && !matches!(
                (sep.as_str(), b.get(sep.end())),
                (":", Some(b':')) | ("=", Some(b'=' | b'>'))
            )
            && !s[sep.end()..from].contains(['\n', '\r']);
        at = if let Some((start, quote, level)) = opening(b, from, around) {
            let end = quoted_end(b, start, quote, level, around);
            m.mask(start, end);
            end
        } else if !s[from..].starts_with("[redacted")
            && (quoted_name && matches!(first, Some(b'[' | b'{'))
                || first == Some(b'[') && opening(b, from + 1, around).is_some())
        {
            let before = m.masked;
            let (end, closed) = m.mask_strings(from, around);
            if closed || m.masked > before {
                end
            } else {
                let end = word_end(b, from, around);
                m.mask(from, end);
                end
            }
        } else if header {
            let end = header_end(b, from, around);
            m.mask(from, end);
            end
        } else {
            // A placeholder left by a pattern is part of the value, not its end.
            let placeholder = s[from..]
                .starts_with("[redacted")
                .then(|| s[from..].find(']').map(|i| from + i + 1))
                .flatten();
            let end = word_end(b, placeholder.unwrap_or(from), around);
            if placeholder != Some(end) {
                m.mask(from, end);
            }
            end
        }
        // Always past the name, also when there is no value.
        .max(from);
    }
    if m.masked == 0 {
        return None;
    }
    let mut out = m.out;
    out.push_str(&s[m.copied..]);
    Some((out, m.masked))
}

/// Masks secrets in free text; returns the text and how many replacements were made.
pub fn redact_text(s: &str) -> (String, u32) {
    let mut out = s.to_owned();
    let mut n = 0u32;
    for (re, rep) in PATTERNS.iter() {
        let c = re.find_iter(&out).count();
        if c > 0 {
            n = n.saturating_add(u32::try_from(c).unwrap_or(u32::MAX));
            out = re.replace_all(&out, *rep).into_owned();
        }
    }
    if let Some((masked, c)) = redact_keyed(&out) {
        n = n.saturating_add(c);
        out = masked;
    }
    (out, n)
}

/// True when a JSON key names a credential.
pub fn sensitive_key(key: &str) -> bool {
    let k = key.to_ascii_lowercase();
    const NEEDLES: [&str; 14] = [
        "password",
        "passwd",
        "secret",
        "token",
        "apikey",
        "api_key",
        "api-key",
        "authorization",
        "cookie",
        "credential",
        "private_key",
        "privatekey",
        "access_key",
        "set-cookie",
    ];
    k == "pwd" || k == "auth" || NEEDLES.iter().any(|n| k.contains(n))
}

fn mask_all(v: &Value, n: &mut u32) -> Value {
    match v {
        Value::String(s) if !s.is_empty() => {
            *n += 1;
            Value::String(MASK.into())
        }
        Value::Array(a) => Value::Array(a.iter().map(|x| mask_all(x, n)).collect()),
        Value::Object(o) => Value::Object(
            o.iter()
                .map(|(k, x)| (k.clone(), mask_all(x, n)))
                .collect::<Map<_, _>>(),
        ),
        other => other.clone(),
    }
}

/// Redacts a JSON value: credential keys, image/binary blocks, then text patterns in every remaining string.
/// Returns the safe copy and the number of masked or omitted items.
pub fn redact_value(v: &Value) -> (Value, u32) {
    let mut n = 0;
    let out = walk(v, &mut n);
    (out, n)
}

fn walk(v: &Value, n: &mut u32) -> Value {
    match v {
        Value::String(s) => {
            let (t, c) = redact_text(s);
            *n += c;
            Value::String(t)
        }
        Value::Array(a) => Value::Array(a.iter().map(|x| walk(x, n)).collect()),
        Value::Object(o) => {
            let binary = o
                .get("type")
                .and_then(Value::as_str)
                .is_some_and(|t| matches!(t, "image" | "audio" | "blob"));
            // The contents of an MCP resource have no type of their own.
            let resource = ["uri", "mimeType"]
                .iter()
                .any(|k| o.get(*k).is_some_and(Value::is_string));
            let mut out = Map::new();
            for (k, x) in o {
                if sensitive_key(k) {
                    out.insert(k.clone(), mask_all(x, n));
                } else if binary && matches!(k.as_str(), "data" | "blob")
                    || resource && k == "blob" && x.is_string()
                {
                    let len = x.as_str().map_or(0, str::len);
                    *n += 1;
                    out.insert(
                        k.clone(),
                        Value::String(format!("[binary omitted: {len} bytes]")),
                    );
                } else {
                    out.insert(k.clone(), walk(x, n));
                }
            }
            Value::Object(out)
        }
        other => other.clone(),
    }
}

/// True when `path` names a file that holds credentials or key material.
pub fn sensitive_path(path: &str) -> bool {
    let norm = path.replace('\\', "/");
    let lower = norm.to_ascii_lowercase();
    let base = lower.rsplit('/').next().unwrap_or("");
    if base == ".env"
        || base.starts_with(".env.") && !base.ends_with(".example") && !base.ends_with(".sample")
    {
        return true;
    }
    if matches!(
        base,
        ".npmrc"
            | ".netrc"
            | ".pgpass"
            | "id_rsa"
            | "id_dsa"
            | "id_ecdsa"
            | "id_ed25519"
            | "credentials"
            | "credentials.json"
            | "secrets.json"
            | "auth.json"
    ) {
        return true;
    }
    if [".pem", ".key", ".p12", ".pfx", ".kdbx", ".keystore", ".jks"]
        .iter()
        .any(|e| base.ends_with(e))
    {
        return true;
    }
    lower.ends_with(".git/config")
        || lower.contains("/.ssh/")
        || lower.contains("/.aws/")
        || lower.starts_with(".ssh/")
}

/// True when any string in `args` is a path to a credential file: the RESULT of such a call is never captured.
pub fn touches_sensitive_path(args: &Value) -> bool {
    match args {
        Value::String(s) => s.len() < 1024 && !s.contains('\n') && sensitive_path(s),
        Value::Array(a) => a.iter().any(touches_sensitive_path),
        Value::Object(o) => o.values().any(touches_sensitive_path),
        _ => false,
    }
}

/// Truncates on a character boundary. Returns the text and whether it was shortened.
pub fn cap_text(s: String, max: usize) -> (String, bool) {
    if s.len() <= max {
        return (s, false);
    }
    let mut end = max;
    while end > 0 && !s.is_char_boundary(end) {
        end -= 1;
    }
    (s[..end].to_owned(), true)
}

/// Redacts a stream delivered in arbitrary chunks. A secret split across two chunks is still seen whole because only
/// complete lines are released; the unfinished tail is held back until its newline (or [`StreamRedactor::finish`]).
/// A private key block spanning lines is masked until its end marker.
#[derive(Default)]
pub struct StreamRedactor {
    tail: String,
    in_key: bool,
    /// Replacements made so far.
    pub redactions: u32,
}

impl StreamRedactor {
    const MAX_TAIL: usize = 64 * 1024;

    /// Feeds a chunk; returns the text that is safe to store now.
    pub fn push(&mut self, chunk: &str) -> String {
        self.tail.push_str(chunk);
        let mut out = String::new();
        while let Some(i) = self.tail.find('\n') {
            let line: String = self.tail.drain(..=i).collect();
            out.push_str(&self.line(&line));
        }
        if self.tail.len() > Self::MAX_TAIL {
            // A line that never ends: release it masked rather than buffer without bound.
            let t = std::mem::take(&mut self.tail);
            out.push_str(&self.line(&t));
        }
        out
    }

    /// Flushes the unfinished last line.
    pub fn finish(&mut self) -> String {
        let t = std::mem::take(&mut self.tail);
        if t.is_empty() {
            String::new()
        } else {
            self.line(&t)
        }
    }

    fn line(&mut self, line: &str) -> String {
        if self.in_key {
            if line.contains("-----END ") {
                self.in_key = false;
            }
            return String::new();
        }
        if line.contains("-----BEGIN ")
            && line.contains("PRIVATE KEY")
            && !line.contains("-----END ")
        {
            self.in_key = true;
            self.redactions += 1;
            return "[redacted private key]\n".to_owned();
        }
        let (t, n) = redact_text(line);
        self.redactions += n;
        t
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn masks_credentials_by_key_and_pattern() {
        let v = json!({
            "path": "src/a.ts",
            "Authorization": "Bearer abcdefghijklmnop",
            "nested": {"api_key": "zzz", "note": "token=abcd1234 and ghp_abcdefghijklmnopqrstuv"},
            "image": {"type": "image", "data": "AAAA", "mimeType": "image/png"},
            "count": 3
        });
        let (r, n) = redact_value(&v);
        let s = r.to_string();
        assert!(n >= 4);
        for leak in [
            "abcdefghijklmnop",
            "zzz",
            "abcd1234",
            "ghp_abcdefghij",
            "AAAA\"",
        ] {
            assert!(!s.contains(leak), "{leak} leaked: {s}");
        }
        assert!(s.contains("src/a.ts") && s.contains("\"count\":3"));
    }

    #[test]
    fn the_blob_of_a_resource_is_omitted_and_its_text_kept() {
        let (r, n) = redact_value(&json!({
            "content": [
                {"type": "resource", "resource": {"uri": "file:///a.png", "mimeType": "image/png", "blob": "iVBORw0KGgo="}},
                {"type": "resource", "resource": {"uri": "file:///a.txt", "text": "kept"}},
            ],
            "contents": [{"uri": "file:///b", "blob": "UEsDBBQA"}],
            "git": {"blob": "3b18e512"},
        }));
        assert_eq!(n, 2);
        assert_eq!(
            r,
            json!({
                "content": [
                    {"type": "resource", "resource": {"uri": "file:///a.png", "mimeType": "image/png", "blob": "[binary omitted: 12 bytes]"}},
                    {"type": "resource", "resource": {"uri": "file:///a.txt", "text": "kept"}},
                ],
                "contents": [{"uri": "file:///b", "blob": "[binary omitted: 8 bytes]"}],
                "git": {"blob": "3b18e512"},
            })
        );
    }

    #[test]
    fn private_key_and_url_userinfo() {
        let (t, _) = redact_text(
            "x -----BEGIN RSA PRIVATE KEY-----\nMIIabc\n-----END RSA PRIVATE KEY----- y https://u:pw123@host/x",
        );
        assert!(!t.contains("MIIabc") && !t.contains("pw123"));
    }

    #[test]
    fn json_escaped_secret_in_string_is_masked() {
        let (r, _) = redact_value(&json!({"stdout": "{\"password\":\"hunter2hunter2\"}"}));
        assert!(!r.to_string().contains("hunter2"));
    }

    fn masked(text: &str) -> String {
        let (once, _) = redact_text(text);
        assert_eq!(redact_text(&once), (once.clone(), 0), "masking again");
        once
    }

    #[test]
    fn credential_headers_are_masked_to_the_end_of_the_header() {
        for (text, want) in [
            (
                "GET /\r\nAuthorization: Basic dXNlcjpwYXNz\r\nHost: x",
                "GET /\r\nAuthorization: [redacted]\r\nHost: x",
            ),
            (
                "Proxy-Authorization: Digest username=\"mufasa\", realm=\"r\", nonce=\"n0nce\", response=\"6629fae4\"\nok",
                "Proxy-Authorization: [redacted]\nok",
            ),
            (
                "cookie: a=1; prefs={\"x\":\"y\"}; it's; sid=s3cret\nHost: x",
                "cookie: [redacted]\nHost: x",
            ),
            (
                "< Set-Cookie: sid=s3cret; Path=/; HttpOnly\n< Set-Cookie: b=2; Secure",
                "< Set-Cookie: [redacted]\n< Set-Cookie: [redacted]",
            ),
            (
                "curl -H 'Authorization: Digest username=\"u\", response=\"r3sp\"' -H \"Cookie: a=1; b=2\" https://h/x",
                "curl -H 'Authorization: [redacted]' -H \"Cookie: [redacted]\" https://h/x",
            ),
            (
                "headers = {'Authorization': 'Basic dXNlcjpwYXNz', 'Accept': 'x'}",
                "headers = {'Authorization': '[redacted]', 'Accept': 'x'}",
            ),
            (
                r#"{"headers":{"set-cookie":["sid=s3cret; Path=/","b=2"],"etag":"e"}}"#,
                r#"{"headers":{"set-cookie":["[redacted]","[redacted]"],"etag":"e"}}"#,
            ),
        ] {
            assert_eq!(masked(text), want);
        }
    }

    #[test]
    fn headers_inside_json_text_end_with_their_escaped_line() {
        let raw = "HTTP/1.1 200\r\nSet-Cookie: a=1; b=s3cret\r\nAuthorization: Digest username=\"DOM\\nick\", response=\"r3sp\"\r\nHost: x";
        let want = "HTTP/1.1 200\r\nSet-Cookie: [redacted]\r\nAuthorization: [redacted]\r\nHost: x";
        let once = |s: &str| json!({"path": "C:\\d\\", "text": s, "after": "kept"}).to_string();
        assert_eq!(masked(&once(raw)), once(want));
        assert_eq!(masked(&once(&once(raw))), once(&once(want)));
        assert_eq!(
            masked(&once("curl -H 'Cookie: a=1; b=2' http://h")),
            once("curl -H 'Cookie: [redacted]' http://h")
        );
    }

    #[test]
    fn secrets_in_nested_json_text_are_masked() {
        let nest = |v: &Value| json!({"content": v.to_string(), "n": 1});
        let secret = json!({"text": "password = \"s3 c\\\"ret\"", "api_key": "k3y", "tokens": ["t1", {"id": "t2"}], "ok": "kept"});
        let want = json!({"text": "password = \"[redacted]\"", "api_key": "[redacted]", "tokens": ["[redacted]", {"id": "[redacted]"}], "ok": "kept"});
        let (mut a, mut b) = (secret, want);
        for depth in 0..3 {
            assert_eq!(masked(&a.to_string()), b.to_string(), "depth {depth}");
            (a, b) = (nest(&a), nest(&b));
        }
    }

    #[test]
    fn a_token_right_after_an_escape_sequence_is_masked() {
        let token = "ghp_abcdefghijklmnopqrstuv";
        for before in [
            "\\n",
            "\\t",
            "\\\\n",
            "\\u001b[32m",
            "\u{1b}[32m",
            "\\u0000",
            "x ",
        ] {
            assert_eq!(
                masked(&format!("a{before}{token}\\nb")),
                format!("a{before}[redacted token]\\nb")
            );
        }
        assert_eq!(
            masked(r#""x\nBearer abcdefghijkl\ny""#),
            r#""x\nBearer [redacted]\ny""#
        );
        assert_eq!(
            masked(r#"{"stdout":"token=abc\nnext","q":"C:\\pwd=1\"x"}"#),
            r#"{"stdout":"token=[redacted]\nnext","q":"C:\\pwd=[redacted]\"x"}"#
        );
    }

    #[test]
    fn plain_values_code_and_unfinished_quotes() {
        for (text, want) in [
            ("a token=x1, b", "a token=[redacted], b"),
            ("pwd='a b' c", "pwd='[redacted]' c"),
            ("password=\"cut off", "password=\"[redacted]"),
            ("{\"token\":\"\"}", "{\"token\":\"\"}"),
            ("password=[x]y", "password=[redacted]]y"),
            ("use cookie::Jar;", "use cookie:[redacted];"),
            ("token=", "token="),
            ("no secret here", "no secret here"),
        ] {
            assert_eq!(redact_text(text).0, want);
        }
    }

    #[test]
    fn split_token_across_chunks_is_masked() {
        let mut s = StreamRedactor::default();
        let mut out = s.push("export TOKEN=ghp_abcdefghij");
        out += &s.push("klmnopqrstuvwxyz\nok\n");
        out += &s.finish();
        assert!(!out.contains("ghp_"), "{out}");
        assert!(out.contains("ok"));
    }

    #[test]
    fn multi_line_key_across_chunks() {
        let mut s = StreamRedactor::default();
        let mut out = s.push("a\n-----BEGIN PRIVATE KEY-----\nMIIsecretbody");
        out += &s.push("more\n-----END PRIVATE KEY-----\nb\n");
        assert!(!out.contains("MIIsecret") && out.contains('a') && out.contains('b'));
    }

    #[test]
    fn sensitive_paths() {
        for p in [
            ".env",
            "a/.env.local",
            "C:\\x\\id_rsa",
            "k.pem",
            "repo/.git/config",
            "/home/u/.ssh/known",
        ] {
            assert!(sensitive_path(p), "{p}");
        }
        assert!(!sensitive_path("src/env.ts") && !sensitive_path(".env.example"));
        assert!(touches_sensitive_path(
            &json!({"paths": ["a.ts", ".npmrc"]})
        ));
    }

    #[test]
    fn cap_respects_char_boundary() {
        let (t, cut) = cap_text("é".repeat(10), 5);
        assert!(cut && t.len() == 4);
    }
}
