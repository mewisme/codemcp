//! Shell-only native commands for secrets and one-time credentials.
//!
//! Raw credentials never reach the WebView: generated values are written to the
//! system clipboard by the native process (no JS clipboard permission exists),
//! and every reply is rebuilt from an allowlist here.
use serde_json::{json, Map, Value};
use tauri::{AppHandle, State};
use tauri_plugin_clipboard_manager::ClipboardExt;

use super::{
    runtime::{RuntimeTargetState, SecretDelivery, SecretOperationOutcome},
    state::NativeState,
    SHELL_WEBVIEW_LABEL,
};

fn require_shell(label: &str, what: &str) -> Result<(), String> {
    if label != SHELL_WEBVIEW_LABEL {
        return Err(format!("{what} requires the trusted Desktop shell"));
    }
    Ok(())
}

fn write_clipboard_secret(app: &AppHandle, secret: &str) -> Result<(), ()> {
    // `write_secret` asks the platform clipboard to exclude the value from
    // history/cloud sync where the OS supports it. It is system-wide either way.
    app.clipboard().write_secret(secret).map_err(|_| ())
}

/// Reply for `desktop_auth_mcp_rotate`. A rotation that returned no credential
/// is a contract violation, never a success.
pub(crate) fn rotation_response(outcome: SecretOperationOutcome) -> Result<Value, String> {
    if outcome.delivery == SecretDelivery::NotApplicable {
        return Err("MCP token rotation did not return a credential".to_owned());
    }
    let status = match outcome.reply.get("status") {
        Some(status @ Value::Object(_)) => status.clone(),
        _ => Value::Null,
    };
    let mut reply = Map::new();
    reply.insert("rotated".to_owned(), Value::Bool(true));
    reply.insert(
        "token_delivered".to_owned(),
        Value::Bool(outcome.delivery.delivered()),
    );
    reply.insert("status".to_owned(), status);
    if let Some(code) = outcome.delivery.error_code() {
        reply.insert("delivery_error".to_owned(), Value::String(code.to_owned()));
    }
    Ok(Value::Object(reply))
}

/// Reply for `desktop_config_mutate`: the Go result minus any generated secret.
pub(crate) fn config_mutation_response(outcome: SecretOperationOutcome) -> Value {
    let mut reply = match outcome.reply {
        Value::Object(map) => map,
        _ => Map::new(),
    };
    reply.remove("generated_secret");
    reply.insert(
        "secret_delivered".to_owned(),
        Value::Bool(outcome.delivery.delivered()),
    );
    if let Some(code) = outcome.delivery.error_code() {
        reply.insert("delivery_error".to_owned(), Value::String(code.to_owned()));
    }
    Value::Object(reply)
}

#[tauri::command(rename_all = "snake_case")]
pub async fn desktop_auth_mcp_rotate(
    app: AppHandle,
    state: State<'_, NativeState>,
    webview: tauri::Webview,
    confirmed: bool,
    expected_target_id: String,
    expected_generation: u64,
    expected_run_id: String,
) -> Result<Value, String> {
    require_shell(webview.label(), "MCP token rotation")?;
    if !confirmed {
        return Err("MCP token rotation requires an explicit confirmation".into());
    }
    let outcome = state
        .runtime_targets()
        .invoke_secret_operation(
            "desktop.auth.mcp.rotate",
            Some(json!({})),
            &expected_target_id,
            expected_generation,
            &expected_run_id,
            |secret| write_clipboard_secret(&app, secret),
        )
        .await?;
    rotation_response(outcome)
}

#[allow(clippy::too_many_arguments)]
#[tauri::command(rename_all = "snake_case")]
pub async fn desktop_config_mutate(
    app: AppHandle,
    state: State<'_, NativeState>,
    webview: tauri::Webview,
    input: Value,
    confirmed: bool,
    expected_target_id: String,
    expected_generation: u64,
    expected_run_id: String,
) -> Result<Value, String> {
    require_shell(webview.label(), "configuration changes")?;
    if !confirmed {
        return Err("Configuration changes require an explicit confirmation".into());
    }
    if !input.is_object() {
        return Err("Configuration change input must be an object".into());
    }
    let outcome = state
        .runtime_targets()
        .invoke_secret_operation(
            "desktop.config.mutate",
            Some(input),
            &expected_target_id,
            expected_generation,
            &expected_run_id,
            |secret| write_clipboard_secret(&app, secret),
        )
        .await?;
    Ok(config_mutation_response(outcome))
}

