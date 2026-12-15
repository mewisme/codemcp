//! Starts the browser with the Juggler pipe attached and owns its process tree.
//!
//! The browser reads commands from file descriptor 3 and writes replies to 4. On Unix the
//! descriptors are installed before `exec`; on Windows they travel as CRT descriptors through
//! `STARTUPINFO.lpReserved2`, the same blob the Microsoft C runtime parses at start-up.
#![allow(unsafe_code)]

use crate::error::{Error, Result};
use std::collections::BTreeMap;
use std::path::Path;
use tokio::fs::File;

/// What to start.
pub struct SpawnSpec<'a> {
    /// Browser executable.
    pub executable: &'a Path,
    /// Arguments after the executable.
    pub args: Vec<String>,
    /// Environment overrides on top of the parent's.
    pub env: BTreeMap<String, String>,
}

/// A running browser with its three pipes.
pub struct Spawned {
    /// Process handle used for liveness checks and tree termination.
    pub process: Process,
    /// Commands to the browser.
    pub write: File,
    /// Replies and events from the browser.
    pub read: File,
    /// Browser stdout, where the readiness line appears.
    pub stdout: File,
}

pub use imp::Process;

/// Starts the browser; the caller wires the pipes into a [`crate::conn::Connection`].
pub fn spawn(spec: &SpawnSpec<'_>) -> Result<Spawned> {
    imp::spawn(spec)
}

