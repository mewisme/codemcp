//! The pure part of CodeMCP's Git handling: reading `git diff` output into files and hunks with stable ids, building the
//! content a file has with only some of its hunks, checking commit messages against what a commit really changes, and ordering commit groups.
//!
//! Nothing here runs Git. The workspace extension executes Git with an argument vector, and this crate decides what that
//! output means and whether a proposed commit plan is acceptable.

use serde::Serialize;
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet};
use std::fmt::Write as _;

/// Why diff text could not be read or a selection could not be built.
#[derive(Debug, thiserror::Error, PartialEq, Eq)]
pub enum VcsError {
    /// The text is not a unified diff Git would produce.
    #[error("not a git diff: {0}")]
    Malformed(&'static str),
    /// A requested hunk is not in the file any more.
    #[error("hunk {0} is not in the current diff")]
    UnknownHunk(String),
    /// A hunk can only be selected for a text change.
    #[error("{0} has no hunks to select (binary, mode or rename only)")]
    NoHunks(String),
    /// The base content is not the one the diff was made from.
    #[error("the diff of {0} was made from other content")]
    BaseMismatch(String),
}

/// How a file changed.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Status {
    /// Content changed.
    Modified,
    /// New file.
    Added,
    /// File removed.
    Deleted,
    /// Moved, possibly with edits.
    Renamed,
    /// Copied from another path.
    Copied,
    /// Only the file mode changed.
    ModeOnly,
}

/// One hunk of a text diff.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Hunk {
    /// Id: a digest of the path and the hunk's added and removed lines (not its context or position), so it survives edits
    /// elsewhere. Equal changes of one file are told apart by their occurrence number, which holds for this diff only.
    pub id: String,
    /// The `@@ -a,b +c,d @@ context` line.
    pub header: String,
    /// First old line.
    pub old_start: u32,
    /// Old line count.
    pub old_lines: u32,
    /// First new line.
    pub new_start: u32,
    /// New line count.
    pub new_lines: u32,
    /// Lines added.
    pub added: u32,
    /// Lines removed.
    pub removed: u32,
    /// The hunk's lines byte for byte as Git printed them, with their ` `, `+`, `-` and `\` prefixes.
    #[serde(skip)]
    pub body: Vec<u8>,
}

/// One file of a diff.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileDiff {
    /// Path after the change (before it for deletions).
    pub path: String,
    /// Path before the change for renames and copies.
    pub old_path: Option<String>,
    /// What happened to the file.
    pub status: Status,
    /// Binary content changed.
    pub binary: bool,
    /// Old and new file mode when it changed.
    pub mode_change: Option<(String, String)>,
    /// Hunks, in file order.
    pub hunks: Vec<Hunk>,
    /// Offset of the file's first byte in the diff.
    pub start: usize,
    /// Offset after the file's last byte in the diff.
    pub end: usize,
}

