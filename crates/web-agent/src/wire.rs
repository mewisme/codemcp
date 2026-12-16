//! The typed answers the page scripts of a [`crate::SiteAdapter`] return, and the text normalisation shared by the
//! driver and the adapters. A script answers with a JSON object whose snake_case keys match these structs; keys it
//! does not know are ignored and keys it omits take their default, so an adapter reports only what its site has.

use serde::{Deserialize, Serialize};

/// What the page looks like right now (answer of [`crate::SiteAdapter::surface_script`]).
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default)]
pub struct Snapshot {
    /// `location.origin` of the page.
    pub origin: String,
    /// The page is the exact fresh-chat surface the adapter opens (for ChatGPT: Temporary Chat).
    pub fresh_surface: bool,
    /// Number of visible composers; the driver requires exactly one.
    pub composer_count: usize,
    /// Visible user turns.
    pub user_turns: usize,
    /// Visible assistant turns.
    pub assistant_turns: usize,
    /// The final answer text of the latest assistant turn (empty while there is none).
    pub latest_assistant_text: String,
    /// A control that only exists after a completed assistant turn is visible (the proof the answer is final).
    pub completion_action_visible: bool,
    /// The site is generating (a Stop control is showing).
    pub generating: bool,
    /// The site is running a tool (connector) call.
    pub tool_active: bool,
    /// The site shows a rate-limit notice.
    pub rate_limited: bool,
    /// The site shows a session-expired notice.
    pub session_expired: bool,
    /// The site shows a terminal response error.
    pub upstream_error: bool,
    /// The page's own words for that error (at most 200 characters; empty when it shows none).
    pub notice: String,
    /// The provider is asking the person to approve or confirm something (a tool-call confirmation, for example).
    /// The driver allows it (see `SiteAdapter::approve_script`); one it cannot allow is reported as
    /// [`crate::Phase::ProviderApprovalPending`] while the driver keeps waiting.
    pub provider_approval_pending: bool,
    /// What the page shows about privacy/history, as a short machine word the adapter chooses (`history_on`,
    /// `history_off`, `temporary`, `unknown`); empty when the site reports nothing.
    pub privacy: String,
}

/// Account name and email as shown by the site's session endpoint. Bounded, never persisted by this crate.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct AccountSummary {
    /// Display name (at most 160 characters).
    pub name: String,
    /// Email address (at most 320 characters).
    pub email: String,
}

impl AccountSummary {
    pub(crate) fn bounded(self) -> Self {
        Self {
            name: self.name.trim().chars().take(160).collect(),
            email: self.email.trim().chars().take(320).collect(),
        }
    }
}

/// Server-side proof of a signed-in session plus the surface facts the probe could see (answer of
/// [`crate::SiteAdapter::auth_script`]).
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default)]
pub struct AuthEvidence {
    /// The page is on the site's own origin.
    pub origin_ok: bool,
    /// The page is the exact fresh-chat surface.
    pub fresh_surface: bool,
    /// The server confirmed a signed-in session.
    pub authenticated: bool,
    /// The session endpoint answered definitively (JSON, or 401/403).
    pub auth_known: bool,
    /// A composer is present.
    pub composer: bool,
    /// The account, when authenticated.
    pub account: Option<AccountSummary>,
}

impl AuthEvidence {
    pub(crate) fn ready(&self) -> bool {
        self.origin_ok && self.fresh_surface && self.authenticated && self.composer
    }
}

/// Answer of the human-verification / login probe (see [`crate::SiteAdapter::challenge_script`]). Only reported:
/// nothing is ever automated.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default)]
pub struct ChallengeProbe {
    /// A human-verification challenge is showing.
    pub challenge: bool,
    /// A login form is showing.
    pub login: bool,
}

/// One model as the site's own picker lists it (answer of [`crate::SiteAdapter::catalog_script`]). Page text: bounded,
/// untrusted, never an instruction.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct CatalogModel {
    /// Stable short name the owner of a spawn can ask for (a slug of the label).
    pub id: String,
    /// The label the page shows.
    pub label: String,
    /// The page's one-line description or version note.
    pub note: String,
    /// Other names the same model answers to (a codename, say).
    pub aliases: Vec<String>,
    /// It is the model the page has selected now.
    pub selected: bool,
    /// The page offers it only on a higher plan.
    pub locked: bool,
    /// How capable (and costly) the site's own naming makes it: 1 small and fast, 2 everyday, 3 balanced reasoning,
    /// 4 flagship; 0 when the name says nothing. Filled by the adapter, not by the page.
    pub tier: u8,
}

