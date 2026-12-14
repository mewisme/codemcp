//! Telegram integration through the real gateway: real IPC windows, real SQLite store, real poller, and a labelled
//! FAKE of the Telegram Bot API (never a real Telegram connection).
#![allow(missing_docs)]

mod common;

use codemcp_gateway::run::{Running, StartOptions, start_with};
use codemcp_gateway::telegram::TelegramSeams;
use codemcp_protocol::ErrorCode;
use codemcp_telegram::fake::FakeTelegram;
use common::{Client, cfg, ok_responder, temp_state_dir};
use serde_json::{Value, json};
use std::path::{Path, PathBuf};
use std::time::Duration;

const TOKEN: &str = "123456:TEST_fake_token_value";
const BOT_ID: i64 = 123_456;

fn seams(base: &str) -> TelegramSeams {
    TelegramSeams {
        base_url: Some(base.to_owned()),
        long_poll_secs: Some(1),
        supervise_ms: Some(150),
        watch_ms: Some(100),
        backoff_ms: Some((50, 200)),
    }
}

async fn boot(dir: &Path, fake: &FakeTelegram) -> Running {
    start_with(
        cfg(dir),
        StartOptions {
            telegram: seams(&fake.base_url()),
            ..StartOptions::default()
        },
    )
    .await
    .unwrap()
}

async fn until<F, Fut>(what: &str, mut f: F)
where
    F: FnMut() -> Fut,
    Fut: Future<Output = bool>,
{
    for _ in 0..300 {
        if f().await {
            return;
        }
        tokio::time::sleep(Duration::from_millis(30)).await;
    }
    panic!("timed out waiting for {what}");
}

async fn ok(c: &Client, method: &str, p: Value) -> Value {
    let r = c.request(method, p).await;
    assert!(r.error.is_none(), "{method}: {:?}", r.error);
    r.payload
}

async fn err(c: &Client, method: &str, p: Value) -> ErrorCode {
    c.request(method, p).await.error.expect("an error").code
}

struct Rig {
    dir: PathBuf,
    fake: FakeTelegram,
    gw: Running,
    w1: Client,
    w2: Client,
}

/// Starts everything and brings the bot to `connected` with pairing allowed.
async fn rig(name: &str) -> Rig {
    let dir = temp_state_dir(name);
    let fake = FakeTelegram::start(TOKEN, BOT_ID, "codemcp_test_bot").await;
    let gw = boot(&dir, &fake).await;
    let w1 = Client::connect(&dir, "w1", ok_responder()).await;
    let w2 = Client::connect(&dir, "w2", ok_responder()).await;
    ok(&w1, "telegram.setCredential", json!({"token": TOKEN})).await;
    ok(&w1, "telegram.configure", json!({"enabled": true})).await;
    let r = Rig {
        dir,
        fake,
        gw,
        w1,
        w2,
    };
    r.connected().await;
    r
}

impl Rig {
    async fn connected(&self) {
        until("bot connected", || async {
            self.w1.request("telegram.status", json!({})).await.payload["state"] == "connected"
        })
        .await;
    }

    async fn new_code(&self) -> String {
        ok(&self.w1, "telegram.pairing.regenerate", json!({})).await["code"]
            .as_str()
            .unwrap()
            .to_owned()
    }

    async fn pending(&self) -> Vec<Value> {
        ok(&self.w1, "telegram.pairing.pending", json!({})).await["requests"]
            .as_array()
            .unwrap()
            .clone()
    }

    async fn wait_pending(&self, n: usize) {
        until("pending requests", || async {
            self.pending().await.len() == n
        })
        .await;
    }

    async fn review(&self, w: &Client, request: &Value) -> Value {
        ok(
            w,
            "telegram.pairing.review",
            json!({"requestId": request["requestId"]}),
        )
        .await
    }

    /// Pairs `user` completely (code, request, approve) and returns the account.
    async fn pair(&self, user: i64) -> Value {
        let code = self.new_code().await;
        self.fake
            .push_private_message(user, &format!("/start {code}"));
        self.wait_pending(1).await;
        let req = self.pending().await.remove(0);
        let rv = self.review(&self.w1, &req).await;
        let out = ok(
            &self.w1,
            "telegram.pairing.decide",
            json!({"requestId": req["requestId"], "decisionToken": rv["decisionToken"], "approve": true}),
        )
        .await;
        out["account"].clone()
    }

