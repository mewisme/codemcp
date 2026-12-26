//! STDIO behaviour against the scripted fake server.

mod common;

use std::sync::Arc;
use std::time::Duration;

use codemcp_upstream::{
    CancellationToken, Connection, Limits, ListKind, TransportSpec, UpstreamError,
};
use common::*;
use serde_json::{Value, json};

async fn connect(scratch: &Scratch, scenario: &str) -> Connection {
    Connection::connect(stdio(scratch, scenario, &[]), limits())
        .await
        .unwrap()
}

async fn call(
    connection: &Connection,
    tool: &str,
    arguments: Value,
) -> Result<codemcp_upstream::CallResult, UpstreamError> {
    connection
        .call_tool(tool, args(arguments), CancellationToken::new())
        .await
}

#[tokio::test]
async fn modern_server_is_discovered_listed_and_called_without_a_legacy_handshake() {
    let scratch = Scratch::new();
    let connection = connect(&scratch, "modern").await;

    let tools = connection.list_tools().await.unwrap();
    assert!(
        tools
            .iter()
            .any(|t| t.name == "echo" && t.annotations.is_some())
    );
    let hint = connection.cache_hint(ListKind::Tools).unwrap();
    assert_eq!(hint.ttl, Some(Duration::from_millis(1500)));
    assert!(hint.private);
    // Listings are not cached: a second one goes to the server.
    connection.list_tools().await.unwrap();

    let result = call(&connection, "echo", json!({"text":"t"}))
        .await
        .unwrap();
    assert_eq!(result.structured, Some(json!({"text":"t"})));
    assert!(!result.is_error);
    assert!(call(&connection, "fail", json!({})).await.unwrap().is_error);
    let media = call(&connection, "media", json!({})).await.unwrap();
    let kinds: Vec<_> = media.content.iter().map(|c| c["type"].clone()).collect();
    assert_eq!(kinds, ["image", "resource", "resource_link"]);

    assert_eq!(
        connection.list_resources().await.unwrap()[0].uri,
        "file:///a"
    );
    assert_eq!(
        connection.list_resource_templates().await.unwrap()[0].uri_template,
        "file:///{path}"
    );
    assert_eq!(
        connection.read_resource("file:///a").await.unwrap()[0]["text"],
        "hello"
    );
    assert!(connection.list_prompts().await.unwrap()[0].arguments[0].required);
    let prompt = connection
        .get_prompt("greet", args(json!({"who":"you"})))
        .await
        .unwrap();
    assert_eq!(prompt.messages[0]["content"]["text"], "hi you");

    let received = scratch.received();
    assert_eq!(received[0], "server/discover");
    assert_eq!(scratch.count("tools/list"), 2);
    assert!(
        !received.iter().any(|m| m.contains("initializ")),
        "{received:?}"
    );
    connection.close().await;
}

#[tokio::test]
async fn servers_of_other_versions_are_refused_without_any_second_request() {
    for scenario in ["legacy", "legacy400", "old-version", "reject-version"] {
        let scratch = Scratch::new();
        let error = Connection::connect(stdio(&scratch, scenario, &[]), limits())
            .await
            .unwrap_err();
        assert!(
            matches!(error, UpstreamError::IncompatibleProtocol { .. }),
            "{scenario}: {error:?}"
        );
        if let UpstreamError::IncompatibleProtocol { supported } = error
            && scenario.ends_with("version")
        {
            assert_eq!(supported, ["2025-11-25"], "{scenario}");
        }
        assert_eq!(scratch.received(), ["server/discover"], "{scenario}");
    }
}

#[tokio::test]
async fn silent_or_malformed_discovery_fails_within_the_deadline() {
    let scratch = Scratch::new();
    let short = Limits {
        // Long enough for a loaded machine to start the process and deliver the request.
        connect_timeout: Duration::from_secs(3),
        ..limits()
    };
    let error = Connection::connect(stdio(&scratch, "silent", &[]), short)
        .await
        .unwrap_err();
    assert_eq!(error, UpstreamError::Timeout { sent: true });
    assert_eq!(scratch.received(), ["server/discover"]);

    let scratch = Scratch::new();
    let error = Connection::connect(stdio(&scratch, "broken-discover", &[]), limits())
        .await
        .unwrap_err();
    assert!(matches!(error, UpstreamError::Protocol(_)), "{error:?}");
}

