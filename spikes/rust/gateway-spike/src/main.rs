//! Phase 0 spike: extension-owned gateway child.
//! - single owner via OS file lock
//! - local IPC: Windows named pipe (current-user-only DACL, remote clients rejected) / Unix socket 0600 in a 0700 dir
//! - length-prefixed JSON frames, bounded
//! - exits when stdin closes (parent/extension-host death) — no orphan daemon
use interprocess::local_socket::{tokio::prelude::*, GenericFilePath, GenericNamespaced, ListenerOptions};
use std::path::PathBuf;
use tokio::io::{AsyncReadExt, AsyncWriteExt};

const MAX_FRAME: usize = 64 * 1024;

#[cfg(windows)]
fn user_sid_string() -> String {
    use windows_sys::Win32::Foundation::{CloseHandle, LocalFree};
    use windows_sys::Win32::Security::Authorization::ConvertSidToStringSidW;
    use windows_sys::Win32::Security::{GetTokenInformation, TokenUser, TOKEN_QUERY, TOKEN_USER};
    use windows_sys::Win32::System::Threading::{GetCurrentProcess, OpenProcessToken};
    unsafe {
        let mut token = std::ptr::null_mut();
        assert!(OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) != 0);
        let mut len = 0u32;
        GetTokenInformation(token, TokenUser, std::ptr::null_mut(), 0, &mut len);
        let mut buf = vec![0u8; len as usize];
        assert!(GetTokenInformation(token, TokenUser, buf.as_mut_ptr() as _, len, &mut len) != 0);
        let tu = &*(buf.as_ptr() as *const TOKEN_USER);
        let mut sid_w: *mut u16 = std::ptr::null_mut();
        assert!(ConvertSidToStringSidW(tu.User.Sid, &mut sid_w) != 0);
        let mut n = 0;
        while *sid_w.add(n) != 0 {
            n += 1;
        }
        let s = String::from_utf16_lossy(std::slice::from_raw_parts(sid_w, n));
        LocalFree(sid_w as _);
        CloseHandle(token);
        s
    }
}

#[cfg(windows)]
fn dump_pipe_sddl(name: &str) -> String {
    use windows_sys::Win32::Foundation::{CloseHandle, LocalFree, INVALID_HANDLE_VALUE};
    use windows_sys::Win32::Security::Authorization::{ConvertSecurityDescriptorToStringSecurityDescriptorW, GetSecurityInfo, SDDL_REVISION_1, SE_KERNEL_OBJECT};
    use windows_sys::Win32::Security::{DACL_SECURITY_INFORMATION, OWNER_SECURITY_INFORMATION};
    use windows_sys::Win32::Storage::FileSystem::{CreateFileW, OPEN_EXISTING, READ_CONTROL};
    let path: Vec<u16> = format!("\\\\.\\pipe\\{name}").encode_utf16().chain(std::iter::once(0)).collect();
    unsafe {
        let h = CreateFileW(path.as_ptr(), READ_CONTROL, 0, std::ptr::null(), OPEN_EXISTING, 0, std::ptr::null_mut());
        assert!(h != INVALID_HANDLE_VALUE, "open pipe for READ_CONTROL failed");
        let mut sd = std::ptr::null_mut();
        let rc = GetSecurityInfo(h, SE_KERNEL_OBJECT, OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION, std::ptr::null_mut(), std::ptr::null_mut(), std::ptr::null_mut(), std::ptr::null_mut(), &mut sd);
        assert!(rc == 0, "GetSecurityInfo rc={rc}");
        let mut out: *mut u16 = std::ptr::null_mut();
        assert!(ConvertSecurityDescriptorToStringSecurityDescriptorW(sd, SDDL_REVISION_1, OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION, &mut out, std::ptr::null_mut()) != 0);
        let mut n = 0;
        while *out.add(n) != 0 { n += 1; }
        let s = String::from_utf16_lossy(std::slice::from_raw_parts(out, n));
        LocalFree(out as _);
        LocalFree(sd as _);
        CloseHandle(h);
        s
    }
}

