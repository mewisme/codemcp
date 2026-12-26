//! Streamable HTTP behaviour against the scripted in-process server.

mod common;

use std::sync::Arc;
use std::time::Duration;

use codemcp_upstream::testing::{FakeHttp, Scenario};
use codemcp_upstream::{
    CancellationToken, Connection, Limits, Secretish, TransportSpec, UpstreamError,
};
use common::*;
use serde_json::json;

const TOKEN: &str = "Bearer s3cret-token";

fn spec(url: &str) -> TransportSpec {
    TransportSpec::Http {
        url: url.into(),
        headers: vec![("Authorization".into(), Secretish::new(TOKEN))],
        allow_loopback_http: true,
        allow_private_network: false,
    }
}

async fn start(scenario: Scenario) -> FakeHttp {
    FakeHttp::start(scenario).await.unwrap()
}

#[tokio::test]
async fn modern_requests_carry_the_required_headers_and_never_a_session() {
    let server = start(Scenario::Modern).await;
    let connection = Connection::connect(spec(&server.url), limits())
        .await
        .unwrap();
    assert!(!connection.list_tools().await.unwrap().is_empty());
    let result = connection
        .call_tool("echo", args(json!({"n":1})), CancellationToken::new())
        .await
        .unwrap();
    assert_eq!(result.structured, Some(json!({"n":1})));
    let streamed = connection
        .call_tool("sse", Default::default(), CancellationToken::new())
        .await
        .unwrap();
    assert_eq!(streamed.content[0]["text"], "sse");
    assert_eq!(
        connection.read_resource("file:///a").await.unwrap()[0]["text"],
        "hello"
    );

    for request in server.requests() {
        assert_eq!(request.verb, "POST");
        assert_eq!(request.header("authorization"), Some(TOKEN));
        assert_eq!(request.header("mcp-protocol-version"), Some("2026-07-28"));
        assert_eq!(request.header("mcp-method"), Some(request.rpc()));
        assert!(request.header("mcp-session-id").is_none());
        assert_eq!(
            request.body["params"]["_meta"]["io.modelcontextprotocol/clientCapabilities"],
            json!({})
        );
    }
    let call = server
        .requests()
        .into_iter()
        .find(|r| r.rpc() == "tools/call")
        .unwrap();
    assert_eq!(call.header("mcp-name"), Some("echo"));
    assert!(!server.methods().iter().any(|m| m.contains("initializ")));
    connection.close().await;
}

