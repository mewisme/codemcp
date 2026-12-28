//! The STDIO server process: no shell, scrubbed environment, whole-tree termination and bounded stderr.
//!
//! On Windows the child is created suspended, put into a kill-on-close job and only then resumed, so no descendant can
//! escape. On Unix it leads its own process group. `.cmd`/`.bat` launchers (such as `npx`) are resolved to their full
//! path here; the standard library then escapes their arguments for `cmd.exe` and refuses what it cannot escape.

// Job objects, thread resumption and process groups have no safe API; every block states why it is sound.
#![allow(unsafe_code)]

use std::collections::VecDeque;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Arc, Mutex, PoisonError};
use std::time::Duration;

use tokio::io::AsyncReadExt;
use tokio::process::{ChildStdin, ChildStdout, Command};
use tokio_util::sync::CancellationToken;

use crate::{Secretish, UpstreamError};

/// Bytes of stderr retained.
const STDERR_RING: usize = 32 * 1024;

#[cfg(windows)]
const INHERITED: &[&str] = &[
    "APPDATA",
    "ComSpec",
    "HOMEDRIVE",
    "HOMEPATH",
    "LOCALAPPDATA",
    "NUMBER_OF_PROCESSORS",
    "PATH",
    "PATHEXT",
    "PROCESSOR_ARCHITECTURE",
    "ProgramData",
    "ProgramFiles",
    "ProgramFiles(x86)",
    "SystemDrive",
    "SystemRoot",
    "TEMP",
    "TMP",
    "USERPROFILE",
    "windir",
];
#[cfg(not(windows))]
const INHERITED: &[&str] = &[
    "HOME", "LANG", "LC_ALL", "LC_CTYPE", "LOGNAME", "PATH", "TMPDIR", "USER",
];

/// The stderr ring.
#[derive(Clone, Default)]
pub(crate) struct Stderr(Arc<Mutex<VecDeque<u8>>>);

impl Stderr {
    pub(crate) fn text(&self) -> String {
        let ring = self.0.lock().unwrap_or_else(PoisonError::into_inner);
        let (a, b) = ring.as_slices();
        String::from_utf8_lossy(&[a, b].concat()).into_owned()
    }

    fn push(&self, chunk: &[u8]) {
        let mut ring = self.0.lock().unwrap_or_else(PoisonError::into_inner);
        ring.extend(chunk);
        let excess = ring.len().saturating_sub(STDERR_RING);
        ring.drain(..excess);
    }
}

/// Ownership of the process tree. Dropping it kills the tree.
pub(crate) struct Tree {
    #[cfg(windows)]
    job: std::os::windows::io::OwnedHandle,
    /// `None` once the leader was reaped and its group killed: the number may then name another group.
    #[cfg(unix)]
    group: Mutex<Option<i32>>,
}

impl Tree {
    /// Kills what is left after the direct child was reaped. Later kills do nothing.
    fn finish(&self) {
        #[cfg(windows)]
        self.kill();
        #[cfg(unix)]
        {
            let mut group = self.group.lock().unwrap_or_else(PoisonError::into_inner);
            Self::signal(group.take());
        }
    }

    #[cfg(unix)]
    fn signal(group: Option<i32>) {
        if let Some(group) = group {
            // SAFETY: signalling the process group created for this child.
            unsafe {
                libc::killpg(group, libc::SIGKILL);
            }
        }
    }

    fn kill(&self) {
        #[cfg(windows)]
        {
            use std::os::windows::io::AsRawHandle;
            // SAFETY: the job handle is owned by `self`; terminating an empty job is harmless.
            unsafe {
                windows_sys::Win32::System::JobObjects::TerminateJobObject(
                    self.job.as_raw_handle(),
                    1,
                )
            };
        }
        #[cfg(unix)]
        {
            // Held while signalling, so that the group cannot be given up in between.
            let group = self.group.lock().unwrap_or_else(PoisonError::into_inner);
            Self::signal(*group);
        }
    }
}

impl Drop for Tree {
    fn drop(&mut self) {
        self.kill();
    }
}

/// A started server.
pub(crate) struct Spawned {
    pub(crate) stdin: ChildStdin,
    pub(crate) stdout: ChildStdout,
    pub(crate) stderr: Stderr,
    pub(crate) guard: Guard,
}

/// Controls the tree after the pipes were handed to the transport.
pub(crate) struct Guard {
    tree: Arc<Tree>,
    /// Cancelled once the direct child exited (the rest of its tree is then killed).
    pub(crate) exited: CancellationToken,
}

impl Guard {
    /// Waits up to `grace` for the server to exit on its own, then kills the tree.
    pub(crate) async fn shutdown(&self, grace: Duration) {
        let _ = tokio::time::timeout(grace, self.exited.cancelled()).await;
        self.tree.kill();
        let _ = tokio::time::timeout(Duration::from_secs(5), self.exited.cancelled()).await;
    }
}

