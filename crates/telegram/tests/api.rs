//! Client behaviour against the in-process fake Bot API and raw sockets.
#![cfg(feature = "fake")]

use std::time::Duration;

use codemcp_telegram::api::{ApiError, BotCommand, Client, CommandScope, ParseMode};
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
async fn a_batch_above_the_cap_is_refused_and_a_single_update_gets_more_room() {
    let (f, c) = fake().await;
    let c = c.with_max_response_bytes(1000);
    f.push_private_message(42, &"x".repeat(2000));
    f.push_private_message(42, "/help");
    assert_eq!(c.get_updates(0, 0, 2).await, Err(ApiError::TooLarge));
    assert_eq!(c.get_updates(0, 0, 1).await.unwrap()[0].update_id, 1);
    assert_eq!(c.get_updates(2, 0, 2).await.unwrap()[0].update_id, 2);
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
async fn only_the_bot_api_itself_rejects_a_token() {
    let (f, c) = fake().await;
    for status in [401, 404] {
        for page in [json!("<html>sign in</html>"), json!({"ok": false})] {
            f.fail_next("getMe", status, page);
            assert_eq!(c.get_me().await.unwrap_err(), ApiError::Server(status));
        }
        f.fail_next(
            "getMe",
            status,
            json!({"ok": false, "error_code": status, "description": "no"}),
        );
        assert_eq!(c.get_me().await.unwrap_err(), ApiError::Unauthorized);
    }
}

#[tokio::test]
async fn send_answer_and_commands_are_recorded() {
    let (f, c) = fake().await;
    let kb = codemcp_telegram::api::InlineKeyboardMarkup {
        inline_keyboard: vec![vec![
            codemcp_telegram::api::InlineButton::callback("OK", "ok:1").styled("primary"),
            codemcp_telegram::api::InlineButton::copy("Copy", "123"),
            codemcp_telegram::api::InlineButton::link("Open", "https://t.me/bot"),
        ]],
    };
    let m = c
        .send_message(42, "<b>hi</b>", Some(ParseMode::Html), Some(&kb))
        .await
        .unwrap();
    assert_eq!(m.chat.id, 42);
    c.answer_callback_query("cb1", Some("done"), true)
        .await
        .unwrap();
    c.set_my_commands(
        &[BotCommand {
            command: "help".into(),
            description: "Show help".into(),
        }],
        CommandScope::Chat(42),
        None,
    )
    .await
    .unwrap();
    let sent = f.sent_messages();
    assert_eq!(sent[0].parse_mode.as_deref(), Some("HTML"));
    let row = &sent[0].reply_markup.as_ref().unwrap()["inline_keyboard"][0];
    assert_eq!(row[0]["callback_data"], "ok:1");
    assert_eq!(row[0]["style"], "primary");
    assert_eq!(row[1]["copy_text"]["text"], "123");
    assert_eq!(row[2]["url"], "https://t.me/bot");
    // A link button carries no callback data and a callback button carries no url.
    assert!(row[2].get("callback_data").is_none());
    assert!(row[0].get("url").is_none());
    let a = &f.answered_callbacks()[0];
    assert_eq!(a.id, "cb1");
    assert!(a.alert);
    assert_eq!(f.set_commands()[0].chat_id, 42);
    assert_eq!(f.set_commands()[0].scope, "chat");
    assert_eq!(f.set_commands()[0].commands[0].0, "help");
}

#[tokio::test]
async fn editing_replaces_the_message_and_reports_an_unchanged_edit() {
    let (f, c) = fake().await;
    let m = c
        .send_message(7, "<b>one</b>", Some(ParseMode::Html), None)
        .await
        .unwrap();
    c.edit_message_text(7, m.message_id, "<b>two</b>", Some(ParseMode::Html), None)
        .await
        .unwrap();
    assert_eq!(f.sent_messages()[0].text, "<b>two</b>");
    let same = c
        .edit_message_text(7, m.message_id, "<b>two</b>", Some(ParseMode::Html), None)
        .await
        .unwrap_err();
    assert!(same.is_not_modified(), "{same:?}");
    assert!(!same.is_parse_error());
    let gone = c
        .edit_message_text(7, 424_242, "x", None, None)
        .await
        .unwrap_err();
    assert!(matches!(gone, ApiError::BadRequest(_)));
    assert!(!gone.is_not_modified());
}

#[tokio::test]
async fn markup_telegram_would_refuse_is_refused_by_the_fake_too() {
    let (_f, c) = fake().await;
    for bad in ["<b>open", "a < b", "R&D", "<script>x</script>", "<b>x</i>"] {
        let e = c
            .send_message(7, bad, Some(ParseMode::Html), None)
            .await
            .unwrap_err();
        assert!(e.is_parse_error(), "{bad:?} -> {e:?}");
    }
    c.send_message(
        7,
        "<b>a</b> &amp; <code>b</code>",
        Some(ParseMode::Html),
        None,
    )
    .await
    .unwrap();
}

#[tokio::test]
async fn profile_and_menu_calls_reach_the_api() {
    let (f, c) = fake().await;
    c.set_commands_menu_button(42).await.unwrap();
    c.set_my_description("hello", None).await.unwrap();
    c.set_my_short_description("hi", Some("vi")).await.unwrap();
    c.delete_my_commands(CommandScope::Chat(42), None)
        .await
        .unwrap();
    c.send_typing(42).await.unwrap();
    let calls = f.recorded_calls();
    let names: Vec<&str> = calls.iter().map(|(m, _)| m.as_str()).collect();
    assert_eq!(
        names,
        [
            "setChatMenuButton",
            "setMyDescription",
            "setMyShortDescription",
            "deleteMyCommands",
            "sendChatAction"
        ]
    );
    assert_eq!(calls[0].1["menu_button"]["type"], "commands");
    assert_eq!(calls[2].1["language_code"], "vi");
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

/// The clock jumps to the connect timeout as soon as nothing else can happen.
#[tokio::test(start_paused = true)]
async fn a_connection_that_is_never_made_is_safe_to_try_again() {
    // Accepts and never answers the TLS handshake, so the request itself is never written.
    let l = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = l.local_addr().unwrap().port();
    let _held = tokio::spawn(async move {
        let mut held = Vec::new();
        while let Ok((s, _)) = l.accept().await {
            held.push(s);
        }
    });
    let c = Client::with_base_url(&format!("https://127.0.0.1:{port}"), TOKEN).unwrap();
    let e = c.send_message(1, "x", None, None).await.unwrap_err();
    assert_eq!(e, ApiError::Network);
    assert_clean(&e);
}

#[tokio::test]
async fn a_connection_that_breaks_after_the_request_leaves_the_outcome_open() {
    // The first connection closes without an answer, the second in the middle of one.
    let l = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = l.local_addr().unwrap().port();
    tokio::spawn(async move {
        for answer in ["", "HTTP/1.1 200 OK\r\nContent-Length: 500\r\n\r\n{\"ok\":"] {
            let (mut s, _) = l.accept().await.unwrap();
            let mut got = Vec::new();
            // The whole request, so that closing does not reset the connection under its last bytes.
            while !got.ends_with(b"}") {
                let mut buf = [0u8; 4096];
                match s.read(&mut buf).await {
                    Ok(n) if n > 0 => got.extend_from_slice(&buf[..n]),
                    _ => return,
                }
            }
            let _ = s.write_all(answer.as_bytes()).await;
        }
    });
    let c = Client::with_base_url(&format!("http://127.0.0.1:{port}"), TOKEN).unwrap();
    for _ in 0..2 {
        let e = c.send_message(1, "x", None, None).await.unwrap_err();
        assert_ne!(e, ApiError::Network, "it may have been delivered");
        assert_eq!(e.safe_code(), "network");
        assert_clean(&e);
    }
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