#[cfg(windows)]
mod imp {
    use super::{Error, File, Result, SpawnSpec};
    use std::os::windows::ffi::OsStrExt;
    use std::os::windows::io::FromRawHandle;
    use std::sync::Arc;
    use windows_sys::Win32::Foundation::{
        CloseHandle, GENERIC_READ, GENERIC_WRITE, HANDLE, HANDLE_FLAG_INHERIT, SetHandleInformation,
    };
    use windows_sys::Win32::Security::SECURITY_ATTRIBUTES;
    use windows_sys::Win32::Storage::FileSystem::{
        CreateFileW, FILE_SHARE_READ, FILE_SHARE_WRITE, OPEN_EXISTING,
    };
    use windows_sys::Win32::System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
        JOBOBJECT_BASIC_ACCOUNTING_INFORMATION, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
        JobObjectBasicAccountingInformation, JobObjectExtendedLimitInformation,
        QueryInformationJobObject, SetInformationJobObject, TerminateJobObject,
    };
    use windows_sys::Win32::System::Pipes::CreatePipe;
    use windows_sys::Win32::System::Threading::{
        CREATE_SUSPENDED, CREATE_UNICODE_ENVIRONMENT, CreateProcessW, GetExitCodeProcess,
        PROCESS_INFORMATION, ResumeThread, STARTF_USESTDHANDLES, STARTUPINFOW,
    };

    const FOPEN: u8 = 0x01;
    const FPIPE: u8 = 0x08;
    const FDEV: u8 = 0x40;
    const STILL_ACTIVE: u32 = 259;

    struct Owned(HANDLE);
    // SAFETY: a kernel handle is usable from any thread.
    unsafe impl Send for Owned {}
    unsafe impl Sync for Owned {}
    impl Drop for Owned {
        fn drop(&mut self) {
            // SAFETY: the handle is owned and closed exactly once.
            unsafe { CloseHandle(self.0) };
        }
    }

    /// The browser process and the kill-on-close job holding its whole tree.
    #[derive(Clone)]
    pub struct Process {
        pid: u32,
        process: Arc<Owned>,
        job: Arc<Owned>,
    }

    impl Process {
        /// Operating-system process id.
        pub fn id(&self) -> u32 {
            self.pid
        }

        /// `Some(exit code)` once the browser exited. A browser that restarts itself (a first run of a fresh headed
        /// profile does) hands its pipes to the new process inside the same job, so the browser lives as long as the
        /// job has an active process, not as long as the first process.
        pub fn try_wait(&self) -> Option<u32> {
            let mut code = 0u32;
            // SAFETY: valid process handle and out pointer.
            let ok = unsafe { GetExitCodeProcess(self.process.0, &mut code) };
            if ok == 0 || code == STILL_ACTIVE {
                return None;
            }
            (self.active_processes() == 0).then_some(code)
        }

        /// Processes of the browser tree that are still running.
        fn active_processes(&self) -> u32 {
            // SAFETY: an all-zero accounting record is a valid out buffer for the query.
            let mut info: JOBOBJECT_BASIC_ACCOUNTING_INFORMATION = unsafe { std::mem::zeroed() };
            // SAFETY: valid job handle, and an out buffer of exactly the size passed.
            let ok = unsafe {
                QueryInformationJobObject(
                    self.job.0,
                    JobObjectBasicAccountingInformation,
                    (&raw mut info).cast(),
                    std::mem::size_of::<JOBOBJECT_BASIC_ACCOUNTING_INFORMATION>() as u32,
                    std::ptr::null_mut(),
                )
            };
            if ok == 0 { 0 } else { info.ActiveProcesses }
        }

        /// Terminates the browser and every process it started.
        pub fn kill_tree(&self) {
            // SAFETY: valid job handle; terminating twice is harmless.
            unsafe { TerminateJobObject(self.job.0, 1) };
        }

        /// Resolves when the browser and its whole tree have exited.
        pub async fn wait(&self) {
            while self.try_wait().is_none() {
                tokio::time::sleep(std::time::Duration::from_millis(50)).await;
            }
        }
    }

    fn pipe(inherit: &SECURITY_ATTRIBUTES) -> Result<(HANDLE, HANDLE)> {
        let mut read: HANDLE = std::ptr::null_mut();
        let mut write: HANDLE = std::ptr::null_mut();
        // SAFETY: out pointers are valid; attributes outlive the call.
        if unsafe { CreatePipe(&mut read, &mut write, inherit, 0) } == 0 {
            return Err(Error::Io(format!(
                "CreatePipe: {}",
                std::io::Error::last_os_error()
            )));
        }
        Ok((read, write))
    }

    fn quote(arg: &str) -> String {
        if !arg.is_empty() && !arg.contains([' ', '\t', '"']) {
            return arg.to_owned();
        }
        let mut out = String::from("\"");
        let mut slashes = 0usize;
        for c in arg.chars() {
            match c {
                '\\' => slashes += 1,
                '"' => {
                    out.push_str(&"\\".repeat(slashes * 2 + 1));
                    out.push('"');
                    slashes = 0;
                }
                _ => {
                    out.push_str(&"\\".repeat(slashes));
                    out.push(c);
                    slashes = 0;
                }
            }
        }
        out.push_str(&"\\".repeat(slashes * 2));
        out.push('"');
        out
    }

    fn environment(spec: &SpawnSpec<'_>) -> Vec<u16> {
        let mut vars: std::collections::BTreeMap<String, (String, String)> =
            std::collections::BTreeMap::new();
        for (k, v) in std::env::vars() {
            vars.insert(k.to_uppercase(), (k, v));
        }
        for (k, v) in &spec.env {
            vars.insert(k.to_uppercase(), (k.clone(), v.clone()));
        }
        let mut block: Vec<u16> = Vec::new();
        for (_, (k, v)) in vars {
            block.extend(format!("{k}={v}").encode_utf16());
            block.push(0);
        }
        block.push(0);
        block
    }

    pub fn spawn(spec: &SpawnSpec<'_>) -> Result<super::Spawned> {
        let inherit = SECURITY_ATTRIBUTES {
            nLength: std::mem::size_of::<SECURITY_ATTRIBUTES>() as u32,
            lpSecurityDescriptor: std::ptr::null_mut(),
            bInheritHandle: 1,
        };
        let (stdout_r, stdout_w) = pipe(&inherit)?;
        let (cmd_r, cmd_w) = pipe(&inherit)?;
        let (rsp_r, rsp_w) = pipe(&inherit)?;
        // SAFETY: parent-side ends must not be inherited so pipe EOF works.
        unsafe {
            SetHandleInformation(stdout_r, HANDLE_FLAG_INHERIT, 0);
            SetHandleInformation(cmd_w, HANDLE_FLAG_INHERIT, 0);
            SetHandleInformation(rsp_r, HANDLE_FLAG_INHERIT, 0);
        }
        let nul_name: Vec<u16> = "NUL".encode_utf16().chain(std::iter::once(0)).collect();
        // SAFETY: valid NUL-terminated name and attributes.
        let nul_in = unsafe {
            CreateFileW(
                nul_name.as_ptr(),
                GENERIC_READ,
                FILE_SHARE_READ | FILE_SHARE_WRITE,
                &inherit,
                OPEN_EXISTING,
                0,
                std::ptr::null_mut(),
            )
        };
        // SAFETY: as above.
        let nul_out = unsafe {
            CreateFileW(
                nul_name.as_ptr(),
                GENERIC_WRITE,
                FILE_SHARE_READ | FILE_SHARE_WRITE,
                &inherit,
                OPEN_EXISTING,
                0,
                std::ptr::null_mut(),
            )
        };
        let child_handles = [nul_in, stdout_w, nul_out, cmd_r, rsp_w];
        let close_all = |extra: &[HANDLE]| {
            for h in child_handles.iter().chain(extra) {
                if !h.is_null() && *h as isize != -1 {
                    // SAFETY: handles created above, closed once.
                    unsafe { CloseHandle(*h) };
                }
            }
        };
        if nul_in as isize == -1 || nul_out as isize == -1 {
            let error = std::io::Error::last_os_error();
            close_all(&[stdout_r, cmd_w, rsp_r]);
            return Err(Error::Io(format!("open NUL: {error}")));
        }

        let flags = [
            FOPEN | FDEV,
            FOPEN | FPIPE,
            FOPEN | FDEV,
            FOPEN | FPIPE,
            FOPEN | FPIPE,
        ];
        let mut blob: Vec<u8> = Vec::new();
        blob.extend_from_slice(&(child_handles.len() as u32).to_le_bytes());
        blob.extend_from_slice(&flags);
        for h in child_handles {
            blob.extend_from_slice(&(h as usize).to_le_bytes());
        }

        let mut cmdline = quote(&spec.executable.to_string_lossy());
        for arg in &spec.args {
            cmdline.push(' ');
            cmdline.push_str(&quote(arg));
        }
        let mut cmdline: Vec<u16> = cmdline.encode_utf16().chain(std::iter::once(0)).collect();
        let application: Vec<u16> = spec
            .executable
            .as_os_str()
            .encode_wide()
            .chain(std::iter::once(0))
            .collect();
        let env = environment(spec);

        // SAFETY: zeroed STARTUPINFOW is the documented initial state.
        let mut startup: STARTUPINFOW = unsafe { std::mem::zeroed() };
        startup.cb = std::mem::size_of::<STARTUPINFOW>() as u32;
        startup.dwFlags = STARTF_USESTDHANDLES;
        startup.hStdInput = nul_in;
        startup.hStdOutput = stdout_w;
        startup.hStdError = nul_out;
        startup.cbReserved2 = blob.len() as u16;
        startup.lpReserved2 = blob.as_mut_ptr();
        // SAFETY: zeroed PROCESS_INFORMATION is an out parameter.
        let mut info: PROCESS_INFORMATION = unsafe { std::mem::zeroed() };

        // SAFETY: all pointers are valid for the call; the blob and strings outlive it.
        let created = unsafe {
            CreateProcessW(
                application.as_ptr(),
                cmdline.as_mut_ptr(),
                std::ptr::null(),
                std::ptr::null(),
                1,
                CREATE_UNICODE_ENVIRONMENT | CREATE_SUSPENDED,
                env.as_ptr().cast(),
                std::ptr::null(),
                &startup,
                &mut info,
            )
        };
        if created == 0 {
            let error = std::io::Error::last_os_error();
            close_all(&[stdout_r, cmd_w, rsp_r]);
            return Err(Error::Io(format!(
                "start {}: {error}",
                spec.executable.display()
            )));
        }

        // SAFETY: plain job-object FFI with a zeroed, correctly sized structure.
        let job = unsafe {
            let job = CreateJobObjectW(std::ptr::null(), std::ptr::null());
            if !job.is_null() {
                let mut limits: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
                limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
                SetInformationJobObject(
                    job,
                    JobObjectExtendedLimitInformation,
                    (&raw const limits).cast(),
                    std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
                );
                AssignProcessToJobObject(job, info.hProcess);
            }
            job
        };
        // SAFETY: the thread handle is valid; resume after the job assignment.
        unsafe {
            ResumeThread(info.hThread);
            CloseHandle(info.hThread);
        }
        close_all(&[]);
        if job.is_null() {
            // SAFETY: the process is ours; without a job it cannot be tree-killed.
            unsafe { windows_sys::Win32::System::Threading::TerminateProcess(info.hProcess, 1) };
            close_all(&[stdout_r, cmd_w, rsp_r]);
            return Err(Error::Io("CreateJobObject failed".into()));
        }

        let file = |h: HANDLE| {
            // SAFETY: the handle is owned by exactly one File from here on.
            File::from_std(unsafe { std::fs::File::from_raw_handle(h.cast()) })
        };
        Ok(super::Spawned {
            process: Process {
                pid: info.dwProcessId,
                process: Arc::new(Owned(info.hProcess)),
                job: Arc::new(Owned(job)),
            },
            write: file(cmd_w),
            read: file(rsp_r),
            stdout: file(stdout_r),
        })
    }
}