#[tokio::test]
async fn pagination_is_complete_and_bounded() {
    let scratch = Scratch::new();
    let connection = connect(&scratch, "paginated").await;
    let names: Vec<_> = connection
        .list_tools()
        .await
        .unwrap()
        .into_iter()
        .map(|t| t.name)
        .collect();
    assert_eq!(names, ["a", "b", "c"]);

    let scratch = Scratch::new();
    let connection = connect(&scratch, "cursor-loop").await;
    let error = connection.list_tools().await.unwrap_err();
    assert!(matches!(error, UpstreamError::Protocol(_)), "{error:?}");
    assert_eq!(scratch.count("tools/list"), 2);

    let scratch = Scratch::new();
    let connection = connect(&scratch, "endless-pages").await;
    assert_eq!(
        connection.list_tools().await.unwrap_err(),
        UpstreamError::TooLarge
    );
    assert_eq!(scratch.count("tools/list"), Limits::default().max_pages);

    let scratch = Scratch::new();
    let connection = connect(&scratch, "huge-descriptor").await;
    assert_eq!(
        connection.list_tools().await.unwrap_err(),
        UpstreamError::TooLarge
    );

    let scratch = Scratch::new();
    let few = Limits {
        max_tools: 2,
        ..limits()
    };
    let connection = Connection::connect(stdio(&scratch, "paginated", &[]), few)
        .await
        .unwrap();
    assert_eq!(
        connection.list_tools().await.unwrap_err(),
        UpstreamError::TooLarge
    );
}

#[tokio::test]
async fn a_list_change_arrives_through_the_subscription() {
    let scratch = Scratch::new();
    let connection = connect(&scratch, "modern").await;
    let mut changes = connection.changes();
    let before = connection.list_tools().await.unwrap().len();
    call(&connection, "mutate", json!({})).await.unwrap();
    tokio::time::timeout(Duration::from_secs(5), changes.changed())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(connection.list_tools().await.unwrap().len(), before + 1);
    assert_eq!(scratch.count("subscriptions/listen"), 1);
}

#[tokio::test]
async fn server_errors_and_bad_replies_are_distinguished() {
    let scratch = Scratch::new();
    let spec = stdio(&scratch, "modern", &[("API_TOKEN", "s3cret-value")]);
    let small = Limits {
        max_response_bytes: 64 * 1024,
        ..limits()
    };
    let connection = Connection::connect(spec, small).await.unwrap();

    let error = call(
        &connection,
        "error",
        json!({"message": format!("bad s3cret-value {}", "é".repeat(3000))}),
    )
    .await
    .unwrap_err();
    let UpstreamError::Remote { code, message } = error else {
        panic!("{error:?}");
    };
    assert_eq!(code, -32603);
    assert!(message.starts_with("bad [redacted]") && message.len() < 1100);

    let error = call(&connection, "badtype", json!({})).await.unwrap_err();
    assert!(
        matches!(error, UpstreamError::UnknownOutcome(_)),
        "{error:?}"
    );
    let error = call(&connection, "inputreq", json!({})).await.unwrap_err();
    assert!(matches!(error, UpstreamError::Protocol(_)), "{error:?}");
    // No input was sent back.
    assert_eq!(scratch.count("tools/call"), 3);

    let error = call(&connection, "big", json!({"bytes": 200_000}))
        .await
        .unwrap_err();
    assert_eq!(error, UpstreamError::TooLarge);
}

