//! Telegram integration through the real gateway: real IPC windows, real SQLite store, real poller, and a labelled
//! FAKE of the Telegram Bot API (never a real Telegram connection).
#![allow(missing_docs)]

use crate::common::{Client, Responder, cfg, ok_responder, start_with, temp_state_dir};
use codemcp_gateway::run::{Running, StartOptions};
use codemcp_gateway::telegram::TelegramSeams;
use codemcp_protocol::ErrorCode;
use codemcp_telegram::fake::{FakeTelegram, SentMessage};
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
        rate_max: Some(200),
        live_ms: Some(200),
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

struct Mcp {
    url: String,
    token: String,
}

fn mcp(dir: &Path) -> Mcp {
    let v: Value =
        serde_json::from_slice(&std::fs::read(dir.join("mcp-endpoint.json")).unwrap()).unwrap();
    Mcp {
        url: v["url"].as_str().unwrap().to_owned(),
        token: v["token"].as_str().unwrap().to_owned(),
    }
}

async fn mcp_call(m: &Mcp, name: &str, args: Value) -> Value {
    let r = reqwest::Client::new()
        .post(&m.url)
        .bearer_auth(&m.token)
        .header("content-type", "application/json")
        .header("mcp-method", "tools/call")
        .header("mcp-name", name)
        .header("mcp-protocol-version", "2026-07-28")
        .body(json!({"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {"name": name, "arguments": args, "_meta": {"io.modelcontextprotocol/protocolVersion": "2026-07-28"}}}).to_string())
        .send()
        .await
        .unwrap();
    r.json::<Value>().await.unwrap()["result"].clone()
}

async fn until<F, Fut>(what: &str, mut f: F)
where
    F: FnMut() -> Fut,
    Fut: Future<Output = bool>,
{
    // Generous: a loaded CI runner (macOS) can take well over nine seconds to answer a chat command.
    for _ in 0..1000 {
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
    rig_with(name, ok_responder(), None).await
}

/// Like [`rig`], with a window that behaves as `responder` says and optionally a longer approval timeout.
async fn rig_with(name: &str, responder: Responder, approval_timeout: Option<Duration>) -> Rig {
    rig_live(name, responder, approval_timeout, 200).await
}

/// Like [`rig_with`], with `live_ms` between two refreshes of a live message.
async fn rig_live(
    name: &str,
    responder: Responder,
    approval_timeout: Option<Duration>,
    live_ms: u64,
) -> Rig {
    let dir = temp_state_dir(name);
    let fake = FakeTelegram::start(TOKEN, BOT_ID, "codemcp_test_bot").await;
    let mut config = cfg(&dir);
    if let Some(t) = approval_timeout {
        config.approval_timeout = t;
    }
    let gw = start_with(
        config,
        StartOptions {
            telegram: TelegramSeams {
                live_ms: Some(live_ms),
                ..seams(&fake.base_url())
            },
            ..StartOptions::default()
        },
    )
    .await
    .unwrap();
    let w1 = Client::connect(&dir, "w1", responder).await;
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

    /// The newest message the bot has in `chat` (edits are visible: a message keeps its id).
    fn last_message(&self, chat: i64) -> Option<SentMessage> {
        self.fake
            .sent_messages()
            .into_iter()
            .rfind(|m| m.chat_id == chat)
    }

    /// Waits for a message `pick` accepts and returns the newest one, wherever a late notice landed among the messages.
    async fn screen(
        &self,
        chat: i64,
        what: &str,
        pick: impl Fn(&SentMessage) -> bool,
    ) -> SentMessage {
        let find = || {
            self.fake
                .sent_messages()
                .into_iter()
                .rfind(|m| m.chat_id == chat && pick(m))
        };
        until(what, || async { find().is_some() }).await;
        find().unwrap()
    }

    fn message(&self, chat: i64, id: i64) -> Option<SentMessage> {
        self.fake
            .sent_messages()
            .into_iter()
            .find(|m| m.chat_id == chat && m.message_id == id)
    }

    /// Presses a button of message `id` as `user`; returns the callback id used.
    fn press(&self, user: i64, id: i64, data: &str) -> String {
        static N: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(0);
        let cb = format!("cb-{}", N.fetch_add(1, std::sync::atomic::Ordering::SeqCst));
        self.fake.push_callback_on(user, &cb, data, id);
        cb
    }

    async fn answered(&self, cb: &str) -> codemcp_telegram::fake::AnsweredCallback {
        let cb = cb.to_owned();
        until("the button to be answered", || {
            let cb = cb.clone();
            async move { self.fake.answered_callbacks().iter().any(|a| a.id == cb) }
        })
        .await;
        self.fake
            .answered_callbacks()
            .into_iter()
            .find(|a| a.id == cb)
            .unwrap()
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
        tokio::spawn(self.gw.shutdown());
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
    r.says(111, "Not enabled").await;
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
            .filter(|t| t.contains("Not enabled"))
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
    r.says(111, "Nothing is waiting for a decision").await;

    // Disable takes effect on the very next message, a pairing code included; revoke removes the pairing.
    let code = r.new_code().await;
    ok(
        &r.w1,
        "telegram.accounts.disable",
        json!({"userId": "111", "disabled": true}),
    )
    .await;
    let before = r.texts_to(111).await.len();
    r.fake.push_private_message(111, "/status");
    r.fake.push_private_message(111, &format!("/start {code}"));
    r.fake.push_private_message(111, "/code not!a!code");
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
async fn a_refused_account_update_changes_nothing() {
    let r = rig("tg-update").await;
    r.pair(111).await;
    for overrides in [json!({"no.such": true}), json!({"approvals.list": "yes"})] {
        assert_eq!(
            err(
                &r.w1,
                "telegram.accounts.update",
                json!({"userId": "111", "role": "operator", "overrides": overrides}),
            )
            .await,
            ErrorCode::InvalidRequest
        );
    }
    let list = ok(&r.w1, "telegram.accounts.list", json!({})).await;
    assert_eq!(list["accounts"][0]["role"], "viewer");
    r.stop();
}

/// Forwards to the fake Bot API at `target`. The answer to the first request that contains `needle` is lost: the
/// connection breaks instead.
async fn losing_proxy(target: &str, needle: &'static str) -> String {
    use std::sync::atomic::{AtomicBool, Ordering::SeqCst};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::{TcpListener, TcpStream};
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let target = target.trim_start_matches("http://").to_owned();
    let armed = std::sync::Arc::new(AtomicBool::new(true));
    tokio::spawn(async move {
        while let Ok((client, _)) = listener.accept().await {
            let Ok(server) = TcpStream::connect(&target).await else {
                return;
            };
            let armed = std::sync::Arc::clone(&armed);
            tokio::spawn(async move {
                let (mut from_client, mut to_client) = client.into_split();
                let (mut from_server, mut to_server) = server.into_split();
                let (mut up, mut down) = (vec![0u8; 16_384], vec![0u8; 16_384]);
                let mut lose = false;
                loop {
                    tokio::select! {
                        n = from_client.read(&mut up) => {
                            let Ok(n @ 1..) = n else { return };
                            if String::from_utf8_lossy(&up[..n]).contains(needle)
                                && armed.swap(false, SeqCst)
                            {
                                lose = true;
                            }
                            if to_server.write_all(&up[..n]).await.is_err() {
                                return;
                            }
                        }
                        n = from_server.read(&mut down) => {
                            let Ok(n @ 1..) = n else { return };
                            if lose || to_client.write_all(&down[..n]).await.is_err() {
                                return;
                            }
                        }
                    }
                }
            });
        }
    });
    base
}

#[tokio::test(flavor = "multi_thread")]
async fn a_notice_whose_answer_was_lost_is_unknown_and_not_sent_twice() {
    let dir = temp_state_dir("tg-lost-answer");
    let fake = FakeTelegram::start(TOKEN, BOT_ID, "codemcp_test_bot").await;
    let base = losing_proxy(&fake.base_url(), "asked to pair").await;
    let gw = start_with(
        cfg(&dir),
        StartOptions {
            telegram: seams(&base),
            ..StartOptions::default()
        },
    )
    .await
    .unwrap();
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
    r.pair(111).await;
    let code = r.new_code().await;
    r.fake.push_private_message(222, &format!("/start {code}"));
    until("the unknown outcome", || async {
        ok(&r.w1, "telegram.status", json!({})).await["queue"]["unknown"] == 1
    })
    .await;
    let status = ok(&r.w1, "telegram.status", json!({})).await;
    assert_eq!(status["queue"]["depth"], 0, "{status}");
    let notices = r
        .texts_to(111)
        .await
        .iter()
        .filter(|t| t.contains("asked to pair"))
        .count();
    assert_eq!(notices, 1);
    r.stop();
}

#[tokio::test(flavor = "multi_thread")]
async fn a_storage_that_cannot_be_opened_is_reported_with_its_reason() {
    type Prepare = fn(&Path);
    let cases: [(&str, Prepare); 3] = [
        ("corrupt", |db| {
            std::fs::write(db, "this is not a database\n".repeat(200)).unwrap();
        }),
        ("newer_version", |db| {
            drop(codemcp_telegram::store::Store::open(db).unwrap());
            rusqlite::Connection::open(db)
                .unwrap()
                .pragma_update(None, "user_version", 99)
                .unwrap();
        }),
        ("unsafe_path", |db| std::fs::create_dir(db).unwrap()),
    ];
    for (reason, prepare) in cases {
        let dir = temp_state_dir("tg-storage");
        prepare(&dir.join("telegram.db"));
        let fake = FakeTelegram::start(TOKEN, BOT_ID, "codemcp_test_bot").await;
        let gw = boot(&dir, &fake).await;
        let w = Client::connect(&dir, "w1", ok_responder()).await;
        assert_eq!(
            err(&w, "telegram.setCredential", json!({"token": TOKEN})).await,
            ErrorCode::UnsupportedCapability
        );
        let status = ok(&w, "telegram.status", json!({})).await;
        assert_eq!(status["state"], "unavailable");
        assert_eq!(status["storage"], "unavailable");
        assert_eq!(status["storageReason"], reason);
        w.close();
        gw.shutdown().await;
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_storage_that_was_locked_at_the_start_opens_again_by_itself() {
    let dir = temp_state_dir("tg-storage-locked");
    let lock = rusqlite::Connection::open(dir.join("telegram.db")).unwrap();
    lock.execute_batch("BEGIN EXCLUSIVE").unwrap();
    let fake = FakeTelegram::start(TOKEN, BOT_ID, "codemcp_test_bot").await;
    let gw = boot(&dir, &fake).await;
    let w = Client::connect(&dir, "w1", ok_responder()).await;
    let status = ok(&w, "telegram.status", json!({})).await;
    assert_eq!(status["storage"], "unavailable");
    assert_eq!(status["storageReason"], "database");
    // The editor sends the token once. Each try to open the file waits some seconds for the lock.
    let sent = w
        .request_within(
            "telegram.setCredential",
            json!({"token": TOKEN}),
            Duration::from_secs(60),
        )
        .await;
    assert_eq!(sent.error.unwrap().code, ErrorCode::UnsupportedCapability);
    lock.execute_batch("ROLLBACK").unwrap();
    drop(lock);
    until("the storage to open", || async {
        ok(&w, "telegram.status", json!({})).await["storage"] == "ok"
    })
    .await;
    let status = ok(&w, "telegram.configure", json!({"enabled": true})).await;
    assert!(status["storageReason"].is_null(), "{status}");
    until("connected", || async {
        ok(&w, "telegram.status", json!({})).await["state"] == "connected"
    })
    .await;
    w.close();
    gw.shutdown().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_rejected_token_is_still_rejected_after_switching_off_and_on() {
    let r = rig("tg-rejected").await;
    // The old token means nothing to the server from now on.
    r.fake.become_bot(
        "654321:TEST_other_token_value",
        654_321,
        "codemcp_other_bot",
    );
    until("the rejection", || async {
        ok(&r.w1, "telegram.status", json!({})).await["state"] == "auth_failed"
    })
    .await;
    let off = ok(&r.w1, "telegram.configure", json!({"enabled": false})).await;
    assert_eq!(off["state"], "disabled");
    let on = ok(&r.w1, "telegram.configure", json!({"enabled": true})).await;
    assert_eq!(on["state"], "auth_failed");
    assert_eq!(on["polling"]["lastErrorCode"], "unauthorized");
    r.stop();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn what_the_old_token_was_answered_late_does_not_touch_the_new_one() {
    for method in ["getMe", "getWebhookInfo"] {
        let dir = temp_state_dir("tg-late");
        let fake = FakeTelegram::start(TOKEN, BOT_ID, "codemcp_test_bot").await;
        let gw = boot(&dir, &fake).await;
        let w1 = Client::connect(&dir, "w1", ok_responder()).await;
        let w2 = Client::connect(&dir, "w2", ok_responder()).await;
        ok(&w1, "telegram.setCredential", json!({"token": TOKEN})).await;
        fake.hold_next(method);
        let token = "654321:TEST_other_token_value";
        let replace = async {
            until("the check of the old token", || async { fake.is_holding() }).await;
            fake.become_bot(token, 654_321, "codemcp_other_bot");
            let release = async {
                // One when the old token was set, one when the bot was switched on, one for the new token.
                until("the check of the new token", || async {
                    fake.call_count("getMe") >= 3
                })
                .await;
                tokio::time::sleep(Duration::from_millis(300)).await;
                fake.release_held();
            };
            tokio::join!(
                w2.request("telegram.setCredential", json!({"token": token})),
                release
            )
            .0
        };
        let (on, replaced) = tokio::join!(
            w1.request("telegram.configure", json!({"enabled": true})),
            replace
        );
        assert!(on.error.is_none() && replaced.error.is_none(), "{method}");
        until("the new bot", || async {
            let s = ok(&w1, "telegram.status", json!({})).await;
            s["state"] == "connected" && s["bot"]["id"] == "654321"
        })
        .await;
        // It stays that way: nothing of the old token is still running.
        tokio::time::sleep(Duration::from_millis(1500)).await;
        let s = ok(&w1, "telegram.status", json!({})).await;
        assert_eq!(s["state"], "connected", "{method}: {s}");
        assert_eq!(s["bot"]["id"], "654321", "{method}");
        w1.close();
        w2.close();
        gw.shutdown().await;
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_failure_that_lasts_is_not_announced_again_at_every_attempt() {
    let dir = temp_state_dir("tg-steady");
    let fake = FakeTelegram::start(TOKEN, BOT_ID, "codemcp_test_bot").await;
    fake.set_webhook("https://example.invalid/hook");
    let gw = boot(&dir, &fake).await;
    let w = Client::connect(&dir, "w1", ok_responder()).await;
    ok(&w, "telegram.setCredential", json!({"token": TOKEN})).await;
    ok(&w, "telegram.configure", json!({"enabled": true})).await;
    let before = ok(&w, "telegram.status", json!({})).await;
    assert_eq!(before["state"], "conflict");
    let attempts = fake.call_count("getWebhookInfo");
    until("two more attempts", || async {
        fake.call_count("getWebhookInfo") >= attempts + 2
    })
    .await;
    let after = ok(&w, "telegram.status", json!({})).await;
    assert_eq!(after["state"], "conflict");
    assert_eq!(after["revision"], before["revision"]);
    w.close();
    gw.shutdown().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_paired_account_is_notified_of_a_new_pairing_request_and_only_if_subscribed() {
    let r = rig("tg-notify").await;
    r.pair(111).await;
    let code = r.new_code().await;
    r.fake.push_private_message(222, &format!("/start {code}"));
    // security.notice is subscribed by default.
    r.says(111, "asked to pair").await;
    // The fake holds the message before the gateway has read its reply and counted it.
    until("the sent count", || async {
        ok(&r.w1, "telegram.status", json!({})).await["queue"]["sent"]
            .as_i64()
            .unwrap()
            >= 1
    })
    .await;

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
}

#[tokio::test(flavor = "multi_thread")]
async fn admin_methods_are_not_tools_resources_or_prompts() {
    let dir = temp_state_dir("tg-isolation");
    let fake = FakeTelegram::start(TOKEN, BOT_ID, "codemcp_test_bot").await;
    let gw = boot(&dir, &fake).await;
    for t in gw.mcp.registry().tools() {
        assert!(!t.name.to_lowercase().contains("telegram"), "{}", t.name);
    }
    let registry = gw.mcp.registry();
    for p in registry.prompts() {
        assert!(!p.name.contains("telegram"), "{}", p.name);
    }
    for uri in registry
        .resources()
        .iter()
        .map(|r| r.uri)
        .chain(registry.resource_templates().map(|t| t.uri_template))
    {
        assert!(!uri.contains("telegram"), "{uri}");
    }
    let w = Client::connect(&dir, "w1", ok_responder()).await;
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
    r.says(111, "Not enabled").await;
    ok(
        &r.w1,
        "telegram.accounts.update",
        json!({"userId": "111", "role": "operator", "overrides": {"operations.stop": true}}),
    )
    .await;
    // No active workspace: nothing to stop, and no button is offered.
    r.fake.push_private_message(111, "/stop");
    r.says(111, "Nothing is running that can be stopped").await;
    // A forged or stale button does nothing and is answered as expired.
    let forged = r.press(111, 1, "x:forgedforgedforged");
    let a = r.answered(&forged).await;
    assert!(a.text.as_deref().unwrap_or("").contains("expired"), "{a:?}");
    // Someone who is not paired cannot press anything: the press is answered with an alert, nothing is edited.
    let sent_before = r.fake.sent_messages().len();
    let stranger = r.press(999, 1, "n:st");
    let a = r.answered(&stranger).await;
    assert!(a.alert, "{a:?}");
    assert!(
        a.text.as_deref().unwrap_or("").contains("not paired"),
        "{a:?}"
    );
    r.fake.push_private_message(999, "/status");
    r.says(999, "not paired").await;
    assert_eq!(
        r.fake
            .sent_messages()
            .iter()
            .filter(|m| m.chat_id == 999)
            .count(),
        1
    );
    assert!(r.fake.sent_messages().len() >= sent_before);
    r.stop();
}

#[tokio::test(flavor = "multi_thread")]
async fn the_bot_speaks_the_configured_language_not_the_telegram_users() {
    let r = rig("tg-lang").await;
    // First initialisation from the editor's language fills the unset language.
    let s = ok(
        &r.w1,
        "telegram.configure",
        json!({"languageDefault": "vi-VN"}),
    )
    .await;
    assert_eq!(s["language"], "vi");
    // A later default never overrides what is set.
    let s = ok(
        &r.w1,
        "telegram.configure",
        json!({"languageDefault": "en"}),
    )
    .await;
    assert_eq!(s["language"], "vi");
    r.pair(111).await;
    r.fake.push_private_message(111, "/nonsense");
    r.says(111, "Bot chỉ hiểu lệnh").await;
    // An explicit choice wins, and only English and Vietnamese exist.
    let s = ok(&r.w1, "telegram.configure", json!({"language": "en"})).await;
    assert_eq!(s["language"], "en");
    r.fake.push_private_message(111, "/nonsense");
    r.says(111, "I only understand commands").await;
    err(&r.w1, "telegram.configure", json!({"language": "fr"})).await;
    r.stop();
}

/// The data of the first button whose label contains `label`.
fn button(m: &SentMessage, label: &str) -> Option<String> {
    buttons(m)
        .into_iter()
        .find(|b| b["text"].as_str().is_some_and(|t| t.contains(label)))
        .and_then(|b| b["callback_data"].as_str().map(str::to_owned))
}

fn buttons(m: &SentMessage) -> Vec<Value> {
    m.reply_markup
        .as_ref()
        .and_then(|k| k["inline_keyboard"].as_array())
        .map(|rows| {
            rows.iter()
                .flat_map(|r| r.as_array().unwrap().clone())
                .collect()
        })
        .unwrap_or_default()
}

#[tokio::test(flavor = "multi_thread")]
async fn the_menu_is_one_message_that_navigates_by_editing_itself() {
    let r = rig("tg-nav").await;
    r.pair(111).await;
    // The welcome after pairing is already the menu.
    r.says(111, "CodeMCP").await;
    r.fake.push_private_message(111, "/menu");
    // The welcome and the answer to /menu are both home screens.
    until("the menu", || async {
        r.fake
            .sent_messages()
            .iter()
            .filter(|m| m.chat_id == 111 && m.text.contains("Pick something"))
            .count()
            >= 2
    })
    .await;
    let home = r.last_message(111).unwrap();
    assert_eq!(home.parse_mode.as_deref(), Some("HTML"));
    // Only what a viewer may use is offered: no approvals, usage or stop.
    assert!(button(&home, "Approvals").is_none());
    assert!(button(&home, "Usage").is_none());
    assert!(button(&home, "Stop").is_none());
    let count = r.fake.sent_messages().len();

    // Status replaces the same message; the keyboard leads back.
    let cb = r.press(111, home.message_id, &button(&home, "Status").unwrap());
    r.answered(&cb).await;
    let status = r.message(111, home.message_id).unwrap();
    assert!(status.text.contains("CodeMCP status"), "{}", status.text);
    assert_eq!(status.parse_mode.as_deref(), Some("HTML"));
    assert_eq!(
        r.fake.sent_messages().len(),
        count,
        "navigation must edit, not send"
    );
    let cb = r.press(111, home.message_id, &button(&status, "Menu").unwrap());
    r.answered(&cb).await;
    assert!(
        r.message(111, home.message_id)
            .unwrap()
            .text
            .contains("Pick something")
    );
    // Refreshing a screen that did not change is a quiet success, not an error.
    let cb = r.press(111, home.message_id, "n:ws");
    let a = r.answered(&cb).await;
    assert!(!a.alert);
    r.stop();
}

#[tokio::test(flavor = "multi_thread")]
async fn a_button_for_something_not_enabled_does_nothing() {
    let r = rig("tg-forged").await;
    r.pair(111).await;
    r.fake.push_private_message(111, "/menu");
    let home = r
        .screen(111, "the menu", |m| m.text.contains("Pick something"))
        .await;
    let before = home.text.clone();
    for forged in [
        "n:ap", "n:us", "n:ac", "n:hl", "n:sp", "o:rc", "z:zzz", "x:nope",
    ] {
        let cb = r.press(111, home.message_id, forged);
        let a = r.answered(&cb).await;
        assert!(a.text.is_some(), "{forged}: {a:?}");
    }
    assert_eq!(r.message(111, home.message_id).unwrap().text, before);
    // Unknown and malformed data are refused without effect.
    let cb = r.press(111, home.message_id, "garbage");
    assert!(r.answered(&cb).await.text.unwrap().contains("Unknown"));
    let cb = r.press(111, home.message_id, "n:zz");
    assert!(r.answered(&cb).await.text.unwrap().contains("Unknown"));
    r.stop();
}

#[tokio::test(flavor = "multi_thread")]
async fn every_screen_renders_valid_html_within_telegrams_limits() {
    let r = rig("tg-screens").await;
    let account = r.pair(111).await;
    assert_eq!(account["role"], "viewer");
    for id in [
        "approvals.list",
        "monitoring.connections",
        "monitoring.recent",
        "monitoring.usage",
        "monitoring.health",
        "monitoring.logs",
        "monitoring.permissions",
        "monitoring.browser",
        "telegram.accounts",
        "operations.stop",
        "agents.cancel",
    ] {
        ok(
            &r.w1,
            "telegram.features.set",
            json!({"id": id, "enabled": true, "confirm": true}),
        )
        .await;
    }
    ok(
        &r.w1,
        "telegram.accounts.update",
        json!({"userId": "111", "role": "owner", "overrides": {
            "approvals.list": true, "monitoring.connections": true, "monitoring.recent": true,
            "monitoring.usage": true, "monitoring.health": true, "telegram.accounts": true,
            "operations.stop": true, "agents.cancel": true, "monitoring.logs": true,
            "monitoring.permissions": true, "monitoring.browser": true}}),
    )
    .await;
    r.fake.push_private_message(111, "/menu");
    let home = r
        .screen(111, "the owner menu", |m| {
            m.text.contains("Pick something") && button(m, "Usage").is_some()
        })
        .await;
    // The owner sees every screen on the home keyboard.
    for label in [
        "Status",
        "Workspace",
        "Subagents",
        "Operations",
        "Approvals",
        "Recent",
        "History",
        "Usage",
        "Connections",
        "Permissions",
        "Browser",
        "Health",
        "Accounts",
        "Notifications",
        "Me",
    ] {
        assert!(button(&home, label).is_some(), "home lacks {label}");
    }
    for code in [
        "h",
        "st",
        "ws",
        "ag",
        "op",
        "ap",
        "sp",
        "rc",
        "us",
        "cn",
        "hl",
        "ac",
        "pm",
        "br",
        "lg",
        "lg:5",
        "od:missing",
        "c:missing",
        "pl:o0:missing",
        "me",
        "nt",
        "hp",
        "hp:status",
        "hp:stop",
        "hp:nothing",
        "a:missing",
        "ag:3",
    ] {
        let cb = r.press(111, home.message_id, &format!("n:{code}"));
        let a = r.answered(&cb).await;
        assert!(!a.alert, "{code}: {a:?}");
        let m = r.message(111, home.message_id).unwrap();
        assert_eq!(
            m.parse_mode.as_deref(),
            Some("HTML"),
            "{code} fell back to plain text"
        );
        assert!(m.text.chars().count() <= 4096, "{code} is too long");
        // A value nobody has is left out, not shown as a question mark.
        assert!(
            !m.text
                .split(['<', '>', '\n', ':', '·', '•'])
                .any(|part| part.trim() == "?"),
            "{code}: {}",
            m.text
        );
        assert!(!m.text.is_empty());
        for b in buttons(&m) {
            let text = b["text"].as_str().unwrap();
            assert!(
                !text.is_empty() && text.chars().count() <= 64,
                "{code}: {text:?}"
            );
            if let Some(d) = b["callback_data"].as_str() {
                assert!(d.len() <= 64, "{code}: {d:?}");
            }
        }
        // Every screen has a way back.
        if code != "h" {
            assert!(
                buttons(&m).iter().any(|b| {
                    b["callback_data"]
                        .as_str()
                        .is_some_and(|d| d == "n:h" || d.starts_with("n:ag") || d == "n:hp")
                }),
                "{code} is a dead end"
            );
        }
    }
    // A button of the removed sign-in screen is answered and changes nothing.
    let before = r.message(111, home.message_id).unwrap().text;
    let cb = r.press(111, home.message_id, "n:pv");
    let a = r.answered(&cb).await;
    assert!(!a.alert && a.text.unwrap().contains("Unknown"));
    assert_eq!(r.message(111, home.message_id).unwrap().text, before);
    // /ping, /me and /help <command> answer as new messages.
    for (cmd, needle) in [
        ("/ping", "Pong"),
        ("/me", "Your account"),
        ("/subagents", "No runs yet"),
        ("/providers", "I only understand commands"),
        ("/help status", "/status"),
    ] {
        r.fake.push_private_message(111, cmd);
        r.says(111, needle).await;
    }
    r.stop();
}

#[tokio::test(flavor = "multi_thread")]
async fn a_stored_switch_of_a_removed_capability_is_ignored() {
    let r = rig("tg-stale-switch").await;
    r.pair(111).await;
    {
        let store = codemcp_telegram::store::Store::open(&r.dir.join("telegram.db")).unwrap();
        for id in ["monitoring.providers", "providers.control"] {
            store.set_feature(id, true).unwrap();
            store.set_override(BOT_ID, 111, id, Some(true)).unwrap();
        }
    }
    let list = ok(&r.w1, "telegram.accounts.list", json!({})).await;
    let account = &list["accounts"][0];
    assert_eq!(account["overrides"], json!({}));
    assert!(account["capabilities"].get("providers.control").is_none());
    let features = ok(&r.w1, "telegram.features.get", json!({})).await;
    assert!(!features.to_string().contains("providers"));
    // Saving still works, for the switches and for the account.
    ok(
        &r.w1,
        "telegram.features.set",
        json!({"id": "approvals.list", "enabled": true, "confirm": true}),
    )
    .await;
    let account = ok(
        &r.w1,
        "telegram.accounts.update",
        json!({"userId": "111", "role": "operator", "overrides": {"approvals.list": true}}),
    )
    .await;
    assert_eq!(account["overrides"], json!({"approvals.list": true}));
    assert_eq!(account["capabilities"]["approvals.list"], true);
    r.fake.push_private_message(111, "/status");
    r.says(111, "CodeMCP status").await;
    r.stop();
}

#[tokio::test(flavor = "multi_thread")]
async fn each_chat_gets_a_command_list_in_the_bots_language_that_follows_permissions() {
    let r = rig("tg-menu").await;
    // Everyone who is not paired sees /start and /help, and the profile says what the bot is.
    until("default commands", || async {
        r.fake
            .set_commands()
            .iter()
            .any(|c| c.scope == "all_private_chats")
    })
    .await;
    until("profile texts", || async {
        let calls = r.fake.recorded_calls();
        calls.iter().any(|(m, _)| m == "setMyDescription")
            && calls.iter().any(|(m, _)| m == "setMyShortDescription")
    })
    .await;
    r.pair(111).await;
    let latest = |r: &Rig| {
        r.fake
            .set_commands()
            .into_iter()
            .rfind(|c| c.scope == "chat" && c.chat_id == 111)
    };
    until("the chat list", || async { latest(&r).is_some() }).await;
    let list = latest(&r).unwrap();
    let names: Vec<&str> = list.commands.iter().map(|c| c.0.as_str()).collect();
    assert!(names.contains(&"menu") && names.contains(&"status") && names.contains(&"help"));
    assert!(
        !names.contains(&"approvals") && !names.contains(&"stop"),
        "{names:?}"
    );
    assert!(list.commands.iter().all(|c| c.1.chars().count() >= 3));
    // The menu button is set right after the list, not atomically with it.
    until("the chat menu button", || async {
        r.fake
            .recorded_calls()
            .iter()
            .any(|(m, a)| m == "setChatMenuButton" && a["chat_id"] == 111)
    })
    .await;
    // Turning a capability on adds the command without any restart.
    ok(
        &r.w1,
        "telegram.features.set",
        json!({"id": "approvals.list", "enabled": true, "confirm": true}),
    )
    .await;
    ok(
        &r.w1,
        "telegram.accounts.update",
        json!({"userId": "111", "role": "operator", "overrides": {"approvals.list": true}}),
    )
    .await;
    until("approvals added", || async {
        latest(&r).is_some_and(|c| c.commands.iter().any(|c| c.0 == "approvals"))
    })
    .await;
    // The language of the descriptions follows the bot language.
    ok(&r.w1, "telegram.configure", json!({"language": "vi"})).await;
    until("vietnamese descriptions", || async {
        latest(&r).is_some_and(|c| {
            c.commands
                .iter()
                .any(|c| c.0 == "status" && c.1.contains("Tổng quan"))
        })
    })
    .await;
    // A disabled account loses its list so it falls back to the default one.
    ok(
        &r.w1,
        "telegram.accounts.disable",
        json!({"userId": "111", "disabled": true}),
    )
    .await;
    until("list removed", || async {
        r.fake
            .recorded_calls()
            .iter()
            .any(|(m, a)| m == "deleteMyCommands" && a["scope"]["chat_id"] == 111)
    })
    .await;
    r.stop();
}

#[tokio::test(flavor = "multi_thread")]
async fn pausing_silences_ordinary_notices_but_never_security_notices() {
    let failing: Responder = std::sync::Arc::new(|e| match e.method.as_deref() {
        Some("host.exec") => Some(Err((ErrorCode::Internal, "broken".into()))),
        _ => Some(Ok(json!({}))),
    });
    let r = rig_with("tg-pause", failing, None).await;
    r.w1.register("/proj/a").await;
    r.w1.activate().await;
    r.pair(111).await;
    // Let the watcher take its first sample before anything fails.
    tokio::time::sleep(Duration::from_millis(400)).await;
    let m = mcp(&r.dir);
    mcp_call(&m, "read_file", json!({"path": "a.txt"})).await;
    r.says(111, "read_file failed").await;
    r.fake.push_private_message(111, "/notify");
    let page = r
        .screen(111, "the notification page", |m| {
            m.text.contains("Notifications") && button(m, "1 h").is_some()
        })
        .await;
    let pause = button(&page, "1 h").unwrap();
    let cb = r.press(111, page.message_id, &pause);
    r.answered(&cb).await;
    let page = r.message(111, page.message_id).unwrap();
    assert!(page.text.contains("Paused"), "{}", page.text);
    assert!(button(&page, "Resume").is_some());
    // Anything queued before the pause (the welcome message) may still be in flight: let the chat go quiet first.
    let mut before = r.texts_to(111).await.len();
    loop {
        tokio::time::sleep(Duration::from_millis(700)).await;
        let now = r.texts_to(111).await.len();
        if now == before {
            break;
        }
        before = now;
    }
    // Another failed call is an ordinary notice as before: it is held back while paused...
    let failed = mcp_call(&m, "list_files", json!({})).await;
    assert_eq!(failed["isError"], true, "{failed}");
    tokio::time::sleep(Duration::from_millis(1500)).await;
    assert_eq!(
        r.texts_to(111).await.len(),
        before,
        "a paused account was notified"
    );
    // ...but a pairing request is a security notice and still arrives.
    let code = r.new_code().await;
    r.fake.push_private_message(222, &format!("/start {code}"));
    r.says(111, "asked to pair").await;
    let note = r
        .fake
        .sent_messages()
        .into_iter()
        .find(|m| m.chat_id == 111 && m.text.contains("asked to pair"))
        .unwrap();
    assert_eq!(note.parse_mode.as_deref(), Some("HTML"));
    assert!(note.text.starts_with("<b>"), "{}", note.text);
    // Security notices carry no "pause" shortcut.
    assert!(button(&note, "Pause").is_none());
    // Resume from the page.
    let cb = r.press(111, page.message_id, "z:off");
    r.answered(&cb).await;
    assert!(
        r.message(111, page.message_id)
            .unwrap()
            .text
            .contains("On.")
    );
    r.stop();
}

#[tokio::test(flavor = "multi_thread")]
async fn a_live_message_refreshes_itself_until_the_person_navigates() {
    let r = rig("tg-live").await;
    r.pair(111).await;
    r.fake.push_private_message(111, "/status");
    let page = r
        .screen(111, "the status screen", |m| {
            m.text.contains("CodeMCP status") && button(m, "Live").is_some()
        })
        .await;
    let start = button(&page, "Live").unwrap();
    assert_eq!(start, "l:st");
    let cb = r.press(111, page.message_id, &start);
    assert!(r.answered(&cb).await.text.unwrap().contains("Live"));
    // The same message gains a way to stop, and its time stamp keeps moving.
    until("live keyboard", || async {
        r.message(111, page.message_id)
            .is_some_and(|m| button(&m, "Stop live").is_some() && m.text.contains("Live"))
    })
    .await;
    let first = r.message(111, page.message_id).unwrap().text;
    until("a refresh", || async {
        r.message(111, page.message_id)
            .is_some_and(|m| m.text != first)
    })
    .await;
    let count = r.fake.sent_messages().len();
    // A tap on "Stop live" is ordinary navigation: the refreshing ends and the keyboard is the normal one.
    let stop = button(&r.message(111, page.message_id).unwrap(), "Stop live").unwrap();
    let cb = r.press(111, page.message_id, &stop);
    r.answered(&cb).await;
    until("normal keyboard", || async {
        r.message(111, page.message_id)
            .is_some_and(|m| button(&m, "Stop live").is_none() && button(&m, "Live").is_some())
    })
    .await;
    tokio::time::sleep(Duration::from_millis(900)).await;
    let settled = r.message(111, page.message_id).unwrap();
    tokio::time::sleep(Duration::from_millis(900)).await;
    assert_eq!(r.message(111, page.message_id).unwrap().text, settled.text);
    assert!(button(&settled, "Stop live").is_none());
    assert_eq!(
        r.fake.sent_messages().len(),
        count,
        "live refreshing must edit, never send"
    );
    // A screen that cannot be live refuses the button.
    let cb = r.press(111, page.message_id, "l:me");
    assert!(r.answered(&cb).await.text.unwrap().contains("Unknown"));
    r.stop();
}

/// Opens the status screen of user 111 and makes it live; returns the message.
async fn live_status(r: &Rig) -> i64 {
    r.fake.push_private_message(111, "/status");
    let page = r
        .screen(111, "the status screen", |m| {
            m.text.contains("CodeMCP status") && button(m, "Live").is_some()
        })
        .await;
    r.press(111, page.message_id, "l:st");
    r.screen(111, "the live screen", |m| {
        m.message_id == page.message_id && button(m, "Stop live").is_some()
    })
    .await;
    page.message_id
}

fn edits_of(r: &Rig, id: i64) -> usize {
    r.fake
        .recorded_calls()
        .iter()
        .filter(|(method, args)| method == "editMessageText" && args["message_id"] == id)
        .count()
}

#[tokio::test(flavor = "multi_thread")]
async fn a_deleted_live_message_ends_the_live_view_and_is_not_sent_again() {
    let r = rig("tg-live-deleted").await;
    r.pair(111).await;
    let id = live_status(&r).await;
    r.fake.client().delete_message(111, id).await.unwrap();
    let before = edits_of(&r, id);
    // The refresh that finds the message gone: a loaded runner can take longer than any fixed delay to get to it.
    let deadline = std::time::Instant::now() + Duration::from_secs(20);
    while edits_of(&r, id) == before {
        assert!(std::time::Instant::now() < deadline, "no refresh came");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    let edits = edits_of(&r, id);
    // Several refreshes later there is still no other message, and nobody tries to edit the old one.
    tokio::time::sleep(Duration::from_millis(1000)).await;
    // Only status screens: a notice of the pairing may arrive at any point of the test.
    let texts = r.texts_to(111).await;
    assert!(
        !texts.iter().any(|t| t.contains("CodeMCP status")),
        "the status was sent again: {texts:?}"
    );
    assert_eq!(edits_of(&r, id), edits);
    r.stop();
}

#[tokio::test(flavor = "multi_thread")]
async fn another_bot_does_not_go_on_with_a_live_view() {
    // Slow refreshes: the bot changes between two of them.
    let r = rig_live("tg-live-bot", ok_responder(), None, 3000).await;
    r.pair(111).await;
    let id = live_status(&r).await;
    let edits = edits_of(&r, id);
    let token = "654321:TEST_other_token_value";
    r.fake.become_bot(token, 654_321, "codemcp_other_bot");
    ok(&r.w1, "telegram.setCredential", json!({"token": token})).await;
    until("the other bot", || async {
        ok(&r.w1, "telegram.status", json!({})).await["bot"]["id"] == "654321"
    })
    .await;
    tokio::time::sleep(Duration::from_millis(3600)).await;
    assert_eq!(edits_of(&r, id), edits);
    r.stop();
}

#[tokio::test(flavor = "multi_thread")]
async fn the_same_token_from_another_window_changes_nothing() {
    let r = rig("tg-same-token").await;
    r.pair(111).await;
    let code = r.new_code().await;
    // A notice is waiting for its retry while the second window links.
    r.fake.rate_limit_send_containing("asked to pair", 1);
    r.fake.push_private_message(222, &format!("/start {code}"));
    r.wait_pending(1).await;
    let checks = r.fake.call_count("getMe");
    let st = ok(&r.w2, "telegram.setCredential", json!({"token": TOKEN})).await;
    assert_eq!(st["state"], "connected");
    assert_eq!(st["bot"]["username"], "codemcp_test_bot");
    assert_eq!(r.fake.call_count("getMe"), checks);
    let view = ok(&r.w1, "telegram.pairing.current", json!({})).await["pairing"].clone();
    assert_eq!(view["code"], code);
    assert_eq!(r.pending().await.len(), 1);
    r.says(111, "asked to pair").await;
    let st = ok(&r.w1, "telegram.status", json!({})).await;
    assert_eq!(st["queue"]["failed"], 0);
    // Reconnect is a request for a new connection.
    ok(
        &r.w1,
        "telegram.setCredential",
        json!({"token": TOKEN, "restart": true}),
    )
    .await;
    assert!(r.fake.call_count("getMe") > checks);
    r.connected().await;
    r.stop();
}

#[tokio::test(flavor = "multi_thread")]
async fn a_chat_that_telegram_does_not_answer_for_holds_up_no_other_chat() {
    let r = rig("tg-stalled").await;
    r.pair(111).await;
    r.pair(222).await;
    r.fake.stall_chat(111);
    r.fake.push_private_message(111, "/status");
    r.fake.push_private_message(222, "/status");
    // Well below the time a request may take before it is given up.
    tokio::time::timeout(Duration::from_secs(10), r.says(222, "CodeMCP status"))
        .await
        .expect("the second chat waited for the first");
    r.fake.release_chat(111);
    r.says(111, "CodeMCP status").await;
    r.stop();
}

/// Lets user 111 use `capabilities` as an owner.
async fn allow(r: &Rig, capabilities: &[&str]) {
    let mut overrides = json!({});
    for id in capabilities {
        overrides[*id] = json!(true);
        ok(
            &r.w1,
            "telegram.features.set",
            json!({"id": id, "enabled": true, "confirm": true}),
        )
        .await;
    }
    ok(
        &r.w1,
        "telegram.accounts.update",
        json!({"userId": "111", "role": "owner", "overrides": overrides}),
    )
    .await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_approval_is_decided_while_a_control_of_the_same_account_is_still_running() {
    // The window answers neither the read, nor the request to stop it, nor the approval prompt.
    let silent: Responder = std::sync::Arc::new(|e| match e.method.as_deref() {
        Some("host.exec" | "host.cancel" | "ui.approve") => None,
        _ => Some(Ok(json!({}))),
    });
    let r = rig_with("tg-slow-control", silent, Some(Duration::from_secs(60))).await;
    r.w1.register("/proj/a").await;
    r.w1.activate().await;
    r.pair(111).await;
    allow(&r, &["approvals.decide", "operations.stop"]).await;
    let m = std::sync::Arc::new(mcp(&r.dir));
    let read = {
        let m = m.clone();
        tokio::spawn(async move { mcp_call(&m, "read_file", json!({"path": "a.txt"})).await })
    };
    until("the read to run", || async {
        r.w1.exec_seen.load(std::sync::atomic::Ordering::SeqCst) > 0
    })
    .await;
    let edit = tokio::spawn(async move {
        mcp_call(
            &m,
            "edit_file",
            json!({"path": "a.txt", "edits": [{"oldText": "a", "newText": "b"}]}),
        )
        .await
    });
    let ask = decision_message(&r, 111).await;
    r.fake.push_private_message(111, "/stop");
    let list = r
        .screen(111, "the stop list", |m| {
            buttons(m).iter().any(|b| {
                b["callback_data"]
                    .as_str()
                    .is_some_and(|d| d.starts_with("x:"))
            })
        })
        .await;
    let pick = buttons(&list)
        .iter()
        .find_map(|b| {
            b["callback_data"]
                .as_str()
                .filter(|d| d.starts_with("x:"))
                .map(str::to_owned)
        })
        .unwrap();
    r.answered(&r.press(111, list.message_id, &pick)).await;
    let yes = button(&r.message(111, list.message_id).unwrap(), "Yes, stop").unwrap();
    let stop = r.press(111, list.message_id, &yes);
    let deny = r.press(111, ask.message_id, &button(&ask, "Deny").unwrap());
    assert!(!r.answered(&deny).await.alert);
    let stopping = r.message(111, list.message_id).unwrap();
    assert!(
        !stopping.text.contains("Stop requested"),
        "the control had already ended: {}",
        stopping.text
    );
    let a = r.answered(&stop).await;
    assert!(a.text.unwrap().contains("Working"));
    let result = edit.await.unwrap();
    assert_eq!(
        result["structuredContent"]["error"]["code"], "ApprovalDenied",
        "{result}"
    );
    r.screen(111, "the result of the stop", |m| {
        m.message_id == list.message_id && m.text.contains("Stop requested")
    })
    .await;
    read.abort();
    r.stop();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_approval_that_telegram_limits_is_sent_after_the_wait_or_announced() {
    // `retry_after` in seconds; the request waits ten.
    for (retry_after, decidable) in [(1, true), (3600, false)] {
        let (r, _) = approver_rig("tg-limited").await;
        r.fake
            .rate_limit_send_containing("Approval needed", retry_after);
        let m = mcp(&r.dir);
        let call = tokio::spawn(async move {
            mcp_call(
                &m,
                "edit_file",
                json!({"path": "a.txt", "edits": [{"oldText": "a", "newText": "b"}]}),
            )
            .await
        });
        if decidable {
            let msg = decision_message(&r, 111).await;
            assert!(button(&msg, "Allow once").is_some());
            let cb = r.press(111, msg.message_id, &button(&msg, "Deny").unwrap());
            r.answered(&cb).await;
            call.await.unwrap();
            assert!(
                !r.texts_to(111)
                    .await
                    .iter()
                    .any(|t| t.contains("Approval waiting"))
            );
        } else {
            r.says(111, "Approval waiting: edit_file").await;
            call.abort();
        }
        r.stop();
    }
}

/// A rig whose window hangs on every approval prompt (a person who is not at the keyboard) and counts the prompts
/// that are taken down again; one owner (user 111) may decide approvals from Telegram.
async fn approver_rig(name: &str) -> (Rig, std::sync::Arc<std::sync::atomic::AtomicU64>) {
    approver_rig_with(name, Duration::from_secs(10)).await
}

async fn approver_rig_with(
    name: &str,
    timeout: Duration,
) -> (Rig, std::sync::Arc<std::sync::atomic::AtomicU64>) {
    use std::sync::atomic::{AtomicU64, Ordering::SeqCst};
    let withdrawn = std::sync::Arc::new(AtomicU64::new(0));
    let counter = withdrawn.clone();
    let responder: Responder = std::sync::Arc::new(move |e| match e.method.as_deref() {
        Some("ui.approve") => {
            std::thread::sleep(Duration::from_secs(6));
            None
        }
        Some("ui.approve.withdraw") => {
            counter.fetch_add(1, SeqCst);
            Some(Ok(json!({})))
        }
        _ => Some(Ok(
            json!({"content": [{"type": "text", "text": "done"}], "structuredContent": {"tool": e.payload["tool"]}}),
        )),
    });
    let r = rig_with(name, responder, Some(timeout)).await;
    r.w1.register("/proj/a").await;
    r.w1.activate().await;
    r.pair(111).await;
    ok(
        &r.w1,
        "telegram.features.set",
        json!({"id": "approvals.decide", "enabled": true, "confirm": true}),
    )
    .await;
    ok(
        &r.w1,
        "telegram.accounts.update",
        json!({"userId": "111", "role": "owner", "overrides": {"approvals.decide": true}}),
    )
    .await;
    (r, withdrawn)
}

/// The message with the decision buttons of the newest approval request in `chat`.
async fn decision_message(r: &Rig, chat: i64) -> SentMessage {
    until("the decision message", || async {
        r.fake
            .sent_messages()
            .iter()
            .any(|m| m.chat_id == chat && button(m, "Deny").is_some())
    })
    .await;
    r.fake
        .sent_messages()
        .into_iter()
        .rfind(|m| m.chat_id == chat && button(m, "Deny").is_some())
        .unwrap()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_approval_is_decided_from_telegram_and_the_prompt_in_the_window_is_taken_down() {
    let (r, withdrawn) = approver_rig("tg-decide").await;
    let m = mcp(&r.dir);
    let call = tokio::spawn(async move {
        mcp_call(
            &m,
            "edit_file",
            json!({"path": "a.txt", "edits": [{"oldText": "a", "newText": "b"}]}),
        )
        .await
    });
    let msg = decision_message(&r, 111).await;
    // The request is shown in full before the buttons: the tool and the path.
    let shown = r.texts_to(111).await.join("\n");
    assert!(
        shown.contains("Approval needed") && shown.contains("a.txt"),
        "{shown}"
    );
    let once = button(&msg, "Allow once").expect("a complete request can be allowed");
    assert!(button(&msg, "session").is_some());
    let cb = r.press(111, msg.message_id, &once);
    assert!(!r.answered(&cb).await.alert);
    let result = call.await.unwrap();
    assert_eq!(result["isError"], false, "{result}");
    let settled = r
        .screen(111, "the settled request", |m| {
            m.message_id == msg.message_id && m.text.contains("Allowed once")
        })
        .await;
    assert!(buttons(&settled).iter().all(|b| {
        b["callback_data"]
            .as_str()
            .is_none_or(|d| !d.starts_with("d:"))
    }));
    until("the window prompt to be withdrawn", || async {
        withdrawn.load(std::sync::atomic::Ordering::SeqCst) >= 1
    })
    .await;
    // A second press on the same buttons decides nothing.
    let cb = r.press(111, msg.message_id, &once);
    let again = r.answered(&cb).await;
    assert!(again.alert, "{again:?}");
    r.stop();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_request_that_cannot_be_shown_completely_can_only_be_denied_from_telegram() {
    let (r, _) = approver_rig("tg-decide-big").await;
    let m = mcp(&r.dir);
    let call = tokio::spawn(async move {
        mcp_call(
            &m,
            "write_file",
            json!({"path": "big.txt", "content": "x".repeat(40_000)}),
        )
        .await
    });
    let msg = decision_message(&r, 111).await;
    assert!(button(&msg, "Allow").is_none(), "{:?}", buttons(&msg));
    let deny = button(&msg, "Deny").unwrap();
    let id = deny.strip_prefix("d:d:").unwrap().to_owned();
    // A forged "allow once" for the same request is refused.
    let cb = r.press(111, msg.message_id, &format!("d:o:{id}"));
    assert!(r.answered(&cb).await.alert);
    assert!(!call.is_finished());
    let cb = r.press(111, msg.message_id, &deny);
    assert!(!r.answered(&cb).await.alert);
    let result = call.await.unwrap();
    assert_eq!(
        result["structuredContent"]["error"]["code"], "ApprovalDenied",
        "{result}"
    );
    r.stop();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_account_without_the_capability_gets_no_request_and_cannot_press_a_button() {
    let (r, _) = approver_rig("tg-decide-off").await;
    ok(
        &r.w1,
        "telegram.accounts.update",
        json!({"userId": "111", "role": "owner", "overrides": {"approvals.decide": false}}),
    )
    .await;
    let m = mcp(&r.dir);
    let call = tokio::spawn(async move {
        mcp_call(
            &m,
            "edit_file",
            json!({"path": "a.txt", "edits": [{"oldText": "a", "newText": "b"}]}),
        )
        .await
    });
    tokio::time::sleep(Duration::from_millis(800)).await;
    assert!(
        r.fake
            .sent_messages()
            .iter()
            .all(|m| button(m, "Allow once").is_none())
    );
    // A button that was never sent decides nothing.
    let home = r.last_message(111).unwrap();
    let cb = r.press(111, home.message_id, "d:o:apr-1-1");
    assert!(r.answered(&cb).await.alert);
    call.abort();
    r.stop();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn releasing_the_workspace_needs_its_capability_and_a_second_tap() {
    let r = rig("tg-release").await;
    r.w1.register("/proj/a").await;
    r.w1.activate().await;
    r.pair(111).await;
    r.fake.push_private_message(111, "/workspace");
    // The newest workspace screen, wherever a late notice landed among the messages.
    let screen = || {
        r.fake
            .sent_messages()
            .into_iter()
            .rfind(|m| m.chat_id == 111 && m.text.contains("Active workspace"))
    };
    let mut waited = 0;
    while screen().is_none() && waited < 1000 {
        tokio::time::sleep(Duration::from_millis(30)).await;
        waited += 1;
    }
    let ws = screen().unwrap_or_else(|| {
        panic!(
            "no workspace screen; messages to the chat: {:?}",
            r.fake
                .sent_messages()
                .into_iter()
                .filter(|m| m.chat_id == 111)
                .map(|m| m.text)
                .collect::<Vec<_>>()
        )
    });
    assert!(
        button(&ws, "Release").is_none(),
        "not offered without the capability"
    );
    ok(
        &r.w1,
        "telegram.features.set",
        json!({"id": "workspace.release", "enabled": true, "confirm": true}),
    )
    .await;
    ok(
        &r.w1,
        "telegram.accounts.update",
        json!({"userId": "111", "role": "owner", "overrides": {"workspace.release": true}}),
    )
    .await;
    let cb = r.press(111, ws.message_id, "n:ws");
    r.answered(&cb).await;
    let ws = r.message(111, ws.message_id).unwrap();
    let release = button(&ws, "Release…").expect("the owner may release");
    // The first tap only asks.
    let cb = r.press(111, ws.message_id, &release);
    assert!(!r.answered(&cb).await.alert);
    let asked = r.message(111, ws.message_id).unwrap();
    assert!(
        asked.text.contains("Release the workspace?"),
        "{}",
        asked.text
    );
    assert_eq!(
        r.w1.request("coordinator.status", json!({})).await.payload["lease"]["state"]
            .as_str()
            .unwrap_or("active"),
        "active"
    );
    let yes = button(&asked, "Yes, do it").unwrap();
    let cb = r.press(111, asked.message_id, &yes);
    let answered = r.answered(&cb).await;
    assert!(!answered.alert, "{answered:?}");
    r.screen(111, "the released workspace", |m| {
        m.message_id == asked.message_id && m.text.contains("was released")
    })
    .await;
    // The token is single use.
    let cb = r.press(111, asked.message_id, &yes);
    r.answered(&cb).await;
    r.stop();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_release_confirmed_after_the_workspace_changed_is_refused() {
    let r = rig("tg-release-late").await;
    r.w1.register("/proj/a").await;
    r.w1.activate().await;
    r.w2.register("/proj/b").await;
    r.pair(111).await;
    allow(&r, &["workspace.release"]).await;
    r.fake.push_private_message(111, "/workspace");
    let ws = r
        .screen(111, "the release buttons", |m| {
            button(m, "Release…").is_some()
        })
        .await;
    let name = ws
        .text
        .split("<blockquote><b>")
        .nth(1)
        .and_then(|t| t.split("</b>").next())
        .unwrap()
        .to_owned();
    let cb = r.press(111, ws.message_id, &button(&ws, "Release…").unwrap());
    r.answered(&cb).await;
    let asked = r.message(111, ws.message_id).unwrap();
    assert!(asked.text.contains(&name), "{name}: {}", asked.text);
    // The workspace moves to the other window between the two taps.
    let moved = r.w2.activate().await;
    assert!(moved.error.is_none(), "{:?}", moved.error);
    let holder = || r.gw.hub.lease().unwrap().window_id;
    until("the other workspace", || async {
        holder().as_deref() == Some("w2")
    })
    .await;
    let yes = button(&asked, "Yes, do it").unwrap();
    r.answered(&r.press(111, asked.message_id, &yes)).await;
    r.screen(111, "the refusal", |m| {
        m.message_id == asked.message_id && m.text.contains("changed meanwhile")
    })
    .await;
    assert_eq!(holder().as_deref(), Some("w2"));
    r.stop();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn switching_the_workspace_waits_for_open_work_and_tells_a_local_client_once() {
    let (r, _) = approver_rig("tg-switch").await;
    r.w2.register("/proj/b").await;
    let lease = |r: &Rig| r.gw.hub.lease().unwrap().window_id;
    r.fake.push_private_message(111, "/workspace");
    r.says(111, "Active workspace").await;
    let ws = r
        .fake
        .sent_messages()
        .into_iter()
        .rfind(|m| m.text.contains("Active workspace"))
        .unwrap();
    // Other open projects are not even named without the capability.
    assert!(!ws.text.contains("w2"), "{}", ws.text);
    ok(
        &r.w1,
        "telegram.features.set",
        json!({"id": "workspace.activate", "enabled": true, "confirm": true}),
    )
    .await;
    ok(
        &r.w1,
        "telegram.accounts.update",
        json!({"userId": "111", "role": "owner", "overrides": {"approvals.decide": true, "workspace.activate": true}}),
    )
    .await;
    // Opens the screen afresh, taps the window and confirms; returns what the bot says.
    let switch = || async {
        let cb = r.press(111, ws.message_id, "n:ws");
        r.answered(&cb).await;
        let m = r.message(111, ws.message_id).unwrap();
        let pick = button(&m, "Switch to w2").expect("the other window is offered");
        let cb = r.press(111, ws.message_id, &pick);
        r.answered(&cb).await;
        let m = r.message(111, ws.message_id).unwrap();
        let yes = button(&m, "Yes, do it").unwrap();
        let cb = r.press(111, ws.message_id, &yes);
        r.answered(&cb).await;
        r.screen(111, "the result of the switch", |m| {
            m.message_id == ws.message_id && button(m, "Yes, do it").is_none()
        })
        .await
        .text
    };
    let m = std::sync::Arc::new(mcp(&r.dir));
    let edit = json!({"path": "a.txt", "edits": [{"oldText": "a", "newText": "b"}]});
    let call = {
        let (m, edit) = (m.clone(), edit.clone());
        tokio::spawn(async move { mcp_call(&m, "edit_file", edit).await })
    };
    let msg = decision_message(&r, 111).await;
    let said = switch().await;
    assert!(said.contains("waiting for an approval"), "{said}");
    assert_eq!(lease(&r).as_deref(), Some("w1"));
    let cb = r.press(111, msg.message_id, &button(&msg, "Deny").unwrap());
    r.answered(&cb).await;
    call.await.unwrap();

    let said = switch().await;
    assert!(said.contains("now: w2"), "{said}");
    assert_eq!(lease(&r).as_deref(), Some("w2"));
    let read = mcp_call(&m, "read_file", json!({"path": "a.txt"})).await;
    assert_eq!(read["isError"], false, "{read}");
    assert!(read["content"].to_string().contains("switched CodeMCP"));
    let first = mcp_call(&m, "edit_file", edit).await;
    assert_eq!(
        first["structuredContent"]["error"]["code"], "WorkspaceChanged",
        "{first}"
    );
    let read = mcp_call(&m, "read_file", json!({"path": "a.txt"})).await;
    assert!(!read["content"].to_string().contains("switched CodeMCP"));
    r.stop();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_failed_tool_call_is_explained_only_to_an_account_that_reads_the_call_history() {
    let responder: Responder = std::sync::Arc::new(|e| match e.method.as_deref() {
        Some("host.exec") => Some(Err((
            ErrorCode::Internal,
            "disk exploded while reading".into(),
        ))),
        _ => Some(Ok(json!({}))),
    });
    let r = rig_with("tg-failed", responder, None).await;
    r.w1.register("/proj/a").await;
    r.w1.activate().await;
    r.pair(111).await;
    r.pair(222).await;
    allow(&r, &["monitoring.logs"]).await;
    // Let the watcher take its first sample before the failure happens.
    tokio::time::sleep(Duration::from_millis(400)).await;
    let m = mcp(&r.dir);
    let result = mcp_call(&m, "read_file", json!({"path": "a.txt"})).await;
    assert_eq!(result["isError"], true, "{result}");
    let notice = async |chat: i64| {
        r.says(chat, "read_file failed").await;
        r.texts_to(chat)
            .await
            .into_iter()
            .find(|t| t.contains("read_file failed"))
            .unwrap()
    };
    let owner = notice(111).await;
    assert!(owner.contains("disk exploded"), "{owner}");
    let viewer = notice(222).await;
    assert!(viewer.contains("(Internal)"), "{viewer}");
    assert!(
        !viewer.contains("disk") && !viewer.contains("a.txt"),
        "{viewer}"
    );
    r.stop();
}

/// Sends a three-part `write_file` approval to user 111 while the fake Bot API refuses every message containing
/// `needle`; returns the rig, the pending call and the decision message when one was sent.
async fn approval_with_lost_part(
    name: &str,
    needle: &str,
) -> (Rig, tokio::task::JoinHandle<Value>, Option<SentMessage>) {
    let (r, _) = approver_rig(name).await;
    r.fake.fail_sends_containing(needle);
    let m = mcp(&r.dir);
    let call = tokio::spawn(async move {
        mcp_call(
            &m,
            "write_file",
            json!({"path": "multi.txt", "content": "x".repeat(8000)}),
        )
        .await
    });
    // Everything that can be sent is sent well within this time.
    tokio::time::sleep(Duration::from_millis(1500)).await;
    let msg = r
        .fake
        .sent_messages()
        .into_iter()
        .rfind(|m| m.chat_id == 111 && button(m, "Deny").is_some());
    (r, call, msg)
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_lost_preview_message_leaves_the_chat_with_deny_only() {
    for needle in ["Approval needed", "continued 2", "continued 3"] {
        let (r, call, msg) = approval_with_lost_part("tg-lost-part", needle).await;
        let all = r.fake.sent_messages();
        assert!(
            all.iter().all(|m| button(m, "Allow").is_none()),
            "{needle}: an Allow button was sent"
        );
        match msg {
            None => {
                assert_eq!(needle, "Approval needed", "{needle}: no decision message");
                r.says(111, "Approval waiting: write_file").await;
            }
            Some(msg) => {
                assert_ne!(needle, "Approval needed");
                let deny = button(&msg, "Deny").unwrap();
                let id = deny.strip_prefix("d:d:").unwrap().to_owned();
                // Forged Allow buttons for the same request decide nothing.
                for code in ["o", "s"] {
                    let cb = r.press(111, msg.message_id, &format!("d:{code}:{id}"));
                    assert!(r.answered(&cb).await.alert, "{needle}: {code}");
                }
                assert!(!call.is_finished(), "{needle}");
                let cb = r.press(111, msg.message_id, &deny);
                assert!(!r.answered(&cb).await.alert);
                let result = call.await.unwrap();
                assert_eq!(
                    result["structuredContent"]["error"]["code"], "ApprovalDenied",
                    "{needle}: {result}"
                );
                r.stop();
                continue;
            }
        }
        call.abort();
        r.stop();
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_press_from_another_user_or_on_another_message_decides_nothing() {
    let (r, _) = approver_rig("tg-decide-bound").await;
    r.pair(222).await;
    let m = mcp(&r.dir);
    let call = tokio::spawn(async move {
        mcp_call(
            &m,
            "edit_file",
            json!({"path": "a.txt", "edits": [{"oldText": "a", "newText": "b"}]}),
        )
        .await
    });
    let msg = decision_message(&r, 111).await;
    let once = button(&msg, "Allow once").unwrap();
    // Someone else pressing the owner's button.
    let cb = r.press(222, msg.message_id, &once);
    assert!(r.answered(&cb).await.alert);
    // The owner pressing the button on a different (older/other) message.
    let cb = r.press(111, msg.message_id + 1000, &once);
    assert!(r.answered(&cb).await.alert);
    assert!(!call.is_finished());
    let cb = r.press(111, msg.message_id, &once);
    assert!(!r.answered(&cb).await.alert);
    assert_eq!(call.await.unwrap()["isError"], false);
    r.stop();
}

#[tokio::test(flavor = "multi_thread")]
async fn dropped_messages_are_answered_once_per_window() {
    let dir = temp_state_dir("tg-rate-reply");
    let fake = FakeTelegram::start(TOKEN, BOT_ID, "codemcp_test_bot").await;
    let gw = start_with(
        cfg(&dir),
        StartOptions {
            telegram: TelegramSeams {
                rate_max: Some(2),
                ..seams(&fake.base_url())
            },
            ..StartOptions::default()
        },
    )
    .await
    .unwrap();
    let w = Client::connect(&dir, "w1", ok_responder()).await;
    ok(&w, "telegram.setCredential", json!({"token": TOKEN})).await;
    ok(&w, "telegram.configure", json!({"enabled": true})).await;
    let replies = |chat: i64| {
        fake.sent_messages()
            .into_iter()
            .filter(|m| m.chat_id == chat)
            .map(|m| m.text)
            .collect::<Vec<_>>()
    };
    for _ in 0..8 {
        fake.push_private_message(555, "/status");
    }
    // A press that is dropped is still answered, without a second notice.
    fake.push_callback_on(555, "cb-dropped", "n:st", 1);
    until("the dropped press to be answered", || async {
        fake.answered_callbacks()
            .iter()
            .any(|a| a.id == "cb-dropped")
    })
    .await;
    // Updates are handled in order, so this reply means all of the above were.
    fake.push_private_message(556, "/status");
    until("the later chat to be answered", || async {
        !replies(556).is_empty() && replies(555).len() >= 3
    })
    .await;
    let got = replies(555);
    assert_eq!(got.len(), 3, "{got:?}");
    assert_eq!(
        got.iter().filter(|t| t.contains("Slow down")).count(),
        1,
        "{got:?}"
    );
    let pressed = fake.answered_callbacks();
    let pressed = pressed.iter().find(|a| a.id == "cb-dropped").unwrap();
    assert!(
        pressed.text.as_deref().is_none_or(str::is_empty),
        "{pressed:?}"
    );
    w.close();
    gw.shutdown().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_dead_menu_button_shows_its_screen_again_and_does_not_act() {
    let r = rig("tg-dead-button").await;
    r.w1.register("/proj/a").await;
    r.w1.activate().await;
    r.pair(111).await;
    ok(
        &r.w1,
        "telegram.features.set",
        json!({"id": "workspace.release", "enabled": true, "confirm": true}),
    )
    .await;
    ok(
        &r.w1,
        "telegram.accounts.update",
        json!({"userId": "111", "role": "owner", "overrides": {"workspace.release": true}}),
    )
    .await;
    let lease =
        || async { r.w1.request("coordinator.status", json!({})).await.payload["lease"].clone() };
    let before = lease().await;
    r.fake.push_private_message(111, "/workspace");
    let id = r
        .screen(111, "the release buttons", |m| {
            button(m, "Release").is_some()
        })
        .await
        .message_id;
    let shown = || r.message(111, id).unwrap();
    let release = button(&shown(), "Release").unwrap();
    assert!(release.ends_with(":ws"), "{release}");
    r.answered(&r.press(111, id, &release)).await;
    assert!(button(&shown(), "Yes").is_some());
    // The same button again: it is used up.
    let answer = r.answered(&r.press(111, id, &release)).await;
    assert!(
        answer.text.as_deref().unwrap_or("").contains("expired"),
        "{answer:?}"
    );
    let fresh = button(&shown(), "Release").expect("the workspace screen is back");
    assert_ne!(fresh, release);
    assert!(button(&shown(), "Yes").is_none(), "nothing was re-armed");
    assert_eq!(lease().await, before);
    r.stop();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_expired_decision_button_decides_nothing_and_is_not_rearmed() {
    let (r, _) = approver_rig("tg-decide-expired").await;
    let m = mcp(&r.dir);
    let call = tokio::spawn(async move {
        mcp_call(
            &m,
            "edit_file",
            json!({"path": "a.txt", "edits": [{"oldText": "a", "newText": "b"}]}),
        )
        .await
    });
    let msg = decision_message(&r, 111).await;
    let once = button(&msg, "Allow once").unwrap();
    let result = call.await.unwrap();
    assert_eq!(result["isError"], true, "{result}");
    until("the buttons to come down", || async {
        button(&r.message(111, msg.message_id).unwrap(), "Deny").is_none()
    })
    .await;
    assert!(r.answered(&r.press(111, msg.message_id, &once)).await.alert);
    let after = r.message(111, msg.message_id).unwrap();
    assert!(
        buttons(&after).iter().all(|b| {
            b["callback_data"]
                .as_str()
                .is_none_or(|d| !d.starts_with("d:") && !d.starts_with("x:"))
        }),
        "{after:?}"
    );
    r.stop();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_restart_takes_down_the_buttons_of_a_request_it_never_decided() {
    // A long approval timeout: the request is still open when the gateway goes away.
    let (r, _) = approver_rig_with("tg-decide-restart", Duration::from_secs(120)).await;
    let m = mcp(&r.dir);
    let call = tokio::spawn(async move {
        mcp_call(
            &m,
            "edit_file",
            json!({"path": "a.txt", "edits": [{"oldText": "a", "newText": "b"}]}),
        )
        .await
    });
    let msg = decision_message(&r, 111).await;
    let db = r.dir.join("telegram.db");
    let open = || {
        codemcp_telegram::store::Store::open(&db)
            .unwrap()
            .open_decisions()
            .unwrap()
    };
    until("the open message to be stored", || async {
        open().len() == 1
    })
    .await;
    let Rig {
        dir,
        fake,
        gw,
        w1,
        w2,
    } = r;
    gw.shutdown().await;
    assert_eq!(open()[0].message_id, msg.message_id);
    // Stopping inside one runtime cannot kill the first gateway's tasks, so the next start reads a copy of the
    // database as a killed process would have left it.
    let killed = temp_state_dir("tg-decide-restarted");
    for name in ["telegram.db", "telegram.db-wal"] {
        if dir.join(name).exists() {
            std::fs::copy(dir.join(name), killed.join(name)).unwrap();
        }
    }
    let dir = killed;
    let db = dir.join("telegram.db");
    let open = || {
        codemcp_telegram::store::Store::open(&db)
            .unwrap()
            .open_decisions()
            .unwrap()
    };

    let gw = boot(&dir, &fake).await;
    let w = Client::connect(&dir, "w1", ok_responder()).await;
    ok(&w, "telegram.setCredential", json!({"token": TOKEN})).await;
    let shown = || {
        fake.sent_messages()
            .into_iter()
            .find(|m| m.chat_id == 111 && m.message_id == msg.message_id)
            .unwrap()
    };
    until("the old message to be edited", || async {
        shown().text.contains("gateway restarted") && open().is_empty()
    })
    .await;
    assert!(buttons(&shown()).is_empty());
    let edits = fake
        .recorded_calls()
        .iter()
        .filter(|(method, args)| {
            method == "editMessageText" && args["message_id"] == msg.message_id
        })
        .count();
    assert_eq!(edits, 1);
    call.abort();
    w1.close();
    w2.close();
    w.close();
    gw.shutdown().await;
}
