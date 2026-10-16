//! Primary-only slash Prompt bridge. Browser script remains origin-gated.
use super::*;

pub(in super::super) const SLASH_PROMPT_BOOTSTRAP: &str =
    include_str!("../../slash_prompt_bridge.js");

impl DesktopSurfaceHost {
    /// Insert an already rendered Prompt into the primary composer draft.
    /// Existing draft text is preserved, and no message is submitted.
    pub fn insert_local_prompt_text(
        &self,
        runtime_id: &str,
        surface_id: &str,
        text: &str,
    ) -> Result<bool, ProtocolError> {
        if !self.is_primary_surface(runtime_id, surface_id)
            || text.trim().is_empty()
            || text.len() > 65536
        {
            return Err(callback_error(
                ErrorCode::InvalidArgument,
                "invalid primary Prompt insertion",
                false,
            ));
        }
        let encoded = serde_json::to_string(text).map_err(|_| {
            callback_error(ErrorCode::InvalidArgument, "invalid Prompt content", false)
        })?;
        let script = format!(
            "(() => {{ if (location.origin !== 'https://chatgpt.com') return false; if (!window.__codemcpSlashPromptBridge) {{ {} }} return window.__codemcpSlashPromptBridge?.inject({}) === true; }})()",
            SLASH_PROMPT_BOOTSTRAP, encoded
        );
        let result = self.with_ready_surface(runtime_id, surface_id, |record| {
            self.adapter
                .evaluate(&record.label, &script)
                .map_err(|error| native_callback_error("insert primary Prompt text", error, true))
        })?;
        Ok(result == "true")
    }

    /// Configure exact Prompt names on the primary ChatGPT WebView only.
    /// Third-party page JS never receives access to Go operations or Tauri IPC.
    pub fn set_local_slash_prompt_names(
        &self,
        runtime_id: &str,
        surface_id: &str,
        names: Vec<String>,
    ) -> Result<(), ProtocolError> {
        if !self.is_primary_surface(runtime_id, surface_id)
            || names.len() > 128
            || names.iter().any(|name| {
                name.is_empty()
                    || name.len() > 72
                    || !name.bytes().enumerate().all(|(index, value)| {
                        value.is_ascii_alphanumeric()
                            || (index > 0 && matches!(value, b'.' | b'_' | b'-'))
                    })
            })
        {
            return Err(callback_error(
                ErrorCode::InvalidArgument,
                "invalid primary slash Prompt names",
                false,
            ));
        }
        let encoded = serde_json::to_string(&names).map_err(|_| {
            callback_error(ErrorCode::InvalidArgument, "invalid Prompt names", false)
        })?;
        let script = format!(
            "(() => {{ if (location.origin !== 'https://chatgpt.com') return false; if (!window.__codemcpSlashPromptBridge) {{ {} }} return window.__codemcpSlashPromptBridge?.configure({}) === true; }})()",
            SLASH_PROMPT_BOOTSTRAP, encoded
        );
        let result = self.with_ready_surface(runtime_id, surface_id, |record| {
            self.adapter
                .evaluate(&record.label, &script)
                .map_err(|error| {
                    native_callback_error("configure primary slash Prompts", error, true)
                })
        })?;
        if result != "true" {
            return Err(callback_error(
                ErrorCode::Unavailable,
                "primary Prompt composer is not ready",
                true,
            ));
        }
        Ok(())
    }

    /// Drain a single submitted Prompt name without reading or sending any
    /// non-Prompt ChatGPT text, conversation content, or browser credentials.
    pub fn take_local_slash_prompt(
        &self,
        runtime_id: &str,
        surface_id: &str,
    ) -> Result<Option<String>, ProtocolError> {
        if !self.is_primary_surface(runtime_id, surface_id) {
            return Err(callback_error(
                ErrorCode::InvalidArgument,
                "not a primary ChatGPT surface",
                false,
            ));
        }
        let result = self.with_ready_surface(runtime_id, surface_id, |record| {
            self.adapter.evaluate(&record.label,
                "(() => location.origin === 'https://chatgpt.com' ? window.__codemcpSlashPromptBridge?.take() ?? null : null)()"
            ).map_err(|error| native_callback_error("receive primary slash Prompt", error, true))
        })?;
        let value: Option<String> = serde_json::from_str(&result).map_err(|_| {
            callback_error(
                ErrorCode::Internal,
                "invalid primary slash Prompt response",
                false,
            )
        })?;
        Ok(value.filter(|name| !name.is_empty() && name.len() <= 72))
    }

    /// Replace an exact typed slash token inside the primary composer.
    /// Only trusted Desktop runtime code may supply already-rendered text.
    /// Neither this method nor the page sends a ChatGPT message.
    pub fn apply_local_slash_prompt(
        &self,
        runtime_id: &str,
        surface_id: &str,
        name: &str,
        text: &str,
    ) -> Result<bool, ProtocolError> {
        if !self.is_primary_surface(runtime_id, surface_id)
            || name.is_empty()
            || name.len() > 72
            || !name.bytes().enumerate().all(|(i, byte)| {
                byte.is_ascii_alphanumeric() || (i > 0 && matches!(byte, b'.' | b'_' | b'-'))
            })
            || text.len() > 65536
        {
            return Err(callback_error(
                ErrorCode::InvalidArgument,
                "invalid primary slash Prompt expansion",
                false,
            ));
        }
        let encoded_name = serde_json::to_string(name).map_err(|_| {
            callback_error(
                ErrorCode::InvalidArgument,
                "invalid slash Prompt name",
                false,
            )
        })?;
        let action = if text.is_empty() {
            format!("window.__codemcpSlashPromptBridge?.fail({encoded_name}) === true")
        } else {
            let encoded_text = serde_json::to_string(text).map_err(|_| {
                callback_error(
                    ErrorCode::InvalidArgument,
                    "invalid slash Prompt content",
                    false,
                )
            })?;
            format!(
                "window.__codemcpSlashPromptBridge?.apply({encoded_name}, {encoded_text}) === true"
            )
        };
        let script = format!("(() => location.origin === 'https://chatgpt.com' && ({action}))()");
        let result = self.with_ready_surface(runtime_id, surface_id, |record| {
            self.adapter
                .evaluate(&record.label, &script)
                .map_err(|error| native_callback_error("expand primary slash Prompt", error, true))
        })?;
        Ok(result == "true")
    }
}
