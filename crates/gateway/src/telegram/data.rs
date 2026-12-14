//! What the bot's screens and controls read and do beyond the operations and agents adapters: the call history,
//! the permission mode, browser and provider state. Each function returns metadata, or text that was masked when
//! it was captured (`codemcp_trace::redact`); none of them returns an address, a token or an unmasked payload.

use crate::hub::Hub;
use codemcp_trace::CallFilter;
use serde_json::{Value, json};
use std::sync::Arc;

/// Bytes of a stored payload read for one page of the bot.
pub(super) const PAYLOAD_PAGE_BYTES: usize = 3000;

impl Hub {
    /// One page of the call history, newest first. `cursor` is the `nextCursor` of the page before.
    pub(crate) async fn telegram_calls(&self, cursor: Option<u64>, limit: usize) -> Option<Value> {
        let store = self.trace.store.clone()?;
        let f = CallFilter {
            before_seq: cursor,
            limit,
            ..CallFilter::default()
        };
        tokio::task::spawn_blocking(move || store.list(&f).ok())
            .await
            .ok()
            .flatten()
    }

    /// One call with its payload descriptors.
    pub(crate) async fn telegram_trace_call(&self, span: &str) -> Option<Value> {
        let store = self.trace.store.clone()?;
        let span = span.to_owned();
        tokio::task::spawn_blocking(move || store.get(&span).ok().flatten())
            .await
            .ok()
            .flatten()
    }

    /// A page of one masked payload (`input`, `output` or `error`).
    pub(crate) async fn telegram_payload(
        &self,
        span: &str,
        kind: &str,
        offset: u64,
    ) -> Option<Value> {
        let store = self.trace.store.clone()?;
        let (span, kind) = (span.to_owned(), kind.to_owned());
        tokio::task::spawn_blocking(move || {
            store
                .payload_page(&span, &kind, offset, PAYLOAD_PAGE_BYTES, None)
                .ok()
                .flatten()
        })
        .await
        .ok()
        .flatten()
    }

    /// A safe one-line summary and the start of the masked error message of a finished call, looked up by
    /// operation id. Empty when the trace does not hold it (yet).
    pub(crate) async fn telegram_failure_detail(&self, operation_id: &str) -> (String, String) {
        let Some(store) = self.trace.store.clone() else {
            return (String::new(), String::new());
        };
        let filter = CallFilter {
            operation_id: Some(operation_id.to_owned()),
            limit: 1,
            ..CallFilter::default()
        };
        tokio::task::spawn_blocking(move || {
            let list = store.list(&filter).ok()?;
            let call = list["calls"].as_array()?.first()?.clone();
            let summary = call["summary"].as_str().unwrap_or("").to_owned();
            let reason = call["spanId"]
                .as_str()
                .and_then(|span| {
                    store
                        .payload_page(span, "error", 0, 400, None)
                        .ok()
                        .flatten()
                })
                .and_then(|page| page["text"].as_str().map(str::to_owned))
                .unwrap_or_default();
            Some((summary, reason))
        })
        .await
        .ok()
        .flatten()
        .unwrap_or_default()
    }

    /// The permission mode of the active workspace and what each mode does.
    pub(crate) fn telegram_policy(&self) -> Value {
        self.policy.describe(self.policy_workspace().as_deref())
    }

    /// The window that holds the active workspace, or an empty id.
    fn telegram_holder(&self) -> String {
        self.lease()
            .ok()
            .filter(|l| l.state == codemcp_coordinator::State::Active)
            .and_then(|l| l.window_id)
            .unwrap_or_default()
    }

    /// Backends and sessions of the browser layer.
    pub(crate) async fn telegram_browser(&self) -> Value {
        self.browser_status(&self.telegram_holder()).await
    }

    /// Probes the chosen browser backend.
    pub(crate) async fn telegram_browser_test(&self) -> Result<String, String> {
        let r = self
            .browser_test(&self.telegram_holder(), &json!({}))
            .await
            .map_err(|e| e.message)?;
        if r["ok"] == true {
            Ok(r["adapter"].as_str().unwrap_or("browser").to_owned())
        } else {
            Err(r["reason"]
                .as_str()
                .unwrap_or("the browser backend did not answer")
                .to_owned())
        }
    }

    /// Closes every browser session.
    pub(crate) async fn telegram_browser_close(&self) {
        self.browser.shutdown().await;
    }

    /// Each provider with its effective sign-in status.
    pub(crate) async fn telegram_providers(&self) -> Value {
        self.providers.list(&self.browser).await
    }

    /// Checks that a provider is signed in; returns the status it reached.
    pub(crate) async fn telegram_provider_verify(
        self: &Arc<Self>,
        id: &str,
    ) -> Result<String, String> {
        self.providers
            .verify(&self.browser, id)
            .await
            .map(|v| v["status"].as_str().unwrap_or("unknown").to_owned())
            .map_err(|e| e.to_string())
    }

    /// Ends a provider's sign-in record and closes its tab; returns the status it reached.
    pub(crate) async fn telegram_provider_disconnect(
        self: &Arc<Self>,
        id: &str,
    ) -> Result<String, String> {
        self.providers
            .disconnect(&self.browser, id)
            .await
            .map(|v| v["status"].as_str().unwrap_or("unknown").to_owned())
            .map_err(|e| e.to_string())
    }
}
