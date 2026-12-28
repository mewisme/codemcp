//! Isolated working copies for experiments: a detached Git worktree in private storage, outside the project.
//!
//! The copy starts from HEAD plus the live working tree (tracked changes and untracked, non-ignored files), so an
//! experiment sees what the user sees; what could not be captured is reported as a note, never ignored. The user's index,
//! branches and files are never touched. The copy can be reset to the tree it started from.

use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{Receiver, RecvTimeoutError, channel};
use std::time::{Duration, Instant};

const MAX_UNTRACKED_FILES: usize = 500;
const MAX_UNTRACKED_FILE: u64 = 1024 * 1024;
const MAX_UNTRACKED_TOTAL: u64 = 20 * 1024 * 1024;
/// Time to remove what a stopped `create` left behind.
const CLEANUP: Duration = Duration::from_secs(30);
/// Time a directory may stay in use after the processes in it were killed.
const RELEASE: Duration = Duration::from_secs(5);
/// Longest pause between two looks at a running Git process.
const POLL: Duration = Duration::from_millis(20);

/// Why a step on a copy did not finish.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Error {
    /// It cannot be done; the text says why.
    Refused(String),
    /// The caller cancelled it.
    Cancelled,
    /// It ran longer than its limit.
    TimedOut,
}

impl std::fmt::Display for Error {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(match self {
            Self::Refused(m) => m,
            Self::Cancelled => "the isolated copy was cancelled",
            Self::TimedOut => "git took too long on the isolated copy and was stopped",
        })
    }
}

impl std::error::Error for Error {}

impl From<&str> for Error {
    fn from(m: &str) -> Self {
        Self::Refused(m.to_owned())
    }
}

type Result<T> = std::result::Result<T, Error>;

/// Replaces the reason of a refusal; a cancelled or timed-out step stays what it is.
trait Explain<T> {
    fn or_refuse(self, message: &str) -> Result<T>;
}

impl<T> Explain<T> for Result<T> {
    fn or_refuse(self, message: &str) -> Self {
        self.map_err(|e| match e {
            Error::Refused(_) => message.into(),
            stopped => stopped,
        })
    }
}

/// When a step has to stop. Clones share the cancellation.
#[derive(Debug, Clone)]
pub struct Limits {
    deadline: Instant,
    cancelled: Arc<AtomicBool>,
}

impl Limits {
    /// Everything has to end within `timeout` from now.
    pub fn new(timeout: Duration) -> Self {
        Self {
            deadline: Instant::now() + timeout,
            cancelled: Arc::default(),
        }
    }

    /// Stops the running step soon, and every later one at once.
    pub fn cancel(&self) {
        self.cancelled.store(true, Ordering::Relaxed);
    }

    fn check(&self) -> Result<()> {
        if self.cancelled.load(Ordering::Relaxed) {
            return Err(Error::Cancelled);
        }
        if Instant::now() >= self.deadline {
            return Err(Error::TimedOut);
        }
        Ok(())
    }
}

/// A created working copy.
#[derive(Debug)]
pub struct Created {
    /// Directory of the copy.
    pub path: PathBuf,
    /// HEAD commit the copy started from.
    pub base_sha: String,
    /// Tree of the copy as it was created, which `reset` returns to.
    pub baseline_tree: String,
    /// What could not be carried over, in words.
    pub notes: Vec<String>,
}

/// How Git is run for one step: without hooks and without the machine's settings, except those that decide what the files of
/// a checkout look like. Without them a copy would differ from the workspace it stands for.
struct Git<'a> {
    config: Vec<String>,
    limits: &'a Limits,
}

