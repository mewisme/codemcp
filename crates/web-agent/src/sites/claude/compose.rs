//! Composing a Claude turn. Claude has no connector chip: the connector is switched on per chat from the `+` menu, and
//! this adapter only READS that state (it never enables it, never clicks Allow). The prompt body is typed with real
//! input events; the composer text and the connector state are read back before Send.

use super::scripts::{self as dom, ConnectorProbe};
use crate::adapter::ConnectorRef;
use crate::tab::{Tab, TabError, eval_json as eval};
use crate::wire::{ClearResult, ComposerState, MentionAttrs};
use std::time::Duration;

async fn clear(tab: &dyn Tab, timeout: Duration) -> Result<ClearResult, TabError> {
    eval(tab, &dom::clear_js(), timeout).await
}

/// The connector state as the driver's mention counts: one "mention" is the connector's row, and it only counts as
/// the configured connector when the row reads as switched on and does not ask for attention.
fn connector_state(probe: ConnectorProbe) -> ComposerState {
    let on = probe.matches == 1 && probe.enabled == Some(true) && !probe.attention;
    let mention_attrs = if probe.matches == 1 {
        vec![MentionAttrs {
            tag: probe.tag,
            attributes: probe.attributes,
            matched_on: if on {
                vec!["enabled".to_owned()]
            } else {
                Vec::new()
            },
        }]
    } else {
        Vec::new()
    };
    ComposerState {
        text: String::new(),
        mention_count: probe.matches,
        connector_count: usize::from(on),
        mention_attrs,
    }
}

async fn read_connector(
    tab: &dyn Tab,
    connector: ConnectorRef<'_>,
    timeout: Duration,
) -> Result<ComposerState, TabError> {
    let probe: ConnectorProbe = eval(tab, &dom::connector_js(connector.name), timeout).await?;
    Ok(connector_state(probe))
}

/// Clears the composer and reads whether the connector is switched on for this chat.
pub(super) async fn attach_connector(
    tab: &dyn Tab,
    connector: ConnectorRef<'_>,
    timeout: Duration,
) -> Result<ComposerState, TabError> {
    clear(tab, timeout).await?;
    read_connector(tab, connector, timeout).await
}

/// Types the prompt body into the cleared composer, reads the composer text back and (for a connector turn) reads
/// the connector state again right before Send.
pub(super) async fn type_body(
    tab: &dyn Tab,
    body: &str,
    connector: ConnectorRef<'_>,
    timeout: Duration,
) -> Result<ComposerState, TabError> {
    clear(tab, timeout).await?;
    if !body.is_empty() {
        tab.insert_text(body).await?;
    }
    let mut state: ComposerState = eval(tab, &dom::composer_js(), timeout).await?;
    if !connector.name.is_empty() {
        let c = read_connector(tab, connector, timeout).await?;
        state.mention_count = c.mention_count;
        state.connector_count = c.connector_count;
        state.mention_attrs = c.mention_attrs;
    }
    Ok(state)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn probe(matches: usize, enabled: Option<bool>, attention: bool) -> ConnectorProbe {
        ConnectorProbe {
            matches,
            enabled,
            attention,
            ..ConnectorProbe::default()
        }
    }

    #[test]
    fn only_one_enabled_row_without_attention_counts() {
        assert_eq!(
            connector_state(probe(1, Some(true), false)).connector_count,
            1
        );
        for p in [
            probe(1, Some(false), false),
            probe(1, None, false),
            probe(1, Some(true), true),
            probe(2, Some(true), false),
            probe(0, None, false),
        ] {
            assert_eq!(connector_state(p).connector_count, 0);
        }
        assert_eq!(
            connector_state(probe(2, Some(true), false)).mention_count,
            2
        );
    }
}
