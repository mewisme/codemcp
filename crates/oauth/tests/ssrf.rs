#![allow(missing_docs)]
use axum::Router;
use axum::http::StatusCode;
use axum::routing::get;
use codemcp_oauth::*;
use serde_json::json;
use std::net::IpAddr;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use url::Url;

#[test]
fn address_classifier_table() {
    let public = [
        "8.8.8.8",
        "1.1.1.1",
        "93.184.216.34",
        "142.250.80.46",
        "172.15.255.255",
        "172.32.0.1",
        "100.63.255.255",
        "100.128.0.1",
        "192.0.1.1",
        "198.17.255.255",
        "198.20.0.1",
        "223.255.255.255",
        "2606:4700:4700::1111",
        "2001:4860:4860::8888",
        "2a00:1450:4001:81b::200e",
        "::ffff:8.8.8.8",
    ];
    let private = [
        "0.0.0.0",
        "0.1.2.3",
        "10.0.0.1",
        "10.255.255.255",
        "127.0.0.1",
        "127.255.255.254",
        "169.254.169.254",
        "169.254.0.1",
        "172.16.0.1",
        "172.31.255.255",
        "192.168.0.1",
        "192.168.255.255",
        "100.64.0.1",
        "100.127.255.255",
        "192.0.0.1",
        "192.0.2.1",
        "198.18.0.1",
        "198.19.255.255",
        "198.51.100.7",
        "203.0.113.9",
        "192.88.99.1",
        "224.0.0.1",
        "239.255.255.255",
        "240.0.0.1",
        "255.255.255.255",
        "::",
        "::1",
        "fe80::1",
        "febf::1",
        "fc00::1",
        "fd00::1",
        "fdff::1",
        "ff02::1",
        "2001:db8::1",
        "2001::1",
        "2001:10::1",
        "64:ff9b::1",
        "fec0::1",
        "::ffff:127.0.0.1",
        "::ffff:10.0.0.1",
        "::ffff:169.254.169.254",
        "::ffff:192.168.1.1",
        "::ffff:0.0.0.0",
        "::10.0.0.1",
        "2002:7f00:1::1",
        "2002:0a00:1::1",
        "100::1",
    ];
    for a in public {
        assert!(
            is_public_ip(a.parse::<IpAddr>().unwrap()),
            "{a} should be public"
        );
    }
    for a in private {
        assert!(
            !is_public_ip(a.parse::<IpAddr>().unwrap()),
            "{a} must be blocked"
        );
    }
    assert!(public.len() + private.len() >= 40);
}

struct FakeDns {
    answers: Mutex<Vec<Vec<IpAddr>>>,
    calls: AtomicUsize,
}

impl FakeDns {
    fn new(answers: &[&[&str]]) -> Arc<Self> {
        Arc::new(Self {
            answers: Mutex::new(
                answers
                    .iter()
                    .map(|a| a.iter().map(|s| s.parse().unwrap()).collect())
                    .collect(),
            ),
            calls: AtomicUsize::new(0),
        })
    }
}

impl Resolve for FakeDns {
    fn lookup<'a>(
        &'a self,
        _host: &'a str,
        _port: u16,
    ) -> BoxFuture<'a, std::io::Result<Vec<IpAddr>>> {
        let n = self.calls.fetch_add(1, Ordering::SeqCst);
        let a = self.answers.lock().unwrap();
        let r = a.get(n).or(a.last()).cloned().unwrap_or_default();
        Box::pin(async move { Ok(r) })
    }
}

fn prod_cfg() -> IssuerConfig {
    IssuerConfig::new("https://mcp.example.com", "https://mcp.example.com/mcp")
}

fn dev_cfg() -> IssuerConfig {
    let mut c = IssuerConfig::new("http://127.0.0.1:9000", "http://127.0.0.1:9000/mcp");
    c.allow_loopback_http = true;
    c
}

fn clock() -> Arc<ManualClock> {
    Arc::new(ManualClock::new(1_000_000))
}

#[tokio::test]
async fn non_public_dns_answers_are_blocked() {
    let cases: [&[&str]; 5] = [
        &["10.0.0.1"],
        &["169.254.169.254"],
        &["93.184.216.34", "10.0.0.1"],
        &["::1"],
        &["::ffff:192.168.0.1"],
    ];
    for answer in cases {
        let r = HttpClientResolver::with_dns(&prod_cfg(), clock(), FakeDns::new(&[answer]));
        let e = r
            .resolve_cimd("https://metadata.example/client.json")
            .await
            .unwrap_err();
        assert_eq!(e, ResolveError::Blocked, "{answer:?}");
    }
    let r = HttpClientResolver::with_dns(&prod_cfg(), clock(), FakeDns::new(&[&[]]));
    assert!(matches!(
        r.resolve_cimd("https://metadata.example/client.json").await,
        Err(ResolveError::Fetch(_))
    ));
}