fn unquote(p: &str) -> String {
    // Git quotes paths with unusual bytes as C strings; octal escapes are bytes of a UTF-8 path.
    let Some(inner) = p.strip_prefix('"').and_then(|s| s.strip_suffix('"')) else {
        return p.to_owned();
    };
    let b = inner.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'\\' && i + 1 < b.len() {
            i += 1;
            match b[i] {
                b'n' => out.push(b'\n'),
                b't' => out.push(b'\t'),
                b'"' => out.push(b'"'),
                b'\\' => out.push(b'\\'),
                d @ b'0'..=b'7' => {
                    let mut v = u32::from(d - b'0');
                    let mut n = 1;
                    while n < 3 && i + 1 < b.len() && matches!(b[i + 1], b'0'..=b'7') {
                        i += 1;
                        v = v * 8 + u32::from(b[i] - b'0');
                        n += 1;
                    }
                    out.push(u8::try_from(v & 0xff).unwrap_or(b'?'));
                }
                other => out.push(other),
            }
        } else {
            out.push(b[i]);
        }
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn strip_ab(p: &str) -> String {
    // Git ends a `---`/`+++` name that contains a space with a TAB; a TAB inside a name is always quoted
    let p = unquote(p.strip_suffix('\t').unwrap_or(p));
    p.strip_prefix("a/")
        .or_else(|| p.strip_prefix("b/"))
        .unwrap_or(&p)
        .to_owned()
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().take(6).fold(String::new(), |mut s, b| {
        let _ = write!(s, "{b:02x}");
        s
    })
}

fn parse_range(s: &str) -> Option<(u32, u32)> {
    let s = s.trim_start_matches(['-', '+']);
    match s.split_once(',') {
        Some((a, b)) => Some((a.parse().ok()?, b.parse().ok()?)),
        None => Some((s.parse().ok()?, 1)),
    }
}

/// Reads `git diff` output (`--no-color`, prefixes `a/` and `b/`) into files and hunks. Content is kept byte for byte: line
/// endings and bytes that are not UTF-8 are part of a change.
pub fn parse_diff(diff: &[u8]) -> Result<Vec<FileDiff>, VcsError> {
    let mut files: Vec<FileDiff> = Vec::new();
    let mut cur: Option<FileDiff> = None;
    let mut hunk: Option<Hunk> = None;
    let mut seen: BTreeMap<String, u32> = BTreeMap::new();

    let finish_hunk =
        |cur: &mut Option<FileDiff>, hunk: &mut Option<Hunk>, seen: &mut BTreeMap<String, u32>| {
            if let (Some(f), Some(mut h)) = (cur.as_mut(), hunk.take()) {
                // only the changed lines identify a hunk: context and line numbers shift when other hunks change
                let mut digest = Sha256::new();
                digest.update(f.path.as_bytes());
                digest.update(b"\n");
                for l in h.body.split_inclusive(|b| *b == b'\n') {
                    if matches!(l.first(), Some(b'+' | b'-')) {
                        digest.update(l);
                    }
                }
                let key = hex(&digest.finalize());
                let n = seen.entry(key.clone()).or_insert(0);
                h.id = if *n == 0 { key } else { format!("{key}-{n}") };
                *n += 1;
                f.hunks.push(h);
            }
        };

    let mut next = 0;
    for line in diff.split_inclusive(|b| *b == b'\n') {
        let at = next;
        next += line.len();
        if let Some(h) = hunk.as_mut()
            && let Some(kind @ (b' ' | b'+' | b'-' | b'\\')) = line.first()
        {
            h.added += u32::from(*kind == b'+');
            h.removed += u32::from(*kind == b'-');
            h.body.extend_from_slice(line);
            continue;
        }
        finish_hunk(&mut cur, &mut hunk, &mut seen);
        let l = String::from_utf8_lossy(line);
        let l = l.trim_end_matches(['\n', '\r']);
        if let Some(rest) = l.strip_prefix("diff --git ") {
            if let Some(mut f) = cur.take() {
                f.end = at;
                files.push(f);
            }
            // `a/x b/x`: the two halves are equal, so split in the middle; the later header lines name a file whose
            // name changed
            let path = strip_ab(rest.get(..rest.len() / 2).unwrap_or(rest));
            cur = Some(FileDiff {
                path,
                old_path: None,
                status: Status::Modified,
                binary: false,
                mode_change: None,
                hunks: Vec::new(),
                start: at,
                end: diff.len(),
            });
            continue;
        }
        let Some(f) = cur.as_mut() else {
            if l.is_empty() {
                continue;
            }
            return Err(VcsError::Malformed("text before the first file header"));
        };
        if let Some(rest) = l.strip_prefix("@@ ") {
            let spec = rest.split(" @@").next().unwrap_or("");
            let mut parts = spec.split(' ');
            let (Some(old), Some(new)) = (
                parts.next().and_then(parse_range),
                parts.next().and_then(parse_range),
            ) else {
                return Err(VcsError::Malformed("bad hunk header"));
            };
            hunk = Some(Hunk {
                id: String::new(),
                header: l.to_owned(),
                old_start: old.0,
                old_lines: old.1,
                new_start: new.0,
                new_lines: new.1,
                added: 0,
                removed: 0,
                body: Vec::new(),
            });
        } else if let Some(p) = l.strip_prefix("rename from ") {
            f.old_path = Some(unquote(p));
            f.status = Status::Renamed;
        } else if let Some(p) = l.strip_prefix("rename to ") {
            f.path = unquote(p);
        } else if let Some(p) = l.strip_prefix("copy from ") {
            f.old_path = Some(unquote(p));
            f.status = Status::Copied;
        } else if let Some(p) = l.strip_prefix("copy to ") {
            f.path = unquote(p);
        } else if l.starts_with("new file mode") {
            f.status = Status::Added;
        } else if l.starts_with("deleted file mode") {
            f.status = Status::Deleted;
        } else if let Some(m) = l.strip_prefix("old mode ") {
            f.mode_change = Some((m.to_owned(), String::new()));
        } else if let Some(m) = l.strip_prefix("new mode ") {
            let old = f.mode_change.take().map(|(o, _)| o).unwrap_or_default();
            f.mode_change = Some((old, m.to_owned()));
            if f.status == Status::Modified {
                f.status = Status::ModeOnly;
            }
        } else if l.starts_with("Binary files ") || l.starts_with("GIT binary patch") {
            f.binary = true;
        } else if let Some(p) = l.strip_prefix("+++ ") {
            if p != "/dev/null" && f.status != Status::Renamed && f.status != Status::Copied {
                f.path = strip_ab(p);
            }
        } else if let Some(p) = l.strip_prefix("--- ")
            && p != "/dev/null"
            && f.status == Status::Deleted
        {
            f.path = strip_ab(p);
        }
    }
    finish_hunk(&mut cur, &mut hunk, &mut seen);
    if let Some(f) = cur.take() {
        files.push(f);
    }
    Ok(files)
}

/// The content of `file` with only the hunks named by `ids` applied to `base`, the content its diff was made from. Every
/// hunk goes to the line its diff names and its context and removed lines must be there byte for byte: nothing is searched
/// for, so a repeated block can never take a change meant for another one.
pub fn apply_hunks(file: &FileDiff, ids: &[String], base: &[u8]) -> Result<Vec<u8>, VcsError> {
    if file.hunks.is_empty() {
        return Err(VcsError::NoHunks(file.path.clone()));
    }
    let wanted: BTreeSet<&str> = ids.iter().map(String::as_str).collect();
    if let Some(id) = wanted
        .iter()
        .find(|id| !file.hunks.iter().any(|h| h.id == **id))
    {
        return Err(VcsError::UnknownHunk((*id).to_owned()));
    }
    let mismatch = || VcsError::BaseMismatch(file.path.clone());
    let mut out = Vec::with_capacity(base.len());
    let mut rest = base.split_inclusive(|b| *b == b'\n');
    let mut line = 0;
    for h in file.hunks.iter().filter(|h| wanted.contains(h.id.as_str())) {
        // an insertion (`-n,0`) goes after line n, every other hunk starts at line n
        let before = if h.old_lines == 0 {
            h.old_start
        } else {
            h.old_start.saturating_sub(1)
        };
        while line < before {
            out.extend_from_slice(rest.next().ok_or_else(mismatch)?);
            line += 1;
        }
        let mut body = h.body.split_inclusive(|b| *b == b'\n').peekable();
        while let Some(l) = body.next() {
            let Some((kind, mut text)) = l.split_first() else {
                continue;
            };
            // `\ No newline at end of file` takes back the newline of the line before it
            if body.next_if(|n| n.starts_with(b"\\")).is_some() {
                text = text.strip_suffix(b"\n").unwrap_or(text);
            }
            if matches!(kind, b' ' | b'-') {
                if rest.next() != Some(text) {
                    return Err(mismatch());
                }
                line += 1;
            }
            if matches!(kind, b' ' | b'+') {
                out.extend_from_slice(text);
            }
        }
    }
    for l in rest {
        out.extend_from_slice(l);
    }
    Ok(out)
}

/// A reason a commit message or plan is refused.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Violation {
    /// Stable machine-readable code.
    pub code: &'static str,
    /// What is wrong, for the author.
    pub message: String,
}

