//! Bound operator / native operation requests; session fencing precedes all IPC.
use super::*;
use crate::protocol::{ClientError, ErrorCode};

// Terminal agent results live for the connected Go runtime. A result that
// was already pruned by an older backend cannot be recovered by Retry.
fn operation_error_message(operation: &str, error: ClientError) -> String {
    if operation == "managed-agent.get"
        && matches!(
            &error,
            ClientError::Remote(remote) if remote.code == ErrorCode::NotFound
        )
    {
        return "Agent result is no longer available in this runtime. Close this tab.".to_owned();
    }
    error.to_string()
}

fn validate_status_sync_reply(value: &Value, expected_run_id: &str) -> Result<(), String> {
    if value.get("schema_version").and_then(Value::as_u64) != Some(1)
        || value.get("run_id").and_then(Value::as_str) != Some(expected_run_id)
        || value.get("revision").and_then(Value::as_u64).is_none()
        || value
            .get("cursor")
            .and_then(Value::as_str)
            .is_none_or(str::is_empty)
        || !matches!(
            value.get("mode").and_then(Value::as_str),
            Some("full" | "delta")
        )
        || value.get("targets").and_then(Value::as_array).is_none()
        || value.get("removed").and_then(Value::as_array).is_none()
        || value.get("errors").and_then(Value::as_array).is_none()
        || value.get("changed").and_then(Value::as_bool).is_none()
        || value
            .get("resync_required")
            .and_then(Value::as_bool)
            .is_none()
    {
        return Err("Desktop runtime status response is stale or invalid".to_owned());
    }
    Ok(())
}

fn validate_operation_reply_binding(
    same_client: bool,
    phase: ConnectionPhase,
    expected_target_id: Option<&str>,
    expected_generation: Option<u64>,
    expected_run_id: Option<&str>,
    active_target_id: &str,
    active_generation: u64,
    active_run_id: Option<&str>,
) -> Result<(), String> {
    if !same_client || phase != ConnectionPhase::Connected {
        return Err("Desktop runtime operation session changed; refresh the view".to_owned());
    }
    validate_operator_binding(
        expected_target_id,
        expected_generation,
        expected_run_id,
        active_target_id,
        active_generation,
        active_run_id,
    )
}

fn require_restart_request_binding(
    operation: &str,
    confirmed: bool,
    target: Option<&str>,
    generation: Option<u64>,
    run: Option<&str>,
) -> Result<(), String> {
    if operation != "runtime.service.restart" {
        return Ok(());
    }
    if !confirmed {
        return Err("Service restart requires an explicit confirmation".to_owned());
    }
    if !matches!(target, Some(value) if !value.is_empty())
        || generation.is_none()
        || !matches!(run, Some(value) if !value.is_empty())
    {
        return Err("Service restart requires the current target, run and generation".to_owned());
    }
    Ok(())
}

fn validate_restart_ack(operation: &str, response: &Value, input: &Value) -> Result<(), String> {
    if operation != "runtime.service.restart" {
        return Ok(());
    }
    let requested_name = input
        .get("name")
        .or_else(|| input.get("Name"))
        .and_then(Value::as_str)
        .filter(|name| !name.trim().is_empty())
        .ok_or("Service restart requires a service name")?;
    if response.get("ok").and_then(Value::as_bool) != Some(true)
        || response.get("name").and_then(Value::as_str) != Some(requested_name)
        || !response
            .get("pid")
            .and_then(Value::as_i64)
            .is_some_and(|pid| pid > 0)
    {
        return Err("Service restart was not acknowledged by the current runtime".to_owned());
    }
    Ok(())
}

impl RuntimeTargetManager {
    pub async fn operation_catalog(
        &self,
        expected_target_id: &str,
        expected_generation: Option<u64>,
        expected_run_id: Option<&str>,
        offset: usize,
    ) -> Result<Value, String> {
        let _guard = self.switch_lock.lock().await;
        if offset > 1024 {
            return Err("Desktop operation catalog offset is invalid".to_owned());
        }
        let client = {
            let active = self.active.lock().await;
            let current = active
                .as_ref()
                .ok_or_else(|| "Desktop runtime is not connected".to_owned())?;
            validate_operator_binding(
                Some(expected_target_id),
                expected_generation,
                expected_run_id,
                &current.target.target_id,
                self.switch_generation.load(Ordering::SeqCst),
                current.observer.snapshot().run_id.as_deref(),
            )?;
            current.client.clone()
        };
        // The client is bound to the validated target/run. Keep neither the
        // active lock nor the switch lock across network I/O.
        drop(_guard);
        client
            .request(
                "desktop.operations",
                Some(json!({"offset": offset, "limit": 32})),
            )
            .await
            .map_err(|error| error.to_string())
            .map(|response| response.unwrap_or(Value::Null))
    }