#[tokio::test]
async fn literal_and_loopback_targets_are_blocked_in_production_mode() {
    let r = HttpClientResolver::new(&prod_cfg(), clock());
    for u in [
        "https://127.0.0.1:1/client.json",
        "https://[::1]:1/client.json",
        "https://169.254.169.254/latest/meta-data",
        "https://10.1.2.3/client.json",
        "https://localhost:1/client.json",
        "https://[::ffff:7f00:1]/client.json",
        "https://0.0.0.0/client.json",
    ] {
        assert_eq!(
            r.resolve_cimd(u).await.unwrap_err(),
            ResolveError::Blocked,
            "{u}"
        );
    }
    for u in [
        "http://127.0.0.1:1/client.json",
        "http://example.com/client.json",
        "https://example.com/",
        "https://example.com/a/../b.json",
        "ftp://example.com/c.json",
        "https://user@example.com/c.json",
    ] {
        assert!(
            matches!(r.resolve_cimd(u).await, Err(ResolveError::InvalidId(_))),
            "{u}"
        );
    }
}

async fn serve(app: Router) -> u16 {
    let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = l.local_addr().unwrap().port();
    tokio::spawn(async move { axum::serve(l, app).await.unwrap() });
    port
}

fn doc_for(url: &str) -> String {
    json!({"client_id": url, "client_name": "Local", "redirect_uris": ["http://127.0.0.1/cb"], "token_endpoint_auth_method": "none"}).to_string()
}

const JSON_CT: [(&str, &str); 1] = [("content-type", "application/json")];

#[tokio::test]
async fn fetch_succeeds_validates_and_caches_only_valid_documents() {
    let hits = Arc::new(AtomicUsize::new(0));
    let h = hits.clone();
    let port_cell = Arc::new(Mutex::new(0u16));
    let pc = port_cell.clone();
    let app = Router::new().route(
        "/client.json",
        get(move || {
            let n = h.fetch_add(1, Ordering::SeqCst);
            let port = *pc.lock().unwrap();
            let url = format!("http://127.0.0.1:{port}/client.json");
            async move {
                match n {
                    0 => (
                        StatusCode::INTERNAL_SERVER_ERROR,
                        JSON_CT,
                        String::from("{}"),
                    ),
                    1 => (
                        StatusCode::OK,
                        JSON_CT,
                        json!({"client_id": "http://127.0.0.1:1/x.json"}).to_string(),
                    ),
                    _ => (StatusCode::OK, JSON_CT, doc_for(&url)),
                }
            }
        }),
    );
    let port = serve(app).await;
    *port_cell.lock().unwrap() = port;
    let url = format!("http://127.0.0.1:{port}/client.json");
    let r = HttpClientResolver::new(&dev_cfg(), clock());
    assert!(
        matches!(r.resolve_cimd(&url).await, Err(ResolveError::Fetch(_))),
        "non-200"
    );
    assert!(
        matches!(r.resolve_cimd(&url).await, Err(ResolveError::Invalid(_))),
        "client_id mismatch"
    );
    let m = r.resolve_cimd(&url).await.unwrap();
    assert_eq!(m.client_id, url);
    assert_eq!(m.name, "Local");
    assert_eq!(hits.load(Ordering::SeqCst), 3, "errors are never cached");
    r.resolve_cimd(&url).await.unwrap();
    assert_eq!(hits.load(Ordering::SeqCst), 3, "valid documents are cached");
}

#[tokio::test]
async fn redirects_are_refused() {
    let app = Router::new().route(
        "/client.json",
        get(|| async {
            (
                StatusCode::FOUND,
                [("location", "http://127.0.0.1:1/other.json")],
                String::new(),
            )
        }),
    );
    let port = serve(app).await;
    let r = HttpClientResolver::new(&dev_cfg(), clock());
    let e = r
        .resolve_cimd(&format!("http://127.0.0.1:{port}/client.json"))
        .await
        .unwrap_err();
    assert!(matches!(e, ResolveError::Fetch(_)), "{e:?}");
}

#[tokio::test]
async fn oversized_bodies_are_refused() {
    let app = Router::new().route(
        "/client.json",
        get(|| async {
            let pad = "x".repeat(MAX_DOCUMENT_BYTES + 10);
            (
                StatusCode::OK,
                JSON_CT,
                json!({"client_id": "x", "pad": pad}).to_string(),
            )
        }),
    );
    let port = serve(app).await;
    let r = HttpClientResolver::new(&dev_cfg(), clock());
    let e = r
        .resolve_cimd(&format!("http://127.0.0.1:{port}/client.json"))
        .await
        .unwrap_err();
    assert!(matches!(e, ResolveError::Fetch(ref m) if m.contains("large")));
}

