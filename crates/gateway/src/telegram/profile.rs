//! Keeps what Telegram itself displays in step with the gateway: the command list of each chat (only what that
//! account may use right now), the menu button that opens it, the commands everyone else sees, and the bot's
//! profile texts. Nothing here is a security boundary: the handlers enforce permissions again when a command
//! arrives. This is about showing the right thing when someone types `/`.

use super::{TelegramManager, registry, ui};
use codemcp_telegram::api::{BotCommand, CommandScope};
use codemcp_telegram::format;
use codemcp_telegram::store::AccountStatus;
use std::collections::hash_map::DefaultHasher;
use std::hash::{Hash, Hasher};
use std::sync::Arc;
use std::time::Duration;

fn signature<T: Hash>(value: &T) -> u64 {
    let mut h = DefaultHasher::new();
    value.hash(&mut h);
    h.finish()
}

const DESCRIPTION_EN: &str = "Watch CodeMCP from Telegram: workspace, agents, approvals and notifications, with buttons for everything. To pair this chat, open VS Code → CodeMCP → Telegram, then send the code or scan the QR.";
const DESCRIPTION_VI: &str = "Theo dõi CodeMCP từ Telegram: workspace, agent, phê duyệt và thông báo, với nút cho mọi thứ. Để ghép đôi cuộc trò chuyện này, mở VS Code → CodeMCP → Telegram rồi gửi mã hoặc quét QR.";
const SHORT_EN: &str = "CodeMCP in your pocket: status, agents and approvals.";
const SHORT_VI: &str = "CodeMCP trong túi bạn: trạng thái, agent và phê duyệt.";

impl TelegramManager {
    /// Pushes the command lists and profile texts whenever something that affects them changed.
    pub(crate) async fn run_surface(self: Arc<Self>) {
        loop {
            self.surface_dirty.notified().await;
            // Several changes arrive together (a pairing approval touches the account, the policy and the state).
            tokio::time::sleep(Duration::from_millis(300)).await;
            self.sync_surface(false).await;
        }
    }

    /// Brings Telegram in line with the current accounts, permissions and language. `force` repeats work that
    /// was already done. Returns whether every call succeeded.
    pub(crate) async fn sync_surface(&self, force: bool) -> bool {
        let Some(store) = self.store.clone() else {
            return false;
        };
        let (client, bot_id) = {
            let g = self.lock();
            (g.client.clone(), g.bot.as_ref().map(|b| b.id))
        };
        let (Some(client), Some(bot_id)) = (client, bot_id) else {
            return false;
        };
        let vi = format::is_vi(self.lang(None).as_deref());
        let mut ok = true;

        // Profile texts and the commands of people who are not paired.
        let profile_sig = signature(&(bot_id, vi));
        if force || self.lock().profile_sig != Some(profile_sig) {
            let default_commands = vec![
                BotCommand {
                    command: "start".to_owned(),
                    description: if vi {
                        "Ghép đôi cuộc trò chuyện này hoặc mở menu"
                    } else {
                        "Pair this chat or open the menu"
                    }
                    .to_owned(),
                },
                BotCommand {
                    command: "help".to_owned(),
                    description: if vi {
                        "Cách ghép đôi và dùng bot"
                    } else {
                        "How pairing and the bot work"
                    }
                    .to_owned(),
                },
            ];
            let results = [
                client
                    .set_my_commands(&default_commands, CommandScope::AllPrivateChats, None)
                    .await,
                client
                    .set_my_description(if vi { DESCRIPTION_VI } else { DESCRIPTION_EN }, None)
                    .await,
                client
                    .set_my_short_description(if vi { SHORT_VI } else { SHORT_EN }, None)
                    .await,
            ];
            if results.iter().all(Result::is_ok) {
                self.lock().profile_sig = Some(profile_sig);
            } else {
                ok = false;
            }
        }

        // One list per paired chat, limited to what that account may use.
        let (Ok(accounts), Ok(global)) = (store.accounts(bot_id), store.features()) else {
            return false;
        };
        let mut live_chats = Vec::new();
        for a in &accounts {
            live_chats.push(a.chat_id);
            let desired = if a.status == AccountStatus::Paired {
                let perm = registry::effective_map(&global, a);
                let cmds: Vec<BotCommand> = ui::COMMANDS
                    .iter()
                    .filter(|c| perm.get(c.cap).copied().unwrap_or(false))
                    .map(|c| BotCommand {
                        command: c.name.to_owned(),
                        description: if vi { c.vi } else { c.en }.to_owned(),
                    })
                    .collect();
                Some(cmds)
            } else {
                None
            };
            let sig = signature(&(
                vi,
                desired
                    .as_ref()
                    .map(|d| d.iter().map(|c| c.command.clone()).collect::<Vec<_>>()),
            ));
            if !force && self.lock().surface.get(&a.chat_id) == Some(&sig) {
                continue;
            }
            let res = match &desired {
                Some(cmds) => {
                    let set = client
                        .set_my_commands(cmds, CommandScope::Chat(a.chat_id), None)
                        .await;
                    if set.is_ok() {
                        let _ = client.set_commands_menu_button(a.chat_id).await;
                    }
                    set
                }
                None => {
                    client
                        .delete_my_commands(CommandScope::Chat(a.chat_id), None)
                        .await
                }
            };
            match res {
                Ok(()) => {
                    self.lock().surface.insert(a.chat_id, sig);
                }
                Err(_) => ok = false,
            }
        }

        // Chats that are no longer paired at all fall back to the default list.
        let gone: Vec<i64> = self
            .lock()
            .surface
            .keys()
            .copied()
            .filter(|c| !live_chats.contains(c))
            .collect();
        for chat in gone {
            let res = client
                .delete_my_commands(CommandScope::Chat(chat), None)
                .await;
            if res.is_ok() {
                self.lock().surface.remove(&chat);
            } else {
                ok = false;
            }
        }
        ok
    }

    /// `telegram.commands.sync`: repeats the whole push on request.
    pub(crate) async fn commands_sync(&self) -> serde_json::Value {
        serde_json::json!({"ok": self.sync_surface(true).await})
    }
}
