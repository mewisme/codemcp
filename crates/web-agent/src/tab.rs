//! The page abstraction the driver works against, and its adapter over a browser-manager session.

use codemcp_browser::{BoxFut, BrowserError, Manager};
use serde::de::DeserializeOwned;
use serde_json::Value;
use std::time::Duration;

/// Largest script answer accepted from the page.
const MAX_ANSWER: usize = 256 * 1024;
/// Longest a single script may run before it is reported as timed out.
const EVAL_TIMEOUT: Duration = Duration::from_secs(60);

/// Why a tab operation failed.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum TabError {
    /// The tab (or its browser, or its workspace generation) is gone.
    #[error("the browser tab is closed")]
    Closed,
    /// The page did not answer in time; an effect may or may not have happened.
    #[error("the page did not answer in time")]
    Timeout,
    /// The page or the browser refused or failed the operation.
    #[error("{0}")]
    Failed(String),
}

impl From<BrowserError> for TabError {
    fn from(e: BrowserError) -> Self {
        match e {
            BrowserError::Stale | BrowserError::Crashed | BrowserError::Cancelled => Self::Closed,
            BrowserError::Timeout(_) | BrowserError::Uncertain(_) => Self::Timeout,
            other => Self::Failed(other.to_string()),
        }
    }
}

/// Keys the driver may press.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Key {
    /// Enter: chooses the highlighted entry of the connector menu.
    Enter,
}

/// One browser tab as the driver sees it. Implementations must be safe to call from several tasks.
pub trait Tab: Send + Sync {
    /// Loads `url` and waits for the document to finish loading.
    fn navigate<'a>(&'a self, url: &'a str) -> BoxFut<'a, Result<(), TabError>>;
    /// Runs a script in the page (a returned promise is awaited) and returns its JSON value.
    fn evaluate<'a>(&'a self, expression: &'a str) -> BoxFut<'a, Result<Value, TabError>>;
    /// Types `text` into the focused element with real input events (not script-synthesised ones).
    fn insert_text<'a>(&'a self, text: &'a str) -> BoxFut<'a, Result<(), TabError>>;
    /// Presses and releases `key` with real key events.
    fn press_key(&self, key: Key) -> BoxFut<'_, Result<(), TabError>>;
    /// Whether the tab is gone.
    fn closed(&self) -> bool;
    /// Resolves once the tab is gone.
    fn wait_closed(&self) -> BoxFut<'_, ()>;
    /// Closes the tab. Closing a closed tab is fine.
    fn close(&self) -> BoxFut<'_, ()>;
}

/// A [`Tab`] backed by one manager session. Every call goes through the manager's own checks: the session must belong
/// to `owner`, be bound to `generation`, and the generation must still be the active one; a stale or foreign session
/// answers [`TabError::Closed`] / fails, and the manager closes it.
pub struct SessionTab {
    manager: Manager,
    owner: String,
    generation: Option<u64>,
    id: String,
}

impl SessionTab {
    /// Wraps the session `id` that `owner` opened for `generation`.
    pub fn new(
        manager: Manager,
        owner: impl Into<String>,
        generation: Option<u64>,
        id: impl Into<String>,
    ) -> Self {
        Self {
            manager,
            owner: owner.into(),
            generation,
            id: id.into(),
        }
    }
}

/// Runs `js` in `tab`, bounded by `timeout`, and decodes its JSON answer.
pub async fn eval_json<T: DeserializeOwned>(
    tab: &dyn Tab,
    js: &str,
    timeout: Duration,
) -> Result<T, TabError> {
    let v = tokio::time::timeout(timeout, tab.evaluate(js))
        .await
        .map_err(|_| TabError::Timeout)??;
    serde_json::from_value(v)
        .map_err(|_| TabError::Failed("the page returned an unexpected answer".to_owned()))
}

impl SessionTab {
    /// A session that no longer exists is a closed tab, whatever the manager called the failure.
    fn map_err(&self, e: BrowserError) -> TabError {
        if self.closed() {
            TabError::Closed
        } else {
            TabError::from(e)
        }
    }
}

impl Tab for SessionTab {
    fn navigate<'a>(&'a self, url: &'a str) -> BoxFut<'a, Result<(), TabError>> {
        Box::pin(async move {
            self.manager
                .navigate(&self.owner, self.generation, &self.id, url)
                .await
                .map(|_| ())
                .map_err(|e| self.map_err(e))
        })
    }

    fn evaluate<'a>(&'a self, expression: &'a str) -> BoxFut<'a, Result<Value, TabError>> {
        Box::pin(async move {
            self.manager
                .evaluate_value(
                    &self.owner,
                    self.generation,
                    &self.id,
                    expression,
                    EVAL_TIMEOUT,
                    MAX_ANSWER,
                )
                .await
                .map_err(|e| self.map_err(e))
        })
    }

    fn insert_text<'a>(&'a self, text: &'a str) -> BoxFut<'a, Result<(), TabError>> {
        Box::pin(async move {
            self.manager
                .insert_text_value(&self.owner, self.generation, &self.id, text)
                .await
                .map_err(|e| self.map_err(e))
        })
    }

    fn press_key(&self, key: Key) -> BoxFut<'_, Result<(), TabError>> {
        Box::pin(async move {
            match key {
                Key::Enter => self
                    .manager
                    .press_enter(&self.owner, self.generation, &self.id)
                    .await
                    .map_err(|e| self.map_err(e)),
            }
        })
    }

    fn closed(&self) -> bool {
        !self.manager.is_alive(&self.id)
    }

    fn wait_closed(&self) -> BoxFut<'_, ()> {
        Box::pin(async move {
            while self.manager.is_alive(&self.id) {
                tokio::time::sleep(Duration::from_millis(250)).await;
            }
        })
    }

    fn close(&self) -> BoxFut<'_, ()> {
        Box::pin(async move { self.manager.close(&self.owner, &self.id).await })
    }
}
