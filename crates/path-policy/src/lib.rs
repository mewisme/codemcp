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
use std::collections::BTreeMap;

pub use norm::PathError;
use norm::normalize;
use pattern::{Folding, Pattern};

/// Most patterns in one list.
pub const MAX_PATTERNS: usize = 64;
/// Longest pattern in bytes.
pub const MAX_PATTERN_BYTES: usize = pattern::MAX_PATTERN_BYTES;
/// Total pattern bytes in one spec.
pub const MAX_SPEC_BYTES: usize = 8 * 1024;
/// Most layers in one [`Compiled`].
pub const MAX_LAYERS: usize = 8;
/// Most entries in [`PolicySpec::roots`].
pub const MAX_ROOT_ENTRIES: usize = 64;
/// Longest key of [`PolicySpec::roots`] in bytes.
pub const MAX_ROOT_KEY_BYTES: usize = 256;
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
    /// Extra rules per workspace folder, keyed by root id or unique folder name. The lists above
    /// apply to every folder; when this is present a folder must also pass its entry, and a folder
    /// without an entry is denied. Only the workspace host knows the folders: it flattens the
    /// entry of each one into plain specs, and [`Compiled`] refuses a spec that still has this.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub roots: Option<BTreeMap<String, RootRules>>,
}

/// The rules of one workspace folder in [`PolicySpec::roots`].
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RootRules {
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

impl RootRules {
    /// The same lists as a plain spec.
    pub fn to_spec(&self) -> PolicySpec {
        PolicySpec {
            read: self.read.clone(),
            write: self.write.clone(),
            deny: self.deny.clone(),
            roots: None,
        }
    }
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

impl Options {
    /// Case-insensitive names that are not Windows names are those of macOS, whose file systems also take both spellings of
    /// an accented letter for one name. Elsewhere the two are two files, and a rule for one says nothing about the other.
    fn folding(self) -> Folding {
        Folding {
            case: self.case_insensitive,
            composed: self.case_insensitive && !self.windows_paths,
        }
    }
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
    /// [`PolicySpec::roots`] has too many entries or a bad key.
    #[error("roots must hold at most {MAX_ROOT_ENTRIES} folder ids or names")]
    Roots,
    /// A spec with [`PolicySpec::roots`] was compiled without flattening it for one folder.
    #[error("a per-folder policy must be flattened for one folder before it can match")]
    RootScoped,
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
        // A key on one side only is a folder the other side does not list, so it stays denied.
        let roots = match (&self.roots, &ceiling.roots) {
            (None, x) | (x, None) => x.clone(),
            (Some(a), Some(b)) => Some(
                a.iter()
                    .filter_map(|(key, mine)| {
                        let n = mine.to_spec().narrow(&b.get(key)?.to_spec());
                        let rules = RootRules {
                            read: n.read,
                            write: n.write,
                            deny: n.deny,
                        };
                        Some((key.clone(), rules))
                    })
                    .collect(),
            ),
        };
        PolicySpec {
            read: both(&self.read, &ceiling.read),
            write: both(&self.write, &ceiling.write),
            deny,
            roots,
        }
    }

    fn pattern_bytes(&self) -> usize {
        let allow = self.read.iter().chain(self.write.iter()).flatten();
        let own: usize = allow.chain(self.deny.iter()).map(String::len).sum();
        let scoped = self.roots.iter().flatten();
        own + scoped
            .map(|(_, r)| r.to_spec().pattern_bytes())
            .sum::<usize>()
    }
}

/// Checks every list of `layers`, including the per-folder ones, and describes them for an
/// approval prompt in at most [`MAX_SUMMARY_BYTES`] bytes.
pub fn describe_layers(layers: &[PolicySpec], options: &Options) -> Result<String, PolicyError> {
    if layers.len() > MAX_LAYERS {
        return Err(PolicyError::TooManyLayers);
    }
    let mut plain = Vec::with_capacity(layers.len());
    let mut scoped = String::new();
    for (i, spec) in layers.iter().enumerate() {
        if spec.pattern_bytes() > MAX_SPEC_BYTES {
            return Err(PolicyError::SpecTooLarge);
        }
        if let Some(roots) = &spec.roots {
            if roots.len() > MAX_ROOT_ENTRIES {
                return Err(PolicyError::Roots);
            }
            for (key, rules) in roots {
                if key.is_empty()
                    || key.len() > MAX_ROOT_KEY_BYTES
                    || key.chars().any(char::is_control)
                {
                    return Err(PolicyError::Roots);
                }
                Compiled::layered(vec![rules.to_spec()], options)?;
                scoped.push_str(&format!(
                    "\nlayer {} in folder {key}: {}",
                    i + 1,
                    lists_text(&rules.read, &rules.write, &rules.deny)
                ));
            }
            scoped.push_str(&format!("\nlayer {} in other folders: nothing", i + 1));
        }
        plain.push(PolicySpec {
            roots: None,
            ..spec.clone()
        });
    }
    let mut out = Compiled::layered(plain, options)?.to_summary();
    out.push_str(&scoped);
    Ok(clip_summary(out))
}

fn lists_text(read: &Option<Vec<String>>, write: &Option<Vec<String>>, deny: &[String]) -> String {
    fn list(l: &Option<Vec<String>>) -> String {
        match l {
            None => "unrestricted".into(),
            Some(v) if v.is_empty() => "nothing".into(),
            Some(v) => v.join(", "),
        }
    }
    let deny = if deny.is_empty() {
        "none".into()
    } else {
        deny.join(", ")
    };
    format!("read: {}; write: {}; deny: {deny}", list(read), list(write))
}

fn clip_summary(mut s: String) -> String {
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
    folding: Folding,
) -> Result<Vec<Pattern>, PolicyError> {
    if items.len() > MAX_PATTERNS {
        return Err(PolicyError::TooManyPatterns { list });
    }
    items
        .iter()
        .enumerate()
        .map(|(i, s)| Pattern::parse(s, folding).map_err(|r| (list, i, r).into()))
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
        let folding = options.folding();
        let mut out = Vec::with_capacity(layers.len());
        for spec in layers {
            if spec.roots.is_some() {
                return Err(PolicyError::RootScoped);
            }
            if spec.pattern_bytes() > MAX_SPEC_BYTES {
                return Err(PolicyError::SpecTooLarge);
            }
            let read = spec
                .read
                .as_deref()
                .map(|l| compile_list("read", l, folding))
                .transpose()?;
            let write = spec
                .write
                .as_deref()
                .map(|l| compile_list("write", l, folding))
                .transpose()?;
            let deny = compile_list("deny", &spec.deny, folding)?;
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
        let n = match normalize(rel, self.options.windows_paths, self.options.folding()) {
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
        let Ok(n) = normalize(rel, self.options.windows_paths, self.options.folding()) else {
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
        let mut s = String::new();
        if self.layers.is_empty() {
            s.push_str("no path restrictions");
        }
        for (i, l) in self.layers.iter().enumerate() {
            if i > 0 {
                s.push('\n');
            }
            s.push_str(&format!(
                "layer {}: {}",
                i + 1,
                lists_text(&l.spec.read, &l.spec.write, &l.spec.deny)
            ));
        }
        if self.options.case_insensitive {
            s.push_str("\n(case-insensitive)");
        }
        clip_summary(s)
    }
}
