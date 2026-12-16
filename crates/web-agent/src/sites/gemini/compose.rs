//! Typing into the Gemini composer: the custom app is requested with a REAL `@Name` input followed by Enter on the
//! floating list's highlighted entry (Enter is only pressed when that entry is the configured app), then the body is
//! typed after the mention. Everything is verified from the DOM afterwards by the caller. UNVERIFIED against a
//! signed-in page; it fails closed (no chip, no send) when the page does not behave like this.

use super::scripts::{self as dom, MenuProbe};
use crate::adapter::{ComposeTiming, ConnectorRef};
use crate::tab::{Key, Tab, TabError, eval_json as eval};
use crate::wire::{ClearResult, ComposerState};
use std::time::Duration;

async fn clear(tab: &dyn Tab, timeout: Duration) -> Result<ClearResult, TabError> {
    eval(tab, &dom::clear_js(), timeout).await
}

async fn read(
    tab: &dyn Tab,
    connector: ConnectorRef<'_>,
    timeout: Duration,
) -> Result<ComposerState, TabError> {
    eval(tab, &dom::mentions_js(connector.name), timeout).await
}

/// Clears the composer, requests the mention (`@Name`, wait, Enter) and returns what the composer then holds. When the
/// app's entry never showed highlighted (and `require_menu`), Enter is NOT pressed and the state shows no mention.
pub(super) async fn attach_connector(
    tab: &dyn Tab,
    connector: ConnectorRef<'_>,
    timing: ComposeTiming,
    timeout: Duration,
) -> Result<ComposerState, TabError> {
    clear(tab, timeout).await?;
    // The page opens its app list on the `@` keystroke itself: the name typed in the same insertion is never filtered.
    tab.insert_text("@").await?;
    tokio::time::sleep(timing.menu_wait).await;
    tab.insert_text(connector.name).await?;
    tokio::time::sleep(timing.menu_wait).await;
    if timing.require_menu {
        let menu_js = dom::menu_js(connector.name);
        let mut seen = false;
        for _ in 0..30 {
            if eval::<MenuProbe>(tab, &menu_js, timeout)
                .await?
                .menu_visible
            {
                seen = true;
                break;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        if !seen {
            return read(tab, connector, timeout).await;
        }
    }
    tab.press_key(Key::Enter).await?;
    let mut state = read(tab, connector, timeout).await?;
    for _ in 0..30 {
        if state.mention_count > 0 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
        state = read(tab, connector, timeout).await?;
    }
    if state.mention_count > 0 {
        tokio::time::sleep(Duration::from_millis(80)).await;
        state = read(tab, connector, timeout).await?;
    }
    Ok(state)
}

/// Types the prompt body after the mention (or into the cleared composer when there is no connector) and reads the
/// composer again.
pub(super) async fn type_body(
    tab: &dyn Tab,
    body: &str,
    connector: ConnectorRef<'_>,
    timeout: Duration,
) -> Result<ComposerState, TabError> {
    if connector.name.is_empty() {
        clear(tab, timeout).await?;
    }
    if !body.is_empty() {
        tab.insert_text(body).await?;
    }
    read(tab, connector, timeout).await
}
