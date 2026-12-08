//! Native-only handling of one-time credentials produced by Go owners.
//!
//! Raw credentials stay in `Zeroizing` buffers, are written to the system
//! clipboard by a caller-supplied writer while the target switch lock is held
//! (so no switch can interleave between the fence and the write), and are never
//! part of any value returned to the WebView.
use zeroize::Zeroizing;

use super::*;

/// Protected Go requests whose reply carries a one-time credential, with the
/// reply field that holds it.
const SECRET_DELIVERY_OPERATIONS: &[(&str, &str)] = &[
    ("desktop.auth.mcp.rotate", "token"),
    ("desktop.config.mutate", "generated_secret"),
];

const REINITIALIZE_CONFIRMATION: &str = "REINITIALIZE CONFIGURATION";
const DELETE_CONFIRMATION: &str = "DELETE CONFIGURATION";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SecretDelivery {
    /// The owner produced no credential (for example a non-generated change).
    NotApplicable,
    Delivered,
    ClipboardUnavailable,
    /// Target, run or switch generation changed before delivery; nothing was copied.
    StaleSession,
}

impl SecretDelivery {
    pub fn delivered(self) -> bool {
        self == Self::Delivered
    }

    pub fn error_code(self) -> Option<&'static str> {
        match self {
            Self::ClipboardUnavailable => Some("clipboard_unavailable"),
            Self::StaleSession => Some("stale_session"),
            Self::NotApplicable | Self::Delivered => None,
        }
    }
}

pub struct SecretOperationOutcome {
    /// Owner reply with the credential field removed.
    pub reply: Value,
    pub delivery: SecretDelivery,
}

/// Removes the credential from a reply so it cannot be forwarded by accident.
pub(super) fn take_secret_field(reply: &mut Value, field: &str) -> Option<Zeroizing<String>> {
    match reply.as_object_mut()?.remove(field)? {
        Value::String(secret) if !secret.trim().is_empty() => Some(Zeroizing::new(secret)),
        Value::String(mut empty) => {
            zeroize::Zeroize::zeroize(&mut empty);
            None
        }
        _ => None,
    }
}

/// Writes the credential only if the fence still holds. The writer is called
/// at most once and a failure is never retried by the caller.
pub(super) fn deliver_if_fenced(
    fence: Result<(), String>,
    secret: &Zeroizing<String>,
    write: impl FnOnce(&str) -> Result<(), ()>,
) -> SecretDelivery {
    if fence.is_err() {
        return SecretDelivery::StaleSession;
    }
    match write(secret.as_str()) {
        Ok(()) => SecretDelivery::Delivered,
        Err(()) => SecretDelivery::ClipboardUnavailable,
    }
}

impl RuntimeTargetManager {
    /// Runs a protected Go operation whose reply may carry a one-time
    /// credential and delivers that credential natively.
    pub async fn invoke_secret_operation(
        &self,
        operation: &str,
        input: Option<Value>,
        expected_target_id: &str,
        expected_generation: u64,
        expected_run_id: &str,
        deliver: impl FnOnce(&str) -> Result<(), ()>,
    ) -> Result<SecretOperationOutcome, String> {
        let field = SECRET_DELIVERY_OPERATIONS
            .iter()
            .find(|(name, _)| *name == operation)
            .map(|(_, field)| *field)
            .ok_or_else(|| "operation is not a protected secret delivery".to_owned())?;
        let client = {
            let _guard = self.switch_lock.lock().await;
            let active = self.active.lock().await;
            let active = active
                .as_ref()
                .ok_or_else(|| "Desktop runtime is not connected".to_owned())?;
            if active.observer.snapshot().phase != ConnectionPhase::Connected {
                return Err("Desktop runtime is not connected".to_owned());
            }
            validate_operator_binding(
                Some(expected_target_id),
                Some(expected_generation),
                Some(expected_run_id),
                &active.target.target_id,
                self.switch_generation.load(Ordering::SeqCst),
                active.observer.snapshot().run_id.as_deref(),
            )?;
            active.client.clone()
        };
        let mut fields = Map::new();
        if let Some(input) = input {
            fields.insert("input".to_owned(), input);
        }
        fields.insert("confirmed".to_owned(), Value::Bool(true));
        let mut reply = client
            .request(operation, Some(Value::Object(fields)))
            .await
            .map_err(|error| error.to_string())?
            .unwrap_or(Value::Null);
        let secret = take_secret_field(&mut reply, field);
        // Fence and write under the cutover locks: a target switch cannot
        // interleave, and a stale response is never copied.
        let _cutover = self.switch_lock.lock().await;
        let active = self.active.lock().await;
        let fence = match active.as_ref() {
            None => Err("Desktop runtime operation session changed".to_owned()),
            Some(current) => {
                let snapshot = current.observer.snapshot();
                if !Arc::ptr_eq(&current.client, &client)
                    || snapshot.phase != ConnectionPhase::Connected
                {
                    Err("Desktop runtime operation session changed".to_owned())
                } else {
                    validate_operator_binding(
                        Some(expected_target_id),
                        Some(expected_generation),
                        Some(expected_run_id),
                        &current.target.target_id,
                        self.switch_generation.load(Ordering::SeqCst),
                        snapshot.run_id.as_deref(),
                    )
                }
            }
        };
        let delivery = match secret {
            None => SecretDelivery::NotApplicable,
            Some(secret) => deliver_if_fenced(fence, &secret, deliver),
        };
        Ok(SecretOperationOutcome { reply, delivery })
    }

