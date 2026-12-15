//! The browser + fixture + driver harness shared by the per-site driver tests. When no Chrome/Edge is installed
//! `env` prints SKIPPED and returns `None`, so the tests pass without a browser.
#![allow(dead_code, missing_docs)]

use super::site_fixture::{Fixture, Site};
use codemcp_browser::{AdapterId, Config, CurrentGeneration, Manager, OpenSpec, detect_executable};
use codemcp_web_agent::{
    Driver, DriverError, DriverOptions, ErrorCode, SessionTab, SiteAdapter, Tab, TurnRequest,
};
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

pub const OWNER: &str = "agent-test";
pub const TOKEN: &str = "TOKEN-1234-ABCD";

/// Builds the site adapter for a fixture origin.
pub type MakeSite = fn(&str) -> Arc<dyn SiteAdapter>;

pub struct Env {
    pub mgr: Manager,
    pub fx: Fixture,
    pub id: String,
    pub tab: Arc<SessionTab>,
    make: MakeSite,
}

pub async fn env(tag: &str, site: Site, make: MakeSite) -> Option<Env> {
    let exe = detect_executable(None).or_else(|| {
        println!("SKIPPED: no Chrome/Edge/Chromium installed");
        None
    })?;
    let root = std::env::temp_dir().join(format!("cm-web-{tag}-{}", std::process::id()));
    let mut cfg = Config::new(root);
    cfg.settings.backend = AdapterId::External;
    cfg.settings.external_enabled = true;
    cfg.settings.external_executable = Some(exe);
    cfg.settings.headless = true;
    let cur = Arc::new(AtomicU64::new(1));
    let current: CurrentGeneration = Arc::new(move || Some(cur.load(Ordering::SeqCst)));
    let mgr = Manager::new(cfg, current, None);
    let fx = Fixture::start(site);
    let info = mgr
        .open(OpenSpec {
            owner: OWNER,
            workspace: "ws1:test",
            generation: Some(1),
            window_id: "w1",
            adapter: AdapterId::External,
            provider: Some("web-test"),
            auth_profile: None,
            task_id: None,
            allowed_origins: Some(vec![fx.origin.clone()]),
            url: None,
        })
        .await
        .expect("open a browser session");
    let tab = Arc::new(SessionTab::new(
        mgr.clone(),
        OWNER,
        Some(1),
        info.id.clone(),
    ));
    Some(Env {
        mgr,
        fx,
        id: info.id,
        tab,
        make,
    })
}

impl Env {
    pub fn site(&self) -> Arc<dyn SiteAdapter> {
        (self.make)(&self.fx.origin)
    }

    pub fn options(&self) -> DriverOptions {
        DriverOptions {
            surface_timeout: Duration::from_secs(6),
            submit_timeout: Duration::from_secs(2),
            completion_proof_timeout: Duration::from_secs(2),
            stable_final_for: Duration::from_millis(300),
            poll_interval: Duration::from_millis(50),
            mention_menu_wait: Duration::from_millis(250),
            turn_timeout: Duration::from_secs(30),
            ..DriverOptions::default()
        }
    }

    pub async fn restart(&self) -> Arc<Driver> {
        self.reset().await;
        self.driver()
    }

    pub fn driver(&self) -> Arc<Driver> {
        Arc::new(Driver::new(self.tab.clone(), self.site(), self.options()).unwrap())
    }

    /// Leaves the fixture page so the next navigation to it is a real load.
    pub async fn reset(&self) {
        self.tab
            .navigate(&format!("{}/blank", self.fx.origin))
            .await
            .unwrap();
    }

    pub async fn done(self) {
        self.mgr.shutdown().await;
    }
}

pub fn request() -> TurnRequest {
    TurnRequest {
        bootstrap: format!("Bootstrap line with {TOKEN}\nsecond line"),
        prompt: "Do the delegated task.\n\nWith two paragraphs.".to_owned(),
        workspace_id: "ws1:test".to_owned(),
        connector_name: "CodeMCP".to_owned(),
        require_connector: true,
        ..TurnRequest::default()
    }
}

pub fn code(r: Result<impl std::fmt::Debug, DriverError>) -> ErrorCode {
    r.expect_err("expected a driver error").code
}
