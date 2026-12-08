//! Isolated working copies for write agents: a detached Git worktree owned by the engine, outside the project.
//!
//! The copy starts from HEAD plus the live working tree (tracked changes and untracked, non-ignored files), so the
//! agent sees what the user sees; what could not be captured is reported as a note, never ignored. The user's index,
//! branches and files are never touched. Changes are read back as a diff against a recorded baseline tree.

use serde_json::{Value, json};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

const MAX_UNTRACKED_FILES: usize = 500;
const MAX_UNTRACKED_FILE: u64 = 1024 * 1024;
const MAX_UNTRACKED_TOTAL: u64 = 20 * 1024 * 1024;
const MAX_CHANGES: usize = 500;

/// A created working copy.
#[derive(Debug)]
pub struct Created {
    /// Directory of the copy.
    pub path: PathBuf,
    /// HEAD commit the copy started from.
    pub base_sha: String,
    /// Tree of the copy right before the agent started (the baseline for the diff).
    pub baseline_tree: String,
    /// What could not be carried over, in words.
    pub notes: Vec<String>,
}

fn git(
    dir: &Path,
    hooks_off: &Path,
    args: &[&str],
    input: Option<&[u8]>,
) -> Result<Vec<u8>, String> {
    use std::io::Write;
    let mut cmd = Command::new("git");
    cmd.arg("-c")
        .arg(format!("core.hooksPath={}", hooks_off.display()))
        .args([
            "-c",
            "core.fsmonitor=false",
            "-c",
            "core.quotepath=off",
            "-c",
            "protocol.ext.allow=never",
        ])
        .args(args)
        .current_dir(dir)
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_OPTIONAL_LOCKS", "0")
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .env_remove("GIT_DIR")
        .env_remove("GIT_WORK_TREE")
        .env_remove("GIT_INDEX_FILE")
        .stdin(if input.is_some() {
            Stdio::piped()
        } else {
            Stdio::null()
        })
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let mut child = cmd.spawn().map_err(|_| "git is not available".to_owned())?;
    if let (Some(data), Some(mut stdin)) = (input, child.stdin.take()) {
        let data = data.to_vec();
        let writer = std::thread::spawn(move || {
            let _ = stdin.write_all(&data);
        });
        let out = child
            .wait_with_output()
            .map_err(|_| "git did not finish".to_owned())?;
        let _ = writer.join();
        return finish(&out, args);
    }
    let out = child
        .wait_with_output()
        .map_err(|_| "git did not finish".to_owned())?;
    finish(&out, args)
}

fn finish(out: &std::process::Output, args: &[&str]) -> Result<Vec<u8>, String> {
    if out.status.success() {
        return Ok(out.stdout.clone());
    }
    let err: String = String::from_utf8_lossy(&out.stderr)
        .lines()
        .next()
        .unwrap_or("")
        .chars()
        .take(200)
        .collect();
    Err(format!(
        "git {} failed: {err}",
        args.first().copied().unwrap_or("")
    ))
}

fn text(v: &[u8]) -> String {
    String::from_utf8_lossy(v).trim().to_owned()
}

fn hooks_dir(scratch: &Path) -> Result<PathBuf, String> {
    let d = scratch.join("no-hooks");
    std::fs::create_dir_all(&d).map_err(|_| "the scratch directory is not writable".to_owned())?;
    Ok(d)
}

/// Creates the working copy for `id` from the repository at `root` (which must be the repository's top level).
pub fn create(root: &Path, scratch: &Path, id: &str) -> Result<Created, String> {
    let hooks = hooks_dir(scratch)?;
    let top = text(
        &git(root, &hooks, &["rev-parse", "--show-toplevel"], None)
            .map_err(|_| "the workspace root is not a Git repository".to_owned())?,
    );
    let same = std::fs::canonicalize(&top).ok() == std::fs::canonicalize(root).ok();
    if !same {
        return Err(
            "isolation needs the workspace root to be the top level of its Git repository".into(),
        );
    }
    if !git(root, &hooks, &["ls-files", "-u"], None)?.is_empty() {
        return Err("the repository has unresolved merge conflicts; resolve them before starting an isolated agent".into());
    }
    let base_sha = text(
        &git(root, &hooks, &["rev-parse", "--verify", "HEAD"], None)
            .map_err(|_| "the repository has no commits".to_owned())?,
    );
    let path = scratch.join("worktrees").join(id);
    std::fs::create_dir_all(path.parent().unwrap_or(scratch))
        .map_err(|_| "the scratch directory is not writable".to_owned())?;
    let p = path.to_string_lossy().into_owned();
    git(
        root,
        &hooks,
        &["worktree", "add", "--detach", &p, "HEAD"],
        None,
    )?;
    match populate(root, &path, &hooks) {
        Ok((baseline_tree, notes)) => Ok(Created {
            path,
            base_sha,
            baseline_tree,
            notes,
        }),
        Err(e) => {
            let _ = remove(root, &path, scratch);
            Err(e)
        }
    }
}

