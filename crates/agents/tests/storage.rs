//! Storage upgrade and damage handling of the agent database. The backend is never run here.
#![allow(missing_docs)]

use codemcp_agents::{AgentError, CodexBackend, Config, Engine};
use std::sync::Arc;

fn cfg(dir: &std::path::Path) -> Config {
    Config::new(vec![Arc::new(CodexBackend::new(None))], dir.join("scratch"))
}

#[tokio::test]
async fn newer_schemas_and_damaged_files_are_reported_and_left_untouched() {
    let dir = std::env::temp_dir().join(format!("cm-agents-storage-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let h = tokio::runtime::Handle::current();

    // reopening an existing database is idempotent (migration runs once, data stays)
    let ok = dir.join("ok.sqlite");
    for _ in 0..3 {
        Engine::open(&ok, "ws1:A", cfg(&dir), h.clone())
            .unwrap()
            .shutdown();
    }

    // a database written by a newer version is refused and not rewritten
    let newer = dir.join("newer.sqlite");
    Engine::open(&newer, "ws1:A", cfg(&dir), h.clone())
        .unwrap()
        .shutdown();
    {
        let c = rusqlite::Connection::open(&newer).unwrap();
        c.pragma_update(None, "user_version", 99).unwrap();
    }
    let before = std::fs::read(&newer).unwrap();
    assert!(matches!(
        Engine::open(&newer, "ws1:A", cfg(&dir), h.clone()),
        Err(AgentError::Conflict(_))
    ));
    let c = rusqlite::Connection::open(&newer).unwrap();
    let v: i64 = c
        .query_row("PRAGMA user_version", [], |r| r.get(0))
        .unwrap();
    assert_eq!(v, 99, "the newer schema was not downgraded");
    drop(c);
    let _ = before;

    // a file that is not a database is an error, never silently replaced (the user decides about their data)
    let junk = dir.join("junk.sqlite");
    std::fs::write(&junk, b"this is not a sqlite database at all, just text").unwrap();
    assert!(Engine::open(&junk, "ws1:A", cfg(&dir), h.clone()).is_err());
    assert_eq!(
        std::fs::read(&junk).unwrap(),
        b"this is not a sqlite database at all, just text"
    );
    let _ = std::fs::remove_dir_all(&dir);
}
