//! Client behaviour against the in-process fake Bot API and raw sockets.
#![cfg(feature = "fake")]

use std::time::Duration;

use codemcp_telegram::api::{ApiError, BotCommand, Client, ParseMode};
use codemcp_telegram::fake::FakeTelegram;
use serde_json::json;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;

const TOKEN: &str = "123456:TEST_fake_token_value";

async fn fake() -> (FakeTelegram, Client) {
    let f = FakeTelegram::start(TOKEN, 777, "FakeBot").await;
    let c = f.client();
    (f, c)
}

fn assert_clean(e: &ApiError) {
    for s in [e.to_string(), format!("{e:?}")] {
        assert!(
            !s.contains(TOKEN) && !s.contains("TEST_fake") && !s.contains("127.0.0.1"),
            "{s}"
        );
    }
}

#[tokio::test]
async fn get_me_and_wrong_token() {
    let (f, c) = fake().await;
    let me = c.get_me().await.unwrap();
    assert_eq!(
        (me.id, me.is_bot, me.username.as_deref()),
        (777, true, Some("FakeBot"))
    );
    let wrong = Client::with_base_url(&f.base_url(), "123456:WRONG_fake_token_value").unwrap();
    let e = wrong.get_me().await.unwrap_err();
    assert_eq!(e, ApiError::Unauthorized);
    assert_eq!(e.safe_code(), "unauthorized");
    assert_clean(&e);
}

#[tokio::test]
async fn updates_honour_offset_and_limit() {
    let (f, c) = fake().await;
    for _ in 0..3 {
        f.push_private_message(42, "/help");
    }
    f.push_update(
        json!({"edited_message": {"message_id": 1, "chat": {"id": 1, "type": "private"}}}),
    );
    let all = c.get_updates(0, 0, 100).await.unwrap();
    assert_eq!(all.len(), 4);
    assert!(all[3].unknown.contains_key("edited_message"));
    assert_eq!(c.get_updates(0, 0, 2).await.unwrap().len(), 2);
    let rest = c.get_updates(3, 0, 100).await.unwrap();
    assert_eq!(
        rest.iter().map(|u| u.update_id).collect::<Vec<_>>(),
        vec![3, 4]
    );
    assert!(c.get_updates(5, 0, 100).await.unwrap().is_empty());
    assert_eq!(f.pending_updates(), 0);
}

#[tokio::test]
async fn long_poll_wakes_on_new_update() {
    let (f, c) = fake().await;
    let poll = tokio::spawn(async move { c.get_updates(0, 20, 100).await });
    tokio::time::sleep(Duration::from_millis(100)).await;
    f.push_private_message(42, "hi");
    let got = tokio::time::timeout(Duration::from_secs(3), poll)
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    assert_eq!(got.len(), 1);
}

#[tokio::test]
async fn concurrent_get_updates_conflict() {
    let (_f, c) = fake().await;
    let first = {
        let c = c.clone();
        tokio::spawn(async move { c.get_updates(0, 2, 100).await })
    };
    tokio::time::sleep(Duration::from_millis(150)).await;
    let e = c.get_updates(0, 0, 100).await.unwrap_err();
    assert_eq!(e, ApiError::Conflict { webhook: false });
    assert_eq!(e.safe_code(), "conflict");
    assert_clean(&e);
    first.abort();
}

#[tokio::test]
async fn webhook_blocks_polling_until_deleted() {
    let (f, c) = fake().await;
    assert!(!c.get_webhook_info().await.unwrap().is_active());
    f.set_webhook("https://example.invalid/hook");
    assert!(c.get_webhook_info().await.unwrap().is_active());
    let e = c.get_updates(0, 0, 10).await.unwrap_err();
    assert_eq!(e, ApiError::Conflict { webhook: true });
    assert_eq!(e.safe_code(), "webhook_active");
    c.delete_webhook().await.unwrap();
    assert!(c.get_updates(0, 0, 10).await.unwrap().is_empty());
}

#[tokio::test]
async fn error_classification_over_the_wire() {
    let (f, c) = fake().await;
    f.rate_limit_next(7);
    let e = c.get_me().await.unwrap_err();
    assert_eq!(
        e,
        ApiError::RateLimited {
            retry_after_secs: 7
        }
    );
    assert_clean(&e);

    f.fail_next("getMe", 502, json!("<html>bad gateway</html>"));
    assert_eq!(c.get_me().await.unwrap_err(), ApiError::Server(502));

    f.fail_next(
        "sendMessage",
        400,
        json!({"ok": false, "error_code": 400, "description": format!("Bad Request: token {TOKEN}\n<b>x</b>")}),
    );
    let e = c.send_message(5, "x", None, None).await.unwrap_err();
    let ApiError::BadRequest(d) = &e else {
        panic!("{e:?}")
    };
    assert!(!d.contains(TOKEN) && !d.contains('\n'));
    assert_clean(&e);

    f.block_user(9);
    let e = c.send_message(9, "x", None, None).await.unwrap_err();
    assert_eq!(e, ApiError::Forbidden);
    assert_clean(&e);

    f.fail_next("getMe", 200, json!({"nonsense": true}));
    assert_eq!(c.get_me().await.unwrap_err(), ApiError::Decode);
}

