//! `codemcp-gateway` entry point.

use codemcp_gateway::{
    config::Config,
    run::{StartError, start},
    serve,
};
use codemcp_protocol::Envelope;
use serde_json::json;
use std::io::{BufReader, stdin, stdout};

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
        eprintln!("no per-user state directory available");
        std::process::exit(1);
    };
    let Ok(rt) = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
    else {
        eprintln!("cannot start the async runtime");
        std::process::exit(1);
    };
    match rt.block_on(start(cfg)) {
        Err(StartError::Busy) => {
            // Another gateway owns this machine's coordination state: not an error, the caller attaches to it.
            if let Ok(line) = Envelope::event("g0", "owner_busy", json!({})).encode() {
                println!("{line}");
            }
            std::process::exit(3);
        }
        Err(_) => {
            eprintln!("gateway failed to start");
            std::process::exit(1);
        }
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
                let failed = tokio::select! {
                    r = served => !matches!(r, Ok(Ok(_))),
                    () = running.hub.end_requested() => false,
                };
                running.shutdown().await;
                failed
            });
            std::process::exit(i32::from(failed));
        }
    }
}
