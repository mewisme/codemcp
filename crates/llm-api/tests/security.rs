#![allow(missing_docs)]
//! Transport rules shared by all adapters: URL policy, redirects, header ownership, secrecy,
//! response caps.

mod support;

use codemcp_llm_api::{
    AnthropicMessages, CancellationToken, Config, ErrorClass, Message, ModelClient, OpenAiChat,
    OpenAiResponses, Request, Secret,
};
use support::{Reply, Server};

fn req() -> Request {
    let mut r = Request::new("m");
    r.max_output_tokens = Some(10);
    r.messages = vec![Message::user_text("hi")];
    r
}

fn local(server: &Server, path: &str) -> Config {
    let mut c = Config::new(format!("{}{path}", server.base()), "sk-TESTKEY-0123456789");
    c.use_system_proxy = false;
    c
}

fn all_clients(cfg: &Config) -> Vec<Result<Box<dyn ModelClient>, codemcp_llm_api::ApiError>> {
    vec![
        OpenAiChat::new(cfg.clone()).map(|c| Box::new(c) as Box<dyn ModelClient>),
        OpenAiResponses::new(cfg.clone()).map(|c| Box::new(c) as Box<dyn ModelClient>),
        AnthropicMessages::new(cfg.clone()).map(|c| Box::new(c) as Box<dyn ModelClient>),
    ]
}

#[test]
fn insecure_or_credentialed_urls_are_refused() {
    for url in [
        "http://example.com/v1",
        "http://192.168.1.5:8080",
        "http://localhost.example.com",
        "https://user:pass@example.com/v1",
        "https://token@example.com/v1",
        "file:///etc/passwd",
        "https://example.com/v1?key=abc",
    ] {
        let mut cfg = Config::new(url, "k");
        cfg.use_system_proxy = false;
        for c in all_clients(&cfg) {
            let e = c.err().unwrap_or_else(|| panic!("{url} must be refused"));
            assert_eq!(e.class, ErrorClass::InvalidRequest, "{url}");
        }
    }
    for url in [
        "https://example.com/v1",
        "http://localhost:1234/v1",
        "http://127.0.0.1:1234/v1",
        "http://127.200.3.4/v1",
        "http://[::1]:1234/v1",
    ] {
        let cfg = Config::new(url, "k");
        for c in all_clients(&cfg) {
            assert!(c.is_ok(), "{url}");
        }
    }
}

#[test]
fn custom_headers_cannot_override_auth_or_framing() {
    for name in [
        "Authorization",
        "x-api-key",
        "ANTHROPIC-VERSION",
        "Content-Type",
        "Host",
        "content-length",
        "Transfer-Encoding",
        "accept",
        "Cookie",
        "api-key",
    ] {
        let mut cfg = Config::new("https://example.com/v1", "k");
        cfg.headers.insert(name.to_owned(), Secret::from("evil"));
        for c in all_clients(&cfg) {
            let e = c.err().unwrap_or_else(|| panic!("{name} must be refused"));
            assert_eq!(e.class, ErrorClass::InvalidRequest, "{name}");
            assert!(!e.message.contains("evil"));
        }
    }
}