#[tokio::test]
async fn chunked_bodies_over_the_cap_are_cut_off() {
    let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = l.local_addr().unwrap().port();
    tokio::spawn(async move {
        let (mut s, _) = l.accept().await.unwrap();
        let mut buf = [0u8; 2048];
        let _ = s.read(&mut buf).await;
        let _ = s.write_all(b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\n\r\n").await;
        let chunk = "a".repeat(8192);
        for _ in 0..20 {
            let msg = format!("{:x}\r\n{chunk}\r\n", chunk.len());
            if s.write_all(msg.as_bytes()).await.is_err() {
                return;
            }
        }
        let _ = s.write_all(b"0\r\n\r\n").await;
    });
    let r = HttpClientResolver::new(&dev_cfg(), clock());
    let e = r
        .resolve_cimd(&format!("http://127.0.0.1:{port}/client.json"))
        .await
        .unwrap_err();
    assert!(
        matches!(e, ResolveError::Fetch(ref m) if m.contains("large")),
        "{e:?}"
    );
}

#[tokio::test]
async fn wrong_content_type_and_no_store_are_handled() {
    let hits = Arc::new(AtomicUsize::new(0));
    let h = hits.clone();
    let app = Router::new()
        .route(
            "/html.json",
            get(|| async { (StatusCode::OK, [("content-type", "text/html")], "{}") }),
        )
        .route(
            "/nostore.json",
            get(move || {
                h.fetch_add(1, Ordering::SeqCst);
                async {
                    (
                        StatusCode::OK,
                        [
                            ("content-type", "application/json"),
                            ("cache-control", "no-store"),
                        ],
                        String::new(),
                    )
                }
            }),
        );
    let port = serve(app).await;
    let r = HttpClientResolver::new(&dev_cfg(), clock());
    let e = r
        .resolve_cimd(&format!("http://127.0.0.1:{port}/html.json"))
        .await
        .unwrap_err();
    assert!(matches!(e, ResolveError::Fetch(_)));
    let u = format!("http://127.0.0.1:{port}/nostore.json");
    for _ in 0..2 {
        assert!(r.resolve_cimd(&u).await.is_err());
    }
    assert_eq!(hits.load(Ordering::SeqCst), 2);
}

#[tokio::test]
async fn dns_answer_is_pinned_between_check_and_connect() {
    // First (and only) lookup answers loopback; a rebinding attacker would answer a private
    // address the second time. The resolver must resolve once and connect to what it checked.
    let app = Router::new().route(
        "/client.json",
        get(|| async { (StatusCode::OK, JSON_CT, "{}") }),
    );
    let port = serve(app).await;
    let dns = FakeDns::new(&[&["127.0.0.1"], &["10.9.9.9"]]);
    let r = HttpClientResolver::with_dns(&dev_cfg(), clock(), dns.clone());
    let url = format!("http://localhost:{port}/client.json");
    // the document is invalid but the fetch itself must reach the pinned local server
    assert!(matches!(
        r.resolve_cimd(&url).await,
        Err(ResolveError::Invalid(_))
    ));
    assert_eq!(
        dns.calls.load(Ordering::SeqCst),
        1,
        "no second resolution while connecting"
    );
    // the next resolution gets the private answer and is rejected before any connect
    assert_eq!(
        r.resolve_cimd(&url).await.unwrap_err(),
        ResolveError::Blocked
    );
    assert_eq!(dns.calls.load(Ordering::SeqCst), 2);

    let dns = FakeDns::new(&[&["93.184.216.34"], &["10.9.9.9"]]);
    let r = HttpClientResolver::with_dns(&prod_cfg(), clock(), dns.clone());
    let u = Url::parse("https://cimd.example/client.json").unwrap();
    let pinned = r.validated_addrs(&u).await.unwrap();
    assert_eq!(pinned.len(), 1);
    assert_eq!(pinned[0].to_string(), "93.184.216.34:443");
    assert_eq!(
        r.validated_addrs(&u).await.unwrap_err(),
        ResolveError::Blocked
    );
}

#[tokio::test]
async fn loopback_dev_mode_does_not_open_other_private_ranges() {
    let r = HttpClientResolver::with_dns(&dev_cfg(), clock(), FakeDns::new(&[&["10.0.0.1"]]));
    assert_eq!(
        r.resolve_cimd("http://localhost:1/c.json")
            .await
            .unwrap_err(),
        ResolveError::Blocked
    );
    assert!(matches!(
        r.resolve_cimd("http://example.com/c.json").await,
        Err(ResolveError::InvalidId(_))
    ));
    assert_eq!(
        r.resolve_cimd("https://10.0.0.1/c.json").await.unwrap_err(),
        ResolveError::Blocked
    );
}

#[tokio::test]
async fn fetches_per_host_are_rate_limited() {
    let app = Router::new().route("/c.json", get(|| async { StatusCode::NOT_FOUND }));
    let port = serve(app).await;
    let r = HttpClientResolver::new(&dev_cfg(), clock());
    let u = format!("http://127.0.0.1:{port}/c.json");
    let mut limited = false;
    for _ in 0..30 {
        if r.resolve_cimd(&u).await == Err(ResolveError::RateLimited) {
            limited = true;
            break;
        }
    }
    assert!(limited);
}
