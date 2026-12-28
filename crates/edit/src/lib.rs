//! Line-anchored edits. A read hands out anchors (`LINE#HASH`, the hash covering that line's text and, for a
//! text that stands on several lines, which of them it is); an edit names the anchors it expects, and is refused as a whole when any line is no longer what the caller saw. Nothing is guessed:
//! a mismatch returns the current anchors around the offending lines so the caller can retry from fresh facts.
//!
//! All offsets handed back are UTF-16 code units into the original text, the unit the editor uses.

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::fmt::Write as _;

/// Hex digits in a line hash.
const HASH_LEN: usize = 4;
/// Lines of context returned around a mismatched anchor.
const CONTEXT: usize = 2;
/// Most edits accepted in one request.
pub const MAX_EDITS: usize = 500;

/// Why an edit was refused.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, thiserror::Error)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum EditError {
    /// An anchor is not of the form `LINE#HASH`.
    #[error("malformed anchor `{anchor}`")]
    BadAnchor {
        /// The text as given (clipped).
        anchor: String,
    },
    /// An anchor names a line the text does not have.
    #[error("anchor `{anchor}` is past the last line ({lines})")]
    OutOfRange {
        /// The anchor.
        anchor: String,
        /// Lines in the text.
        lines: usize,
    },
    /// One or more lines changed since the anchors were issued.
    #[error("{} anchor(s) no longer match the text", .mismatches.len())]
    Mismatch {
        /// Each stale anchor with the current anchor of that line.
        mismatches: Vec<Mismatch>,
        /// Current anchored text around the stale lines, for a retry.
        context: String,
    },
    /// Two edits touch the same lines.
    #[error("edits {first} and {second} overlap")]
    Overlap {
        /// 1-based index of the earlier edit.
        first: usize,
        /// 1-based index of the later edit.
        second: usize,
    },
    /// A range ends before it starts, or the request is empty or too large.
    #[error("{0}")]
    Invalid(String),
}

/// One stale anchor.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Mismatch {
    /// The anchor the caller gave.
    pub given: String,
    /// What that line's anchor is now.
    pub current: String,
}

/// One requested change.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(tag = "op", rename_all = "camelCase", deny_unknown_fields)]
pub enum Edit {
    /// Replace the lines `start..=end` with `lines` (an empty list deletes them).
    Replace {
        /// First line anchor.
        start: String,
        /// Last line anchor; defaults to `start`.
        end: Option<String>,
        /// Replacement lines, without line terminators.
        lines: Vec<String>,
    },
    /// Insert `lines` before the anchored line.
    InsertBefore {
        /// Line anchor.
        at: String,
        /// Lines to insert.
        lines: Vec<String>,
    },
    /// Insert `lines` after the anchored line.
    InsertAfter {
        /// Line anchor.
        at: String,
        /// Lines to insert.
        lines: Vec<String>,
    },
}

/// A replacement in the original text (UTF-16 offsets).
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Replacement {
    /// Start offset.
    pub start: usize,
    /// End offset (exclusive).
    pub end: usize,
    /// New text.
    pub new_text: String,
}

/// The outcome of a validated edit.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Applied {
    /// Replacements against the original text, in order, non-overlapping.
    pub replacements: Vec<Replacement>,
    /// The text after every replacement.
    pub new_text: String,
    /// Lines added.
    pub lines_added: usize,
    /// Lines removed.
    pub lines_removed: usize,
}

/// Hash of one line's text (without its terminator), as the anchor of the first line with that text carries it.
pub fn line_hash(line: &str) -> String {
    copy_hash(line, 1)
}

/// Hash of the `copy`-th line (from 1) with the text `line`.
fn copy_hash(line: &str, copy: usize) -> String {
    let mut hasher = Sha256::new();
    hasher.update(line);
    if copy > 1 {
        hasher.update(format!("\0{copy}"));
    }
    hasher
        .finalize()
        .iter()
        .take(HASH_LEN / 2)
        .fold(String::new(), |mut s, b| {
            let _ = write!(s, "{b:02x}");
            s
        })
}

/// `sha256:<hex>` of the exact text, the revision a read reports.
pub fn revision(text: &str) -> String {
    let digest = Sha256::digest(text.as_bytes());
    let mut s = String::from("sha256:");
    for b in digest {
        let _ = write!(s, "{b:02x}");
    }
    s
}

