//! Bounded selected-target recovery; single-flight attach and cooldown gating.
use super::*;

pub(super) const STUCK_RECONNECT_ATTEMPTS: u32 = 12;
pub(super) const SESSION_RECOVERY_COOLDOWN: Duration = Duration::from_secs(60);
pub(super) const STUCK_CONNECTING_TIMEOUT: Duration = Duration::from_secs(120);
pub(super) const FAILED_ATTACH_COOLDOWN: Duration = Duration::from_secs(15);

impl RuntimeTargetManager {
    pub async fn attach_selected(&self) {
        // Never queue another expensive WSL attach behind the UI's active
        // switch. The next scheduled tick will retry without accumulating work.
        let Ok(_guard) = self.attach_lock.try_lock() else {
            return;
        };
        let Some(selected) = self.preferences.selected() else {
            return;
        };
        let Some(target_id) = selected.target_id.clone() else {
            return;
        };
        // Periodic recovery must be cheap for a healthy Desktop connection.
        // In WSL development, target inspection can invoke the Go toolchain.
        {
            let active = self.active.lock().await;
            if active.as_ref().is_some_and(|active| {
                !active.task.is_finished()
                    && active.target.target_id == target_id
                    && active.observer.snapshot().phase == ConnectionPhase::Connected
            }) {
                return;
            }
        }
        if self
            .last_attach_failure
            .lock()
            .ok()
            .and_then(|value| *value)
            .is_some_and(|at| still_cooling_down(at, FAILED_ATTACH_COOLDOWN))
        {
            return;
        }
        self.set_attachment_stage("inspecting", Some(&target_id), None);
        let target = match self.launcher.inspect(&selected.locator()).await {
            Ok(target) => target,
            Err(error) => {
                self.attachment_failed(&target_id, "inspecting", &error.to_string());
                return;
            }
        };
        if target.target_id != target_id || target.state != RuntimeTargetState::Ready {
            self.attachment_failed(&target_id, "inspecting", "runtime target is not ready");
            return;
        }
        // The protocol client handles transient reconnects. After sustained
        // failures, replace its session transactionally without discarding
        // the existing client until a candidate successfully attaches.
        let recycle_stuck_session = {
            let active = self.active.lock().await;
            active.as_ref().and_then(|active| {
                (!active.task.is_finished() && same_runtime_incarnation(&active.target, &target))
                    .then(|| {
                        needs_session_recovery(
                            &active.observer.snapshot(),
                            active.observer.phase_elapsed(),
                        )
                    })
            })
        };
        match recycle_stuck_session {
            Some(false) => return,
            Some(true) => {
                let mut last_attempt = self.last_session_recovery.lock().await;
                if last_attempt
                    .is_some_and(|last| still_cooling_down(last, SESSION_RECOVERY_COOLDOWN))
                {
                    return;
                }
                *last_attempt = Some(Instant::now());
            }
            None => {}
        }
        if self.connected_target_result(&target).await.is_some() {
            self.set_attachment_stage("connected", Some(&target_id), None);
            return;
        }
        if let Err(error) = self.switch_to_target(selected.locator(), target).await {
            self.attachment_failed(&target_id, "connecting", &error);
        }
    }
}
pub(super) fn needs_session_recovery(connection: &ConnectionSnapshot, elapsed: Duration) -> bool {
    match connection.phase {
        ConnectionPhase::Disconnected | ConnectionPhase::Closed => true,
        ConnectionPhase::Reconnecting | ConnectionPhase::Degraded => {
            connection.reconnect_attempt >= STUCK_RECONNECT_ATTEMPTS
        }
        ConnectionPhase::Connecting => elapsed >= STUCK_CONNECTING_TIMEOUT,
        ConnectionPhase::Connected => false,
    }
}

fn still_cooling_down(last: Instant, cooldown: Duration) -> bool {
    last.elapsed() < cooldown
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn attachment_and_recovery_cooldowns_remain_bounded() {
        let now = Instant::now();
        assert!(still_cooling_down(now, FAILED_ATTACH_COOLDOWN));
        assert!(still_cooling_down(now, SESSION_RECOVERY_COOLDOWN));
        assert!(!still_cooling_down(
            now - FAILED_ATTACH_COOLDOWN,
            FAILED_ATTACH_COOLDOWN
        ));
        assert!(!still_cooling_down(
            now - SESSION_RECOVERY_COOLDOWN,
            SESSION_RECOVERY_COOLDOWN
        ));
    }
}
