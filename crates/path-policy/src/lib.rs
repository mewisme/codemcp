//! Per-agent path policy matcher shared by the gateway and the workspace host.
//!
//! A [`PolicySpec`] lists gitignore-style globs over normalized workspace-relative POSIX paths.
//! The caller passes the path relative to the root that contains it.
//!
//! Semantics:
//! * `read` / `write`: `None` means no restriction for that operation, `Some(vec![])` means
//!   nothing is allowed. Writing grants no read access and vice versa.
//! * `deny` always wins over allow.
//! * Pattern syntax: `*` and `?` inside a segment, `**` as a whole segment, a leading `/` or a
//!   `/` inside the pattern anchors it to the root (otherwise it matches at any depth), a trailing
//!   `/` matches directories only. A pattern that matches a directory matches everything below
//!   it. `!`, `[`, `\` and `..` are rejected.
//! * A path ending in `/` (or `.`) is a directory; any other path is treated as a file, so a
//!   directory-only pattern such as `docs/` matches `docs/a.md` and `docs/` but not the file `docs`.
//! * [`Op::List`] follows the `read` list: a directory may be listed when something below it can
//!   be read.
//! * Matching is a linear-time automaton walk, never backtracking over `**`.
//! * [`Compiled::layered`] is the exact conjunction of several specs; [`PolicySpec::narrow`]
//!   is a single-spec approximation that is never wider than either input.

mod norm;
mod pattern;

use serde::{Deserialize, Serialize};

pub use norm::PathError;
use norm::normalize;
use pattern::Pattern;

/// Most patterns in one list.
pub const MAX_PATTERNS: usize = 64;
/// Longest pattern in bytes.
pub const MAX_PATTERN_BYTES: usize = pattern::MAX_PATTERN_BYTES;
/// Total pattern bytes in one spec.
pub const MAX_SPEC_BYTES: usize = 8 * 1024;
/// Most layers in one [`Compiled`].
pub const MAX_LAYERS: usize = 8;
/// Longest [`Compiled::to_summary`] text in bytes.
pub const MAX_SUMMARY_BYTES: usize = 2048;

/// One path policy as supplied by the owner or a parent agent.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PolicySpec {
    /// Paths that may be read; `None` is unrestricted, `Some([])` allows nothing.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub read: Option<Vec<String>>,
    /// Paths that may be written; `None` is unrestricted, `Some([])` allows nothing.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub write: Option<Vec<String>>,
    /// Paths that are never allowed, for every operation.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub deny: Vec<String>,
}

/// Matching options.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields, default)]
pub struct Options {
    /// Compare with Unicode simple case folding.
    pub case_insensitive: bool,
    /// Input paths come from Windows: `\` separates segments and `:` is refused.
    pub windows_paths: bool,
}

/// Operation being checked.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Op {
    /// Read file contents.
    Read,
    /// Create, modify or delete.
    Write,
    /// List a directory.
    List,
}

/// Why a path was refused.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase", tag = "kind", content = "detail")]
pub enum Reason {
    /// The path itself is malformed.
    InvalidPath(PathError),
    /// A deny pattern matched.
    Denied(String),
    /// No allow pattern matched in the given layer.
    NotAllowed {
        /// Zero-based layer index.
        layer: usize,
    },
}

/// Result of a check.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase", tag = "verdict", content = "reason")]
pub enum Verdict {
    /// The operation is permitted.
    Allow,
    /// The operation is refused.
    Deny(Reason),
}

impl Verdict {
    /// True for [`Verdict::Allow`].
    pub fn is_allow(&self) -> bool {
        matches!(self, Self::Allow)
    }
}

/// A spec that cannot be compiled.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum PolicyError {
    /// One pattern is invalid.
    #[error("{list}[{index}]: {reason}")]
    Pattern {
        /// `read`, `write` or `deny`.
        list: &'static str,
        /// Index within the list.
        index: usize,
        /// What is wrong.
        reason: String,
    },
    /// A list has more than [`MAX_PATTERNS`] entries.
    #[error("{list} has more than {MAX_PATTERNS} patterns")]
    TooManyPatterns {
        /// `read`, `write` or `deny`.
        list: &'static str,
    },
    /// The spec holds more than [`MAX_SPEC_BYTES`] of patterns.
    #[error("policy larger than {MAX_SPEC_BYTES} bytes")]
    SpecTooLarge,
    /// More than [`MAX_LAYERS`] layers.
    #[error("more than {MAX_LAYERS} layers")]
    TooManyLayers,
    /// The JSON could not be decoded.
    #[error("invalid policy JSON: {0}")]
    Json(String),
}

impl PolicySpec {
    /// Decodes a spec from JSON.
    pub fn from_json(json: &str) -> Result<Self, PolicyError> {
        serde_json::from_str(json).map_err(|e| PolicyError::Json(e.to_string()))
    }

    /// Encodes the spec as JSON.
    pub fn to_json(&self) -> String {
        serde_json::to_string(self).unwrap_or_default()
    }

    /// Compiles the spec into a matcher.
    pub fn compile(&self, options: &Options) -> Result<Compiled, PolicyError> {
        Compiled::layered(vec![self.clone()], options)
    }

    /// A single spec never wider than `self` or `ceiling`.
    ///
    /// Deny lists are unioned. An allow list that is restricted on only one side is kept; when both
    /// sides restrict, only patterns present verbatim in both survive (sound, possibly narrower
    /// than the true intersection). Use [`Compiled::layered`] for the exact conjunction.
    pub fn narrow(&self, ceiling: &PolicySpec) -> PolicySpec {
        fn both(a: &Option<Vec<String>>, b: &Option<Vec<String>>) -> Option<Vec<String>> {
            match (a, b) {
                (None, x) | (x, None) => x.clone(),
                (Some(a), Some(b)) => Some(a.iter().filter(|p| b.contains(p)).cloned().collect()),
            }
        }
        let mut deny = self.deny.clone();
        for d in &ceiling.deny {
            if !deny.contains(d) {
                deny.push(d.clone());
            }
        }
        PolicySpec {
            read: both(&self.read, &ceiling.read),
            write: both(&self.write, &ceiling.write),
            deny,
        }
    }