#[cfg(unix)]
mod imp {
    use super::{Error, File, Result, SpawnSpec};
    use std::os::fd::{FromRawFd, RawFd};
    use std::os::unix::process::CommandExt;
    use std::sync::{Arc, Mutex};

    /// The browser process; it leads its own process group so the tree can be signalled.
    #[derive(Clone)]
    pub struct Process {
        pid: u32,
        child: Arc<Mutex<std::process::Child>>,
    }

    impl Process {
        /// Operating-system process id.
        pub fn id(&self) -> u32 {
            self.pid
        }

        /// `Some(exit code)` once the browser exited.
        pub fn try_wait(&self) -> Option<u32> {
            let mut child = self.child.lock().unwrap_or_else(|e| e.into_inner());
            child
                .try_wait()
                .ok()
                .flatten()
                .map(|s| s.code().unwrap_or(1) as u32)
        }

        /// Terminates the browser and every process in its group.
        pub fn kill_tree(&self) {
            // SAFETY: signalling a process group we created.
            unsafe { libc::killpg(self.pid as i32, libc::SIGKILL) };
        }

        /// Resolves when the browser process has exited.
        pub async fn wait(&self) {
            while self.try_wait().is_none() {
                tokio::time::sleep(std::time::Duration::from_millis(50)).await;
            }
        }
    }