/// The rank of a reasoning-effort name: 1 none, minimal or instant; 2 light or low; 3 medium; 4 high; 5 extra high;
/// 6 max; 7 ultra, pro or persistent; 0 for a name that is not one of these. A slug is expected (see the catalog ids).
pub fn effort_rank(id: &str) -> u8 {
    match id.trim() {
        "none" | "minimal" | "instant" => 1,
        "light" | "low" => 2,
        "medium" => 3,
        "high" => 4,
        "extra-high" | "xhigh" => 5,
        "max" => 6,
        "ultra" | "pro" | "persistent" => 7,
        _ => 0,
    }
}

/// One reasoning-effort level as the site's own control lists it.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct CatalogEffort {
    /// Stable short name (a slug of the label).
    pub id: String,
    /// The label the page shows.
    pub label: String,
    /// The page's one-line description.
    pub note: String,
    /// It is the level the page has selected now.
    pub selected: bool,
    /// The page offers it only on a higher plan.
    pub locked: bool,
    /// Where the name sits on the common ladder (see [`effort_rank`]); 0 for an unknown name.
    pub rank: u8,
}

/// What the page lets the signed-in account choose: models and reasoning-effort levels. Read-only observation of the
/// picker; reading it selects nothing and sends nothing.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Catalog {
    /// Models of the picker.
    pub models: Vec<CatalogModel>,
    /// Effort levels offered for the model selected now (empty when the site has no such control).
    pub efforts: Vec<CatalogEffort>,
}

impl Catalog {
    const MAX_ITEMS: usize = 24;
    const MAX_TEXT: usize = 120;

    fn clip(s: &str) -> String {
        s.chars()
            .filter(|c| !c.is_control())
            .take(Self::MAX_TEXT)
            .collect::<String>()
            .trim()
            .to_owned()
    }

    /// Fills the tier of every model (from the site's naming) and the rank of every effort level. Both come from the
    /// adapter and the shared ladder, never from the page.
    pub(crate) fn annotated(mut self, site: &dyn crate::SiteAdapter) -> Self {
        for m in &mut self.models {
            m.tier = site.model_tier(m);
        }
        for e in &mut self.efforts {
            e.rank = effort_rank(&e.id);
        }
        self
    }

    /// Page text is untrusted: bounded counts and lengths, no control characters, no empty ids.
    pub(crate) fn bounded(mut self) -> Self {
        self.models.retain(|m| !m.id.trim().is_empty());
        self.models.truncate(Self::MAX_ITEMS);
        for m in &mut self.models {
            m.id = Self::clip(&m.id);
            m.label = Self::clip(&m.label);
            m.note = Self::clip(&m.note);
            m.aliases = m
                .aliases
                .iter()
                .map(|a| Self::clip(a))
                .filter(|a| !a.is_empty())
                .take(4)
                .collect();
        }
        self.efforts.retain(|e| !e.id.trim().is_empty());
        self.efforts.truncate(Self::MAX_ITEMS);
        for e in &mut self.efforts {
            e.id = Self::clip(&e.id);
            e.label = Self::clip(&e.label);
            e.note = Self::clip(&e.note);
        }
        self
    }
}

/// Result of the model / effort controls script.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default)]
pub struct ControlResult {
    /// The requested model was selected and read back.
    pub model_verified: bool,
    /// The site has an effort control.
    pub effort_supported: bool,
    /// The requested effort was selected and read back.
    pub effort_verified: bool,
}

/// Names (never contents) of the attributes of one composer element that looked like a connector mention.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct MentionAttrs {
    /// Tag name.
    pub tag: String,
    /// Attribute NAMES present on the element (bounded).
    pub attributes: Vec<String>,
    /// The attribute names the connector matched on; empty for a candidate that did not match.
    pub matched_on: Vec<String>,
}

/// What the composer holds: its text without the connector chip, and the chips it contains.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default)]
pub struct ComposerState {
    /// The composer text without the chip.
    pub text: String,
    /// Structured mention chips of any connector.
    pub mention_count: usize,
    /// 1 when there is exactly one chip and it is the configured connector.
    pub connector_count: usize,
    /// Attribute names of the chip candidates (diagnostics).
    pub mention_attrs: Vec<MentionAttrs>,
}

/// Result of clearing the composer.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default)]
pub struct ClearResult {
    /// The composer is empty and focused.
    pub cleared: bool,
}

/// Result of clicking Send.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default)]
pub struct SendResult {
    /// Send was activated exactly once.
    pub activated: bool,
}

/// Trims and unifies line endings.
pub fn normalize_prompt(value: &str) -> String {
    value.replace("\r\n", "\n").trim().to_owned()
}

/// Whitespace-insensitive form used to compare the composer text with the prompt.
pub fn normalize_for_integrity(value: &str) -> String {
    normalize_prompt(value)
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn prompt_normalisation() {
        assert_eq!(normalize_prompt("  a\r\nb \n"), "a\nb");
        assert_eq!(normalize_for_integrity("a \n\n  b\t c"), "a b c");
    }
}
