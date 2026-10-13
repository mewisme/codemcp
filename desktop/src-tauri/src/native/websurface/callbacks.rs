//! Allowlisted runtime callback dispatcher. Never expose a generic
//! method name to Tauri or untrusted WebView content.
use super::*;

pub(super) struct RuntimeSurfaceCallbacks {
    pub(super) host: Arc<DesktopSurfaceHost>,
    pub(super) runtime_id: String,
}

#[async_trait]
impl CallbackHandler for RuntimeSurfaceCallbacks {
    async fn handle(
        &self,
        name: &str,
        payload: Option<Value>,
    ) -> Result<Option<Value>, ProtocolError> {
        let payload = payload.unwrap_or(Value::Null);
        let response = match name {
            SURFACE_CREATE_CALLBACK => {
                let request = decode_callback_payload(payload)?;
                let host = self.host.clone();
                let runtime_id = self.runtime_id.clone();
                let response =
                    run_native_callback(move || host.create_surface(&runtime_id, request)).await?;
                serde_json::to_value(response)
            }
            SURFACE_NAVIGATE_CALLBACK => {
                let request = decode_callback_payload(payload)?;
                let host = self.host.clone();
                let runtime_id = self.runtime_id.clone();
                run_native_callback(move || host.navigate_surface(&runtime_id, request)).await?;
                Ok(json!({}))
            }
            SURFACE_EVALUATE_CALLBACK => {
                let request = decode_callback_payload(payload)?;
                let host = self.host.clone();
                let runtime_id = self.runtime_id.clone();
                let response =
                    run_native_callback(move || host.evaluate_surface(&runtime_id, request))
                        .await?;
                serde_json::to_value(response)
            }
            SURFACE_KEY_CALLBACK => {
                let request = decode_callback_payload(payload)?;
                let host = self.host.clone();
                let runtime_id = self.runtime_id.clone();
                run_native_callback(move || host.press_key_surface(&runtime_id, request)).await?;
                Ok(json!({}))
            }
            SURFACE_INSERT_TEXT_CALLBACK => {
                let request = decode_callback_payload(payload)?;
                let host = self.host.clone();
                let runtime_id = self.runtime_id.clone();
                run_native_callback(move || host.insert_text_surface(&runtime_id, request)).await?;
                Ok(json!({}))
            }
            SCREENSHOT_OPEN => {
                let request = decode_callback_payload(payload)?;
                let host = self.host.clone();
                let runtime_id = self.runtime_id.clone();
                let response =
                    run_native_callback(move || host.open_screenshot(&runtime_id, request)).await?;
                Ok(response)
            }
            SCREENSHOT_CHUNK => {
                let request = decode_callback_payload(payload)?;
                let host = self.host.clone();
                let runtime_id = self.runtime_id.clone();
                let response =
                    run_native_callback(move || host.screenshot_chunk(&runtime_id, request))
                        .await?;
                Ok(response)
            }
            SCREENSHOT_CLOSE => {
                let request = decode_callback_payload(payload)?;
                let host = self.host.clone();
                let runtime_id = self.runtime_id.clone();
                run_native_callback(move || host.screenshot_close(&runtime_id, request)).await?;
                Ok(json!({}))
            }
            SURFACE_CLOSE_CALLBACK => {
                let request = decode_callback_payload(payload)?;
                let host = self.host.clone();
                let runtime_id = self.runtime_id.clone();
                run_native_callback(move || host.close_surface(&runtime_id, request)).await?;
                Ok(json!({}))
            }
            SURFACE_FOCUS_CALLBACK => {
                let request = decode_callback_payload(payload)?;
                let host = self.host.clone();
                let runtime_id = self.runtime_id.clone();
                run_native_callback(move || host.focus_surface(&runtime_id, request)).await?;
                Ok(json!({}))
            }
            SURFACE_VISIBILITY_CALLBACK => {
                let request = decode_callback_payload(payload)?;
                let host = self.host.clone();
                let runtime_id = self.runtime_id.clone();
                run_native_callback(move || host.set_surface_visibility(&runtime_id, request))
                    .await?;
                Ok(json!({}))
            }
            PROFILE_LOGIN_PREPARE_CALLBACK => {
                let request = decode_callback_payload(payload)?;
                let host = self.host.clone();
                let runtime_id = self.runtime_id.clone();
                let response =
                    run_native_callback(move || host.prepare_login(&runtime_id, request)).await?;
                serde_json::to_value(response)
            }
            PROFILE_LOGIN_VERIFY_CALLBACK => {
                let request = decode_callback_payload(payload)?;
                let host = self.host.clone();
                let runtime_id = self.runtime_id.clone();
                let response =
                    run_native_callback(move || host.verify_login(&runtime_id, request)).await?;
                serde_json::to_value(response)
            }
            PROFILE_LOGOUT_CALLBACK => {
                let request = decode_callback_payload(payload)?;
                let host = self.host.clone();
                let response = run_native_callback(move || host.logout_profile(request)).await?;
                serde_json::to_value(response)
            }
            _ => {
                return Err(callback_error(
                    ErrorCode::Unsupported,
                    "desktop native callback is unsupported",
                    false,
                ))
            }
        }
        .map_err(|_| {
            callback_error(
                ErrorCode::Internal,
                "Desktop callback response could not be encoded",
                false,
            )
        })?;
        Ok(Some(response))
    }
}

async fn run_native_callback<T, F>(operation: F) -> Result<T, ProtocolError>
where
    T: Send + 'static,
    F: FnOnce() -> Result<T, ProtocolError> + Send + 'static,
{
    tokio::task::spawn_blocking(operation).await.map_err(|_| {
        callback_error(
            ErrorCode::Internal,
            "Desktop native callback worker failed",
            false,
        )
    })?
}

fn decode_callback_payload<T: DeserializeOwned>(payload: Value) -> Result<T, ProtocolError> {
    serde_json::from_value(payload).map_err(|_| {
        callback_error(
            ErrorCode::InvalidArgument,
            "Desktop callback payload is invalid",
            false,
        )
    })
}