#[tokio::test]
async fn send_answer_and_commands_are_recorded() {
    let (f, c) = fake().await;
    let kb = codemcp_telegram::api::InlineKeyboardMarkup {
        inline_keyboard: vec![vec![codemcp_telegram::api::InlineButton {
            text: "OK".into(),
            callback_data: "ok:1".into(),
        }]],
    };
    let m = c
        .send_message(42, "<b>hi</b>", Some(ParseMode::Html), Some(&kb))
        .await
        .unwrap();
    assert_eq!(m.chat.id, 42);
    c.answer_callback_query("cb1", Some("done")).await.unwrap();
    c.set_my_commands(
        &[BotCommand {
            command: "help".into(),
            description: "Show help".into(),
        }],
        42,
    )
    .await
    .unwrap();
    let sent = f.sent_messages();
    assert_eq!(sent[0].parse_mode.as_deref(), Some("HTML"));
    assert_eq!(
        sent[0].reply_markup.as_ref().unwrap()["inline_keyboard"][0][0]["callback_data"],
        "ok:1"
    );
    assert_eq!(f.answered_callbacks()[0].id, "cb1");
    assert_eq!(f.set_commands()[0].chat_id, 42);
    assert_eq!(f.set_commands()[0].commands[0].0, "help");
}

#[tokio::test]
async fn response_size_is_capped_while_streaming() {
    let (f, c) = fake().await;
    let small = c.clone().with_max_response_bytes(512);
    f.fail_next(
        "getMe",
        200,
        json!({"ok": true, "result": {"id": 1, "padding": "x".repeat(4096)}}),
    );
    let e = small.get_me().await.unwrap_err();
    assert_eq!(e, ApiError::TooLarge);
    assert_clean(&e);
    // A body without Content-Length (chunked) is capped as well.
    let l = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = l.local_addr().unwrap().port();
    tokio::spawn(async move {
        let (mut s, _) = l.accept().await.unwrap();
        let mut buf = [0u8; 4096];
        let _ = s.read(&mut buf).await;
        let _ = s
            .write_all(b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n")
            .await;
        for _ in 0..64 {
            if s.write_all(b"100\r\n").await.is_err() {
                return;
            }
            if s.write_all(&[b'a'; 256]).await.is_err() || s.write_all(b"\r\n").await.is_err() {
                return;
            }
        }
        let _ = s.write_all(b"0\r\n\r\n").await;
    });
    let c = Client::with_base_url(&format!("http://127.0.0.1:{port}"), TOKEN)
        .unwrap()
        .with_max_response_bytes(1024);
    assert_eq!(c.get_me().await.unwrap_err(), ApiError::TooLarge);
}

#[tokio::test]
async fn timeout_network_and_redirect() {
    // Accepts but never answers.
    let l = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = l.local_addr().unwrap().port();
    tokio::spawn(async move {
        let mut held = Vec::new();
        while let Ok((s, _)) = l.accept().await {
            held.push(s);
        }
    });
    let c = Client::with_base_url(&format!("http://127.0.0.1:{port}"), TOKEN)
        .unwrap()
        .with_request_timeout(Duration::from_millis(200));
    let e = c.get_me().await.unwrap_err();
    assert_eq!(e, ApiError::Timeout);
    assert_eq!(e.safe_code(), "network");
    assert_clean(&e);

    // Closed port.
    let l = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = l.local_addr().unwrap().port();
    drop(l);
    let c = Client::with_base_url(&format!("http://127.0.0.1:{port}"), TOKEN).unwrap();
    let e = c.get_me().await.unwrap_err();
    assert_eq!(e, ApiError::Network);
    assert_clean(&e);

    // Redirects are never followed (the target would receive the token).
    let target = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let target_port = target.local_addr().unwrap().port();
    let l = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = l.local_addr().unwrap().port();
    tokio::spawn(async move {
        let (mut s, _) = l.accept().await.unwrap();
        let mut buf = [0u8; 4096];
        let _ = s.read(&mut buf).await;
        let resp = format!(
            "HTTP/1.1 302 Found\r\nLocation: http://127.0.0.1:{target_port}/x\r\nContent-Length: 0\r\n\r\n"
        );
        let _ = s.write_all(resp.as_bytes()).await;
    });
    let c = Client::with_base_url(&format!("http://127.0.0.1:{port}"), TOKEN).unwrap();
    let e = c.get_me().await.unwrap_err();
    assert_clean(&e);
    let followed = tokio::time::timeout(Duration::from_millis(300), target.accept()).await;
    assert!(followed.is_err(), "redirect target was contacted");
}
