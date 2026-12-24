//! Agent sessions in one browser are tabs of ONE window, not a window each. Counted on Windows with the operating
//! system's own window list, headed; prints SKIPPED without `CODEMCP_CAMOUFOX_EXE`.
#![allow(missing_docs)]
#![cfg(windows)]

use codemcp_browser::{Config, Manager, OpenExtras, OpenSpec, ProfileChoice};
use std::sync::Arc;
use tokio::io::{AsyncReadExt, AsyncWriteExt};

/// A page whose title is the path it was asked for (`/a` is titled `a`).
async fn serve() -> u16 {
    let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = l.local_addr().unwrap().port();
    tokio::spawn(async move {
        loop {
            let Ok((mut s, _)) = l.accept().await else {
                return;
            };
            tokio::spawn(async move {
                let mut buf = [0u8; 2048];
                let n = s.read(&mut buf).await.unwrap_or(0);
                let head = String::from_utf8_lossy(&buf[..n]).into_owned();
                let path = head
                    .split_whitespace()
                    .nth(1)
                    .unwrap_or("/")
                    .trim_start_matches('/')
                    .to_owned();
                let body = format!("<!doctype html><title>{path}</title><p>page</p>");
                let _ = s
                    .write_all(format!("HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).as_bytes())
                    .await;
            });
        }
    });
    port
}

/// Visible top-level windows of the Camoufox processes started on `root` (other browsers on the machine are not counted).
fn windows(root: &std::path::Path) -> usize {
    let script = r#"
Add-Type @"
using System; using System.Text; using System.Runtime.InteropServices; using System.Collections.Generic;
public class W { public delegate bool P(IntPtr h, IntPtr l);
 [DllImport("user32.dll")] public static extern bool EnumWindows(P p, IntPtr l);
 [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
 [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
 [DllImport("user32.dll")] public static extern int GetClassName(IntPtr h, StringBuilder s, int n);
 public static int Count(HashSet<uint> pids){ int n=0; EnumWindows((h,l)=>{ uint p; GetWindowThreadProcessId(h,out p); if(pids.Contains(p) && IsWindowVisible(h)){var c=new StringBuilder(256);GetClassName(h,c,256); if(c.ToString()=="MozillaWindowClass") n++;} return true;}, IntPtr.Zero); return n;} }
"@
$ids = New-Object "System.Collections.Generic.HashSet[uint32]"
Get-CimInstance Win32_Process -Filter "Name='camoufox.exe' OR Name='camoucat.exe'" | ? { $_.CommandLine -like "*ROOT*" } | % { [void]$ids.Add([uint32]$_.ProcessId) }
[W]::Count($ids)
"#
    .replace("ROOT", &root.to_string_lossy());
    let out = std::process::Command::new("powershell")
        .args(["-NoProfile", "-Command", &script])
        .output()
        .expect("powershell");
    String::from_utf8_lossy(&out.stdout)
        .trim()
        .parse()
        .expect("a window count")
}

#[tokio::test(flavor = "multi_thread")]
async fn two_agent_sessions_share_one_window() {
    let Some(exe) = std::env::var_os("CODEMCP_CAMOUFOX_EXE") else {
        println!("SKIPPED: CODEMCP_CAMOUFOX_EXE not set");
        return;
    };
    let root = std::env::temp_dir().join(format!("codemcp-windows-{}", std::process::id()));
    let mut cfg = Config::new(root.clone());
    cfg.settings.camoufox_executable = Some(exe.into());
    cfg.settings.headless = false;
    cfg.settings.allow_private_network = true;
    cfg.settings.agent_headless = false;
    cfg.max_sessions = 4;
    cfg.max_per_owner = 4;
    let m = Manager::new(cfg, Arc::new(|| Some(1)));
    let port = serve().await;
    let open = |name: &'static str| {
        let m = m.clone();
        let url = format!("http://127.0.0.1:{port}/{name}");
        async move {
            m.open_with(
                OpenSpec {
                    owner: "agents",
                    workspace: "w",
                    generation: Some(1),
                    provider: Some("chatgpt-web"),
                    auth_profile: None,
                    task_id: None,
                    allowed_origins: None,
                    url: Some(&url),
                },
                OpenExtras {
                    profile: ProfileChoice::Managed,
                    ..OpenExtras::default()
                },
            )
            .await
            .expect("agent tab")
        }
    };
    assert_eq!(windows(&root), 0);
    let a = open("a").await;
    let b = open("b").await;
    let c = open("c").await;
    tokio::time::sleep(std::time::Duration::from_millis(500)).await;
    assert_eq!(windows(&root), 1, "three sessions, one window");
    // The tabs are really separate pages.
    for (s, t) in [(&a, "a"), (&b, "b"), (&c, "c")] {
        let title = m
            .evaluate_value(
                "agents",
                Some(1),
                &s.id,
                "document.title",
                std::time::Duration::from_secs(5),
                1024,
            )
            .await
            .expect("title");
        assert_eq!(title, t);
    }
    // Closing the tab that made the window keeps the window for the others.
    m.close("agents", &a.id).await;
    let d = open("d").await;
    tokio::time::sleep(std::time::Duration::from_millis(500)).await;
    assert_eq!(windows(&root), 1, "still one window");
    for s in [&b.id, &c.id, &d.id] {
        m.close("agents", s).await;
    }
    m.shutdown().await;
    let _ = std::fs::remove_dir_all(root);
}