    fn pattern_bytes(&self) -> usize {
        let allow = self.read.iter().chain(self.write.iter()).flatten();
        allow.chain(self.deny.iter()).map(String::len).sum()
    }
}

#[derive(Debug, Clone)]
struct Layer {
    spec: PolicySpec,
    read: Option<Vec<Pattern>>,
    write: Option<Vec<Pattern>>,
    deny: Vec<Pattern>,
}

fn compile_list(
    list: &'static str,
    items: &[String],
    fold: bool,
) -> Result<Vec<Pattern>, PolicyError> {
    if items.len() > MAX_PATTERNS {
        return Err(PolicyError::TooManyPatterns { list });
    }
    items
        .iter()
        .enumerate()
        .map(|(i, s)| Pattern::parse(s, fold).map_err(|r| (list, i, r).into()))
        .collect()
}

/// A compiled policy: a path is allowed only if every layer allows it and none denies it.
#[derive(Debug, Clone)]
pub struct Compiled {
    options: Options,
    layers: Vec<Layer>,
}

impl Compiled {
    /// Compiles the exact conjunction of `layers`. No layers means no restriction.
    pub fn layered(layers: Vec<PolicySpec>, options: &Options) -> Result<Self, PolicyError> {
        if layers.len() > MAX_LAYERS {
            return Err(PolicyError::TooManyLayers);
        }
        let fold = options.case_insensitive;
        let mut out = Vec::with_capacity(layers.len());
        for spec in layers {
            if spec.pattern_bytes() > MAX_SPEC_BYTES {
                return Err(PolicyError::SpecTooLarge);
            }
            let read = spec
                .read
                .as_deref()
                .map(|l| compile_list("read", l, fold))
                .transpose()?;
            let write = spec
                .write
                .as_deref()
                .map(|l| compile_list("write", l, fold))
                .transpose()?;
            let deny = compile_list("deny", &spec.deny, fold)?;
            out.push(Layer {
                spec,
                read,
                write,
                deny,
            });
        }
        Ok(Self {
            options: *options,
            layers: out,
        })
    }

    /// Checks one operation on a workspace-relative path.
    pub fn check(&self, op: Op, rel: &str) -> Verdict {
        let n = match normalize(
            rel,
            self.options.windows_paths,
            self.options.case_insensitive,
        ) {
            Ok(n) => n,
            Err(e) => return Verdict::Deny(Reason::InvalidPath(e)),
        };
        let (is_dir, allow_op) = match op {
            Op::List => (true, Op::Read),
            o => (n.is_dir, o),
        };
        self.verdict(allow_op, &n.segs, is_dir, op == Op::List)
    }

    /// True when something below directory `rel` could be allowed for `op` (`List` follows
    /// `Read`). Conservative: never false when a descendant could be allowed. Invalid paths are
    /// false.
    pub fn may_descend(&self, op: Op, rel: &str) -> bool {
        let Ok(n) = normalize(
            rel,
            self.options.windows_paths,
            self.options.case_insensitive,
        ) else {
            return false;
        };
        let op = if op == Op::List { Op::Read } else { op };
        self.verdict(op, &n.segs, true, true).is_allow()
    }

    fn verdict(&self, op: Op, segs: &[Vec<char>], is_dir: bool, below: bool) -> Verdict {
        for (i, layer) in self.layers.iter().enumerate() {
            for p in &layer.deny {
                if p.eval(segs, is_dir).hit {
                    return Verdict::Deny(Reason::Denied(p.source.clone()));
                }
            }
            let list = if op == Op::Write {
                &layer.write
            } else {
                &layer.read
            };
            if let Some(list) = list {
                let ok = list.iter().any(|p| {
                    let e = p.eval(segs, is_dir);
                    e.hit || (below && e.live)
                });
                if !ok {
                    return Verdict::Deny(Reason::NotAllowed { layer: i });
                }
            }
        }
        Verdict::Allow
    }

    /// Deterministic human-readable description for approval prompts, at most
    /// [`MAX_SUMMARY_BYTES`] bytes.
    pub fn to_summary(&self) -> String {
        fn list(l: &Option<Vec<String>>) -> String {
            match l {
                None => "unrestricted".into(),
                Some(v) if v.is_empty() => "nothing".into(),
                Some(v) => v.join(", "),
            }
        }
        let mut s = String::new();
        if self.layers.is_empty() {
            s.push_str("no path restrictions");
        }
        for (i, l) in self.layers.iter().enumerate() {
            if i > 0 {
                s.push('\n');
            }
            let deny = if l.spec.deny.is_empty() {
                "none".into()
            } else {
                l.spec.deny.join(", ")
            };
            s.push_str(&format!(
                "layer {}: read: {}; write: {}; deny: {}",
                i + 1,
                list(&l.spec.read),
                list(&l.spec.write),
                deny
            ));
        }
        if self.options.case_insensitive {
            s.push_str("\n(case-insensitive)");
        }
        if s.len() > MAX_SUMMARY_BYTES {
            const MARK: &str = " [truncated]";
            let mut cut = MAX_SUMMARY_BYTES - MARK.len();
            while !s.is_char_boundary(cut) {
                cut -= 1;
            }
            s.truncate(cut);
            s.push_str(MARK);
        }
        s
    }
}
