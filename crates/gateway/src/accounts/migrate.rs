//! Moves the sign-ins of the old per-account `managed-agent` profiles (`auth/<account>`) into the one shared profile
//! (`auth/managed-agents`).
//!
//! The sign-in cookies of every old profile an account has are copied into the shared profile, then each such account
//! is probed in a background tab of the shared profile. Only when every probe sees a signed-in page are the old
//! profiles deleted; otherwise nothing is deleted and the person is asked (`needs_decision`): delete them anyway and
//! sign in again, or keep them. Cookie values never leave the gateway process.

use super::{ACCOUNTS, AccountError, Accounts};
use codemcp_browser::{BrowserError, Manager, ProfileError};
use serde_json::{Value, json};

fn profile_failure(e: &ProfileError) -> AccountError {
    AccountError::Browser(BrowserError::Failed(e.to_string()))
}

impl Accounts {
    fn migration_marker(&self) -> std::path::PathBuf {
        self.path.with_file_name("profile-migration.json")
    }

    /// The person chose to keep the old profiles and not be asked again.
    fn migration_declined(&self) -> bool {
        std::fs::read_to_string(self.migration_marker())
            .ok()
            .and_then(|t| serde_json::from_str::<Value>(&t).ok())
            .is_some_and(|v| v["declined"].as_bool() == Some(true))
    }

    /// Imports and probes. Answers `none` (nothing to move, or the person said to keep the old profiles), `done` (moved
    /// and the old profiles deleted) or `needs_decision` (something did not carry over; nothing was deleted).
    pub async fn migrate(&self, m: &Manager) -> Result<Value, AccountError> {
        let _g = self.migration.lock().await;
        let legacy = m
            .profiles()
            .legacy_managed()
            .map_err(|e| profile_failure(&e))?;
        if legacy.is_empty() || self.migration_declined() {
            return Ok(json!({"state": "none"}));
        }
        let mut results = Vec::new();
        for p in ACCOUNTS {
            let Some(old) = legacy.iter().find(|l| l.label == p.id) else {
                continue;
            };
            let (imported, reason) = match m.import_legacy_session(&old.id).await {
                Ok(0) => (0, Some("no_cookies".to_owned())),
                Ok(n) => (n, None),
                Err(e) => (0, Some(e.kind().to_owned())),
            };
            let reason = match reason {
                Some(r) => Some(r),
                None => match self.probe_signed_in(m, p.id).await {
                    Ok(ev) if ev.authenticated() => None,
                    Ok(ev) => Some(ev.reason().to_owned()),
                    Err(AccountError::Browser(e)) => Some(e.kind().to_owned()),
                    Err(_) => Some("failed".to_owned()),
                },
            };
            results.push(json!({
                "provider": p.id, "name": p.name, "imported": imported,
                "ok": reason.is_none(), "reason": reason,
            }));
        }
        let moved = !results.is_empty() && results.iter().all(|r| r["ok"] == true);
        if !moved {
            return Ok(json!({
                "state": "needs_decision", "results": results,
                "legacy": legacy.iter().map(|l| l.label.clone()).collect::<Vec<_>>(),
            }));
        }
        let failed = delete_legacy(m);
        Ok(json!({"state": "done", "results": results, "leftover": failed}))
    }

    /// The person's answer after `needs_decision`: `delete` removes the old profiles (their sign-ins are not
    /// recoverable afterwards), `keep` leaves them and stops the question.
    pub async fn migrate_resolve(&self, m: &Manager, action: &str) -> Result<Value, AccountError> {
        let _g = self.migration.lock().await;
        match action {
            "delete" => {
                let leftover = delete_legacy(m);
                Ok(json!({"state": "done", "leftover": leftover}))
            }
            "keep" => {
                std::fs::write(
                    self.migration_marker(),
                    json!({"declined": true}).to_string(),
                )
                .map_err(|_| AccountError::Store)?;
                Ok(json!({"state": "none"}))
            }
            _ => Err(AccountError::NeedsUser(
                "the answer is delete or keep".to_owned(),
            )),
        }
    }
}

/// Deletes every old profile; returns how many could not be deleted (one that a browser still owns stays).
fn delete_legacy(m: &Manager) -> usize {
    let Ok(legacy) = m.profiles().legacy_managed() else {
        return 0;
    };
    legacy
        .iter()
        .filter(|l| m.profiles().delete_legacy(&l.id).is_err())
        .count()
}
