//! Which browser the driver tests run on: Camoufox when `CODEMCP_CAMOUFOX_EXE` names a program, otherwise the
//! machine's own Chrome/Edge (the legacy backend, which stays until its removal phase). When neither exists the
//! tests print SKIPPED.
#![allow(dead_code, missing_docs)]

use codemcp_browser::{AdapterId, Config, CurrentGeneration, Manager, detect_executable};
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};

/// A manager on the chosen backend (headless) and that backend.
pub fn manager(tag: &str) -> Option<(Manager, AdapterId)> {
    let root = std::env::temp_dir().join(format!("cm-web-{tag}-{}", std::process::id()));
    let mut cfg = Config::new(root);
    cfg.settings.allow_private_network = true;
    cfg.settings.headless = true;
    let adapter = if let Some(exe) = std::env::var_os("CODEMCP_CAMOUFOX_EXE") {
        cfg.settings.camoufox_executable = Some(exe.into());
        AdapterId::Camoufox
    } else {
        let exe = detect_executable(None).or_else(|| {
            println!("SKIPPED: no Camoufox (CODEMCP_CAMOUFOX_EXE) and no Chrome/Edge installed");
            None
        })?;
        cfg.settings.external_enabled = true;
        cfg.settings.external_executable = Some(exe);
        AdapterId::External
    };
    cfg.settings.backend = adapter;
    let cur = Arc::new(AtomicU64::new(1));
    let current: CurrentGeneration = Arc::new(move || Some(cur.load(Ordering::SeqCst)));
    Some((Manager::new(cfg, current, None), adapter))
}