    async fn texts_to(&self, chat: i64) -> Vec<String> {
        self.fake
            .sent_messages()
            .into_iter()
            .filter(|m| m.chat_id == chat)
            .map(|m| m.text)
            .collect()
    }

    async fn says(&self, chat: i64, needle: &str) {
        let needle = needle.to_owned();
        until("a Telegram reply", || {
            let needle = needle.clone();
            async move {
                self.texts_to(chat)
                    .await
                    .iter()
                    .any(|t| t.contains(&needle))
            }
        })
        .await;
    }

    fn stop(self) {
        self.w1.close();
        self.w2.close();
        drop(self.fake);
        let dir = self.dir;
        let gw = self.gw;
        tokio::spawn(async move {
            gw.shutdown().await;
            let _ = std::fs::remove_dir_all(dir);
        });
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn pairing_creates_pending_only_then_approve_pairs_and_consumes_the_code() {
    let r = rig("tg-approve").await;
    let code = r.new_code().await;
    let view = ok(&r.w1, "telegram.pairing.current", json!({})).await["pairing"].clone();
    assert_eq!(view["code"], code);
    assert_eq!(
        view["link"],
        format!("https://t.me/codemcp_test_bot?start={code}")
    );
    assert!(
        view["qrSvg"].as_str().unwrap().starts_with("<svg")
            || view["qrSvg"].as_str().unwrap().contains("<svg")
    );
    assert_eq!(code.len(), 22);

    r.fake.push_private_message(111, &format!("/start {code}"));
    r.wait_pending(1).await;
    // Valid code from a private user is PENDING only: nothing is paired, no capability is granted.
    let accounts = ok(&r.w1, "telegram.accounts.list", json!({})).await;
    assert_eq!(accounts["accounts"].as_array().unwrap().len(), 0);
    r.says(111, "Waiting for approval").await;
    r.fake.push_private_message(111, "/status");
    r.says(111, "not paired").await;

    let req = r.pending().await.remove(0);
    assert_eq!(req["identity"]["userId"], "111");
    assert_eq!(req["identity"]["chatId"], "111");
    let rv = r.review(&r.w1, &req).await;
    let out = ok(
        &r.w1,
        "telegram.pairing.decide",
        json!({"requestId": req["requestId"], "decisionToken": rv["decisionToken"], "approve": true}),
    )
    .await;
    assert_eq!(out["account"]["userId"], "111");
    assert_eq!(out["account"]["role"], "viewer");
    r.says(111, "Paired with CodeMCP").await;

    // The code is consumed for everyone, forever.
    assert!(ok(&r.w1, "telegram.pairing.current", json!({})).await["pairing"].is_null());
    r.fake.push_private_message(222, &format!("/start {code}"));
    r.says(222, "not valid").await;
    assert!(r.pending().await.is_empty());

    // A paired account can use the safe commands.
    r.fake.push_private_message(111, "/status");
    r.says(111, "CodeMCP status").await;
    r.stop();
}

#[tokio::test(flavor = "multi_thread")]
async fn deny_is_scoped_to_the_code_and_the_user() {
    let r = rig("tg-deny").await;
    let code = r.new_code().await;
    r.fake.push_private_message(111, &format!("/code {code}"));
    r.wait_pending(1).await;
    let req = r.pending().await.remove(0);
    let rv = r.review(&r.w1, &req).await;
    ok(
        &r.w1,
        "telegram.pairing.decide",
        json!({"requestId": req["requestId"], "decisionToken": rv["decisionToken"], "approve": false}),
    )
    .await;
    r.says(111, "denied").await;
    // The same user cannot retry the same code.
    r.fake.push_private_message(111, &format!("/start {code}"));
    tokio::time::sleep(Duration::from_millis(400)).await;
    assert!(r.pending().await.is_empty());
    // Another person still can.
    r.fake.push_private_message(222, &format!("/start {code}"));
    r.wait_pending(1).await;
    // A regenerated code lets the denied user ask again: no permanent ban.
    let fresh = r.new_code().await;
    assert!(
        r.pending().await.is_empty(),
        "regenerate invalidates the earlier requests"
    );
    r.fake.push_private_message(111, &format!("/start {fresh}"));
    r.wait_pending(1).await;
    assert_eq!(r.pending().await[0]["identity"]["userId"], "111");
    r.stop();
}

#[tokio::test(flavor = "multi_thread")]
async fn decisions_need_the_minted_token_from_the_same_window() {
    let r = rig("tg-token").await;
    let code = r.new_code().await;
    r.fake.push_private_message(111, &format!("/start {code}"));
    r.wait_pending(1).await;
    let req = r.pending().await.remove(0);
    let rv = r.review(&r.w1, &req).await;
    let id = req["requestId"].clone();
    let tok = rv["decisionToken"].clone();
    // Another window, a wrong token and a missing token never decide.
    assert_eq!(
        err(
            &r.w2,
            "telegram.pairing.decide",
            json!({"requestId": id, "decisionToken": tok, "approve": true})
        )
        .await,
        ErrorCode::Conflict
    );
    assert_eq!(
        err(
            &r.w1,
            "telegram.pairing.decide",
            json!({"requestId": id, "decisionToken": "forged", "approve": true})
        )
        .await,
        ErrorCode::Conflict
    );
    assert_eq!(
        err(
            &r.w1,
            "telegram.pairing.decide",
            json!({"requestId": id, "approve": true})
        )
        .await,
        ErrorCode::InvalidRequest
    );
    assert_eq!(
        ok(&r.w1, "telegram.accounts.list", json!({})).await["accounts"]
            .as_array()
            .unwrap()
            .len(),
        0
    );
    // A newer review by another window supersedes the first token.
    let rv2 = r.review(&r.w2, &req).await;
    assert_eq!(
        err(
            &r.w1,
            "telegram.pairing.decide",
            json!({"requestId": id, "decisionToken": tok, "approve": true})
        )
        .await,
        ErrorCode::Conflict
    );
    // A regenerated code makes the open review stale.
    r.new_code().await;
    assert_eq!(
        err(
            &r.w2,
            "telegram.pairing.decide",
            json!({"requestId": id, "decisionToken": rv2["decisionToken"], "approve": true})
        )
        .await,
        ErrorCode::Conflict
    );
    assert_eq!(
        ok(&r.w1, "telegram.accounts.list", json!({})).await["accounts"]
            .as_array()
            .unwrap()
            .len(),
        0
    );
    r.stop();
}

#[tokio::test(flavor = "multi_thread")]
async fn racing_approvals_have_exactly_one_winner() {
    for round in 0..5 {
        let r = rig(&format!("tg-race{round}")).await;
        let code = r.new_code().await;
        r.fake.push_private_message(111, &format!("/start {code}"));
        r.fake.push_private_message(222, &format!("/start {code}"));
        r.wait_pending(2).await;
        let reqs = r.pending().await;
        let a = r.review(&r.w1, &reqs[0]).await;
        let b = r.review(&r.w2, &reqs[1]).await;
        let (x, y) = tokio::join!(
            r.w1.request(
                "telegram.pairing.decide",
                json!({"requestId": reqs[0]["requestId"], "decisionToken": a["decisionToken"], "approve": true})
            ),
            r.w2.request(
                "telegram.pairing.decide",
                json!({"requestId": reqs[1]["requestId"], "decisionToken": b["decisionToken"], "approve": true})
            ),
        );
        let wins = [&x, &y].iter().filter(|e| e.error.is_none()).count();
        assert_eq!(wins, 1, "round {round}: {x:?} {y:?}");
        let loser = if x.error.is_some() { &x } else { &y };
        assert_eq!(loser.error.as_ref().unwrap().code, ErrorCode::Conflict);
        let accounts = ok(&r.w1, "telegram.accounts.list", json!({})).await;
        assert_eq!(
            accounts["accounts"].as_array().unwrap().len(),
            1,
            "round {round}"
        );
        r.stop();
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn only_private_user_chats_reach_pairing_or_commands() {
    let r = rig("tg-private").await;
    let code = r.new_code().await;
    let text = format!("/start {code}");
    let msg = |chat: Value, from: Value, extra: Value| {
        let mut m = json!({"message_id": 1, "date": 1, "text": text, "chat": chat, "from": from});
        if let (Some(m), Some(e)) = (m.as_object_mut(), extra.as_object()) {
            m.extend(e.clone());
        }
        m
    };
    let user = json!({"id": 333, "is_bot": false, "first_name": "G"});
    let kinds = [
        json!({"message": msg(json!({"id": -100, "type": "group"}), user.clone(), json!({}))}),
        json!({"message": msg(json!({"id": -1001, "type": "supergroup"}), user.clone(), json!({}))}),
        json!({"channel_post": msg(json!({"id": -1002, "type": "channel"}), user.clone(), json!({}))}),
        json!({"edited_message": msg(json!({"id": 333, "type": "private"}), user.clone(), json!({}))}),
        json!({"business_message": msg(json!({"id": 333, "type": "private"}), user.clone(), json!({}))}),
        json!({"inline_query": {"id": "1", "from": user.clone(), "query": text, "offset": ""}}),
        json!({"message": msg(json!({"id": 333, "type": "private"}), json!({"id": 333, "is_bot": true, "first_name": "B"}), json!({}))}),
        json!({"message": msg(json!({"id": 444, "type": "private"}), user.clone(), json!({}))}),
        json!({"message": msg(json!({"id": 333, "type": "private"}), user.clone(), json!({"sender_chat": {"id": -5, "type": "channel"}}))}),
    ];
    for k in kinds {
        r.fake.push_update(k);
    }
    // A real private message after them proves the poller is alive and ordered.
    r.fake.push_private_message(555, &text);
    r.wait_pending(1).await;
    tokio::time::sleep(Duration::from_millis(300)).await;
    let pending = r.pending().await;
    assert_eq!(pending.len(), 1);
    assert_eq!(pending[0]["identity"]["userId"], "555");
    // Nothing was answered to the rejected updates.
    for chat in [333, -100, -1001, -1002, 444] {
        assert!(r.texts_to(chat).await.is_empty(), "reply to {chat}");
    }
    r.stop();
}

#[tokio::test(flavor = "multi_thread")]
async fn commands_follow_the_registry_and_policy_changes_apply_at_once() {
    let r = rig("tg-policy").await;
    let account = r.pair(111).await;
    assert_eq!(account["capabilities"]["monitoring.status"], true);
    assert_eq!(account["capabilities"]["approvals.list"], false);

    // Off by default: /approvals and /stop are refused; Telegram cannot enable them.
    r.fake.push_private_message(111, "/approvals");
    r.says(111, "disabled").await;
    r.fake.push_private_message(111, "/settings");
    r.says(111, "managed from the CodeMCP Telegram page").await;

    // Unsupported features cannot be switched on, effectful ones need confirmation.
    assert_eq!(
        err(
            &r.w1,
            "telegram.features.set",
            json!({"id": "tools.execute", "enabled": true, "confirm": true})
        )
        .await,
        ErrorCode::UnsupportedCapability
    );
    assert_eq!(
        err(
            &r.w1,
            "telegram.features.set",
            json!({"id": "approvals.list", "enabled": true})
        )
        .await,
        ErrorCode::InvalidRequest
    );
    ok(
        &r.w1,
        "telegram.features.set",
        json!({"id": "approvals.list", "enabled": true, "confirm": true}),
    )
    .await;
    // Global on, but the role ceiling (viewer) still refuses.
    r.fake.push_private_message(111, "/approvals");
    until("second refusal", || async {
        r.texts_to(111)
            .await
            .iter()
            .filter(|t| t.contains("disabled"))
            .count()
            >= 2
    })
    .await;
    ok(
        &r.w1,
        "telegram.accounts.update",
        json!({"userId": "111", "role": "operator", "overrides": {"approvals.list": true}}),
    )
    .await;
    r.fake.push_private_message(111, "/approvals");
    r.says(111, "No approvals are waiting").await;

    // Disable takes effect on the very next message; revoke removes the pairing.
    ok(
        &r.w1,
        "telegram.accounts.disable",
        json!({"userId": "111", "disabled": true}),
    )
    .await;
    let before = r.texts_to(111).await.len();
    r.fake.push_private_message(111, "/status");
    tokio::time::sleep(Duration::from_millis(500)).await;
    assert_eq!(r.texts_to(111).await.len(), before);
    ok(
        &r.w1,
        "telegram.accounts.disable",
        json!({"userId": "111", "disabled": false}),
    )
    .await;
    ok(&r.w1, "telegram.accounts.revoke", json!({"userId": "111"})).await;
    r.fake.push_private_message(111, "/status");
    until("unpaired reply", || async {
        r.texts_to(111)
            .await
            .iter()
            .filter(|t| t.contains("not paired"))
            .count()
            >= 1
    })
    .await;
    r.stop();
}

#[tokio::test(flavor = "multi_thread")]
async fn a_paired_account_is_notified_of_a_new_pairing_request_and_only_if_subscribed() {
    let r = rig("tg-notify").await;
    r.pair(111).await;
    let code = r.new_code().await;
    r.fake.push_private_message(222, &format!("/start {code}"));
    // security.notice is subscribed by default.
    r.says(111, "asked to pair").await;
    let status = ok(&r.w1, "telegram.status", json!({})).await;
    assert!(status["queue"]["sent"].as_i64().unwrap() >= 1);

    // Muted accounts get nothing.
    ok(
        &r.w1,
        "telegram.notifications.set",
        json!({"userId": "111", "mode": "muted"}),
    )
    .await;
    let n = r.texts_to(111).await.len();
    let code2 = r.new_code().await;
    r.fake.push_private_message(333, &format!("/start {code2}"));
    r.wait_pending(1).await;
    tokio::time::sleep(Duration::from_millis(1500)).await;
    assert_eq!(r.texts_to(111).await.len(), n);
    r.stop();
}

#[tokio::test(flavor = "multi_thread")]
async fn blocked_chats_are_reported_as_failed_not_delivered() {
    let r = rig("tg-blocked").await;
    r.pair(111).await;
    r.fake.block_user(111);
    let code = r.new_code().await;
    r.fake.push_private_message(222, &format!("/start {code}"));
    until("failed delivery", || async {
        ok(&r.w1, "telegram.status", json!({})).await["queue"]["failed"]
            .as_i64()
            .unwrap_or(0)
            >= 1
    })
    .await;
    let act = ok(&r.w1, "telegram.activity.list", json!({"limit": 50})).await;
    assert!(
        act["entries"]
            .as_array()
            .unwrap()
            .iter()
            .any(|e| e["type"] == "notification" && e["result"] == "blocked")
    );
    r.stop();
}

#[tokio::test(flavor = "multi_thread")]
async fn restart_never_resurrects_a_code_and_needs_the_token_again() {
    let dir = temp_state_dir("tg-restart");
    let fake = FakeTelegram::start(TOKEN, BOT_ID, "codemcp_test_bot").await;
    let gw = boot(&dir, &fake).await;
    let w = Client::connect(&dir, "w1", ok_responder()).await;
    ok(&w, "telegram.setCredential", json!({"token": TOKEN})).await;
    ok(&w, "telegram.configure", json!({"enabled": true})).await;
    until("connected", || async {
        w.request("telegram.status", json!({})).await.payload["state"] == "connected"
    })
    .await;
    let code = ok(&w, "telegram.pairing.regenerate", json!({})).await["code"]
        .as_str()
        .unwrap()
        .to_owned();
    fake.push_private_message(111, &format!("/start {code}"));
    until("pending", || async {
        ok(&w, "telegram.pairing.pending", json!({})).await["requests"]
            .as_array()
            .unwrap()
            .len()
            == 1
    })
    .await;
    let req = ok(&w, "telegram.pairing.pending", json!({})).await["requests"][0].clone();
    let rv = ok(
        &w,
        "telegram.pairing.review",
        json!({"requestId": req["requestId"]}),
    )
    .await;
    ok(&w, "telegram.pairing.decide", json!({"requestId": req["requestId"], "decisionToken": rv["decisionToken"], "approve": true})).await;
    // A second pending request on the SAME (now consumed) session cannot exist; also pend another to prove invalidation.
    w.close();
    gw.shutdown().await;

    let gw = boot(&dir, &fake).await;
    let w = Client::connect(&dir, "w1", ok_responder()).await;
    let st = ok(&w, "telegram.status", json!({})).await;
    assert_eq!(st["hasCredential"], false);
    assert_eq!(st["state"], "needs_token");
    assert!(ok(&w, "telegram.pairing.current", json!({})).await["pairing"].is_null());
    let accounts = ok(&w, "telegram.accounts.list", json!({})).await;
    assert_eq!(
        accounts["accounts"][0]["userId"], "111",
        "the pairing is durable"
    );
    ok(&w, "telegram.setCredential", json!({"token": TOKEN})).await;
    until("connected again", || async {
        w.request("telegram.status", json!({})).await.payload["state"] == "connected"
    })
    .await;
    fake.push_private_message(222, &format!("/start {code}"));
    until("invalid code reply", || async {
        fake.sent_messages()
            .iter()
            .any(|m| m.chat_id == 222 && m.text.contains("not valid"))
    })
    .await;
    assert!(
        ok(&w, "telegram.pairing.pending", json!({})).await["requests"]
            .as_array()
            .unwrap()
            .is_empty()
    );

    // Neither the token nor any code is in the database file.
    let db = std::fs::read(dir.join("telegram.db")).unwrap();
    let wal = std::fs::read(dir.join("telegram.db-wal")).unwrap_or_default();
    for blob in [&db, &wal] {
        let s = String::from_utf8_lossy(blob);
        assert!(!s.contains("TEST_fake_token_value") && !s.contains(&code));
    }
    w.close();
    gw.shutdown().await;
    let _ = std::fs::remove_dir_all(dir);
}

#[tokio::test(flavor = "multi_thread")]
async fn bad_token_webhook_and_secrecy() {
    let dir = temp_state_dir("tg-token-bad");
    let fake = FakeTelegram::start(TOKEN, BOT_ID, "codemcp_test_bot").await;
    let gw = boot(&dir, &fake).await;
    let w = Client::connect(&dir, "w1", ok_responder()).await;
    // Defaults: disabled, nothing configured, no polling.
    let st = ok(&w, "telegram.status", json!({})).await;
    assert_eq!(st["state"], "disabled");
    assert_eq!(st["hasCredential"], false);
    assert_eq!(fake.call_count("getUpdates"), 0);
    // A rejected token is refused and never kept.
    assert_eq!(
        err(
            &w,
            "telegram.setCredential",
            json!({"token": "123456:WRONG_token_value"})
        )
        .await,
        ErrorCode::InvalidRequest
    );
    assert_eq!(
        ok(&w, "telegram.status", json!({})).await["hasCredential"],
        false
    );
    assert_eq!(
        err(
            &w,
            "telegram.setCredential",
            json!({"token": "not a token"})
        )
        .await,
        ErrorCode::InvalidRequest
    );
    // A webhook set elsewhere is reported, never silently removed.
    fake.set_webhook("https://example.invalid/hook");
    ok(&w, "telegram.setCredential", json!({"token": TOKEN})).await;
    ok(&w, "telegram.configure", json!({"enabled": true})).await;
    until("conflict", || async {
        w.request("telegram.status", json!({})).await.payload["state"] == "conflict"
    })
    .await;
    let st = ok(&w, "telegram.status", json!({})).await;
    assert_eq!(st["webhookActive"], true);
    assert_eq!(st["polling"]["lastErrorCode"], "webhook_active");
    assert!(!st.to_string().contains("TEST_fake_token_value"));
    ok(&w, "telegram.webhook.delete", json!({})).await;
    until("connected", || async {
        w.request("telegram.status", json!({})).await.payload["state"] == "connected"
    })
    .await;
    let t = ok(&w, "telegram.test", json!({})).await;
    assert_eq!(t["ok"], true);
    assert_eq!(t["bot"]["username"], "codemcp_test_bot");
    assert!(!t.to_string().contains("TEST_fake_token_value"));
    // Removing the token stops the poller and forgets everything secret.
    let st = ok(&w, "telegram.clearCredential", json!({})).await;
    assert_eq!(st["hasCredential"], false);
    assert_eq!(st["state"], "needs_token");
    w.close();
    gw.shutdown().await;
    let _ = std::fs::remove_dir_all(dir);
}

#[tokio::test(flavor = "multi_thread")]
async fn admin_methods_are_not_tools_resources_or_prompts() {
    let dir = temp_state_dir("tg-isolation");
    let fake = FakeTelegram::start(TOKEN, BOT_ID, "codemcp_test_bot").await;
    let gw = boot(&dir, &fake).await;
    for t in gw.mcp.registry().tools() {
        assert!(!t.name.to_lowercase().contains("telegram"), "{}", t.name);
    }
    let w = Client::connect(&dir, "w1", ok_responder()).await;
    // The eval bridge dispatches tools only; an administrative method name is not one.
    let r = w
        .request(
            "eval.toolCall",
            json!({"tool": "telegram.status", "args": {}}),
        )
        .await;
    assert!(r.error.is_some());
    let r = w.request("eval.toolList", json!({})).await;
    assert!(!r.payload.to_string().contains("telegram"));
    // An unauthenticated connection cannot reach them either.
    let (tx, mut rx, _tasks) = Client::raw(&dir).await;
    tx.send(
        codemcp_protocol::Envelope::request("x1", "telegram.status", json!({}))
            .encode()
            .unwrap(),
    )
    .unwrap();
    let reply = tokio::time::timeout(Duration::from_secs(3), rx.recv())
        .await
        .ok()
        .flatten();
    assert!(reply.is_none_or(|e| e.error.is_some()));
    w.close();
    gw.shutdown().await;
    let _ = std::fs::remove_dir_all(dir);
}

#[tokio::test(flavor = "multi_thread")]
async fn rate_limited_notifications_wait_retry_after_and_are_not_lost() {
    let r = rig("tg-429").await;
    r.pair(111).await;
    r.fake.fail_next(
        "sendMessage",
        429,
        json!({"ok": false, "error_code": 429, "description": "Too Many Requests: retry after 1", "parameters": {"retry_after": 1}}),
    );
    let code = r.new_code().await;
    r.fake.push_private_message(222, &format!("/start {code}"));
    // The 429 may hit the pairing reply or the notification; either way the notification still arrives once the
    // retry window passed, and nothing is reported as sent before Telegram accepted it.
    r.says(111, "asked to pair").await;
    let st = ok(&r.w1, "telegram.status", json!({})).await;
    assert_eq!(st["queue"]["failed"], 0);
    r.stop();
}

#[tokio::test(flavor = "multi_thread")]
async fn stop_needs_permission_a_workspace_and_a_live_single_use_button() {
    let r = rig("tg-stop").await;
    r.pair(111).await;
    ok(
        &r.w1,
        "telegram.features.set",
        json!({"id": "operations.stop", "enabled": true, "confirm": true}),
    )
    .await;
    // A viewer cannot use it even with the feature on.
    r.fake.push_private_message(111, "/stop");
    r.says(111, "disabled").await;
    ok(
        &r.w1,
        "telegram.accounts.update",
        json!({"userId": "111", "role": "operator", "overrides": {"operations.stop": true}}),
    )
    .await;
    // No active workspace: nothing to stop, and no button is offered.
    r.fake.push_private_message(111, "/stop");
    r.says(111, "No workspace is active").await;
    // A forged or stale button does nothing and is answered as expired.
    r.fake
        .push_callback(111, "cb-forged", "stop:forgedforgedforged");
    until("callback answered", || async {
        !r.fake.answered_callbacks().is_empty()
    })
    .await;
    assert!(
        r.fake.answered_callbacks()[0]
            .text
            .as_deref()
            .unwrap_or("")
            .contains("expired")
    );
    // Someone who is not paired cannot press anything.
    r.fake.push_callback(999, "cb-stranger", "stop:whatever");
    r.fake.push_private_message(999, "/status");
    r.says(999, "not paired").await;
    assert_eq!(r.fake.answered_callbacks().len(), 1);
    r.stop();
}