#[tokio::test]
async fn cancellation_and_deadline_report_whether_the_request_left() {
    let scratch = Scratch::new();
    let one = Limits {
        max_concurrent_calls: 1,
        call_timeout: Duration::from_secs(2),
        ..limits()
    };
    let connection = Arc::new(
        Connection::connect(stdio(&scratch, "modern", &[]), one)
            .await
            .unwrap(),
    );

    let cancelled = CancellationToken::new();
    cancelled.cancel();
    let error = connection
        .call_tool("echo", Default::default(), cancelled)
        .await
        .unwrap_err();
    assert_eq!(error, UpstreamError::Cancelled { sent: false });
    assert_eq!(scratch.count("tools/call"), 0);

    let cancel = CancellationToken::new();
    let running = {
        let (connection, cancel) = (connection.clone(), cancel.clone());
        tokio::spawn(async move {
            connection
                .call_tool("slow", Default::default(), cancel)
                .await
        })
    };
    eventually("the slow call", || scratch.count("tools/call") == 1).await;
    // The only slot is taken: a queued call that is cancelled never leaves.
    let queued = CancellationToken::new();
    let waiting = connection.call_tool("echo", Default::default(), queued.clone());
    let (error, ()) = tokio::join!(waiting, async {
        tokio::time::sleep(Duration::from_millis(50)).await;
        queued.cancel();
    });
    assert_eq!(error.unwrap_err(), UpstreamError::Cancelled { sent: false });
    assert_eq!(scratch.count("tools/call"), 1);

    cancel.cancel();
    assert_eq!(
        running.await.unwrap().unwrap_err(),
        UpstreamError::Cancelled { sent: true }
    );
    eventually("the cancellation", || {
        scratch.count("notifications/cancelled") == 1
    })
    .await;

    let error = call(&connection, "slow", json!({})).await.unwrap_err();
    assert_eq!(error, UpstreamError::Timeout { sent: true });
    eventually("the timeout cancellation", || {
        scratch.count("notifications/cancelled") == 2
    })
    .await;

    // A dropped call is cancelled too, and frees its slot.
    let dropped = tokio::time::timeout(
        Duration::from_millis(100),
        call(&connection, "slow", json!({})),
    )
    .await;
    assert!(dropped.is_err());
    eventually("the abandoned cancellation", || {
        scratch.count("notifications/cancelled") == 3
    })
    .await;
    call(&connection, "echo", json!({})).await.unwrap();
}

#[tokio::test]
async fn a_crash_mid_call_is_an_unknown_outcome_and_is_not_retried() {
    let scratch = Scratch::new();
    let connection = connect(&scratch, "modern").await;
    let changes = connection.changes();
    let error = call(&connection, "crash", json!({})).await.unwrap_err();
    assert!(
        matches!(error, UpstreamError::UnknownOutcome(_)),
        "{error:?}"
    );
    eventually("death to be noticed", || !connection.is_alive()).await;
    eventually("the change signal", || changes.has_changed().unwrap()).await;
    let error = call(&connection, "echo", json!({})).await.unwrap_err();
    assert!(matches!(error, UpstreamError::Unavailable(_)), "{error:?}");
    assert_eq!(scratch.count("tools/call"), 1);
    assert_eq!(scratch.count("server/discover"), 1);
}

#[tokio::test]
async fn close_fails_in_flight_calls_and_refuses_new_ones() {
    let scratch = Scratch::new();
    let connection = Arc::new(connect(&scratch, "modern").await);
    let running = {
        let connection = connection.clone();
        tokio::spawn(async move { call(&connection, "slow", json!({})).await })
    };
    eventually("the slow call", || scratch.count("tools/call") == 1).await;
    connection.close().await;
    connection.close().await;
    let error = running.await.unwrap().unwrap_err();
    assert!(
        matches!(error, UpstreamError::UnknownOutcome(_)),
        "{error:?}"
    );
    assert!(!connection.is_alive());
    let error = call(&connection, "echo", json!({})).await.unwrap_err();
    assert!(matches!(error, UpstreamError::Unavailable(_)), "{error:?}");
}

/// Waits for the grandchild to start, then checks that it stops writing.
async fn assert_grandchild_dies(scratch: &Scratch, end: impl Future<Output = ()>) {
    let beat = scratch.log().with_extension("beat");
    let size = || std::fs::metadata(&beat).map(|m| m.len()).unwrap_or(0);
    eventually("the grandchild", || size() > 0).await;
    end.await;
    tokio::time::sleep(Duration::from_millis(200)).await;
    let after = size();
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert_eq!(size(), after, "the grandchild outlived its server");
}