#[tokio::test]
async fn custom_headers_are_sent_and_auth_stays_the_adapters() {
    let server = Server::start(vec![Reply::json(200, r#"{"data":[]}"#)]).await;
    let mut cfg = local(&server, "/v1");
    cfg.headers
        .insert("OpenAI-Organization".into(), Secret::from("org-1"));
    cfg.user_agent = "my-agent/1".into();
    let client = OpenAiChat::new(cfg).unwrap();
    client.list_models(&CancellationToken::new()).await.unwrap();
    let r = &server.requests()[0];
    assert_eq!(r.header("openai-organization"), Some("org-1"));
    assert_eq!(
        r.header("authorization"),
        Some("Bearer sk-TESTKEY-0123456789")
    );
    assert_eq!(r.header("user-agent"), Some("my-agent/1"));
}

#[tokio::test]
async fn empty_key_sends_no_auth_header() {
    let server = Server::start(vec![Reply::json(200, r#"{"data":[]}"#)]).await;
    let mut cfg = local(&server, "/v1");
    cfg.api_key = Secret::from("");
    OpenAiChat::new(cfg)
        .unwrap()
        .list_models(&CancellationToken::new())
        .await
        .unwrap();
    assert!(server.requests()[0].header("authorization").is_none());
}

#[tokio::test]
async fn redirects_are_refused_not_followed() {
    let target = Server::start(vec![Reply::json(200, r#"{"data":[]}"#)]).await;
    let origin = Server::start(vec![
        Reply::json(307, "").header("location", &format!("{}/v1/models", target.base())),
        Reply::json(301, "").header(
            "location",
            &format!("{}/v1/chat/completions", target.base()),
        ),
        Reply::json(302, "").header("location", &format!("{}/v1/messages", target.base())),
    ])
    .await;
    let cancel = CancellationToken::new();
    let chat = OpenAiChat::new(local(&origin, "/v1")).unwrap();
    let e = chat.list_models(&cancel).await.unwrap_err();
    assert_eq!(e.class, ErrorClass::Protocol);
    assert_eq!(e.status, Some(307));
    assert!(e.message.contains("redirect"));
    assert!(!e.retryable);
    let e = chat.stream(&req(), &cancel).await.unwrap_err();
    assert_eq!(e.status, Some(301));
    let anth = AnthropicMessages::new(local(&origin, "")).unwrap();
    let e = anth.stream(&req(), &cancel).await.unwrap_err();
    assert_eq!(e.status, Some(302));
    assert!(
        target.requests().is_empty(),
        "the credential must never reach the redirect target"
    );
}

#[test]
fn secrets_never_print() {
    let key = "sk-SUPERSECRET-0123456789";
    let mut cfg = Config::new("https://example.com/v1", key);
    cfg.headers
        .insert("x-org".into(), Secret::from("org-SECRET-77"));
    let shown = format!(
        "{cfg:?} {:?} {} {:?}",
        cfg.api_key,
        cfg.api_key,
        Secret::from(key)
    );
    assert!(!shown.contains("SUPERSECRET"), "{shown}");
    assert!(!shown.contains("org-SECRET"), "{shown}");
    for c in all_clients(&cfg) {
        let c = c.unwrap();
        assert!(!format!("{:?}", c.family()).contains("SECRET"));
    }
}

#[tokio::test]
async fn error_values_never_contain_the_key_even_if_the_server_echoes_it() {
    let key = "sk-SUPERSECRET-0123456789";
    let echo = format!(
        r#"{{"error":{{"message":"bad credential {key} and Bearer {key}","type":"invalid_request_error"}}}}"#
    );
    let server = Server::start(vec![
        Reply::json(401, &echo),
        Reply::json(500, &format!("oops {key}")),
    ])
    .await;
    let mut cfg = local(&server, "/v1");
    cfg.api_key = Secret::from(key);
    let client = OpenAiChat::new(cfg).unwrap();
    for _ in 0..2 {
        let e = client
            .stream(&req(), &CancellationToken::new())
            .await
            .unwrap_err();
        let shown = format!("{e:?} | {e}");
        assert!(!shown.contains("SUPERSECRET"), "{shown}");
    }
}

#[tokio::test]
async fn connection_errors_do_not_leak_the_url_or_key() {
    // Nothing listens on this port.
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    drop(listener);
    let mut cfg = Config::new(
        format!("http://127.0.0.1:{port}/v1"),
        "sk-SUPERSECRET-0123456789",
    );
    cfg.use_system_proxy = false;
    cfg.connect_timeout = std::time::Duration::from_millis(500);
    let client = OpenAiChat::new(cfg).unwrap();
    let e = client
        .stream(&req(), &CancellationToken::new())
        .await
        .unwrap_err();
    assert!(
        matches!(e.class, ErrorClass::Network | ErrorClass::Timeout),
        "{e:?}"
    );
    assert!(e.retryable);
    assert!(!format!("{e:?}").contains("SUPERSECRET"));
}

#[tokio::test]
async fn oversized_stream_and_json_are_cut_off() {
    let big_event = format!("data: {}\n\n", "x".repeat(2000));
    let server = Server::start(vec![
        Reply::sse(&big_event),
        Reply::sse(&"data: 1\n\n".repeat(50)),
        Reply::json(
            200,
            &format!(r#"{{"data":[],"pad":"{}"}}"#, "y".repeat(5000)),
        ),
    ])
    .await;
    let cancel = CancellationToken::new();
    let mut cfg = local(&server, "/v1");
    cfg.max_event_bytes = 1000;
    let e = OpenAiChat::new(cfg.clone())
        .unwrap()
        .complete(&req(), &cancel)
        .await
        .unwrap_err();
    assert_eq!(e.class, ErrorClass::Protocol);
    assert!(e.message.contains("event"), "{}", e.message);
    cfg.max_events = 5;
    let e = OpenAiChat::new(cfg.clone())
        .unwrap()
        .complete(&req(), &cancel)
        .await
        .unwrap_err();
    assert_eq!(e.class, ErrorClass::Protocol);
    assert!(e.message.contains("events"), "{}", e.message);
    cfg.max_json_bytes = 1000;
    let e = OpenAiChat::new(cfg)
        .unwrap()
        .list_models(&cancel)
        .await
        .unwrap_err();
    assert_eq!(e.class, ErrorClass::Protocol);
}