#[tokio::test]
async fn refused_servers_get_exactly_one_request() {
    for scenario in [
        Scenario::Legacy,
        Scenario::Legacy400,
        Scenario::OldVersion,
        Scenario::RejectVersion,
        Scenario::BrokenDiscover,
        Scenario::Unauthorized,
        Scenario::Redirect,
    ] {
        let server = start(scenario).await;
        let error = Connection::connect(spec(&server.url), limits())
            .await
            .unwrap_err();
        match scenario {
            Scenario::Unauthorized => assert!(
                matches!(&error, UpstreamError::AuthRequired { www_authenticate: Some(c) } if c.contains("resource_metadata")),
                "{error:?}"
            ),
            Scenario::Redirect => {
                assert!(matches!(error, UpstreamError::Blocked(_)), "{error:?}");
            }
            Scenario::BrokenDiscover => {
                assert!(matches!(error, UpstreamError::Protocol(_)), "{error:?}");
            }
            _ => assert!(
                matches!(error, UpstreamError::IncompatibleProtocol { .. }),
                "{scenario:?}: {error:?}"
            ),
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
        assert_eq!(server.methods(), ["server/discover"], "{scenario:?}");
    }
}

#[tokio::test]
async fn a_silent_server_times_out() {
    let server = start(Scenario::Silent).await;
    let short = Limits {
        connect_timeout: Duration::from_millis(500),
        ..limits()
    };
    let error = Connection::connect(spec(&server.url), short)
        .await
        .unwrap_err();
    assert_eq!(error, UpstreamError::Timeout { sent: true });
}

#[tokio::test]
async fn a_broken_stream_is_an_unknown_outcome_without_resume_or_replay() {
    let server = start(Scenario::Modern).await;
    let connection = Connection::connect(spec(&server.url), limits())
        .await
        .unwrap();
    let error = connection
        .call_tool("drop", Default::default(), CancellationToken::new())
        .await
        .unwrap_err();
    assert!(
        matches!(error, UpstreamError::UnknownOutcome(_)),
        "{error:?}"
    );
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert!(server.requests().iter().all(|r| r.verb == "POST"));
    let calls = server
        .methods()
        .iter()
        .filter(|m| *m == "tools/call")
        .count();
    assert_eq!(calls, 1);
}

#[tokio::test]
async fn cancelling_closes_the_response_stream() {
    let server = start(Scenario::Modern).await;
    let connection = Arc::new(
        Connection::connect(spec(&server.url), limits())
            .await
            .unwrap(),
    );
    let cancel = CancellationToken::new();
    let running = {
        let (connection, cancel) = (connection.clone(), cancel.clone());
        tokio::spawn(async move {
            connection
                .call_tool("slow", Default::default(), cancel)
                .await
        })
    };
    eventually("the call", || {
        server.methods().contains(&"tools/call".to_owned())
    })
    .await;
    let before = server.closed_streams();
    cancel.cancel();
    assert_eq!(
        running.await.unwrap().unwrap_err(),
        UpstreamError::Cancelled { sent: true }
    );
    eventually("the stream to close", || server.closed_streams() > before).await;
    connection.close().await;
    eventually("the subscription to close", || {
        server.closed_streams() > before + 1
    })
    .await;
}

#[tokio::test]
async fn list_changes_arrive_and_limits_and_redaction_hold() {
    let server = start(Scenario::Modern).await;
    let small = Limits {
        max_response_bytes: 64 * 1024,
        ..limits()
    };
    let connection = Connection::connect(spec(&server.url), small).await.unwrap();
    let mut changes = connection.changes();
    connection
        .call_tool("mutate", Default::default(), CancellationToken::new())
        .await
        .unwrap();
    tokio::time::timeout(Duration::from_secs(5), changes.changed())
        .await
        .unwrap()
        .unwrap();

    let error = connection
        .call_tool(
            "error",
            args(json!({"message": "you sent s3cret-token"})),
            CancellationToken::new(),
        )
        .await
        .unwrap_err();
    assert_eq!(
        error,
        UpstreamError::Remote {
            code: -32603,
            message: "you sent [redacted]".into()
        }
    );

    let error = connection
        .call_tool(
            "big",
            args(json!({"bytes": 200_000})),
            CancellationToken::new(),
        )
        .await
        .unwrap_err();
    assert_eq!(error, UpstreamError::TooLarge);
}

#[tokio::test]
async fn a_request_that_never_connected_is_not_an_unknown_outcome() {
    let server = start(Scenario::Modern).await;
    let connection = Connection::connect(spec(&server.url), limits())
        .await
        .unwrap();
    drop(server);
    tokio::time::sleep(Duration::from_millis(100)).await;
    let error = connection
        .call_tool("echo", Default::default(), CancellationToken::new())
        .await
        .unwrap_err();
    assert!(matches!(error, UpstreamError::Unavailable(_)), "{error:?}");
}

#[tokio::test]
async fn endpoint_policy_is_enforced_before_anything_is_sent() {
    let server = start(Scenario::Modern).await;
    let denied = TransportSpec::Http {
        url: server.url.clone(),
        headers: Vec::new(),
        allow_loopback_http: false,
        allow_private_network: true,
    };
    let reserved = TransportSpec::Http {
        url: server.url.clone(),
        headers: vec![("Mcp-Session-Id".into(), "x".into())],
        allow_loopback_http: true,
        allow_private_network: false,
    };
    for spec in [denied, reserved] {
        let error = Connection::connect(spec, limits()).await.unwrap_err();
        assert!(matches!(error, UpstreamError::Blocked(_)), "{error:?}");
    }
    assert!(server.requests().is_empty());
}