#[tokio::test]
async fn the_whole_process_tree_ends_on_close_drop_and_server_exit() {
    let scratch = Scratch::new();
    let connection = connect(&scratch, "spawn-child").await;
    assert_grandchild_dies(&scratch, async { connection.close().await }).await;

    let scratch = Scratch::new();
    let connection = connect(&scratch, "spawn-child").await;
    assert_grandchild_dies(&scratch, async { drop(connection) }).await;

    // The server dies while its worker still holds its stdout: the call must still end.
    let scratch = Scratch::new();
    let connection = connect(&scratch, "spawn-child").await;
    assert_grandchild_dies(&scratch, async {
        let error = call(&connection, "crash", json!({})).await.unwrap_err();
        assert!(
            matches!(error, UpstreamError::UnknownOutcome(_)),
            "{error:?}"
        );
    })
    .await;
}

#[tokio::test]
async fn the_child_sees_only_the_allowed_environment_and_exact_arguments() {
    let scratch = Scratch::new();
    let hostile = [
        "a b",
        "\"q\"",
        "x & echo pwned > pwned.txt",
        "%PATH%",
        "|more",
        "^",
    ];
    let mut spec = stdio(&scratch, "modern", &[("GIVEN", "value")]);
    if let TransportSpec::Stdio { args, .. } = &mut spec {
        args.extend(hostile.map(str::to_owned));
    }
    assert!(std::env::var_os("CARGO_MANIFEST_DIR").is_some());
    let connection = Connection::connect(spec, limits()).await.unwrap();
    let seen = call(&connection, "env", json!({}))
        .await
        .unwrap()
        .structured
        .unwrap();
    assert_eq!(seen["env"]["GIVEN"], "value");
    assert!(seen["env"].get("CARGO_MANIFEST_DIR").is_none());
    #[cfg(windows)]
    assert_eq!(seen["env"]["NoDefaultCurrentDirectoryInExePath"], "1");
    assert_eq!(&seen["args"].as_array().unwrap()[2..], hostile);
    assert!(!scratch.0.join("pwned.txt").exists());
}

#[cfg(windows)]
#[tokio::test]
async fn a_cmd_launcher_is_found_on_path_and_cannot_be_injected_through() {
    let scratch = Scratch::new();
    // The shape of an npm shim such as `npx.cmd`.
    std::fs::write(scratch.0.join("launch.cmd"), format!("@\"{FAKE}\" %*\r\n")).unwrap();
    let hostile = ["a b", "x & echo pwned > pwned.txt", "|more", ">pwned.txt"];
    let mut list = vec![
        "modern".to_owned(),
        scratch.log().to_string_lossy().into_owned(),
    ];
    list.extend(hostile.map(str::to_owned));
    let spec = TransportSpec::Stdio {
        command: "launch".into(),
        args: list,
        env: vec![(
            "Path".into(),
            codemcp_upstream::Secretish::new(scratch.0.to_string_lossy().into_owned()),
        )],
        cwd: scratch.0.clone(),
    };
    let connection = Connection::connect(spec, limits()).await.unwrap();
    let seen = call(&connection, "env", json!({}))
        .await
        .unwrap()
        .structured
        .unwrap();
    assert_eq!(&seen["args"].as_array().unwrap()[2..], hostile);
    assert!(!scratch.0.join("pwned.txt").exists());
    connection.close().await;
}

#[tokio::test]
async fn stderr_is_bounded_and_secrets_are_removed() {
    let scratch = Scratch::new();
    let spec = stdio(&scratch, "noisy", &[("API_TOKEN", "s3cret-value")]);
    let connection = Connection::connect(spec, limits()).await.unwrap();
    eventually("the end of stderr", || {
        connection.stderr_tail().contains("TOKEN is")
    })
    .await;
    let tail = connection.stderr_tail();
    assert!(tail.len() <= 33 * 1024);
    assert!(tail.contains("TOKEN is [redacted]") && !tail.contains("s3cret"));
}

#[tokio::test]
async fn a_command_that_cannot_start_is_unavailable() {
    let scratch = Scratch::new();
    for command in ["codemcp-no-such-command", "./missing", ""] {
        let spec = TransportSpec::Stdio {
            command: command.into(),
            args: Vec::new(),
            env: Vec::new(),
            cwd: scratch.0.clone(),
        };
        let error = Connection::connect(spec, limits()).await.unwrap_err();
        assert!(matches!(error, UpstreamError::Unavailable(_)), "{command}");
    }
}
