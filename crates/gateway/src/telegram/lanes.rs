//! Work for paired accounts, kept off the poll loop: updates are read one after another, so nothing the loop waits
//! for may depend on the Bot API or on a control. What a press decides or uses up happens in the loop itself
//! (approval decisions, single-use buttons); everything after that runs here, and one slow chat or control holds up
//! no other account and no approval.

use super::ui::L;
use super::{Act, Bot, TelegramManager};
use codemcp_telegram::ingress::Inbound;
use codemcp_telegram::store::Account;
use std::collections::VecDeque;
use std::sync::Arc;

/// Commands and presses of one account that may wait for the one in progress.
const LANE_MAX: usize = 32;

/// One command or press of a paired account.
pub(crate) struct Job {
    pub bot: Bot,
    pub account: Account,
    pub inbound: Inbound,
    /// What a pressed single-use button stood for. The button is already used up.
    pub act: Option<Act>,
}

/// The one control an account may have running; dropping it frees the place.
struct ControlSlot {
    mgr: Arc<TelegramManager>,
    user: i64,
}

impl Drop for ControlSlot {
    fn drop(&mut self) {
        self.mgr.lock().controls.remove(&self.user);
    }
}

impl TelegramManager {
    /// Queues a job behind the earlier ones of the same account. `false` when too many wait already.
    pub(super) fn enqueue_job(self: &Arc<Self>, job: Job) -> bool {
        let user = job.account.user_id;
        {
            let mut g = self.lock();
            if let Some(waiting) = g.lanes.get_mut(&user) {
                if waiting.len() >= LANE_MAX {
                    return false;
                }
                waiting.push_back(job);
                return true;
            }
            g.lanes.insert(user, VecDeque::new());
        }
        let me = Arc::clone(self);
        tokio::spawn(async move { me.run_lane(user, job).await });
        true
    }

    /// Works off the queue of one account in order and ends when it is empty.
    async fn run_lane(self: Arc<Self>, user: i64, first: Job) {
        let mut next = Some(first);
        while let Some(job) = next {
            let me = Arc::clone(&self);
            // On its own task: a panic costs this one reply, not the account's queue.
            let _ = tokio::spawn(async move {
                if me.serves(job.bot.id) {
                    me.handle_command(job).await;
                }
            })
            .await;
            let mut g = self.lock();
            next = g.lanes.get_mut(&user).and_then(VecDeque::pop_front);
            if next.is_none() {
                g.lanes.remove(&user);
            }
        }
    }

    /// Whether the integration is still on and still this bot, for work that waited.
    fn serves(&self, bot_id: i64) -> bool {
        self.lock().bot.as_ref().is_some_and(|b| b.id == bot_id)
            && self
                .store
                .as_ref()
                .and_then(|s| s.settings().ok())
                .is_some_and(|s| s.enabled)
    }

    /// Answers the press at once and runs `work` beside the account's queue. An account has one control running at
    /// a time; a second one is refused.
    pub(super) fn start_control(
        self: &Arc<Self>,
        l: L,
        user: i64,
        callback_id: &str,
        work: impl Future<Output = ()> + Send + 'static,
    ) {
        let slot = self.lock().controls.insert(user).then(|| ControlSlot {
            mgr: Arc::clone(self),
            user,
        });
        let me = Arc::clone(self);
        let callback_id = callback_id.to_owned();
        tokio::spawn(async move {
            let Some(_slot) = slot else {
                me.answer_callback(&callback_id, Some(l.m("chat.still_working")), true)
                    .await;
                return;
            };
            tokio::join!(
                me.answer_callback(&callback_id, Some(l.m("chat.working")), false),
                work
            );
        });
    }
}

#[cfg(test)]
mod tests {
    use super::super::{TelegramSeams, random_token};
    use super::*;
    use std::sync::Weak;
    use tokio::sync::oneshot;

    #[tokio::test]
    async fn an_account_has_one_control_at_a_time_and_others_are_not_held_up() {
        let dir = std::env::temp_dir().join(format!("codemcp-tg-lane-{}", random_token(8)));
        let m = TelegramManager::open(Weak::new(), &dir, TelegramSeams::default());
        let l = L { vi: false };
        // Reports that it ran and then waits; a refused one is dropped without running.
        let control = |user: i64| {
            let (ran, started) = oneshot::channel();
            let (finish, wait) = oneshot::channel::<()>();
            m.start_control(l, user, "cb", async move {
                let _ = ran.send(());
                let _ = wait.await;
            });
            (started, finish)
        };
        let (first, finish_first) = control(1);
        first.await.unwrap();
        let (second, _keep) = control(1);
        assert!(second.await.is_err(), "refused while the first one runs");
        let (other, _keep) = control(2);
        other.await.unwrap();
        drop(finish_first);
        while m.lock().controls.contains(&1) {
            tokio::task::yield_now().await;
        }
        let (again, _keep) = control(1);
        again.await.unwrap();
        drop(m);
        let _ = std::fs::remove_dir_all(dir);
    }
}
