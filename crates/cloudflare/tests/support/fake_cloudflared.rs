//! Test double for `cloudflared`: prints the same kinds of lines the real one does and records how it was invoked.
#![allow(missing_docs)]

use std::io::Write;

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    if args.first().map(String::as_str) == Some("--version") {
        println!(
            "{}",
            std::env::var("FAKE_BANNER")
                .unwrap_or_else(|_| "cloudflared version 2099.1.0 (built fake)".into())
        );
        return;
    }
    if let Ok(p) = std::env::var("FAKE_RECORD") {
        let token_present = std::env::var("TUNNEL_TOKEN").is_ok();
        let mut f = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(p)
            .unwrap();
        writeln!(
            f,
            "pid={} token_in_env={token_present} args={}",
            std::process::id(),
            args.join(" ")
        )
        .unwrap();
    }
    if let Ok(marker) = std::env::var("FAKE_CRASH_ONCE")
        && !std::path::Path::new(&marker).exists()
    {
        std::fs::write(&marker, b"x").unwrap();
        eprintln!("ERR crashing once");
        std::process::exit(7);
    }
    if args.iter().any(|a| a == "--url") {
        eprintln!("INF Requesting new quick Tunnel on trycloudflare.com...");
        eprintln!("INF |  https://quiet-fake-tunnel.trycloudflare.com  |");
    } else {
        eprintln!("INF Registered tunnel connection connIndex=0 location=fake protocol=quic");
    }
    loop {
        std::thread::sleep(std::time::Duration::from_secs(60));
    }
}