#[allow(clippy::too_many_arguments)]
#[tauri::command(rename_all = "snake_case")]
pub async fn desktop_runtime_config_initialize(
    app: AppHandle,
    state: State<'_, NativeState>,
    webview: tauri::Webview,
    target_id: String,
    expected_generation: u64,
    expected_state: RuntimeTargetState,
    expected_run_id: Option<String>,
    force: bool,
    confirmed: bool,
    confirmation: Option<String>,
) -> Result<Value, String> {
    require_shell(webview.label(), "configuration initialization")?;
    state
        .runtime_targets()
        .config_initialize(
            &target_id,
            expected_generation,
            expected_state,
            expected_run_id.as_deref(),
            force,
            confirmed,
            confirmation.as_deref().unwrap_or(""),
            |secret| write_clipboard_secret(&app, secret),
        )
        .await
}

#[tauri::command(rename_all = "snake_case")]
pub async fn desktop_runtime_config_reset(
    state: State<'_, NativeState>,
    webview: tauri::Webview,
    target_id: String,
    expected_generation: u64,
    expected_state: RuntimeTargetState,
    expected_run_id: Option<String>,
    confirmation: String,
) -> Result<Value, String> {
    require_shell(webview.label(), "configuration reset")?;
    state
        .runtime_targets()
        .config_reset(
            &target_id,
            expected_generation,
            expected_state,
            expected_run_id.as_deref(),
            &confirmation,
        )
        .await
}

#[cfg(test)]
mod tests {
    use super::*;

    fn outcome(reply: Value, delivery: SecretDelivery) -> SecretOperationOutcome {
        SecretOperationOutcome { reply, delivery }
    }

    #[test]
    fn rotation_reply_never_contains_the_token_and_reports_failed_delivery_once() {
        let delivered = rotation_response(outcome(
            json!({"status": {"mcp_enabled": true}}),
            SecretDelivery::Delivered,
        ))
        .unwrap();
        assert_eq!(
            delivered,
            json!({"rotated": true, "token_delivered": true, "status": {"mcp_enabled": true}})
        );
        let failed = rotation_response(outcome(
            json!({"status": {"mcp_enabled": true}, "token": "leak"}),
            SecretDelivery::ClipboardUnavailable,
        ))
        .unwrap();
        assert_eq!(failed["rotated"], true);
        assert_eq!(failed["token_delivered"], false);
        assert_eq!(failed["delivery_error"], "clipboard_unavailable");
        assert!(failed.get("token").is_none(), "allowlisted reply only");
        let stale = rotation_response(outcome(json!({}), SecretDelivery::StaleSession)).unwrap();
        assert_eq!(stale["delivery_error"], "stale_session");
        assert_eq!(stale["status"], Value::Null);
        assert!(rotation_response(outcome(json!({}), SecretDelivery::NotApplicable)).is_err());
    }

    #[test]
    fn config_mutation_reply_strips_generated_secrets_before_reaching_react() {
        let reply = config_mutation_response(outcome(
            json!({"operation": "config.set", "revision": 3, "generated_secret": "leak"}),
            SecretDelivery::Delivered,
        ));
        assert!(!reply.to_string().contains("leak"));
        assert_eq!(reply["secret_delivered"], true);
        assert_eq!(reply["revision"], 3);
        let none = config_mutation_response(outcome(
            json!({"settings": []}),
            SecretDelivery::NotApplicable,
        ));
        assert_eq!(none["secret_delivered"], false);
        assert!(none.get("delivery_error").is_none());
    }

    #[test]
    fn protected_secret_commands_are_shell_only() {
        assert!(require_shell("shell", "x").is_ok());
        for label in ["main", "agent-surface", "chatgpt", ""] {
            assert!(require_shell(label, "x").is_err(), "{label}");
        }
    }
}