    pub async fn invoke_operation(
        &self,
        operation: &str,
        input: Option<Value>,
        confirmed: bool,
        expected_target_id: Option<&str>,
        expected_generation: Option<u64>,
        expected_run_id: Option<&str>,
    ) -> Result<Value, String> {
        if operation != "desktop.llm.credential.set" {
            validate_operation_name(operation)?;
        }
        require_restart_request_binding(
            operation,
            confirmed,
            expected_target_id,
            expected_generation,
            expected_run_id,
        )?;
        let _guard = self.switch_lock.lock().await;
        let client = {
            let active = self.active.lock().await;
            let active = active
                .as_ref()
                .ok_or_else(|| "Desktop runtime is not connected".to_owned())?;
            if active.observer.snapshot().phase != ConnectionPhase::Connected {
                return Err("Desktop runtime is not connected".to_owned());
            }
            validate_operator_binding(
                expected_target_id,
                expected_generation,
                expected_run_id,
                &active.target.target_id,
                self.switch_generation.load(Ordering::SeqCst),
                active.observer.snapshot().run_id.as_deref(),
            )?;
            active.client.clone()
        };
        // A request on the old client cannot silently jump to a new
        // target. Do not block target recovery while waiting for runtime I/O.
        drop(_guard);

        // logs.query is a first-class read request, not an application
        // operation. Its protocol payload is the query itself, whereas
        // canonical application dispatch receives {input, confirmed}.
        let restart_input = if operation == "runtime.service.restart" {
            Some(
                input
                    .as_ref()
                    .ok_or("Service restart requires a service name")?
                    .clone(),
            )
        } else {
            None
        };
        let payload = if operation == "logs.query" {
            input.unwrap_or_else(|| json!({}))
        } else {
            let mut fields = Map::new();
            if let Some(input) = input {
                fields.insert("input".to_owned(), input);
            }
            if confirmed {
                fields.insert("confirmed".to_owned(), Value::Bool(true));
            }
            Value::Object(fields)
        };
        if operation == "runtime.status.sync" {
            if confirmed {
                return Err("runtime status sync cannot request confirmation".to_owned());
            }
            let value = client
                .request(operation, Some(payload))
                .await
                .map_err(|error| operation_error_message(operation, error))?
                .ok_or_else(|| "Desktop runtime status response is missing".to_owned())?;
            validate_status_sync_reply(
                &value,
                expected_run_id.ok_or("Desktop runtime session binding is required")?,
            )?;
            let _cutover = self.switch_lock.lock().await;
            let active = self.active.lock().await;
            let current = active.as_ref().ok_or("Desktop runtime session changed")?;
            let snapshot = current.observer.snapshot();
            if !Arc::ptr_eq(&current.client, &client)
                || snapshot.phase != ConnectionPhase::Connected
                || validate_operator_binding(
                    expected_target_id,
                    expected_generation,
                    expected_run_id,
                    &current.target.target_id,
                    self.switch_generation.load(Ordering::SeqCst),
                    snapshot.run_id.as_deref(),
                )
                .is_err()
            {
                return Err("Desktop runtime status session changed; resync required".to_owned());
            }
            return Ok(value);
        }
        // Login creates a primary native child WebView and waits for human
        // interaction. Release the target switch lock so the frontend can
        // read native surfaces and position/focus the login WebView.
        // Reviewer decisions may wait on the control plane. They already have
        // a validated target/run binding and a captured client; do not hold
        // the switch lock while awaiting the response, or request.list/status
        // cannot observe the resolution (or expiry) until IPC returns.
        let reply = if operation == "integration.chatgpt-web.login" {
            client
                .request_with_timeout(operation, Some(payload), Duration::from_secs(11 * 60))
                .await
                .map_err(|error| error.to_string())?
        } else if matches!(operation, "request.approve" | "request.deny") {
            client
                .request(operation, Some(payload))
                .await
                .map_err(|error| error.to_string())?
        } else {
            client
                .request(operation, Some(payload))
                .await
                .map_err(|error| operation_error_message(operation, error))?
        };
        let _cutover = self.switch_lock.lock().await;
        let active = self.active.lock().await;
        let current = active
            .as_ref()
            .ok_or("Desktop runtime operation session changed")?;
        let snapshot = current.observer.snapshot();
        validate_operation_reply_binding(
            Arc::ptr_eq(&current.client, &client),
            snapshot.phase,
            expected_target_id,
            expected_generation,
            expected_run_id,
            &current.target.target_id,
            self.switch_generation.load(Ordering::SeqCst),
            snapshot.run_id.as_deref(),
        )?;
        let reply = reply.unwrap_or(Value::Null);
        if let Some(input) = restart_input.as_ref() {
            validate_restart_ack(operation, &reply, input)?;
        }
        Ok(reply)
    }