impl Drop for Guard {
    fn drop(&mut self) {
        // The exit watcher holds the other reference; kill now rather than when it lets go.
        self.tree.kill();
    }
}

fn unavailable(message: impl Into<String>) -> UpstreamError {
    UpstreamError::Unavailable(message.into())
}

/// Finds the program without letting the OS search the working directory.
fn resolve(command: &str, cwd: &Path, search: Option<&std::ffi::OsStr>) -> Option<PathBuf> {
    let candidate = |base: PathBuf| -> Option<PathBuf> {
        #[cfg(windows)]
        {
            let executable = base.extension().is_some_and(|e| {
                ["exe", "com", "cmd", "bat"]
                    .iter()
                    .any(|x| e.eq_ignore_ascii_case(x))
            });
            if executable && base.is_file() {
                return Some(base);
            }
            ["exe", "com", "cmd", "bat"].iter().find_map(|ext| {
                let mut name = base.clone().into_os_string();
                name.push(".");
                name.push(ext);
                let path = PathBuf::from(name);
                path.is_file().then_some(path)
            })
        }
        #[cfg(not(windows))]
        {
            base.is_file().then_some(base)
        }
    };
    if command.contains(['/', '\\']) {
        return candidate(cwd.join(command));
    }
    std::env::split_paths(search?)
        .filter(|dir| dir.is_absolute())
        .find_map(|dir| candidate(dir.join(command)))
}

/// Starts the server. Must run inside a Tokio runtime.
pub(crate) fn spawn(
    command: &str,
    args: &[String],
    env: &[(String, Secretish)],
    cwd: &Path,
) -> Result<Spawned, UpstreamError> {
    for (name, value) in env {
        if name.is_empty() || name.contains(['=', '\0']) || value.expose().contains('\0') {
            return Err(UpstreamError::Blocked("invalid environment entry".into()));
        }
    }
    if command.is_empty() || !cwd.is_dir() {
        return Err(unavailable(
            "command is empty or working directory is missing",
        ));
    }
    let same_name = |a: &str, b: &str| {
        if cfg!(windows) {
            a.eq_ignore_ascii_case(b)
        } else {
            a == b
        }
    };
    let search = env
        .iter()
        .find(|(name, _)| same_name(name, "PATH"))
        .map(|(_, value)| std::ffi::OsString::from(value.expose()))
        .or_else(|| std::env::var_os("PATH"));
    let program =
        resolve(command, cwd, search.as_deref()).ok_or_else(|| unavailable("command not found"))?;

    let mut process = Command::new(program);
    process
        .args(args)
        .current_dir(cwd)
        .env_clear()
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    for name in INHERITED {
        if let Some(value) = std::env::var_os(name) {
            process.env(name, value);
        }
    }
    for (name, value) in env {
        process.env(name, value.expose());
    }
    #[cfg(windows)]
    {
        use windows_sys::Win32::System::Threading::{CREATE_NO_WINDOW, CREATE_SUSPENDED};
        // A batch script or `cmd.exe` in the tree must not run a program just because it lies in the working directory.
        // Set last, so no definition can turn it off.
        process.env("NoDefaultCurrentDirectoryInExePath", "1");
        process.creation_flags(CREATE_SUSPENDED | CREATE_NO_WINDOW);
    }
    #[cfg(unix)]
    process.process_group(0);

    let mut child = process
        .spawn()
        .map_err(|e| unavailable(format!("could not start the command: {}", e.kind())))?;
    let tree = Arc::new(contain(&child).map_err(|e| unavailable(format!("containment: {e}")))?);
    let (Some(stdin), Some(stdout), Some(mut errors)) =
        (child.stdin.take(), child.stdout.take(), child.stderr.take())
    else {
        return Err(unavailable("child pipes are missing"));
    };

    let stderr = Stderr::default();
    let sink = stderr.clone();
    tokio::spawn(async move {
        let mut chunk = [0u8; 4096];
        while let Ok(n @ 1..) = errors.read(&mut chunk).await {
            sink.push(&chunk[..n]);
        }
    });

    let exited = CancellationToken::new();
    let (done, owned) = (exited.clone(), tree.clone());
    tokio::spawn(async move {
        let _ = child.wait().await;
        // Descendants must not outlive the server, nor keep its pipes open.
        owned.finish();
        done.cancel();
    });
    Ok(Spawned {
        stdin,
        stdout,
        stderr,
        guard: Guard { tree, exited },
    })
}

