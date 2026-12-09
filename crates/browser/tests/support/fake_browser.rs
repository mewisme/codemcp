//! A labelled stand-in for a browser, used only by tests. Its own file name chooses how it misbehaves:
//! `exit` quits at once, `silent` publishes an endpoint that never speaks DevTools, anything else never publishes one.
#![allow(missing_docs)]

use std::io::Write;
use std::net::TcpListener;

fn main() {
    let mode = std::env::current_exe()
        .ok()
        .and_then(|p| p.file_stem().map(|s| s.to_string_lossy().into_owned()))
        .unwrap_or_default();
    let dir = std::env::args()
        .find_map(|a| a.strip_prefix("--user-data-dir=").map(str::to_owned))
        .unwrap_or_default();
    match mode.as_str() {
        m if m.contains("exit") => std::process::exit(3),
        m if m.contains("silent") => {
            let l = TcpListener::bind("127.0.0.1:0").expect("bind");
            let port = l.local_addr().expect("addr").port();
            let mut f =
                std::fs::File::create(std::path::Path::new(&dir).join("DevToolsActivePort"))
                    .expect("port file");
            write!(f, "{port}\n/devtools/browser/fake").expect("write");
            drop(f);
            // Accept and hold connections without ever completing a WebSocket handshake.
            let held: Vec<_> = l.incoming().take(8).flatten().collect();
            std::thread::sleep(std::time::Duration::from_secs(60));
            drop(held);
        }
        _ => std::thread::sleep(std::time::Duration::from_secs(60)),
    }
}
