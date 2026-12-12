//! Classification and redaction applied BEFORE anything is queued, indexed or written.
//!
//! Layers: (1) schema-aware: JSON keys that name credentials, binary image blocks; (2) pattern: PEM blocks, bearer
//! tokens, JWTs, well-known token prefixes, `name=value` secrets, URL user-info; (3) path-based: files that hold
//! credentials are never captured. These are heuristics: a secret in a format none of them knows, inside free text,
//! is NOT detected. Nothing here claims otherwise.

use regex::Regex;
use serde_json::{Map, Value};
use std::sync::LazyLock;

/// Replacement text for a masked value.
pub const MASK: &str = "[redacted]";

static PATTERNS: LazyLock<Vec<(Regex, &'static str)>> = LazyLock::new(|| {
    let mk = |s: &str, r: &'static str| (Regex::new(s).expect("static pattern"), r);
    vec![
        mk(
            r"(?s)-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----.*?(?:-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----|$)",
            "[redacted private key]",
        ),
        mk(
            r"(?i)\bBearer\s+[A-Za-z0-9._~+/=-]{8,}",
            "Bearer [redacted]",
        ),
        mk(
            r"\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*",
            "[redacted jwt]",
        ),
        mk(
            r"\b(?:sk|pk|rk)-[A-Za-z0-9_-]{16,}|\bgh[pousr]_[A-Za-z0-9]{20,}|\bgithub_pat_[A-Za-z0-9_]{20,}|\bAKIA[0-9A-Z]{16}\b|\bxox[baprs]-[A-Za-z0-9-]{10,}|\bAIza[0-9A-Za-z_-]{30,}|\bnpm_[A-Za-z0-9]{30,}",
            "[redacted token]",
        ),
        mk(
            r"(?i)([a-z][a-z0-9+.-]*://)[^\s/@:]+:[^\s/@]+@",
            "${1}[redacted]@",
        ),
        mk(
            r#"(?i)\b([A-Za-z0-9_.-]*(?:password|passwd|pwd|secret|token|api[_-]?key|apikey|authorization|credential|cookie|private[_-]?key|access[_-]?key)[A-Za-z0-9_.-]*)(["']?\s*[:=]\s*)("[^"\r\n]*"|'[^'\r\n]*'|[^\s,;&"'}\]]+)"#,
            "${1}${2}[redacted]",
        ),
    ]
});

fn patterns() -> &'static [(Regex, &'static str)] {
    &PATTERNS
}

/// Masks secrets in free text; returns the text and how many replacements were made.
pub fn redact_text(s: &str) -> (String, u32) {
    let mut out = s.to_owned();
    let mut n = 0u32;
    for (re, rep) in patterns() {
        let c = re.find_iter(&out).count();
        if c > 0 {
            n = n.saturating_add(u32::try_from(c).unwrap_or(u32::MAX));
            out = re.replace_all(&out, *rep).into_owned();
        }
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
            let mut out = Map::new();
            for (k, x) in o {
                if sensitive_key(k) {
                    out.insert(k.clone(), mask_all(x, n));
                } else if binary && matches!(k.as_str(), "data" | "blob") {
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
