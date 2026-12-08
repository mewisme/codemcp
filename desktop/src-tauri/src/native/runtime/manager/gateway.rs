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
    match error {
        ClientError::Remote(remote) => {
            // Stable machine-readable tail parsed by the Desktop toast
            // (desktop/src/lib/runtime-error.ts); keep both in sync.
            let code = serde_json::to_value(&remote.code)
                .ok()
                .and_then(|value| value.as_str().map(str::to_owned))
                .unwrap_or_else(|| "internal".to_owned());
            format!(
                "Operation {operation}: {} [code={code}, retryable={}]",
                remote.message, remote.retryable
            )
        }
        other => other.to_string(),
    }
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

#[allow(clippy::too_many_arguments)]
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

const RESTART_ACTIONS: [&str; 3] = ["restart", "reconnect", "refresh"];
const RECEIPT_STEPS: [&str; 9] = [
    "accepted",
    "preflight",
    "draining",
    "replacing",
    "verifying",
    "ready",
    "degraded",
    "failed",
    "cancelled",
];

fn valid_operation_id(value: &str) -> bool {
    value.len() == 27
        && value.starts_with("op_")
        && value[3..]
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

/// The Go component action contract: canonical target, action, both
/// generation fences and a stable idempotency key. The legacy `{Name}` input
/// has no operation receipt and is never forwarded.
fn validate_restart_request_input(input: &Value) -> Result<(), String> {
    let fields = input
        .as_object()
        .ok_or("Service restart requires the full component action request")?;
    let target = fields.get("target").and_then(Value::as_str).unwrap_or("");
    let action = fields.get("action").and_then(Value::as_str).unwrap_or("");
    let key = fields
        .get("idempotency_key")
        .and_then(Value::as_str)
        .unwrap_or("");
    const KEYS: [&str; 6] = [
        "target",
        "action",
        "expected_run_generation",
        "expected_target_generation",
        "idempotency_key",
        "confirm_disruption",
    ];
    if fields.len() != KEYS.len()
        || KEYS.iter().any(|name| !fields.contains_key(*name))
        || target.is_empty()
        || !RESTART_ACTIONS.contains(&action)
        || fields
            .get("expected_run_generation")
            .and_then(Value::as_u64)
            .is_none_or(|generation| generation == 0)
        || fields
            .get("expected_target_generation")
            .and_then(Value::as_u64)
            .is_none()
        || key.is_empty()
        || key.len() > 128
        || key.contains(|c: char| c.is_whitespace() || c == '/' || c == '\\')
        || key.contains("..")
        || fields.get("confirm_disruption").and_then(Value::as_bool) != Some(true)
    {
        return Err("Service restart requires a complete confirmed component action".to_owned());
    }
    Ok(())
}

/// A PID-only `{ok,name,pid}` acknowledgement proves nothing about the
/// operation. Only the exact Go ledger receipt for the requested action is
/// accepted.
fn validate_restart_receipt(
    operation: &str,
    response: &Value,
    input: &Value,
    expected_run_id: &str,
) -> Result<(), String> {
    if operation != "runtime.service.restart" {
        return Ok(());
    }
    let matches_input = |name: &str, expected: &str| {
        response.get(name).and_then(Value::as_str) == Some(expected)
            && input.get(name).and_then(Value::as_str) == Some(expected)
    };
    let id_valid = response
        .get("id")
        .and_then(Value::as_str)
        .is_some_and(valid_operation_id);
    let step_valid = response
        .get("step")
        .and_then(Value::as_str)
        .is_some_and(|step| RECEIPT_STEPS.contains(&step));
    let target = input.get("target").and_then(Value::as_str).unwrap_or("");
    let action = input.get("action").and_then(Value::as_str).unwrap_or("");
    if !id_valid
        || !step_valid
        || response.get("run_id").and_then(Value::as_str) != Some(expected_run_id)
        || response.get("target").and_then(Value::as_str) != Some(target)
        || !matches_input("action", action)
        || response.get("run_generation").and_then(Value::as_u64)
            != input.get("expected_run_generation").and_then(Value::as_u64)
        || response.get("target_generation").and_then(Value::as_u64)
            != input
                .get("expected_target_generation")
                .and_then(Value::as_u64)
    {
        return Err(
            "Service restart did not return a matching operation receipt from the current runtime"
                .to_owned(),
        );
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
        if operation != "desktop.llm.credential.set"
            && operation != "desktop.tunnel.credential.set"
            && operation != "desktop.telegram.setup"
        {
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
            let input = input
                .as_ref()
                .ok_or("Service restart requires the full component action request")?;
            validate_restart_request_input(input)?;
            Some(input.clone())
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
            self.invoke_login(&client, operation, payload).await?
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
            validate_restart_receipt(
                operation,
                &reply,
                input,
                expected_run_id.ok_or("Desktop runtime session binding is required")?,
            )?;
        }
        Ok(reply)
    }

    async fn invoke_login(
        &self,
        client: &Arc<DesktopProtocolClient>,
        operation: &str,
        payload: Value,
    ) -> Result<Option<Value>, String> {
        let request_id = crate::protocol::new_request_id();
        let cancelled = Arc::new(AtomicBool::new(false));
        {
            let mut pending = self
                .login_request
                .lock()
                .map_err(|_| "login state unavailable".to_owned())?;
            if pending.is_some() {
                return Err("ChatGPT sign-in is already in progress".to_owned());
            }
            *pending = Some(PendingLogin {
                request_id: request_id.clone(),
                client: client.clone(),
                cancelled: cancelled.clone(),
            });
        }
        let result = client
            .request_with_id_and_timeout(
                &request_id,
                operation,
                Some(payload),
                Duration::from_secs(11 * 60),
            )
            .await;
        if let Ok(mut pending) = self.login_request.lock() {
            pending.take();
        }
        result.map_err(|error| {
            if cancelled.load(Ordering::SeqCst) {
                "ChatGPT sign-in was cancelled".to_owned()
            } else {
                error.to_string()
            }
        })
    }

    /// Cancels the pending interactive sign-in; false when none is running.
    pub async fn cancel_login(&self) -> Result<bool, String> {
        let pending = self
            .login_request
            .lock()
            .map_err(|_| "login state unavailable".to_owned())?
            .take();
        let Some(pending) = pending else {
            return Ok(false);
        };
        pending.cancelled.store(true, Ordering::SeqCst);
        pending
            .client
            .cancel(&pending.request_id)
            .await
            .map_err(|error| error.to_string())?;
        Ok(true)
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

    fn restart_input() -> Value {
        serde_json::json!({
            "target": "service:tunnel",
            "action": "restart",
            "expected_run_generation": 3,
            "expected_target_generation": 7,
            "idempotency_key": "restart_tunnel_1",
            "confirm_disruption": true,
        })
    }

    fn restart_receipt() -> Value {
        serde_json::json!({
            "id": "op_0123456789abcdef01234567",
            "run_id": "run_0123456789abcdef",
            "target": "service:tunnel",
            "action": "restart",
            "run_generation": 3,
            "target_generation": 7,
            "step": "ready",
        })
    }

    #[test]
    fn restart_receipt_requires_exact_operation_identity_run_and_both_generations() {
        let run = "run_0123456789abcdef";
        let input = restart_input();
        assert!(validate_restart_request_input(&input).is_ok());
        assert!(validate_restart_receipt(
            "runtime.service.restart",
            &restart_receipt(),
            &input,
            run
        )
        .is_ok());
        assert!(validate_restart_receipt("doctor.read", &Value::Null, &Value::Null, run).is_ok());
        let mutations: [(&str, Value); 9] = [
            ("id", serde_json::json!("op_short")),
            ("id", serde_json::json!("op_0123456789ABCDEF01234567")),
            ("run_id", serde_json::json!("run_replaced")),
            ("target", serde_json::json!("service:telegram")),
            ("action", serde_json::json!("reconnect")),
            ("run_generation", serde_json::json!(4)),
            ("target_generation", serde_json::json!(8)),
            ("step", serde_json::json!("finished")),
            ("id", Value::Null),
        ];
        for (field, value) in mutations {
            let mut receipt = restart_receipt();
            receipt[field] = value;
            assert!(
                validate_restart_receipt("runtime.service.restart", &receipt, &input, run).is_err(),
                "accepted a receipt with a changed {field}"
            );
        }
        assert!(validate_restart_receipt(
            "runtime.service.restart",
            &restart_receipt(),
            &input,
            "run_replaced"
        )
        .is_err());
    }

    #[test]
    fn restart_rejects_pid_only_acknowledgement_and_legacy_name_input() {
        let run = "run_0123456789abcdef";
        let input = restart_input();
        for response in [
            serde_json::json!({"ok": true, "name": "tunnel", "pid": 42}),
            serde_json::json!({"ok": true, "name": "tunnel", "pid": 42, "ready": false}),
            serde_json::json!({}),
            Value::Null,
        ] {
            assert!(
                validate_restart_receipt("runtime.service.restart", &response, &input, run)
                    .is_err()
            );
        }
        for legacy in [
            serde_json::json!({"name": "tunnel"}),
            serde_json::json!({"Name": "tunnel"}),
            serde_json::json!({}),
            Value::Null,
        ] {
            assert!(validate_restart_request_input(&legacy).is_err());
        }
    }

    #[test]
    fn restart_request_input_requires_complete_confirmed_fenced_action() {
        for (field, value) in [
            ("target", serde_json::json!("")),
            ("action", serde_json::json!("reset")),
            ("expected_run_generation", serde_json::json!(0)),
            ("expected_target_generation", serde_json::json!("7")),
            ("idempotency_key", serde_json::json!("")),
            ("idempotency_key", serde_json::json!("a b")),
            ("idempotency_key", serde_json::json!("a/../b")),
            ("confirm_disruption", serde_json::json!(false)),
        ] {
            let mut input = restart_input();
            input[field] = value;
            assert!(
                validate_restart_request_input(&input).is_err(),
                "accepted an invalid {field}"
            );
        }
        let mut extra = restart_input();
        extra["run_id"] = serde_json::json!("run_0123456789abcdef");
        assert!(validate_restart_request_input(&extra).is_err());
        let mut missing = restart_input();
        missing.as_object_mut().unwrap().remove("idempotency_key");
        assert!(validate_restart_request_input(&missing).is_err());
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
        assert_eq!(
            operation_error_message("workspace.show", other),
            "Operation workspace.show: requested resource was not found [code=not_found, retryable=false]"
        );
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
