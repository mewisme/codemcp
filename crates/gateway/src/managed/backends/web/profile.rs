//! [`SiteProfile`]: everything the generic [`super::WebBackend`] needs to know about one chat site beyond what the
//! page-level [`SiteAdapter`] says: ids, the terms side, the scope ceiling, the connector defaults and which
//! settings checks apply. Wording the owner reads is built from the adapter's `name`, `label`, `surface_name` and
//! `connector_setup`, so a profile carries no sentences.
//!
//! Adding a site is one [`SiteAdapter`] in `codemcp-web-agent`, one `SiteProfile` constructor in `sites.rs` and one
//! registration line in `run.rs`.

use super::super::{Terms, TermsGrade};
use codemcp_protocol::Category;
use codemcp_web_agent::SiteAdapter;
use std::sync::Arc;

/// One chat site as a managed backend.
#[derive(Clone)]
pub struct SiteProfile {
    /// Backend id, as `agent_spawn` names it in `provider`; also the settings file name
    /// (`managed/backends/<id>.json`).
    pub id: &'static str,
    /// The provider family (several backends may share one).
    pub family: &'static str,
    /// Who sets the terms (`OpenAI`), for the owner's wording.
    pub provider: &'static str,
    /// Builds the site adapter; `Some(origin)` points it at a local fixture (tests only).
    pub adapter: fn(Option<&str>) -> Arc<dyn SiteAdapter>,
    /// What the provider's terms say about automating the site.
    pub terms: Terms,
    /// The most a spawn on this backend may be granted.
    pub scope_ceiling: &'static [Category],
    /// The connector may run write tools (files, commands). When false the ceiling is cut to read-only.
    pub allow_write_tools: bool,
    /// Connector name a fresh settings file starts with (`""`: the owner must name it).
    pub default_connector_name: &'static str,
    /// Connector app id a fresh settings file starts with.
    pub default_connector_app_id: Option<&'static str>,
    /// Refuse a persistent browser profile that is a person's own Chromium-family profile.
    pub refuse_personal_profiles: bool,
}

impl SiteProfile {
    /// The scope ceiling the backend declares: [`Self::scope_ceiling`] without the write tools when the connector may
    /// not run them.
    pub fn effective_ceiling(&self) -> Vec<Category> {
        self.scope_ceiling
            .iter()
            .copied()
            .filter(|c| self.allow_write_tools || *c == Category::Read)
            .collect()
    }

    /// The site adapter for production.
    pub fn site(&self) -> Arc<dyn SiteAdapter> {
        (self.adapter)(None)
    }

    /// The clause that says what the provider's terms mean for the owner ("which OpenAI's terms do not permit"),
    /// or `None` when automation is permitted.
    pub fn terms_clause(&self) -> Option<String> {
        match self.terms.grade {
            TermsGrade::Permitted => None,
            TermsGrade::Unclear => Some(format!(
                "which {}'s terms do not clearly permit",
                self.provider
            )),
            TermsGrade::Prohibited => {
                Some(format!("which {}'s terms do not permit", self.provider))
            }
        }
    }

    /// The grade of the provider's terms as the wire code the extension words (`permitted`, `unclear`, `prohibited`).
    pub fn terms_code(&self) -> &'static str {
        match self.terms.grade {
            TermsGrade::Permitted => "permitted",
            TermsGrade::Unclear => "unclear",
            TermsGrade::Prohibited => "prohibited",
        }
    }

    /// "automate chatgpt.com, which OpenAI's terms do not permit" (the clause is dropped when permitted).
    pub fn automation_risk(&self, verb: &str) -> String {
        let host = self.site().host().to_owned();
        match self.terms_clause() {
            Some(clause) => format!("{verb} {host}, {clause}"),
            None => format!("{verb} {host}"),
        }
    }
}