impl<'a> Git<'a> {
    fn open(dir: &Path, scratch: &Path, limits: &'a Limits) -> Result<Self> {
        let hooks = scratch.join("no-hooks");
        std::fs::create_dir_all(&hooks).map_err(|_| "the scratch directory is not writable")?;
        let mut git = Self {
            config: vec![
                format!("core.hooksPath={}", hooks.display()),
                "core.fsmonitor=false".into(),
                "core.quotepath=off".into(),
                "protocol.ext.allow=never".into(),
                "log.showSignature=false".into(),
            ],
            limits,
        };
        let mut cmd = git.command(dir);
        cmd.env_remove("GIT_CONFIG_NOSYSTEM").args([
            "config",
            "-z",
            "--get-regexp",
            r"^core\.(autocrlf|eol|symlinks|longpaths)$",
        ]);
        // Exit status 1: none is set. Outside a repository the steps that follow say so.
        let (ok, out, _) = git.wait(cmd, None)?;
        if ok {
            // Later entries win in Git's own order, so they are passed on in that order.
            // An entry without a value is a plain `key`, which means true.
            git.config.extend(
                String::from_utf8_lossy(&out)
                    .split_terminator('\0')
                    .map(|entry| entry.replacen('\n', "=", 1)),
            );
        }
        // The check protects the user's files from a conversion that cannot be undone; in a copy it could only refuse work.
        git.config.push("core.safecrlf=false".into());
        Ok(git)
    }

    fn command(&self, dir: &Path) -> Command {
        let mut cmd = Command::new("git");
        for c in &self.config {
            cmd.arg("-c").arg(c);
        }
        cmd.current_dir(dir)
            .env("GIT_TERMINAL_PROMPT", "0")
            .env("GIT_OPTIONAL_LOCKS", "0")
            .env("GIT_CONFIG_NOSYSTEM", "1")
            // A partial clone would otherwise start the program its remote names to fetch a missing object.
            .env("GIT_NO_LAZY_FETCH", "1")
            .env("GIT_ALLOW_PROTOCOL", "none")
            .env_remove("GIT_DIR")
            .env_remove("GIT_WORK_TREE")
            .env_remove("GIT_INDEX_FILE");
        cmd
    }

    fn run(&self, dir: &Path, args: &[&str], input: Option<&[u8]>) -> Result<Vec<u8>> {
        let mut cmd = self.command(dir);
        cmd.args(args);
        let (ok, out, err) = self.wait(cmd, input)?;
        if ok {
            return Ok(out);
        }
        let err = String::from_utf8_lossy(&err);
        let reason: String = err.lines().next().unwrap_or("").chars().take(200).collect();
        Err(Error::Refused(format!(
            "git {} failed: {reason}",
            args.first().copied().unwrap_or("")
        )))
    }

    /// Runs `cmd` to its end, or kills it when the limits say so: whether it succeeded, and its two outputs.
    fn wait(&self, mut cmd: Command, input: Option<&[u8]>) -> Result<(bool, Vec<u8>, Vec<u8>)> {
        self.limits.check()?;
        #[cfg(unix)]
        std::os::unix::process::CommandExt::process_group(&mut cmd, 0);
        let mut child = cmd
            .stdin(if input.is_some() {
                Stdio::piped()
            } else {
                Stdio::null()
            })
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(|_| "git is not available")?;
        if let (Some(data), Some(mut stdin)) = (input, child.stdin.take()) {
            let data = data.to_vec();
            std::thread::spawn(move || {
                let _ = stdin.write_all(&data);
            });
        }
        let out = drain(child.stdout.take());
        let err = drain(child.stderr.take());
        // The outputs end when Git does; then its exit status is there almost at once.
        let done = self
            .receive(&out)
            .and_then(|o| Ok((o, self.receive(&err)?)))
            .and_then(|(o, e)| {
                loop {
                    match child.try_wait() {
                        Ok(Some(status)) => return Ok((status.success(), o, e)),
                        Ok(None) => self.limits.check()?,
                        Err(_) => return Err("git did not finish".into()),
                    }
                    std::thread::sleep(Duration::from_millis(1));
                }
            });
        if done.is_err() {
            kill_tree(&mut child);
        }
        done
    }

