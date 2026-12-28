//! `codemcp-gateway` entry point.

use codemcp_gateway::{
    config::Config,
    run::{PARENT_GONE, StartError, start},
    serve,
};
use codemcp_protocol::Envelope;
use serde_json::json;
use std::io::{BufReader, stdin, stdout};

/// Says on both channels that the gateway cannot start, and ends the process.
fn start_failed(code: &str) -> ! {
    // The extension reads the code; stderr is for a person who runs the program.
    if let Ok(line) = Envelope::event("g0", "start_failed", json!({"code": code})).encode() {
        println!("{line}");
    }
    eprintln!("gateway failed to start: {code}");
    std::process::exit(1);
}

fn main() {
    if std::env::args().nth(1).as_deref() == Some("--version") {
        println!("{}", codemcp_gateway::VERSION);
        return;
    }
    if std::env::args().nth(1).as_deref() == Some("--print-tools") {
        // The canonical catalogue as JSON, for build-time tooling (prompt validation, token statistics).
        println!("{}", codemcp_gateway::tools::catalogue_json());
        return;
    }
    if std::env::args().nth(1).as_deref() == Some("--shell-worker") {
        // The isolated shell worker: handled before any gateway configuration, state or network is touched. It serves
        // one run over its stdin and stdout and has no gateway authority.
        std::process::exit(codemcp_shell_worker::run());
    }
    let cfg = Config::from_env();
    if std::env::args().nth(1).as_deref() == Some("--state-dir") {
        // Single source of truth for the coordination directory: clients ask the binary instead of re-deriving it.
        match cfg {
            Ok(c) => println!("{}", c.state_dir.display()),
            Err(_) => std::process::exit(1),
        }
        return;
    }
    let Ok(cfg) = cfg else {
        start_failed("state_dir");
    };
    let Ok(rt) = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
    else {
        start_failed("other");
    };
    match rt.block_on(start(cfg)) {
        Err(StartError::Busy) => {
            // Another gateway owns this machine's coordination state: not an error, the caller attaches to it.
            if let Ok(line) = Envelope::event("g0", "owner_busy", json!({})).encode() {
                println!("{line}");
            }
            std::process::exit(3);
        }
        Err(e) => start_failed(e.code()),
        Ok(running) => {
            let extra = json!({ "endpoint": running.endpoint });
            // On its own thread: reading stdin blocks, and a window may ask the process to end meanwhile.
            let (done, served) = tokio::sync::oneshot::channel();
            std::thread::spawn(move || {
                let _ = done.send(serve(
                    BufReader::new(stdin().lock()),
                    stdout().lock(),
                    extra,
                ));
            });
            let failed = rt.block_on(async {
                let served = tokio::select! {
                    r = served => Some(r),
                    () = running.hub.end_requested() => None,
                };
                match served {
                    Some(r) => {
                        running.shutdown_within(PARENT_GONE).await;
                        !matches!(r, Ok(Ok(_)))
                    }
                    None => {
                        running.shutdown().await;
                        false
                    }
                }
            });
            std::process::exit(i32::from(failed));
        }
    }
}
