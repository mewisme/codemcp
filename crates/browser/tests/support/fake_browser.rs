//! A labelled stand-in for a browser, used only by tests. Its own file name chooses how it misbehaves:
//! `exit` quits at once, `silent` answers the DevTools HTTP endpoint but never speaks WebSocket DevTools, anything else
//! never publishes an endpoint.
#![allow(missing_docs)]

use std::io::{Read, Write};
use std::net::TcpListener;

fn main() {
    let mode = std::env::current_exe()
        .ok()
        .and_then(|p| p.file_stem().map(|s| s.to_string_lossy().into_owned()))
        .unwrap_or_default();
    let port: u16 = std::env::args()
        .find_map(|a| {
            a.strip_prefix("--remote-debugging-port=")
                .and_then(|p| p.parse().ok())
        })
        .unwrap_or(0);
    match mode.as_str() {
        m if m.contains("exit") => std::process::exit(3),
        m if m.contains("silent") => {
            let l = TcpListener::bind(("127.0.0.1", port)).expect("bind");
            let mut held = Vec::new();
            for s in l.incoming().take(16).flatten() {
                let mut s = s;
                let mut buf = [0u8; 1024];
                let n = s.read(&mut buf).unwrap_or(0);
                if String::from_utf8_lossy(&buf[..n]).starts_with("GET /json/version") {
                    let body = format!(
                        "{{\"webSocketDebuggerUrl\":\"ws://127.0.0.1:{port}/devtools/browser/fake\"}}"
                    );
                    let _ = write!(
                        s,
                        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{body}",
                        body.len()
                    );
                }
                // A WebSocket handshake is accepted and never completed.
                held.push(s);
            }
            std::thread::sleep(std::time::Duration::from_secs(60));
            drop(held);
        }
        _ => std::thread::sleep(std::time::Duration::from_secs(60)),
    }
}
