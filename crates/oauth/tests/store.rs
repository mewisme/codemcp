#![allow(missing_docs)]
mod common;
use codemcp_oauth::*;
use common::*;
use std::sync::Arc;

#[test]
fn corrupt_file_is_reported_not_overwritten() {
    let path = temp_db("corrupt");
    std::fs::write(
        &path,
        b"this is definitely not a sqlite database, just some bytes".repeat(100),
    )
    .unwrap();
    assert!(matches!(Store::open(&path), Err(StoreError::Corrupt)));
    assert!(
        std::fs::read(&path)
            .unwrap()
            .starts_with(b"this is definitely")
    );
    let _ = std::fs::remove_dir_all(path.parent().unwrap());
}

#[tokio::test]
async fn a_database_that_cannot_record_use_keeps_the_token_and_a_failed_lookup_is_not_a_verdict() {
    let path = temp_db("readonly-use");
    let h = harness_with(
        cfg(),
        Store::open(&path).unwrap(),
        Arc::new(ManualClock::new(1_000_000)),
    );
    let t = tokens(&h, &["read"]).await;
    let at = t["access_token"].as_str().unwrap();
    let c = rusqlite::Connection::open(&path).unwrap();
    c.execute_batch(
        "CREATE TRIGGER no_touch BEFORE UPDATE OF last_used_ms ON grants \
         BEGIN SELECT RAISE(ABORT, 'disk full'); END;",
    )
    .unwrap();
    h.clock.advance(120_000);
    assert!(h.server.verify_access_token(at, None).is_ok());
    c.execute_batch("ALTER TABLE tokens RENAME TO tokens_gone;")
        .unwrap();
    assert_eq!(
        h.server.verify_access_token(at, None),
        Err(VerifyError::Unavailable)
    );
    let _ = std::fs::remove_dir_all(path.parent().unwrap());
}

#[test]
fn newer_schema_fails_closed() {
    let path = temp_db("newer");
    {
        let c = rusqlite::Connection::open(&path).unwrap();
        c.pragma_update(None, "user_version", 99).unwrap();
    }
    match Store::open(&path) {
        Err(StoreError::TooNew {
            found: 99,
            supported,
        }) => assert_eq!(supported, SCHEMA_VERSION),
        other => panic!("{other:?}"),
    }
    let _ = std::fs::remove_dir_all(path.parent().unwrap());
}

#[test]
fn migration_sets_version_and_is_idempotent() {
    let path = temp_db("migrate");
    drop(Store::open(&path).unwrap());
    drop(Store::open(&path).unwrap());
    let c = rusqlite::Connection::open(&path).unwrap();
    let v: i64 = c
        .query_row("PRAGMA user_version", [], |r| r.get(0))
        .unwrap();
    assert_eq!(v, SCHEMA_VERSION);
    let tables: i64 = c
        .query_row("SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name IN ('meta','clients','grants','tokens','static_clients')", [], |r| r.get(0))
        .unwrap();
    assert_eq!(tables, 5);
    let _ = std::fs::remove_dir_all(path.parent().unwrap());
}

#[cfg(unix)]
#[test]
fn database_file_is_owner_only() {
    use std::os::unix::fs::PermissionsExt;
    let path = temp_db("perm");
    let _s = Store::open(&path).unwrap();
    assert_eq!(
        std::fs::metadata(&path).unwrap().permissions().mode() & 0o777,
        0o600
    );
    let _ = std::fs::remove_dir_all(path.parent().unwrap());
}

#[tokio::test]
async fn raw_secrets_never_reach_the_database_files() {
    let path = temp_db("secrets");
    let h = harness_with(
        cfg(),
        Store::open(&path).unwrap(),
        Arc::new(ManualClock::new(1_000_000)),
    );
    let pc = h
        .server
        .begin_authorization(params(CIMD, CB), binding())
        .await
        .unwrap();
    h.server
        .decide(&pc.id, &pc.decision_token, approve_all(&["read"]))
        .unwrap();
    let BrowserPoll::Redirect(u) = h.server.poll_browser(&pc.id, SECRET) else {
        panic!()
    };
    let code = q(&u)["code"].clone();
    let t = ok(h.server.token(&code_form(CIMD, &code, CB)));
    let at = t["access_token"].as_str().unwrap().to_owned();
    let rt = t["refresh_token"].as_str().unwrap().to_owned();
    let r = f(&[
        ("grant_type", "refresh_token"),
        ("client_id", CIMD),
        ("refresh_token", &rt),
    ]);
    let t2 = ok(h.server.token(&r));
    let secrets = [
        at,
        rt,
        t2["access_token"].as_str().unwrap().to_owned(),
        t2["refresh_token"].as_str().unwrap().to_owned(),
        code,
        pc.decision_token.clone(),
        SECRET.to_owned(),
        verifier(),
    ];
    // store is still open: its WAL holds uncheckpointed pages
    let mut bytes = std::fs::read(&path).unwrap();
    for ext in ["-wal", "-shm"] {
        let mut p = path.clone().into_os_string();
        p.push(ext);
        if let Ok(b) = std::fs::read(p) {
            bytes.extend(b);
        }
    }
    let contains = |needle: &[u8]| bytes.windows(needle.len()).any(|w| w == needle);
    assert!(
        contains(b"client.example"),
        "scan must see stored data (grant rows)"
    );
    for s in &secrets {
        assert!(
            !contains(s.as_bytes()),
            "raw secret found in database files"
        );
    }
    drop(h);
    let _ = std::fs::remove_dir_all(path.parent().unwrap());
}

#[tokio::test]
async fn sweep_removes_expired_rows_but_keeps_live_ones() {
    let h = harness();
    let t = tokens(&h, &["read"]).await;
    h.clock.advance(3_600_001);
    h.server.sweep();
    assert_eq!(h.server.list_grants(Page::default()).len(), 1);
    // access token row is gone, refresh token still works
    let r = f(&[
        ("grant_type", "refresh_token"),
        ("client_id", CIMD),
        ("refresh_token", t["refresh_token"].as_str().unwrap()),
    ]);
    ok(h.server.token(&r));
    h.clock.advance(60 * 24 * 3_600_000);
    h.server.sweep();
    assert!(h.server.list_grants(Page::default()).is_empty());
}

#[tokio::test]
async fn grant_views_carry_no_secrets_and_paginate() {
    let h = harness();
    for _ in 0..3 {
        tokens(&h, &["read"]).await;
        h.clock.advance(1);
    }
    let all = h.server.list_grants(Page {
        offset: 0,
        limit: 10,
    });
    assert_eq!(all.len(), 3);
    assert!(all[0].created_ms >= all[2].created_ms);
    assert_eq!(
        h.server
            .list_grants(Page {
                offset: 2,
                limit: 10
            })
            .len(),
        1
    );
    assert_eq!(
        h.server
            .list_grants(Page {
                offset: 0,
                limit: 2
            })
            .len(),
        2
    );
    let json = serde_json::to_string(&all).unwrap();
    assert!(!json.contains("cm_at_") && !json.contains("cm_rt_"));
    assert_eq!(all[0].status, GrantStatus::Active);
    assert_eq!(
        all[0].identity,
        ClientIdentity::CimdVerifiedDocument {
            host: "client.example".into()
        }
    );
}