#[tokio::main]
async fn main() {
    let args: Vec<String> = std::env::args().collect();
    #[cfg(windows)]
    if args.get(1).map(String::as_str) == Some("--dump-acl") {
        println!("{}", dump_pipe_sddl(&args[2]));
        return;
    }
    let state_dir = PathBuf::from(args.get(1).expect("state dir"));
    let name = args.get(2).cloned().unwrap_or_else(|| "codemcp-spike".into());
    std::fs::create_dir_all(&state_dir).unwrap();

    let lock = match lease::try_owner_lock(&state_dir.join("owner.lock")).unwrap() {
        lease::LockOutcome::Acquired(l) => l,
        lease::LockOutcome::Busy => {
            println!("{{\"event\":\"owner_busy\"}}");
            std::process::exit(3);
        }
    };

    let mut opts;
    #[cfg(windows)]
    {
        use interprocess::os::windows::{local_socket::ListenerOptionsExt, security_descriptor::SecurityDescriptor};
        // Protected DACL: full access to the current user SID only. No Everyone/anonymous read.
        let sddl = format!("D:P(A;;GA;;;{})", user_sid_string());
        let w: Vec<u16> = sddl.encode_utf16().chain(std::iter::once(0)).collect();
        let sd = SecurityDescriptor::deserialize(widestring::U16CStr::from_slice_truncate(&w).unwrap()).unwrap();
        opts = ListenerOptions::new().name(name.clone().to_ns_name::<GenericNamespaced>().unwrap());
        opts = opts.security_descriptor(sd);
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&state_dir, std::fs::Permissions::from_mode(0o700)).unwrap();
        let sock = state_dir.join("ipc.sock");
        let _ = std::fs::remove_file(&sock); // safe: we hold the owner lock
        opts = ListenerOptions::new().name(sock.to_fs_name::<GenericFilePath>().unwrap());
    }
    let listener = opts.create_tokio().expect("create listener");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(state_dir.join("ipc.sock"), std::fs::Permissions::from_mode(0o600)).unwrap();
    }
    println!("{{\"event\":\"ready\",\"pid\":{}}}", std::process::id());

    // parent-death watch: stdin EOF => exit (extension host killed/reloaded/window closed)
    tokio::spawn(async {
        let mut stdin = tokio::io::stdin();
        let mut buf = [0u8; 256];
        loop {
            match stdin.read(&mut buf).await {
                Ok(0) | Err(_) => std::process::exit(0),
                Ok(_) => {}
            }
        }
    });

    let _keep = lock;
    loop {
        let conn = match listener.accept().await {
            Ok(c) => c,
            Err(_) => continue,
        };
        tokio::spawn(async move {
            let (mut r, mut w) = conn.split();
            loop {
                let mut len = [0u8; 4];
                if r.read_exact(&mut len).await.is_err() {
                    return;
                }
                let n = u32::from_le_bytes(len) as usize;
                if n > MAX_FRAME {
                    let e = br#"{"error":"PayloadTooLarge"}"#;
                    let _ = w.write_all(&(e.len() as u32).to_le_bytes()).await;
                    let _ = w.write_all(e).await;
                    return; // close: never read an unbounded body
                }
                let mut body = vec![0u8; n];
                if r.read_exact(&mut body).await.is_err() {
                    return;
                }
                let reply = match serde_json::from_slice::<serde_json::Value>(&body) {
                    Ok(v) => serde_json::json!({"echo": v, "pid": std::process::id()}),
                    Err(_) => serde_json::json!({"error": "Malformed"}),
                };
                let out = serde_json::to_vec(&reply).unwrap();
                if w.write_all(&(out.len() as u32).to_le_bytes()).await.is_err() || w.write_all(&out).await.is_err() {
                    return;
                }
            }
        });
    }
}
