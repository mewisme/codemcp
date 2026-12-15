//! Typing into the composer the way the live site needs it: the connector chip is only created by a REAL `@Name`
//! input followed by Enter on the floating menu's first entry (script-synthesised insertion does not create it), then
//! the prompt body is typed after the chip. Everything is verified from the DOM afterwards by the caller.

use super::scripts::{self as dom, MenuProbe};
use crate::adapter::{ComposeTiming, ConnectorRef};
use crate::tab::{Key, Tab, TabError, eval_json as eval};
use crate::wire::{ClearResult, ComposerState};
use std::time::Duration;

/// Clears the composer and focuses it.
async fn clear(tab: &dyn Tab, timeout: Duration) -> Result<ClearResult, TabError> {
    eval(tab, &dom::clear_js(), timeout).await
}

/// Reads the composer's chips and text.
async fn read(
    tab: &dyn Tab,
    connector: ConnectorRef<'_>,
    timeout: Duration,
) -> Result<ComposerState, TabError> {
    eval(
        tab,
        &dom::mentions_js(connector.name, connector.app_id),
        timeout,
    )
    .await
}

/// Clears the composer, requests the connector chip (`@Name`, wait, Enter) and returns what the composer then holds.
/// When the connector's menu entry never showed (and `require_menu`), Enter is NOT pressed and the state shows no chip.
pub(super) async fn attach_connector(
    tab: &dyn Tab,
    connector: ConnectorRef<'_>,
    timing: ComposeTiming,
    timeout: Duration,
) -> Result<ComposerState, TabError> {
    clear(tab, timeout).await?;
    tab.insert_text(&format!("@{}", connector.name)).await?;
    // The menu's first entry can change while results load: always give it the full wait before choosing.
    tokio::time::sleep(timing.menu_wait).await;
    if timing.require_menu {
        let menu_js = dom::menu_js(connector.name, connector.app_id);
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
    // The chip may appear a moment after Enter; look again shortly after it first shows so a duplicate is seen too.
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

/// Types the prompt body after the chip (or into the cleared composer when there is no connector) and reads the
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