struct Line<'a> {
    text: &'a str,
    /// Byte range of the line including its terminator.
    start: usize,
    end: usize,
    /// The line ends with a terminator.
    terminated: bool,
}

fn split(text: &str) -> Vec<Line<'_>> {
    let mut lines = Vec::new();
    let mut start = 0;
    for (i, _) in text.match_indices('\n') {
        let content_end = if i > start && text.as_bytes()[i - 1] == b'\r' {
            i - 1
        } else {
            i
        };
        lines.push(Line {
            text: &text[start..content_end],
            start,
            end: i + 1,
            terminated: true,
        });
        start = i + 1;
    }
    if start < text.len() {
        lines.push(Line {
            text: &text[start..],
            start,
            end: text.len(),
            terminated: false,
        });
    }
    lines
}

/// The terminator most lines use (`\r\n` or `\n`); `\n` for a file with no terminator.
fn eol_of(text: &str) -> &'static str {
    let crlf = text.match_indices("\r\n").count();
    let lf = text.match_indices('\n').count() - crlf;
    if crlf > lf { "\r\n" } else { "\n" }
}

/// For every line, which of the lines with its text it is (from 1), counted from the top.
fn copies(lines: &[Line<'_>]) -> Vec<usize> {
    let mut seen: HashMap<&str, usize> = HashMap::with_capacity(lines.len());
    lines
        .iter()
        .map(|l| {
            let n = seen.entry(l.text).or_default();
            *n += 1;
            *n
        })
        .collect()
}

fn anchor_of(n: usize, text: &str, copy: usize) -> String {
    format!("{n}#{}", copy_hash(text, copy))
}

/// Renders lines `first..=last` (1-based) as `LINE#HASH|text`, one per line, with the original terminators dropped.
pub fn anchored_view(text: &str, first: usize, last: usize) -> String {
    let lines = split(text);
    let copies = copies(&lines);
    let mut out = String::new();
    for n in first.max(1)..=last.min(lines.len()) {
        let l = &lines[n - 1];
        let _ = writeln!(out, "{}|{}", anchor_of(n, l.text, copies[n - 1]), l.text);
    }
    out
}

fn parse_anchor(a: &str) -> Result<(usize, &str), EditError> {
    let bad = || EditError::BadAnchor {
        anchor: a.chars().take(40).collect(),
    };
    let (n, h) = a.split_once('#').ok_or_else(bad)?;
    if h.len() != HASH_LEN
        || !h
            .bytes()
            .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
    {
        return Err(bad());
    }
    let n: usize = n.parse().map_err(|_| bad())?;
    if n == 0 {
        return Err(bad());
    }
    Ok((n, h))
}

/// Gap coordinates: gap `g` lies after line `g` (gap 0 is before the first line). A replace of lines `s..=e` owns the
/// gaps strictly inside it, `s..e`, plus its outer edges for ordering.
struct Resolved {
    index: usize,
    /// First and last line replaced (`None` for a pure insert).
    range: Option<(usize, usize)>,
    /// Insert position (gap) for inserts; start gap `s-1` for replaces.
    gap: usize,
    lines: Vec<String>,
}

/// Validates `edits` against `text` and computes the replacements.
pub fn apply(text: &str, edits: &[Edit]) -> Result<Applied, EditError> {
    if edits.is_empty() {
        return Err(EditError::Invalid("no edits given".into()));
    }
    if edits.len() > MAX_EDITS {
        return Err(EditError::Invalid(format!(
            "at most {MAX_EDITS} edits per request"
        )));
    }
    let lines = split(text);
    let copies = copies(&lines);
    let mut mismatches = Vec::new();
    let mut stale_lines = Vec::new();
    let mut check = |anchor: &str| -> Result<usize, EditError> {
        let (n, hash) = parse_anchor(anchor)?;
        let Some(l) = lines.get(n - 1) else {
            return Err(EditError::OutOfRange {
                anchor: anchor.to_owned(),
                lines: lines.len(),
            });
        };
        if copy_hash(l.text, copies[n - 1]) != hash {
            mismatches.push(Mismatch {
                given: anchor.to_owned(),
                current: anchor_of(n, l.text, copies[n - 1]),
            });
            stale_lines.push(n);
        }
        Ok(n)
    };

    let mut resolved = Vec::with_capacity(edits.len());
    for (index, e) in edits.iter().enumerate() {
        resolved.push(match e {
            Edit::Replace {
                start,
                end,
                lines: new,
            } => {
                let s = check(start)?;
                let e = match end {
                    Some(end) => check(end)?,
                    None => s,
                };
                if e < s {
                    return Err(EditError::Invalid(format!(
                        "edit {} ends before it starts",
                        index + 1
                    )));
                }
                Resolved {
                    index,
                    range: Some((s, e)),
                    gap: s - 1,
                    lines: new.clone(),
                }
            }
            Edit::InsertBefore { at, lines: new } => {
                let n = check(at)?;
                Resolved {
                    index,
                    range: None,
                    gap: n - 1,
                    lines: new.clone(),
                }
            }
            Edit::InsertAfter { at, lines: new } => {
                let n = check(at)?;
                Resolved {
                    index,
                    range: None,
                    gap: n,
                    lines: new.clone(),
                }
            }
        });
    }
    if !mismatches.is_empty() {
        stale_lines.sort_unstable();
        stale_lines.dedup();
        let mut shown = std::collections::BTreeSet::new();
        for n in stale_lines {
            shown.extend(n.saturating_sub(CONTEXT).max(1)..=(n + CONTEXT).min(lines.len()));
        }
        let mut context = String::new();
        for n in shown {
            let _ = writeln!(
                context,
                "{}|{}",
                anchor_of(n, lines[n - 1].text, copies[n - 1]),
                lines[n - 1].text
            );
        }
        return Err(EditError::Mismatch {
            mismatches,
            context,
        });
    }

    // Overlap: a replace of s..=e owns gaps s..e-1 (strictly inside) and the lines themselves.
    for (i, a) in resolved.iter().enumerate() {
        for b in &resolved[i + 1..] {
            let conflict = match (a.range, b.range) {
                (Some((s1, e1)), Some((s2, e2))) => s1 <= e2 && s2 <= e1,
                (Some((s, e)), None) => b.gap >= s && b.gap < e,
                (None, Some((s, e))) => a.gap >= s && a.gap < e,
                (None, None) => false,
            };
            if conflict {
                return Err(EditError::Overlap {
                    first: a.index + 1,
                    second: b.index + 1,
                });
            }
        }
    }
    // Apply in file order; at one gap, inserts come before a replace that starts there and keep the order given.
    resolved.sort_by_key(|r| (r.gap, r.range.is_some(), r.index));

    let eol = eol_of(text);
    let ends_with_eol = lines.last().is_none_or(|l| l.terminated);
    let mut byte_edits: Vec<(usize, usize, String)> = Vec::new();
    let (mut added, mut removed) = (0, 0);
    for r in &resolved {
        let (start, end, last_unterminated) = match r.range {
            Some((s, e)) => (
                lines[s - 1].start,
                lines[e - 1].end,
                !lines[e - 1].terminated,
            ),
            None => {
                let at = if r.gap < lines.len() {
                    lines[r.gap].start
                } else {
                    text.len()
                };
                (at, at, r.gap >= lines.len() && !ends_with_eol)
            }
        };
        if let Some((s, e)) = r.range {
            removed += e - s + 1;
        }
        added += r.lines.len();
        let mut new_text = String::new();
        if r.range.is_none() && last_unterminated {
            // inserting after a final line that has no terminator: it needs one now
            new_text.push_str(eol);
        }
        for (i, l) in r.lines.iter().enumerate() {
            new_text.push_str(l);
            let is_last = i + 1 == r.lines.len();
            if !(is_last && last_unterminated) {
                new_text.push_str(eol);
            }
        }
        byte_edits.push((start, end, new_text));
    }

    let mut new_text = String::with_capacity(text.len());
    let mut cursor = 0;
    for (s, e, t) in &byte_edits {
        new_text.push_str(&text[cursor..*s]);
        new_text.push_str(t);
        cursor = *e;
    }
    new_text.push_str(&text[cursor..]);

    let utf16_at = |byte: usize| text[..byte].chars().map(char::len_utf16).sum::<usize>();
    let replacements = byte_edits
        .into_iter()
        .map(|(s, e, t)| Replacement {
            start: utf16_at(s),
            end: utf16_at(e),
            new_text: t,
        })
        .collect();
    Ok(Applied {
        replacements,
        new_text,
        lines_added: added,
        lines_removed: removed,
    })
}

/// Unified diff of `old` to `new` for a file called `path`, empty when they are equal.
pub fn unified_diff(path: &str, old: &str, new: &str) -> String {
    codemcp_diff::unified_diff(path, old, new, 3)
}