    /// Canonical `config.init` for an exact inspected target. A forced
    /// reinitialization stops a running runtime first through the confirmed
    /// canonical `runtime.down`, then re-inspects before touching configuration.
    #[allow(clippy::too_many_arguments)]
    pub async fn config_initialize(
        &self,
        expected_target_id: &str,
        expected_generation: u64,
        expected_state: RuntimeTargetState,
        expected_run_id: Option<&str>,
        force: bool,
        confirmed: bool,
        confirmation: &str,
        deliver: impl FnOnce(&str) -> Result<(), ()>,
    ) -> Result<Value, String> {
        if force != (confirmation == REINITIALIZE_CONFIRMATION)
            || (!force && !confirmation.is_empty())
        {
            return Err(
                "Configuration reinitialization requires its exact confirmation".to_owned(),
            );
        }
        let _guard = self
            .attach_lock
            .try_lock()
            .map_err(|_| "Desktop runtime attachment is already in progress".to_owned())?;
        let (locator, target) = self.resolve_target(expected_target_id).await?;
        validate_native_lifecycle_binding(
            expected_target_id,
            expected_generation,
            expected_state,
            expected_run_id,
            &target,
            self.switch_generation.load(Ordering::SeqCst),
            confirmed,
        )?;
        let stopped = self.stop_for_config_change(&locator, target, force).await?;
        if force && !stopped.configured {
            return Err("There is no configuration to reinitialize".to_owned());
        }
        let response = self
            .launcher
            .config_initialize(&locator, &stopped, force, confirmation)
            .await
            .map_err(|error| error.to_string())?;
        let fence = {
            let _cutover = self.switch_lock.lock().await;
            if self.switch_generation.load(Ordering::SeqCst) != expected_generation {
                Err("Desktop runtime target changed".to_owned())
            } else {
                Ok(())
            }
        };
        let delivery = deliver_if_fenced(fence, &response.mcp_token, deliver);
        self.refresh_catalog_target(&locator, expected_target_id)
            .await;
        Ok(json!({
            "target_id": response.target_id,
            "configured": response.configured,
            "state": response.state,
            "runtime_sync_pending": response.runtime_sync_pending,
            "token_delivered": delivery.delivered(),
            "delivery_error": delivery.error_code(),
        }))
    }

