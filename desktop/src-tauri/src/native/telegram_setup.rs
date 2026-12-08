//! Protected Telegram bot-token entry. The token is accepted only from the
//! trusted Desktop shell, bounded, and forwarded to the authenticated Go owner
//! through the exact protected request name; the reply carries only masked
//! configuration metadata, never the token.
use serde_json::Value;
use tauri::State;

use super::{NativeState, SHELL_WEBVIEW_LABEL};

const MAX_TELEGRAM_TOKEN_BYTES: usize = 8192;
const TELEGRAM_SETUP_OPERATION: &str = "desktop.telegram.setup";

/// Builds the strict `{token,user_id}` body Go decodes. The token is trimmed
/// of surrounding whitespace by Go; emptiness and size are rejected here first.
pub(crate) fn telegram_setup_input(token: &str, user_id: i64) -> Result<Value, String> {
    if token.trim().is_empty() || token.len() > MAX_TELEGRAM_TOKEN_BYTES {
        return Err("Telegram bot token is empty or exceeds the supported limit".into());
    }
    if user_id <= 0 {
        return Err("Telegram authorized user ID must be positive".into());
    }
    Ok(serde_json::json!({"token": token, "user_id": user_id}))
}

#[tauri::command(rename_all = "snake_case")]
pub async fn desktop_telegram_setup(
    state: State<'_, NativeState>,
    webview: tauri::Webview,
    token: String,
    user_id: i64,
    expected_target_id: String,
    expected_generation: u64,
    expected_run_id: String,
) -> Result<Value, String> {
    if webview.label() != SHELL_WEBVIEW_LABEL {
        return Err("Telegram setup requires the trusted Desktop shell".into());
    }
    let input = telegram_setup_input(&token, user_id)?;
    state
        .runtime_targets()
        .invoke_operation(
            TELEGRAM_SETUP_OPERATION,
            Some(input),
            true,
            Some(&expected_target_id),
            Some(expected_generation),
            Some(&expected_run_id),
        )
        .await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn telegram_setup_body_is_strict_bounded_and_positive() {
        let body = telegram_setup_input("123:abc", 42).unwrap();
        assert_eq!(body["token"], "123:abc");
        assert_eq!(body["user_id"], 42);
        assert_eq!(body.as_object().unwrap().len(), 2);
        assert!(telegram_setup_input("   ", 42).is_err());
        assert!(telegram_setup_input("", 42).is_err());
        assert!(telegram_setup_input(&"x".repeat(MAX_TELEGRAM_TOKEN_BYTES), 1).is_ok());
        assert!(telegram_setup_input(&"x".repeat(MAX_TELEGRAM_TOKEN_BYTES + 1), 1).is_err());
        assert!(telegram_setup_input("123:abc", 0).is_err());
        assert!(telegram_setup_input("123:abc", -9).is_err());
    }

    #[test]
    fn telegram_setup_uses_the_exact_protected_request_name() {
        assert_eq!(TELEGRAM_SETUP_OPERATION, "desktop.telegram.setup");
    }
}