fn v(code: &'static str, message: impl Into<String>) -> Violation {
    Violation {
        code,
        message: message.into(),
    }
}

const TYPES: [&str; 11] = [
    "feat", "fix", "docs", "style", "refactor", "perf", "test", "build", "ci", "chore", "revert",
];

fn is_test_path(p: &str) -> bool {
    let lower = p.to_ascii_lowercase();
    lower
        .split('/')
        .any(|s| matches!(s, "test" | "tests" | "__tests__" | "fixtures" | "spec"))
        || lower.contains(".test.")
        || lower.contains(".spec.")
        || lower.ends_with("_test.go")
        || lower.ends_with("_test.rs")
}

fn is_doc_path(p: &str) -> bool {
    let lower = p.to_ascii_lowercase();
    if lower.starts_with("docs/") {
        return true;
    }
    let (dir, name) = lower.rsplit_once('/').unwrap_or(("", &lower));
    let ext = name.rsplit_once('.').map_or("", |(_, e)| e);
    match ext {
        "md" | "mdx" | "rst" => true,
        // Text files that a build or a package manager reads.
        "txt" => {
            name != "cmakelists.txt"
                && !name.contains("requirements")
                && !name.contains("constraints")
                && dir.rsplit('/').next() != Some("requirements")
        }
        // `LICENSE`, `LICENSE-MIT`, `LICENSE.apache2`, `CHANGELOG-1.2`, but not `license_check.rs`.
        _ => {
            (name.contains("license") || name.contains("changelog"))
                && matches!(
                    ext.trim_end_matches(|c: char| c.is_ascii_digit()),
                    "" | "html" | "htm" | "adoc" | "org" | "pdf" | "rtf" | "mit" | "apache" | "bsd"
                )
        }
    }
}