    pub async fn active_runtime_id(&self) -> Result<String, String> {
        let _guard = self.switch_lock.lock().await;
        let active = self.active.lock().await;
        let active = active
            .as_ref()
            .ok_or_else(|| "Desktop runtime is not connected".to_owned())?;
        if active.observer.snapshot().phase != ConnectionPhase::Connected {
            return Err("Desktop runtime is not connected".to_owned());
        }
        Ok(active.target.runtime_id.clone())
    }
}

#[cfg(test)]
mod terminal_result_error_tests {
    use super::*;
    use crate::protocol::ProtocolError;

    #[test]
    fn restart_requires_explicit_confirmation_and_full_session_binding() {
        let check = |confirmed, target, generation, run| {
            require_restart_request_binding(
                "runtime.service.restart",
                confirmed,
                target,
                generation,
                run,
            )
        };
        assert!(check(true, Some("target"), Some(7), Some("run")).is_ok());
        assert!(check(false, Some("target"), Some(7), Some("run")).is_err());
        assert!(check(true, None, Some(7), Some("run")).is_err());
        assert!(check(true, Some("target"), None, Some("run")).is_err());
        assert!(check(true, Some("target"), Some(7), None).is_err());
        assert!(check(true, Some(""), Some(7), Some("run")).is_err());
        assert!(check(true, Some("target"), Some(7), Some("")).is_err());
        assert!(require_restart_request_binding("doctor.read", false, None, None, None).is_ok());
    }

    #[test]
    fn operation_ack_is_invalidated_on_generation_run_and_client_switch() {
        let target = "target_0123456789abcdef";
        let run = "run_0123456789abcdef";
        let check = |same_client, phase, generation, current_run| {
            validate_operation_reply_binding(
                same_client,
                phase,
                Some(target),
                Some(7),
                Some(run),
                target,
                generation,
                current_run,
            )
        };
        assert!(check(true, ConnectionPhase::Connected, 7, Some(run)).is_ok());
        assert!(check(false, ConnectionPhase::Connected, 7, Some(run)).is_err());
        assert!(check(true, ConnectionPhase::Reconnecting, 7, Some(run)).is_err());
        assert!(check(true, ConnectionPhase::Connected, 8, Some(run)).is_err());
        assert!(check(true, ConnectionPhase::Connected, 7, Some("run_replaced")).is_err());
        assert!(check(true, ConnectionPhase::Connected, 7, None).is_err());
    }

    #[test]
    fn operation_reply_rejects_cross_target_and_missing_session_fields() {
        let target = "target_0123456789abcdef";
        let run = "run_0123456789abcdef";
        let check = |expected_target, expected_generation, expected_run, active_target| {
            validate_operation_reply_binding(
                true,
                ConnectionPhase::Connected,
                expected_target,
                expected_generation,
                expected_run,
                active_target,
                9,
                Some(run),
            )
        };
        assert!(check(Some(target), Some(9), Some(run), target).is_ok());
        assert!(check(Some(target), Some(9), Some(run), "target_replaced").is_err());
        assert!(check(Some("target_replaced"), Some(9), Some(run), target).is_err());
        assert!(check(None, Some(9), Some(run), target).is_err());
        assert!(check(Some(target), None, Some(run), target).is_err());
        assert!(check(Some(target), Some(9), None, target).is_err());
        assert!(check(Some(""), Some(9), Some(run), target).is_err());
        assert!(check(Some(target), Some(9), Some(""), target).is_err());
    }

