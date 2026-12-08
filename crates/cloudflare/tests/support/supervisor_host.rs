//! Test double for the gateway: runs a managed child and then waits to be killed abruptly.
#![allow(missing_docs)]

use codemcp_cloudflare::*;

#[tokio::main(flavor = "current_thread")]
async fn main() {
    let binary =
        std::path::PathBuf::from(std::env::args().nth(1).expect("path to fake cloudflared"));
    let t = Cloudflared::start(CloudflaredConfig {
        binary,
        origin_port: 8788,
        mode: Mode::Quick,
        expected_sha256: None,
    })
    .await
    .expect("start");
    let mut s = t.status.clone();
    while s.borrow().state != ProcessState::Running {
        s.changed().await.expect("status");
    }
    println!("ready");
    loop {
        tokio::time::sleep(std::time::Duration::from_secs(60)).await;
    }
}