    fn receive(&self, from: &Receiver<Vec<u8>>) -> Result<Vec<u8>> {
        loop {
            match from.recv_timeout(POLL) {
                Ok(data) => return Ok(data),
                Err(RecvTimeoutError::Timeout) => self.limits.check()?,
                Err(RecvTimeoutError::Disconnected) => return Err("git did not finish".into()),
            }
        }
    }
}

/// Kills Git and the filter programs it started: one that lives on would keep the copy's directory in use.
fn kill_tree(child: &mut Child) {
    let id = child.id().to_string();
    #[cfg(windows)]
    let mut killer = {
        let root = std::env::var_os("SystemRoot").unwrap_or_else(|| r"C:\Windows".into());
        let mut cmd = Command::new(Path::new(&root).join(r"System32\taskkill.exe"));
        cmd.args(["/T", "/F", "/PID", &id]);
        cmd
    };
    #[cfg(unix)]
    let mut killer = {
        let mut cmd = Command::new("kill");
        cmd.args(["-KILL", "--", &format!("-{id}")]);
        cmd
    };
    let _ = killer
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status();
    let _ = child.kill();
    let _ = child.wait();
}

/// Reads a pipe to its end on its own thread, so that a full pipe never blocks Git and a stopped step never waits for one.
fn drain(pipe: Option<impl Read + Send + 'static>) -> Receiver<Vec<u8>> {
    let (tx, rx) = channel();
    std::thread::spawn(move || {
        let mut data = Vec::new();
        if let Some(mut p) = pipe {
            let _ = p.read_to_end(&mut data);
        }
        let _ = tx.send(data);
    });
    rx
}

fn text(v: &[u8]) -> String {
    String::from_utf8_lossy(v).trim().to_owned()
}

/// Creates the working copy for `id` from the repository at `root` (which must be the repository's top level).
pub fn create(root: &Path, scratch: &Path, id: &str, limits: &Limits) -> Result<Created> {
    let git = Git::open(root, scratch, limits)?;
    let top = text(
        &git.run(root, &["rev-parse", "--show-toplevel"], None)
            .or_refuse("the workspace root is not a Git repository")?,
    );
    let same = std::fs::canonicalize(&top).ok() == std::fs::canonicalize(root).ok();
    if !same {
        return Err(
            "isolation needs the workspace root to be the top level of its Git repository".into(),
        );
    }
    if !git.run(root, &["ls-files", "-u"], None)?.is_empty() {
        return Err("the repository has unresolved merge conflicts; resolve them before preparing an experiment".into());
    }
    let base_sha = text(
        &git.run(root, &["rev-parse", "--verify", "HEAD"], None)
            .or_refuse("the repository has no commits")?,
    );
    let path = scratch.join("worktrees").join(id);
    std::fs::create_dir_all(path.parent().unwrap_or(scratch))
        .map_err(|_| "the scratch directory is not writable")?;
    let p = path.to_string_lossy().into_owned();
    let made = git
        .run(root, &["worktree", "add", "--detach", &p, "HEAD"], None)
        .and_then(|_| populate(&git, root, &path));
    match made {
        Ok((baseline_tree, notes)) => Ok(Created {
            path,
            base_sha,
            baseline_tree,
            notes,
        }),
        Err(e) => {
            // Its own time: a step that was stopped must not leave a half-made copy registered with the repository.
            let _ = remove(root, &path, scratch, &Limits::new(CLEANUP));
            Err(e)
        }
    }
}