    fn pipe() -> Result<(RawFd, RawFd)> {
        let mut fds = [0 as RawFd; 2];
        // SAFETY: fds is a valid two-element array.
        if unsafe { libc::pipe(fds.as_mut_ptr()) } != 0 {
            return Err(Error::Io(format!(
                "pipe: {}",
                std::io::Error::last_os_error()
            )));
        }
        for fd in fds {
            // SAFETY: fd was just created.
            unsafe { libc::fcntl(fd, libc::F_SETFD, libc::FD_CLOEXEC) };
        }
        Ok((fds[0], fds[1]))
    }

    pub fn spawn(spec: &SpawnSpec<'_>) -> Result<super::Spawned> {
        let (cmd_r, cmd_w) = pipe()?;
        let (rsp_r, rsp_w) = pipe()?;
        let (out_r, out_w) = pipe()?;
        let mut command = std::process::Command::new(spec.executable);
        command
            .args(&spec.args)
            .envs(&spec.env)
            .stdin(std::process::Stdio::null())
            .stderr(std::process::Stdio::null());
        // SAFETY: only async-signal-safe calls (dup2, setsid) run between fork and exec.
        unsafe {
            command.pre_exec(move || {
                libc::setsid();
                for (from, to) in [(cmd_r, 3), (rsp_w, 4), (out_w, 1)] {
                    if from == to {
                        libc::fcntl(from, libc::F_SETFD, 0);
                    } else if libc::dup2(from, to) < 0 {
                        return Err(std::io::Error::last_os_error());
                    }
                }
                Ok(())
            });
        }
        let child = command
            .spawn()
            .map_err(|e| Error::Io(format!("start {}: {e}", spec.executable.display())))?;
        // SAFETY: the child holds its own copies; close the child-side ends here.
        unsafe {
            libc::close(cmd_r);
            libc::close(rsp_w);
            libc::close(out_w);
        }
        let file = |fd: RawFd| {
            // SAFETY: each descriptor is owned by exactly one File.
            File::from_std(unsafe { std::fs::File::from_raw_fd(fd) })
        };
        Ok(super::Spawned {
            process: Process {
                pid: child.id(),
                child: Arc::new(Mutex::new(child)),
            },
            write: file(cmd_w),
            read: file(rsp_r),
            stdout: file(out_r),
        })
    }
}

#[cfg(not(any(unix, windows)))]
mod imp {
    use super::{Error, Result, SpawnSpec};

    /// Placeholder process on unsupported platforms.
    #[derive(Clone)]
    pub struct Process;

    impl Process {
        /// Operating-system process id.
        pub fn id(&self) -> u32 {
            0
        }
        /// Always exited.
        pub fn try_wait(&self) -> Option<u32> {
            Some(1)
        }
        /// No-op.
        pub fn kill_tree(&self) {}
        /// Returns immediately.
        pub async fn wait(&self) {}
    }

    pub fn spawn(_: &SpawnSpec<'_>) -> Result<super::Spawned> {
        Err(Error::Unsupported(std::env::consts::OS.into()))
    }
}
