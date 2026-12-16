//! The browser the driver tests run on: Camoufox, named by `CODEMCP_CAMOUFOX_EXE`. Without it the tests print SKIPPED.
#![allow(dead_code, missing_docs)]

use codemcp_browser::{Config, CurrentGeneration, Manager};
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};

/// A headless manager on Camoufox.
pub fn manager(tag: &str) -> Option<Manager> {
    let root = std::env::temp_dir().join(format!("cm-web-{tag}-{}", std::process::id()));
    let mut cfg = Config::new(root);
    cfg.settings.allow_private_network = true;
    cfg.settings.headless = true;
    let Some(exe) = std::env::var_os("CODEMCP_CAMOUFOX_EXE") else {
        println!("SKIPPED: CODEMCP_CAMOUFOX_EXE is not set");
        return None;
    };
    cfg.settings.camoufox_executable = Some(exe.into());
    let cur = Arc::new(AtomicU64::new(1));
    let current: CurrentGeneration = Arc::new(move || Some(cur.load(Ordering::SeqCst)));
    Some(Manager::new(cfg, current))
}
