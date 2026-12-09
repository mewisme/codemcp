//! Server-owned facts about what a managed agent did, text sanitizing and continuation text.
//!
//! The journal only ever holds allowlisted metadata (changed paths, operation id + status, a
//! test's exit state, short notes). The gateway writes it; a child never does. It is an advisory
//! continuation hint, never proof of what changed on disk.

use serde::{Deserialize, Serialize};

/// Facts kept per agent; the oldest is evicted.
pub const JOURNAL_FACTS: usize = 32;
/// Largest fact text.
pub const JOURNAL_FACT_BYTES: usize = 512;

/// Kind of an observed fact.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FactKind {
    /// A changed path (metadata only, e.g. `src/a.rs`).
    PathChanged,
    /// An operation id and its status.
    OpStatus,
    /// A test run's exit state.
    TestResult,
    /// A short free note.
    Note,
}

impl FactKind {
    /// Stable name.
    pub fn as_str(self) -> &'static str {
        match self {
            FactKind::PathChanged => "path_changed",
            FactKind::OpStatus => "op_status",
            FactKind::TestResult => "test_result",
            FactKind::Note => "note",
        }
    }

    /// Parse a stored name.
    pub fn parse(text: &str) -> Option<FactKind> {
        [
            FactKind::PathChanged,
            FactKind::OpStatus,
            FactKind::TestResult,
            FactKind::Note,
        ]
        .into_iter()
        .find(|k| k.as_str() == text)
    }
}

/// A fact the server observed.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Fact {
    /// What kind of fact.
    pub kind: FactKind,
    /// Short metadata text; clipped to 512 bytes.
    pub text: String,
}

/// A stored fact.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct JournalEntry {
    /// Kind.
    pub kind: FactKind,
    /// Sanitized text.
    pub text: String,
    /// Attempt that was current.
    pub attempt: i64,
    /// When it was observed.
    pub at: i64,
}

/// Longest prefix of `s` that fits `max` bytes on a char boundary.
pub fn clip_bytes(s: &str, max: usize) -> &str {
    if s.len() <= max {
        return s;
    }
    let mut end = max;
    while !s.is_char_boundary(end) {
        end -= 1;
    }
    &s[..end]
}

fn is_token_char(c: char) -> bool {
    c.is_ascii_alphanumeric() || matches!(c, '+' | '/' | '=' | '_' | '-')
}

/// Replace anything token-like: `Bearer ...`, `sk-...`, hex runs >= 32, mixed-case base64-ish
/// runs >= 32.
pub fn redact_secrets(input: &str) -> String {
    let bearer = redact_bearer(input);
    let mut out = String::with_capacity(bearer.len());
    let mut run = String::new();
    let flush = |run: &mut String, out: &mut String| {
        if !run.is_empty() {
            if looks_secret(run) {
                out.push_str("[redacted]");
            } else {
                out.push_str(run);
            }
            run.clear();
        }
    };
    for c in bearer.chars() {
        if is_token_char(c) {
            run.push(c);
        } else {
            flush(&mut run, &mut out);
            out.push(c);
        }
    }
    flush(&mut run, &mut out);
    out
}

fn looks_secret(run: &str) -> bool {
    if run.starts_with("sk-") && run.len() >= 11 {
        return true;
    }
    if run.len() < 32 {
        return false;
    }
    if run.bytes().all(|b| b.is_ascii_hexdigit()) {
        return true;
    }
    run.bytes().any(|b| b.is_ascii_uppercase())
        && run.bytes().any(|b| b.is_ascii_lowercase())
        && run.bytes().any(|b| b.is_ascii_digit())
}

fn redact_bearer(input: &str) -> String {
    let lower = input.to_ascii_lowercase();
    let mut out = String::with_capacity(input.len());
    let mut pos = 0;
    while let Some(found) = lower[pos..].find("bearer") {
        let start = pos + found;
        let after = start + "bearer".len();
        let boundary_before = input[..start]
            .chars()
            .next_back()
            .is_none_or(|c| !c.is_ascii_alphanumeric());
        let rest = &input[after..];
        let ws = rest.len() - rest.trim_start().len();
        let token_len = rest[ws..]
            .find(|c: char| !(is_token_char(c) || c == '.' || c == '~'))
            .unwrap_or(rest.len() - ws);
        if boundary_before && ws > 0 && token_len > 0 {
            out.push_str(&input[pos..after]);
            out.push_str(" [redacted]");
            pos = after + ws + token_len;
        } else {
            out.push_str(&input[pos..after]);
            pos = after;
        }
    }
    out.push_str(&input[pos..]);
    out
}

/// One line of user-facing text: control characters stripped (line breaks become spaces), secrets
/// redacted, trimmed, clipped to `max` bytes.
pub fn sanitize_line(text: &str, max: usize) -> String {
    let flat: String = text
        .chars()
        .filter_map(|c| match c {
            '\n' | '\r' | '\t' => Some(' '),
            c if c.is_control() => None,
            c => Some(c),
        })
        .collect();
    let redacted = redact_secrets(flat.trim());
    clip_bytes(redacted.trim(), max).to_string()
}

/// Text sent to a replacement or follow-up attempt: the original task plus advisory hints.
///
/// The checkpoint is the child's own note and the facts are what the gateway observed; neither
/// proves what is on disk, so the replacement is told to verify before relying on them.
pub fn continuation_text(
    task: &str,
    follow_up: Option<&str>,
    checkpoint: Option<&str>,
    facts: &[JournalEntry],
    retry: bool,
) -> String {
    let mut out = String::from(task);
    if let Some(message) = follow_up {
        out.push_str("\n\nFollow-up from the owner:\n");
        out.push_str(message);
    }
    if checkpoint.is_none() && facts.is_empty() {
        return out;
    }
    out.push_str(if retry {
        "\n\nA previous attempt of this task did not finish. The notes below are advisory hints, \
         not proof of any change: check the workspace state before relying on them."
    } else {
        "\n\nEarlier work on this task left the notes below. They are advisory hints, not proof \
         of any change: check the workspace state before relying on them."
    });
    if let Some(cp) = checkpoint {
        out.push_str("\n\nCheckpoint written by the previous attempt:\n");
        out.push_str(cp);
    }
    if !facts.is_empty() {
        out.push_str("\n\nObserved by the gateway:");
        for f in facts {
            out.push_str(&format!("\n- [{}] {}", f.kind.as_str(), f.text));
        }
    }
    out
}
