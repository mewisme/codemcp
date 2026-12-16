//! The site profiles: one constructor per chat site.

use super::super::{Terms, TermsGrade};
use super::SiteProfile;
use codemcp_protocol::Category;
use codemcp_web_agent::SiteAdapter;
use codemcp_web_agent::sites::chatgpt::ChatGpt;
use codemcp_web_agent::sites::gemini::Gemini;
use std::sync::Arc;

/// Backend id of the ChatGPT Web backend; also the target of the single-backend settings migration.
pub const CHATGPT_ID: &str = "chatgpt-web";
/// Backend id of the Gemini Web backend.
pub const GEMINI_ID: &str = "gemini-web";

impl SiteProfile {
    /// ChatGPT Web: a Temporary Chat through the owner's connector.
    pub fn chatgpt() -> Self {
        fn adapter(test_origin: Option<&str>) -> Arc<dyn SiteAdapter> {
            match test_origin {
                Some(origin) => Arc::new(ChatGpt::for_test_origin(origin)),
                None => Arc::new(ChatGpt::new()),
            }
        }
        Self {
            id: CHATGPT_ID,
            family: "chatgpt",
            provider: "OpenAI",
            adapter,
            terms: Terms {
                grade: TermsGrade::Prohibited,
                needs_acknowledge: true,
            },
            scope_ceiling: &[
                Category::Read,
                Category::Write,
                Category::Execute,
                Category::Network,
            ],
            allow_write_tools: true,
            default_connector_name: "",
        }
    }

    /// Gemini Web: a chat through the owner's custom app. Google requires MANUAL confirmation for write actions and
    /// the driver never clicks one, so the backend is read-only: a spawn that needs more is routed elsewhere.
    pub fn gemini() -> Self {
        fn adapter(test_origin: Option<&str>) -> Arc<dyn SiteAdapter> {
            match test_origin {
                Some(origin) => Arc::new(Gemini::for_test_origin(origin)),
                None => Arc::new(Gemini::new()),
            }
        }
        Self {
            id: GEMINI_ID,
            family: "gemini",
            provider: "Google",
            adapter,
            terms: Terms {
                grade: TermsGrade::Prohibited,
                needs_acknowledge: true,
            },
            scope_ceiling: &[Category::Read],
            allow_write_tools: false,
            default_connector_name: "CodeMCP",
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn each_site_profile_matches_its_adapter_and_needs_acknowledgement() {
        for (profile, host) in [
            (SiteProfile::chatgpt(), "chatgpt.com"),
            (SiteProfile::gemini(), "gemini.google.com"),
        ] {
            assert_eq!(profile.id, profile.site().id());
            assert_eq!(profile.site().host(), host);
            assert!(profile.terms.needs_acknowledge, "{}", profile.id);
            assert_eq!(
                profile.terms.grade,
                TermsGrade::Prohibited,
                "{}",
                profile.id
            );
            assert!(
                profile
                    .automation_risk("they automate")
                    .contains("do not permit"),
                "{}",
                profile.id
            );
        }
    }

    #[test]
    fn gemini_is_read_only_and_chatgpt_covers_the_tool_scopes() {
        assert_eq!(SiteProfile::gemini().effective_ceiling(), [Category::Read]);
        let p = SiteProfile::chatgpt();
        assert_eq!(
            p.effective_ceiling(),
            [
                Category::Read,
                Category::Write,
                Category::Execute,
                Category::Network
            ],
            "{}",
            p.id
        );
    }
}