fn populate(git: &Git<'_>, root: &Path, wt: &Path) -> Result<(String, Vec<String>)> {
    let mut notes = Vec::new();
    let diff = git.run(
        root,
        &[
            "diff",
            "HEAD",
            "--binary",
            "--full-index",
            "--no-color",
            "--no-ext-diff",
            "--no-textconv",
            // looking for changes inside a submodule runs the filter programs that submodule configures
            "--submodule=short",
            "--ignore-submodules=dirty",
            "--src-prefix=a/",
            "--dst-prefix=b/",
        ],
        None,
    )?;
    if !diff.is_empty() {
        git.run(
            wt,
            &["apply", "--whitespace=nowarn", "--binary", "-"],
            Some(&diff),
        )
        .or_refuse("the uncommitted changes could not be carried into the isolated copy")?;
    }
    let listed = git.run(
        root,
        &["ls-files", "--others", "--exclude-standard", "-z"],
        None,
    )?;
    let (mut count, mut total, mut skipped) = (0usize, 0u64, 0usize);
    for rel in listed.split(|b| *b == 0).filter(|s| !s.is_empty()) {
        git.limits.check()?;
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
            std::fs::create_dir_all(parent).map_err(|_| "the isolated copy is not writable")?;
        }
        std::fs::copy(&src, &dst).map_err(|_| "an untracked file could not be copied")?;
        count += 1;
        total += meta.len();
    }
    if skipped > 0 {
        notes.push(format!("{skipped} untracked file(s) were not copied (links, files over 1 MiB, or more than 500 files / 20 MiB); the experiment does not see them."));
    }
    git.run(wt, &["add", "-A"], None)?;
    let tree = text(&git.run(wt, &["write-tree"], None)?);
    Ok((tree, notes))
}

/// Removes the working copy and its Git registration, also of a copy that was not finished.
pub fn remove(root: &Path, wt: &Path, scratch: &Path, limits: &Limits) -> Result<()> {
    let git = Git::open(root, scratch, limits)?;
    let p = wt.to_string_lossy().into_owned();
    // Twice: a copy whose creation was stopped is still locked.
    let args = ["worktree", "remove", "--force", "--force", &p];
    if git.run(root, &args, None).is_err() {
        // Windows lets go of the files of a killed process a moment after it is gone.
        let until = Instant::now() + RELEASE;
        while wt.exists() && std::fs::remove_dir_all(wt).is_err() {
            limits.check()?;
            if Instant::now() >= until {
                return Err("the isolated copy could not be removed".into());
            }
            std::thread::sleep(POLL);
        }
        let _ = git.run(root, &["worktree", "unlock", &p], None);
    }
    let _ = git.run(root, &["worktree", "prune"], None);
    Ok(())
}

/// Returns the copy to `baseline_tree`: tracked files, the index and all other files, ignored build output included, match it
/// again.
pub fn reset(wt: &Path, scratch: &Path, baseline_tree: &str, limits: &Limits) -> Result<()> {
    let git = Git::open(wt, scratch, limits)?;
    // What an experiment ran may have broken the copy: Git would then find a repository around it, which is not ours to reset.
    let top = text(&git.run(wt, &["rev-parse", "--show-toplevel"], None)?);
    if std::fs::canonicalize(&top).ok() != std::fs::canonicalize(wt).ok() {
        return Err("the isolated copy is no longer a Git working tree".into());
    }
    // One step at a time works on a copy, so a lock found here belongs to a Git process that was stopped.
    let git_dir = text(&git.run(wt, &["rev-parse", "--absolute-git-dir"], None)?);
    let _ = std::fs::remove_file(Path::new(&git_dir).join("index.lock"));
    git.run(wt, &["read-tree", "--reset", "-u", baseline_tree], None)?;
    git.run(wt, &["clean", "-ffdqx"], None)?;
    Ok(())
}

/// Applies a unified diff to the copy (all or nothing) and returns the paths it touches.
pub fn apply_patch(
    wt: &Path,
    scratch: &Path,
    patch: &[u8],
    limits: &Limits,
) -> Result<Vec<String>> {
    let git = Git::open(wt, scratch, limits)?;
    git.run(
        wt,
        &["apply", "--check", "--whitespace=nowarn", "-"],
        Some(patch),
    )
    .or_refuse("the patch does not apply to the experiment copy")?;
    let names = git.run(wt, &["apply", "--numstat", "-z", "-"], Some(patch))?;
    git.run(wt, &["apply", "--whitespace=nowarn", "-"], Some(patch))?;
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