/// Paths a commit must never contain: credentials, build output, dependency folders, private plans.
pub fn forbidden_path(p: &str) -> Option<&'static str> {
    let segs: Vec<String> = p.split('/').map(str::to_ascii_lowercase).collect();
    let name = segs.last().map(String::as_str).unwrap_or("");
    let dirs = &segs[..segs.len().saturating_sub(1)];
    if name == ".env"
        || (name.starts_with(".env.")
            && !name.ends_with(".example")
            && !name.ends_with(".sample")
            && !name.ends_with(".template"))
    {
        return Some("a credential file");
    }
    if [
        ".npmrc",
        ".pypirc",
        ".netrc",
        ".git-credentials",
        "credentials.json",
        "secrets.json",
    ]
    .contains(&name)
        || name.ends_with(".pem")
        || name.ends_with(".key")
        || name.ends_with(".p12")
        || name.ends_with(".pfx")
        || name.starts_with("id_rsa")
        || name.starts_with("id_ed25519")
        || dirs.iter().any(|d| d == ".ssh" || d == ".gnupg")
    {
        return Some("a credential file");
    }
    if dirs.iter().any(|d| {
        matches!(
            d.as_str(),
            "node_modules"
                | "target"
                | "dist"
                | "dist-vsix"
                | "build"
                | "out"
                | ".local"
                | ".venv"
                | "__pycache__"
        )
    }) {
        return Some("build output, dependencies or local state");
    }
    if name.ends_with(".vsix")
        || name.ends_with(".node")
        || name.ends_with(".log")
        || name == ".ds_store"
    {
        return Some("a generated artifact");
    }
    None
}