    #[test]
    fn restart_ack_validates_identity_but_never_claims_terminal_readiness() {
        let input = serde_json::json!({"name": "tunnel"});
        let ack = serde_json::json!({"ok": true, "name": "tunnel", "pid": 42});
        assert!(validate_restart_ack("runtime.service.restart", &ack, &input).is_ok());
        assert!(validate_restart_ack(
            "runtime.service.restart",
            &ack,
            &serde_json::json!({"Name": "tunnel"})
        )
        .is_ok());
        for response in [
            serde_json::json!({"ok": false, "name": "tunnel", "pid": 42}),
            serde_json::json!({"ok": true, "name": "telegram", "pid": 42}),
            serde_json::json!({"ok": true, "name": "tunnel", "pid": 0}),
            serde_json::json!({"ok": true, "name": "tunnel"}),
            Value::Null,
        ] {
            assert!(validate_restart_ack("runtime.service.restart", &response, &input).is_err());
        }
        assert!(
            validate_restart_ack("runtime.service.restart", &ack, &serde_json::json!({})).is_err()
        );
        assert!(validate_restart_ack("doctor.read", &Value::Null, &Value::Null).is_ok());
        assert!(ack.get("ready").is_none());
    }

    #[test]
    fn restart_ack_rejects_ambiguous_identity_and_unproven_terminal_fields() {
        let input = serde_json::json!({"Name": "tunnel"});
        for response in [
            serde_json::json!({"ok": true, "name": "tunnel", "pid": -1}),
            serde_json::json!({"ok": true, "name": "tunnel", "pid": "42"}),
            serde_json::json!({"ok": 1, "name": "tunnel", "pid": 42}),
            serde_json::json!({"ok": true, "name": "tunnel ", "pid": 42}),
            serde_json::json!({"ok": true, "name": "tunnel", "pid": 42.5}),
        ] {
            assert!(validate_restart_ack("runtime.service.restart", &response, &input).is_err());
        }
        assert!(validate_restart_ack(
            "runtime.service.restart",
            &serde_json::json!({"ok":true,"name":"tunnel","pid":42,"ready":false,"terminal":false}),
            &input,
        )
        .is_ok());
    }

    #[test]
    fn expired_agent_result_has_actionable_message() {
        let missing = ClientError::Remote(ProtocolError {
            code: ErrorCode::NotFound,
            message: "requested resource was not found".to_owned(),
            retryable: false,
            stale: false,
        });
        assert_eq!(
            operation_error_message("managed-agent.get", missing),
            "Agent result is no longer available in this runtime. Close this tab."
        );
        let other = ClientError::Remote(ProtocolError {
            code: ErrorCode::NotFound,
            message: "requested resource was not found".to_owned(),
            retryable: false,
            stale: false,
        });
        assert!(operation_error_message("workspace.show", other).contains("NotFound"));
    }

    #[test]
    fn status_sync_reply_requires_versioned_matching_run_and_safe_shape() {
        let valid = serde_json::json!({
            "schema_version": 1,
            "run_id": "run_status",
            "revision": 3,
            "cursor": "signed_cursor",
            "mode": "delta",
            "changed": false,
            "resync_required": false,
            "targets": [],
            "removed": [],
            "errors": []
        });
        assert!(validate_status_sync_reply(&valid, "run_status").is_ok());
        assert!(validate_status_sync_reply(&valid, "run_replaced").is_err());
        for (key, bad) in [
            ("schema_version", serde_json::json!(2)),
            ("run_id", serde_json::json!("")),
            ("cursor", serde_json::json!("")),
            ("targets", serde_json::json!(null)),
            ("mode", serde_json::json!("untrusted")),
        ] {
            let mut response = valid.clone();
            response[key] = bad;
            assert!(validate_status_sync_reply(&response, "run_status").is_err());
        }
    }
}
