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
        if operation == "integration.chatgpt-web.login" {
            return client
                .request_with_timeout(operation, Some(payload), Duration::from_secs(11 * 60))
                .await
                .map_err(|error| error.to_string())
                .map(|value| value.unwrap_or(Value::Null));
        }
        // Reviewer decisions may wait on the control plane. They already have
        // a validated target/run binding and a captured client; do not hold
        // the switch lock while awaiting the response, or request.list/status
        // cannot observe the resolution (or expiry) until IPC returns.
        if matches!(operation, "request.approve" | "request.deny") {
            return client
                .request(operation, Some(payload))
                .await
                .map_err(|error| error.to_string())
                .map(|value| value.unwrap_or(Value::Null));
        }
        client
            .request(operation, Some(payload))
            .await
            .map_err(|error| operation_error_message(operation, error))
            .map(|value| value.unwrap_or(Value::Null))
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
