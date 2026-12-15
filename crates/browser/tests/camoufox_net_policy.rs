//! SEC-01 on the real Camoufox browser: the DEFAULT destination policy (private networks refused). Servers are on
//! loopback, so one of them is let through by an explicit exception (`net_guard().allow_origin`) while the others stay
//! refused; each refused server counts what reaches it, and the count must stay zero. Prints SKIPPED without
//! `CODEMCP_CAMOUFOX_EXE`.
#![allow(missing_docs)]

use codemcp_browser::{AdapterId, BrowserError, Config, Manager, OpenSpec, Tgt};
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};

/// A loopback server: `/redir` redirects to `target`, `/page` has sub-resources and scripts aimed at `target`.
async fn serve(target: String, hits: Arc<AtomicUsize>) -> u16 {
    let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = l.local_addr().unwrap().port();
    tokio::spawn(async move {
        loop {
            let Ok((mut s, _)) = l.accept().await else {
                return;
            };
            let (target, hits) = (target.clone(), hits.clone());
            tokio::spawn(async move {
                let mut buf = [0u8; 4096];
                let n = s.read(&mut buf).await.unwrap_or(0);
                let req = String::from_utf8_lossy(&buf[..n]).to_string();
                let path = req.split_whitespace().nth(1).unwrap_or("/").to_owned();
                hits.fetch_add(1, Ordering::SeqCst);
                let reply = if path.starts_with("/redir") {
                    format!(
                        "HTTP/1.1 302 Found\r\nLocation: {target}/secret\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                    )
                } else if path.starts_with("/page") {
                    let body = format!(
                        "<title>page</title><img src=\"{target}/pixel\"><script>fetch('{target}/xhr').catch(()=>{{}});window.open('{target}/popup');</script><p>hello</p>"
                    );
                    format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                        body.len()
                    )
                } else {
                    let body = "<title>secret</title>";
                    format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                        body.len()
                    )
                };
                let _ = s.write_all(reply.as_bytes()).await;
            });
        }
    });
    port
}

fn spec<'a>(url: Option<&'a str>) -> OpenSpec<'a> {
    OpenSpec {
        owner: "o",
        workspace: "w",
        generation: Some(1),
        window_id: "",
        adapter: AdapterId::Camoufox,
        provider: None,
        auth_profile: None,
        task_id: None,
        allowed_origins: None,
        url,
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn the_default_policy_refuses_private_destinations_redirects_sub_requests_and_popups() {
    let Some(exe) = std::env::var_os("CODEMCP_CAMOUFOX_EXE") else {
        println!("SKIPPED: CODEMCP_CAMOUFOX_EXE not set");
        return;
    };
    let root = std::env::temp_dir().join(format!("cm-netpol-{}", std::process::id()));
    let mut cfg = Config::new(root.clone());
    cfg.settings.camoufox_executable = Some(exe.into());
    cfg.settings.headless = true;
    assert!(
        !cfg.settings.allow_private_network,
        "the default refuses private networks"
    );
    let m = Manager::new(cfg, Arc::new(|| Some(1)), None);

    let secret_hits = Arc::new(AtomicUsize::new(0));
    let secret = serve(String::new(), secret_hits.clone()).await;
    let secret_origin = format!("http://127.0.0.1:{secret}");
    let front_hits = Arc::new(AtomicUsize::new(0));
    let front = serve(secret_origin.clone(), front_hits.clone()).await;
    let front_origin = format!("http://127.0.0.1:{front}");
    // Only the front server is let through (a test exception); everything else on loopback stays refused.
    m.net_guard().allow_origin(&front_origin);

    // Direct navigation, in every spelling of the address, is refused before anything is sent.
    for url in [
        secret_origin.clone(),
        format!("http://localhost:{secret}/"),
        format!("http://2130706433:{secret}/"),
        format!("http://0x7f.1:{secret}/"),
        format!("http://[::1]:{secret}/"),
        format!("http://[::ffff:127.0.0.1]:{secret}/"),
        "http://169.254.169.254/latest/meta-data/".to_owned(),
        "http://10.0.0.1/".to_owned(),
    ] {
        let e = m.open(spec(Some(&url))).await.unwrap_err();
        assert!(matches!(e, BrowserError::Denied(_)), "{url}: {e:?}");
    }
    assert_eq!(
        secret_hits.load(Ordering::SeqCst),
        0,
        "nothing reached the refused server"
    );

    // The allowed front page loads; its redirect, image, fetch and pop-up all aim at the refused server and never arrive.
    let info = m
        .open(spec(Some(&format!("{front_origin}/page"))))
        .await
        .expect("front page");
    tokio::time::sleep(Duration::from_millis(1500)).await;
    assert_eq!(
        secret_hits.load(Ordering::SeqCst),
        0,
        "sub-requests and the pop-up were held back"
    );
    let t = Tgt::new("o", Some(1), &info.id);
    let redirected = m.navigate_in(&t, &format!("{front_origin}/redir")).await;
    let landed = match &redirected {
        Ok(i) => i.url.clone(),
        Err(_) => String::new(),
    };
    assert!(
        !landed.contains(&secret.to_string()),
        "the redirect did not land on the refused server: {redirected:?}"
    );
    assert_eq!(
        secret_hits.load(Ordering::SeqCst),
        0,
        "the redirect hop was refused inside the browser"
    );

    // A new tab is held to the same rule.
    let e = m.new_tab(&t, Some(&secret_origin)).await.unwrap_err();
    assert!(matches!(e, BrowserError::Denied(_)), "{e:?}");
    assert!(
        m.new_tab(&t, Some(&format!("{front_origin}/page")))
            .await
            .is_ok()
    );
    m.shutdown().await;

    // The owner's switch lifts the policy for new sessions.
    let mut cfg = Config::new(root.clone());
    cfg.settings.camoufox_executable = std::env::var_os("CODEMCP_CAMOUFOX_EXE").map(Into::into);
    cfg.settings.headless = true;
    cfg.settings.allow_private_network = true;
    let m = Manager::new(cfg, Arc::new(|| Some(1)), None);
    let open = m
        .open(spec(Some(&format!("{secret_origin}/"))))
        .await
        .expect("allowed by the owner");
    assert!(secret_hits.load(Ordering::SeqCst) >= 1);
    m.close("o", &open.id).await;
    m.shutdown().await;
    let _ = std::fs::remove_dir_all(root);
}