/// Checks a Conventional Commit message against the files the commit changes.
///
/// The checks are structural and deterministic: the header form, the type against the kind of files changed, the scope
/// against the paths, any path the text names against the changed set, and wording that labels work by plan or progress
/// instead of describing the change.
pub fn validate_message(message: &str, changed: &[String]) -> Vec<Violation> {
    let mut out = Vec::new();
    let mut lines = message.lines();
    let header = lines.next().unwrap_or("").trim_end();
    let Some((head, subject)) = header.split_once(": ") else {
        return vec![v("header", "the first line must be `type(scope): subject`")];
    };
    let (ty_scope, _bang) = head.strip_suffix('!').map_or((head, false), |h| (h, true));
    let (ty, scope) = match ty_scope.split_once('(') {
        Some((t, s)) => match s.strip_suffix(')') {
            Some(s) if !s.is_empty() => (t, Some(s)),
            _ => {
                return vec![v(
                    "header",
                    "the scope must be non-empty and closed with `)`",
                )];
            }
        },
        None => (ty_scope, None),
    };
    if !TYPES.contains(&ty) {
        out.push(v(
            "type",
            format!("type `{ty}` is not one of {}", TYPES.join(", ")),
        ));
    }
    if let Some(s) = scope
        && !s.bytes().all(|b| {
            b.is_ascii_lowercase()
                || b.is_ascii_digit()
                || matches!(b, b'-' | b'_' | b'.' | b'/' | b',')
        })
    {
        out.push(v(
            "scope",
            "the scope must be lowercase words, digits and - _ . /",
        ));
    }
    if subject.trim().is_empty() {
        out.push(v("subject", "the subject is empty"));
    }
    if header.chars().count() > 100 {
        out.push(v("subject", "the first line is longer than 100 characters"));
    }
    if subject.ends_with('.') {
        out.push(v("subject", "the subject must not end with a period"));
    }
    if let Some(second) = message.lines().nth(1)
        && !second.is_empty()
    {
        out.push(v("body", "the line after the subject must be blank"));
    }

    // type against what changed
    if !changed.is_empty() {
        if ty == "test" && !changed.iter().all(|p| is_test_path(p)) {
            out.push(v(
                "type-mismatch",
                "type `test` is only for commits that change test files alone",
            ));
        }
        if ty == "docs" && !changed.iter().all(|p| is_doc_path(p)) {
            out.push(v(
                "type-mismatch",
                "type `docs` is only for commits that change documentation alone",
            ));
        }
        if matches!(ty, "feat" | "fix") && changed.iter().all(|p| is_doc_path(p)) {
            out.push(v(
                "type-mismatch",
                format!("type `{ty}` needs a code change; only documentation changed"),
            ));
        }
        if let Some(s) = scope {
            let known = changed.iter().any(|p| {
                p.to_ascii_lowercase()
                    .split(['/', '.', '_', '-'])
                    .any(|seg| s.split(',').any(|one| one == seg))
                    || p.to_ascii_lowercase().contains(&s.replace(',', ""))
            });
            if !known {
                out.push(v(
                    "scope-mismatch",
                    format!("scope `{s}` matches none of the changed paths"),
                ));
            }
        }
    }

    // labels instead of changes
    let lower = message.to_ascii_lowercase();
    for (code, hit) in [("label", find_label(&lower)), ("vague", vague(subject))] {
        if let Some(h) = hit {
            out.push(v(code, h));
        }
    }

    // paths the text names must be in the commit
    let named: BTreeSet<String> = message
        .split(|c: char| c.is_whitespace() || matches!(c, '`' | '"' | '\'' | ',' | '(' | ')' | ';'))
        .filter(|w| {
            w.contains('/') && w.contains('.') && !w.starts_with("http") && !w.contains("//")
        })
        .map(|w| w.trim_matches(|c: char| c == ':' || c == '.').to_owned())
        .collect();
    for n in named {
        if !changed.is_empty()
            && !changed
                .iter()
                .any(|c| *c == n || c.ends_with(&format!("/{n}")))
        {
            out.push(v(
                "unchanged-path",
                format!("the message names `{n}`, which this commit does not change"),
            ));
        }
    }
    out
}