fn populate(root: &Path, wt: &Path, hooks: &Path) -> Result<(String, Vec<String>), String> {
    let mut notes = Vec::new();
    let diff = git(
        root,
        hooks,
        &[
            "diff",
            "HEAD",
            "--binary",
            "--full-index",
            "--no-color",
            "--no-ext-diff",
            "--no-textconv",
        ],
        None,
    )?;
    if !diff.is_empty() {
        git(
            wt,
            hooks,
            &["apply", "--whitespace=nowarn", "--binary", "-"],
            Some(&diff),
        )
        .map_err(|_| {
            "the uncommitted changes could not be carried into the isolated copy".to_owned()
        })?;
    }
    let listed = git(
        root,
        hooks,
        &["ls-files", "--others", "--exclude-standard", "-z"],
        None,
    )?;
    let (mut count, mut total, mut skipped) = (0usize, 0u64, 0usize);
    for rel in listed.split(|b| *b == 0).filter(|s| !s.is_empty()) {
        let rel = String::from_utf8_lossy(rel).into_owned();
        if rel.split('/').any(|c| c == ".." || c.is_empty()) || Path::new(&rel).is_absolute() {
            skipped += 1;
            continue;
        }
        let src = root.join(&rel);
        let Ok(meta) = std::fs::symlink_metadata(&src) else {
            continue;
        };
        if !meta.is_file()
            || meta.len() > MAX_UNTRACKED_FILE
            || count >= MAX_UNTRACKED_FILES
            || total + meta.len() > MAX_UNTRACKED_TOTAL
        {
            skipped += 1;
            continue;
        }
        let dst = wt.join(&rel);
        if let Some(parent) = dst.parent() {
            std::fs::create_dir_all(parent)
                .map_err(|_| "the isolated copy is not writable".to_owned())?;
        }
        std::fs::copy(&src, &dst)
            .map_err(|_| "an untracked file could not be copied".to_owned())?;
        count += 1;
        total += meta.len();
    }
    if skipped > 0 {
        notes.push(format!("{skipped} untracked file(s) were not copied (links, files over 1 MiB, or more than 500 files / 20 MiB); the agent does not see them."));
    }
    git(wt, hooks, &["add", "-A"], None)?;
    let tree = text(&git(wt, hooks, &["write-tree"], None)?);
    Ok((tree, notes))
}

/// The changes made in the copy since `baseline_tree`: `[{path, status: M|A|D, added, removed, binary}]`, bounded.
pub fn capture(wt: &Path, scratch: &Path, baseline_tree: &str) -> Result<Value, String> {
    let hooks = hooks_dir(scratch)?;
    git(wt, &hooks, &["add", "-A"], None)?;
    let status = git(
        wt,
        &hooks,
        &[
            "diff",
            "--cached",
            "--name-status",
            "-z",
            "--no-renames",
            baseline_tree,
        ],
        None,
    )?;
    let numstat = git(
        wt,
        &hooks,
        &[
            "diff",
            "--cached",
            "--numstat",
            "-z",
            "--no-renames",
            baseline_tree,
        ],
        None,
    )?;
    let mut parts = status.split(|b| *b == 0).filter(|s| !s.is_empty());
    let mut files = Vec::new();
    while let (Some(s), Some(p)) = (parts.next(), parts.next()) {
        files.push((
            String::from_utf8_lossy(s).into_owned(),
            String::from_utf8_lossy(p).into_owned(),
        ));
    }
    let counts: Vec<(String, String, String)> = numstat
        .split(|b| *b == 0)
        .filter(|s| !s.is_empty())
        .filter_map(|e| {
            let e = String::from_utf8_lossy(e).into_owned();
            let mut it = e.splitn(3, '\t');
            Some((
                it.next()?.to_owned(),
                it.next()?.to_owned(),
                it.next()?.to_owned(),
            ))
        })
        .collect();
    let truncated = files.len() > MAX_CHANGES;
    let changes: Vec<Value> = files
        .iter()
        .take(MAX_CHANGES)
        .map(|(s, p)| {
            let c = counts.iter().find(|(_, _, cp)| cp == p);
            let binary = c.is_some_and(|(a, _, _)| a == "-");
            json!({"path": p, "status": s, "added": c.and_then(|(a, _, _)| a.parse::<u64>().ok()), "removed": c.and_then(|(_, r, _)| r.parse::<u64>().ok()), "binary": binary})
        })
        .collect();
    Ok(json!({"files": changes, "truncated": truncated, "total": files.len()}))
}

/// Removes the working copy and its Git registration.
pub fn remove(root: &Path, wt: &Path, scratch: &Path) -> Result<(), String> {
    let hooks = hooks_dir(scratch)?;
    let p = wt.to_string_lossy().into_owned();
    let removed = git(root, &hooks, &["worktree", "remove", "--force", &p], None);
    if removed.is_err() && wt.exists() {
        std::fs::remove_dir_all(wt)
            .map_err(|_| "the isolated copy could not be removed".to_owned())?;
    }
    let _ = git(root, &hooks, &["worktree", "prune"], None);
    Ok(())
}

/// Returns the copy to `baseline_tree`: tracked files, the index and untracked files all match it again.
pub fn reset(wt: &Path, scratch: &Path, baseline_tree: &str) -> Result<(), String> {
    let hooks = hooks_dir(scratch)?;
    git(
        wt,
        &hooks,
        &["read-tree", "--reset", "-u", baseline_tree],
        None,
    )?;
    git(wt, &hooks, &["clean", "-fdq"], None)?;
    Ok(())
}

/// Applies a unified diff to the copy (all or nothing) and returns the paths it touches.
pub fn apply_patch(wt: &Path, scratch: &Path, patch: &[u8]) -> Result<Vec<String>, String> {
    let hooks = hooks_dir(scratch)?;
    git(
        wt,
        &hooks,
        &["apply", "--check", "--whitespace=nowarn", "-"],
        Some(patch),
    )
    .map_err(|_| "the patch does not apply to the experiment copy".to_owned())?;
    let names = git(wt, &hooks, &["apply", "--numstat", "-z", "-"], Some(patch))?;
    git(
        wt,
        &hooks,
        &["apply", "--whitespace=nowarn", "-"],
        Some(patch),
    )?;
    Ok(names
        .split(|b| *b == 0)
        .filter(|e| !e.is_empty())
        .filter_map(|e| {
            String::from_utf8_lossy(e)
                .splitn(3, '\t')
                .nth(2)
                .map(str::to_owned)
        })
        .collect())
}