    /// Canonical `config.uninit` for an exact inspected target. Go verifies the
    /// target is stopped and owns the deletion; native only reports what a
    /// fresh inspection proves.
    pub async fn config_reset(
        &self,
        expected_target_id: &str,
        expected_generation: u64,
        expected_state: RuntimeTargetState,
        expected_run_id: Option<&str>,
        confirmation: &str,
    ) -> Result<Value, String> {
        let _guard = self
            .attach_lock
            .try_lock()
            .map_err(|_| "Desktop runtime attachment is already in progress".to_owned())?;
        let (locator, target) = self.resolve_target(expected_target_id).await?;
        validate_native_lifecycle_binding(
            expected_target_id,
            expected_generation,
            expected_state,
            expected_run_id,
            &target,
            self.switch_generation.load(Ordering::SeqCst),
            confirmation == DELETE_CONFIRMATION,
        )?;
        if !target.configured {
            return Err("There is no configuration to reset".to_owned());
        }
        let stopped = self.stop_for_config_change(&locator, target, true).await?;
        let missing = self
            .launcher
            .config_reset(&locator, &stopped, confirmation)
            .await
            .map_err(|error| error.to_string())?;
        self.refresh_catalog_target(&locator, expected_target_id)
            .await;
        Ok(json!({
            "target_id": missing.target_id,
            "configured": false,
            "state": "missing",
        }))
    }

    /// Returns a freshly inspected stopped target, stopping a running one with
    /// the confirmed canonical `runtime.down` only when `allow_stop` is set.
    async fn stop_for_config_change(
        &self,
        locator: &RuntimeTargetLocator,
        target: RuntimeTarget,
        allow_stop: bool,
    ) -> Result<RuntimeTarget, String> {
        if !target.running && target.state != RuntimeTargetState::Ready {
            return Ok(target);
        }
        if !allow_stop {
            return Err("Stop the runtime before changing its configuration".to_owned());
        }
        if !target.lifecycle_allowed(RuntimeLifecycleAction::Down.capability()) {
            return Err("Runtime target does not permit stopping before this change".to_owned());
        }
        let inspected = self
            .launcher
            .lifecycle(locator, &target, RuntimeLifecycleAction::Down)
            .await
            .map_err(|error| error.to_string())?;
        if inspected.target_id != target.target_id
            || inspected.running
            || inspected.state == RuntimeTargetState::Ready
            || inspected.ownership_conflict
        {
            return Err("The runtime did not stop; configuration was left untouched".to_owned());
        }
        Ok(inspected)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn credential_is_removed_from_the_reply_before_anything_can_forward_it() {
        let mut reply = json!({"token": "mcp_secret", "status": {"mcp_enabled": true}});
        let secret = take_secret_field(&mut reply, "token").unwrap();
        assert_eq!(secret.as_str(), "mcp_secret");
        assert!(reply.get("token").is_none());
        assert!(!reply.to_string().contains("mcp_secret"));
        assert_eq!(reply["status"]["mcp_enabled"], true);
        let mut blank = json!({"generated_secret": "  "});
        assert!(take_secret_field(&mut blank, "generated_secret").is_none());
        assert!(blank.get("generated_secret").is_none());
        let mut non_string = json!({"token": 7});
        assert!(take_secret_field(&mut non_string, "token").is_none());
    }

    #[test]
    fn a_stale_fence_never_writes_and_a_failed_write_is_reported_without_retry() {
        let secret = Zeroizing::new("secret".to_owned());
        let mut wrote = 0;
        let outcome = deliver_if_fenced(Err("changed".into()), &secret, |_| {
            wrote += 1;
            Ok(())
        });
        assert_eq!(outcome, SecretDelivery::StaleSession);
        assert_eq!(wrote, 0);
        assert_eq!(outcome.error_code(), Some("stale_session"));

        let mut attempts = 0;
        let outcome = deliver_if_fenced(Ok(()), &secret, |value| {
            attempts += 1;
            assert_eq!(value, "secret");
            Err(())
        });
        assert_eq!(attempts, 1);
        assert_eq!(outcome, SecretDelivery::ClipboardUnavailable);
        assert!(!outcome.delivered());
        assert_eq!(outcome.error_code(), Some("clipboard_unavailable"));

        let mut delivered = String::new();
        let outcome = deliver_if_fenced(Ok(()), &secret, |value| {
            delivered.push_str(value);
            Ok(())
        });
        assert!(outcome.delivered());
        assert_eq!(outcome.error_code(), None);
        assert_eq!(delivered, "secret");
    }

    #[test]
    fn only_exact_protected_secret_operations_are_deliverable() {
        let names: Vec<_> = SECRET_DELIVERY_OPERATIONS.iter().map(|(n, _)| *n).collect();
        assert_eq!(names, ["desktop.auth.mcp.rotate", "desktop.config.mutate"]);
    }
}