#[cfg(windows)]
fn contain(child: &tokio::process::Child) -> std::io::Result<Tree> {
    use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
    use windows_sys::Win32::System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
        JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JobObjectExtendedLimitInformation,
        SetInformationJobObject,
    };

    let gone = || std::io::Error::other("the child is gone");
    let process = child.raw_handle().ok_or_else(gone)?;
    let pid = child.id().ok_or_else(gone)?;
    // SAFETY: no attributes and no name; the returned handle is checked and then owned.
    let job = unsafe { CreateJobObjectW(std::ptr::null(), std::ptr::null()) };
    if job.is_null() {
        return Err(std::io::Error::last_os_error());
    }
    // SAFETY: `job` is a valid handle owned by nobody else.
    let tree = Tree {
        job: unsafe { OwnedHandle::from_raw_handle(job) },
    };
    // SAFETY: an all-zero limit record is valid input.
    let mut limits: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = unsafe { std::mem::zeroed() };
    limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
    // SAFETY: valid job handle and a correctly sized record that outlives the call.
    let limited = unsafe {
        SetInformationJobObject(
            tree.job.as_raw_handle(),
            JobObjectExtendedLimitInformation,
            (&raw const limits).cast(),
            std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
        )
    };
    // SAFETY: both handles are valid; the child is still suspended.
    if limited == 0 || unsafe { AssignProcessToJobObject(tree.job.as_raw_handle(), process) } == 0 {
        // Dropping the child (kill_on_drop) removes the still suspended process.
        return Err(std::io::Error::last_os_error());
    }
    resume(pid)?;
    Ok(tree)
}

/// Resumes the threads of a process created suspended (it has exactly the initial one).
#[cfg(windows)]
fn resume(pid: u32) -> std::io::Result<()> {
    use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
    use windows_sys::Win32::Foundation::INVALID_HANDLE_VALUE;
    use windows_sys::Win32::System::Diagnostics::ToolHelp::{
        CreateToolhelp32Snapshot, TH32CS_SNAPTHREAD, THREADENTRY32, Thread32First, Thread32Next,
    };
    use windows_sys::Win32::System::Threading::{OpenThread, ResumeThread, THREAD_SUSPEND_RESUME};

    // SAFETY: a thread snapshot takes no pointers; the handle is checked before being owned.
    let snapshot = unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPTHREAD, 0) };
    if snapshot == INVALID_HANDLE_VALUE {
        return Err(std::io::Error::last_os_error());
    }
    // SAFETY: valid snapshot handle owned by nobody else.
    let snapshot = unsafe { OwnedHandle::from_raw_handle(snapshot) };
    // SAFETY: an all-zero entry is valid before `dwSize` is set.
    let mut entry: THREADENTRY32 = unsafe { std::mem::zeroed() };
    entry.dwSize = std::mem::size_of::<THREADENTRY32>() as u32;
    let mut resumed = false;
    // SAFETY: valid snapshot and a correctly sized out record.
    let mut more = unsafe { Thread32First(snapshot.as_raw_handle(), &mut entry) };
    while more != 0 {
        if entry.th32OwnerProcessID == pid {
            // SAFETY: plain open by id; the handle is checked before being owned.
            let thread = unsafe { OpenThread(THREAD_SUSPEND_RESUME, 0, entry.th32ThreadID) };
            if !thread.is_null() {
                // SAFETY: valid thread handle owned by nobody else.
                let thread = unsafe { OwnedHandle::from_raw_handle(thread) };
                // SAFETY: valid handle with suspend/resume access.
                resumed |= unsafe { ResumeThread(thread.as_raw_handle()) } != u32::MAX;
            }
        }
        // SAFETY: as above.
        more = unsafe { Thread32Next(snapshot.as_raw_handle(), &mut entry) };
    }
    if resumed {
        Ok(())
    } else {
        Err(std::io::Error::other("could not resume the child"))
    }
}

#[cfg(unix)]
fn contain(child: &tokio::process::Child) -> std::io::Result<Tree> {
    let pid = child
        .id()
        .and_then(|pid| i32::try_from(pid).ok())
        .ok_or_else(|| std::io::Error::other("the child is gone"))?;
    Ok(Tree {
        group: Mutex::new(Some(pid)),
    })
}

#[cfg(all(test, unix))]
mod tests {
    use super::{Mutex, Tree};
    use std::os::unix::process::{CommandExt, ExitStatusExt};
    use std::process::Command;

    #[test]
    fn a_finished_tree_kills_what_is_left_once_and_then_signals_nobody() {
        let start = || {
            Command::new("sleep")
                .arg("60")
                .process_group(0)
                .spawn()
                .unwrap()
        };
        let mut left = start();
        let tree = Tree {
            group: Mutex::new(Some(i32::try_from(left.id()).unwrap())),
        };
        tree.finish();
        assert_eq!(left.wait().unwrap().signal(), Some(libc::SIGKILL));
        assert_eq!(*tree.group.lock().unwrap(), None);

        // Every later way of ending the tree is without effect.
        let mut other = start();
        tree.kill();
        drop(tree);
        assert!(other.try_wait().unwrap().is_none());
        other.kill().unwrap();
        other.wait().unwrap();
    }
}