fn find_label(lower: &str) -> Option<String> {
    for word in [
        "phase",
        "milestone",
        "roadmap",
        "blueprint",
        "checkpoint",
        "sprint",
    ] {
        for (i, _) in lower.match_indices(word) {
            let before = lower[..i].chars().last();
            let after = lower[i + word.len()..].chars().next();
            if !before.is_some_and(char::is_alphanumeric)
                && !after.is_some_and(char::is_alphanumeric)
            {
                return Some(format!(
                    "the message refers to a `{word}`; describe what the diff changes instead"
                ));
            }
        }
    }
    // "step 3", "task 12", "part 2 of 5"
    let b = lower.as_bytes();
    for word in ["step", "task", "part", "stage"] {
        for (i, _) in lower.match_indices(word) {
            let rest = lower[i + word.len()..].trim_start();
            let boundary = i == 0 || !b[i - 1].is_ascii_alphanumeric();
            if boundary && rest.chars().next().is_some_and(|c| c.is_ascii_digit()) {
                return Some(format!(
                    "the message numbers the work (`{word} N`); describe what the diff changes instead"
                ));
            }
        }
    }
    None
}

fn vague(subject: &str) -> Option<String> {
    let s = subject.trim().to_ascii_lowercase();
    let first = s.split_whitespace().next().unwrap_or("");
    if matches!(
        first,
        "wip"
            | "misc"
            | "stuff"
            | "changes"
            | "update"
            | "updates"
            | "progress"
            | "work"
            | "tweaks"
            | "various"
    ) && s.split_whitespace().count() <= 2
    {
        return Some(format!("`{subject}` does not say what changed"));
    }
    if [
        "progress on",
        "more work",
        "continue work",
        "work in progress",
        "misc changes",
        "various fixes",
        "address feedback",
    ]
    .iter()
    .any(|p| s.contains(p))
    {
        return Some(format!(
            "`{subject}` is status language, not a description of the change"
        ));
    }
    None
}

/// Orders commit groups so each follows the groups it depends on (`deps[i]` lists indexes group `i` needs first).
pub fn order_groups(deps: &[Vec<usize>]) -> Result<Vec<usize>, Violation> {
    let n = deps.len();
    for (i, d) in deps.iter().enumerate() {
        if let Some(bad) = d.iter().find(|&&x| x >= n || x == i) {
            return Err(v(
                "dependency",
                format!(
                    "group {} depends on {bad}, which is not another group",
                    i + 1
                ),
            ));
        }
    }
    // A dependency named twice is still one.
    let mut indegree: Vec<usize> = deps
        .iter()
        .map(|d| d.iter().collect::<BTreeSet<_>>().len())
        .collect();
    let mut order = Vec::with_capacity(n);
    let mut ready: Vec<usize> = (0..n).filter(|&i| indegree[i] == 0).collect();
    while let Some(i) = ready.first().copied() {
        ready.remove(0);
        order.push(i);
        for (j, d) in deps.iter().enumerate() {
            if d.contains(&i) {
                indegree[j] -= 1;
                if indegree[j] == 0 {
                    ready.push(j);
                    ready.sort_unstable();
                }
            }
        }
    }
    if order.len() == n {
        Ok(order)
    } else {
        let stuck: Vec<String> = (0..n)
            .filter(|i| !order.contains(i))
            .map(|i| (i + 1).to_string())
            .collect();
        Err(v(
            "cycle",
            format!(
                "groups {} depend on each other in a cycle",
                stuck.join(", ")
            ),
        ))
    }
}
