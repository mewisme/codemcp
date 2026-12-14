//! **FAKE** Telegram Bot API process for real-editor tests (never a product component).
//!
//! `fake-telegram <token> <bot_id> <username>` prints `{"baseUrl": ...}` on the first stdout line, then reads one
//! JSON command per stdin line and answers each with one JSON line:
//! `{"op":"message","userId":1,"text":"/start x"}`, `{"op":"sent"}`, `{"op":"block","chatId":1}`,
//! `{"op":"webhook","url":"https://example.invalid"}`.
#![allow(missing_docs)]

use codemcp_telegram::fake::FakeTelegram;
use serde_json::{Value, json};
use std::io::BufRead;

#[tokio::main(flavor = "current_thread")]
async fn main() {
    let args: Vec<String> = std::env::args().collect();
    let [_, token, bot_id, username] = args.as_slice() else {
        eprintln!("usage: fake-telegram <token> <bot_id> <username>");
        std::process::exit(2);
    };
    let fake = FakeTelegram::start(token, bot_id.parse().unwrap_or(1), username).await;
    println!("{}", json!({"baseUrl": fake.base_url()}));
    let _ = tokio::task::spawn_blocking(move || serve(&fake)).await;
}

fn serve(fake: &FakeTelegram) {
    let stdin = std::io::stdin();
    for line in stdin.lock().lines() {
        let Ok(line) = line else { break };
        let Ok(cmd) = serde_json::from_str::<Value>(&line) else {
            println!("{}", json!({"error": "bad json"}));
            continue;
        };
        let out = match cmd["op"].as_str() {
            Some("message") => {
                let id = fake.push_private_message(
                    cmd["userId"].as_i64().unwrap_or(0),
                    cmd["text"].as_str().unwrap_or(""),
                );
                json!({"updateId": id})
            }
            Some("sent") => {
                json!({"sent": fake.sent_messages().iter().map(|m| json!({"chatId": m.chat_id, "text": m.text})).collect::<Vec<_>>()})
            }
            Some("block") => {
                fake.block_user(cmd["chatId"].as_i64().unwrap_or(0));
                json!({"ok": true})
            }
            Some("webhook") => {
                fake.set_webhook(cmd["url"].as_str().unwrap_or(""));
                json!({"ok": true})
            }
            _ => json!({"error": "unknown op"}),
        };
        println!("{out}");
    }
}
