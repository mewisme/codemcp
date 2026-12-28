//! Memory store behaviour on real SQLite files.
#![allow(missing_docs)]

use codemcp_memory::*;
use serde_json::{Value, json};
use std::path::PathBuf;
use std::time::Instant;

fn dir(name: &str) -> PathBuf {
    let d = std::env::temp_dir().join(format!(
        "cm-mem-{name}-{}-{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    std::fs::create_dir_all(&d).unwrap();
    d
}
fn store(name: &str) -> (Store, PathBuf) {
    let d = dir(name);
    let p = d.join("memory.sqlite");
    (Store::open(&p, "ws1:abc").unwrap(), p)
}
fn mem(text: &str, source: Source) -> NewMemory {
    NewMemory {
        scope: Scope::Workspace,
        session: None,
        kind: "observation".into(),
        text: text.into(),
        tags: vec![],
        source,
        principal: "p".into(),
        confidence: 0.9,
    }
}
fn ids(v: &Value) -> Vec<String> {
    v["memories"]
        .as_array()
        .unwrap()
        .iter()
        .map(|m| m["id"].as_str().unwrap().to_owned())
        .collect()
}

#[test]
fn provenance_and_verification_rules() {
    let (s, _) = store("prov");
    let a = s
        .save(mem("the build uses pnpm", Source::Assistant))
        .unwrap();
    assert_eq!(
        (a["verified"].as_bool(), a["source"].as_str()),
        (Some(false), Some("assistant"))
    );
    assert!(
        a["confidence"].as_f64().unwrap() <= 0.7,
        "assistant confidence is capped"
    );
    let u = s.save(mem("deploy from main only", Source::User)).unwrap();
    assert_eq!(
        (u["verified"].as_bool(), u["confidence"].as_f64()),
        (Some(true), Some(0.9))
    );
    // an assistant cannot verify; the user can
    assert!(
        s.update(
            a["id"].as_str().unwrap(),
            None,
            None,
            None,
            None,
            Some(true),
            Source::Assistant
        )
        .is_err()
    );
    let v = s
        .update(
            a["id"].as_str().unwrap(),
            None,
            None,
            None,
            None,
            Some(true),
            Source::User,
        )
        .unwrap();
    assert_eq!(v["verified"], true);
    // a non-user edit of a verified entry clears the verification (the claim no longer matches what was verified)
    let e = s
        .update(
            a["id"].as_str().unwrap(),
            None,
            Some("the build uses npm"),
            None,
            None,
            None,
            Source::Assistant,
        )
        .unwrap();
    assert_eq!(e["verified"], false);
    // a user correction replaces the text and keeps it verified when asked
    let c = s
        .update(
            a["id"].as_str().unwrap(),
            None,
            Some("the build uses pnpm 9"),
            None,
            Some(1.0),
            Some(true),
            Source::User,
        )
        .unwrap();
    assert_eq!(
        (
            c["text"].as_str(),
            c["verified"].as_bool(),
            c["confidence"].as_f64()
        ),
        (Some("the build uses pnpm 9"), Some(true), Some(1.0))
    );
    assert!(c["updatedAtUnixMs"].as_i64() >= c["createdAtUnixMs"].as_i64());
}

#[test]
fn credentials_and_bad_input_are_refused_and_never_stored() {
    let (s, _) = store("secrets");
    for t in [
        "my key is sk-abcdefghijklmnopqrstuvwx",
        "token ghp_abcdefghijklmnopqrstuvwxyz0123",
        "aws AKIAABCDEFGHIJKLMNOP",
        "-----BEGIN RSA PRIVATE KEY-----\nabc\n-----END RSA PRIVATE KEY-----",
        "password = hunter2hunter2hunter2",
        "api_key: \"abcdefghijklmnop1234\"",
        "Authorization: Bearer abcdefghijklmnopqrstuvwxyz012",
        "jwt eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJ4eHh4eHh4eCJ9.c2lnbmF0dXJlc2lnbmF0dXJl",
    ] {
        assert_eq!(
            s.save(mem(t, Source::Assistant)).unwrap_err(),
            MemError::Secret,
            "{t}"
        );
    }
    for ok in [
        "the password policy is documented in docs/security.md",
        "token budget is 4000",
        "we rotate keys quarterly",
    ] {
        assert!(s.save(mem(ok, Source::User)).is_ok(), "{ok}");
    }
    // multi-byte text around the detector's keywords must never panic or mis-slice
    for ok in [
        "🔑 password policy: 日本語日本語 rotate 😀",
        "é token: ü",
        "tokenü=ß",
    ] {
        let _ = s.save(mem(ok, Source::User));
    }
    assert!(s.save(mem("", Source::User)).is_err());
    assert!(
        s.save(mem(&"x".repeat(MAX_TEXT + 1), Source::User))
            .is_err()
    );
    assert!(
        s.save(NewMemory {
            kind: "rumor".into(),
            ..mem("x", Source::User)
        })
        .is_err()
    );
    assert!(
        s.save(NewMemory {
            scope: Scope::Session,
            ..mem("x", Source::User)
        })
        .is_err(),
        "session scope needs a session id"
    );
    assert!(
        s.save(NewMemory {
            tags: vec!["a".into(); 17],
            ..mem("x", Source::User)
        })
        .is_err()
    );
    assert!(
        s.save(NewMemory {
            confidence: 1.5,
            ..mem("x", Source::User)
        })
        .is_err()
    );
    assert!(s.stats().unwrap()["workspace"].as_i64().unwrap() >= 3);
}

#[test]
fn search_is_ranked_deterministic_and_immune_to_fts_syntax() {
    let (s, _) = store("search");
    let a = s
        .save(mem(
            "Authentication uses OAuth with refresh tokens",
            Source::User,
        ))
        .unwrap();
    let b = s
        .save(mem(
            "The login page shows an authentication banner",
            Source::User,
        ))
        .unwrap();
    s.save(mem("Database migrations run with sqlx", Source::User))
        .unwrap();
    let r1 = s.search("authentication", None, None, 10).unwrap();
    let r2 = s.search("authentication", None, None, 10).unwrap();
    assert_eq!(r1, r2, "deterministic");
    assert_eq!(ids(&r1).len(), 2);
    assert!(
        ids(&r1).contains(&a["id"].as_str().unwrap().to_owned())
            && ids(&r1).contains(&b["id"].as_str().unwrap().to_owned())
    );
    assert_eq!(
        ids(&s.search("migrat", None, None, 10).unwrap()).len(),
        1,
        "prefix on the last word"
    );
    assert_eq!(
        ids(&s.search("authenticate", None, None, 10).unwrap()).len(),
        2,
        "stemming"
    );
    // operators and punctuation have no special meaning
    for q in [
        "auth* OR migrations",
        "\"unbalanced",
        "NEAR(a b)",
        "a AND NOT b",
        "col:text",
        "-- ; DROP TABLE memories",
    ] {
        let r = s.search(q, None, None, 10);
        assert!(
            r.is_ok() || matches!(r, Err(MemError::Invalid(_))),
            "{q}: {r:?}"
        );
    }
    assert!(matches!(
        s.search("   ", None, None, 10),
        Err(MemError::Invalid(_))
    ));
    assert_eq!(s.stats().unwrap()["workspace"], 3, "nothing was damaged");
}

#[test]
fn fts_matches_a_full_scan_and_is_faster_on_a_large_store() {
    let (s, p) = store("bench");
    drop(s);
    {
        let conn = rusqlite_conn(&p);
        let tx = conn.unchecked_transaction().unwrap();
        for i in 0..20_000 {
            let word = ["alpha", "bravo", "charlie", "delta", "echo", "foxtrot"][i % 6];
            tx.execute("INSERT INTO memories(id, scope, kind, text, tags, source, principal, confidence, verified, created_at, updated_at) VALUES (?1,'workspace','observation',?2,'','user','p',0.5,1,1,1)", rusqlite::params![format!("m-{i}"), if i == 12_345 { "the needle phrase zebracorn lives here".to_owned() } else { format!("entry {i} about {word} and module{} with filler text for realism", i % 997) }]).unwrap();
        }
        tx.commit().unwrap();
    }
    let s = Store::open(&p, "ws1:abc").unwrap();
    let t = Instant::now();
    let fts = s.search("zebracorn", None, None, 5).unwrap();
    let fts_time = t.elapsed();
    let t = Instant::now();
    let scan = s.scan_search("zebracorn", 5).unwrap();
    let scan_time = t.elapsed();
    assert_eq!(ids(&fts), scan);
    println!(
        "FTS5 {fts_time:?} vs full scan {scan_time:?} over 20000 entries (the product caps durable entries at 5000; this is a stress size)"
    );
    assert!(
        fts_time * 3 < scan_time,
        "FTS {fts_time:?} should beat a scan {scan_time:?}"
    );
    let common = s.search("bravo module5", None, None, 100).unwrap();
    assert!(!ids(&common).is_empty());
}

fn rusqlite_conn(p: &PathBuf) -> rusqlite::Connection {
    rusqlite::Connection::open(p).unwrap()
}

#[test]
fn retention_bounds_sessions_and_never_drops_durable_entries_silently() {
    let (s, p) = store("bounds");
    for i in 0..(MAX_SESSION_ENTRIES + 20) {
        s.save(NewMemory {
            scope: Scope::Session,
            session: Some("s1".into()),
            ..mem(&format!("note {i}"), Source::Assistant)
        })
        .unwrap();
    }
    assert_eq!(s.stats().unwrap()["session"], MAX_SESSION_ENTRIES);
    let newest = s.list(Some(Scope::Session), Some("s1"), 1, None).unwrap();
    assert_eq!(
        newest["memories"][0]["text"],
        format!("note {}", MAX_SESSION_ENTRIES + 19),
        "oldest session entries are evicted first"
    );
    assert_eq!(s.delete_session("s1").unwrap() as i64, MAX_SESSION_ENTRIES);
    drop(s);
    {
        let conn = rusqlite_conn(&p);
        let tx = conn.unchecked_transaction().unwrap();
        for i in 0..MAX_ENTRIES {
            tx.execute("INSERT INTO memories(id, scope, kind, text, tags, source, principal, confidence, verified, created_at, updated_at) VALUES (?1,'workspace','fact','t','','user','p',0.5,1,1,1)", [format!("m-{i}")]).unwrap();
        }
        tx.commit().unwrap();
    }
    let s = Store::open(&p, "ws1:abc").unwrap();
    assert_eq!(
        s.save(mem("one more", Source::User)).unwrap_err(),
        MemError::Full
    );
    s.save(NewMemory {
        scope: Scope::Session,
        session: Some("s".into()),
        ..mem("sessions still work", Source::Assistant)
    })
    .unwrap();
}

#[test]
fn list_pages_newest_first() {
    let (s, _) = store("list");
    for i in 0..5 {
        s.save(mem(&format!("m{i}"), Source::User)).unwrap();
    }
    let p1 = s.list(None, None, 2, None).unwrap();
    assert_eq!(p1["memories"][0]["text"], "m4");
    let next = p1["nextBeforeSeq"].as_i64().unwrap();
    let p2 = s.list(None, None, 2, Some(next)).unwrap();
    assert_eq!(
        (
            p2["memories"][0]["text"].as_str(),
            p2["memories"][1]["text"].as_str()
        ),
        (Some("m2"), Some("m1"))
    );
}

#[test]
fn export_and_import_are_explicit_validated_and_additive() {
    let (a, _) = store("exp-a");
    a.save(mem("keep this fact", Source::User)).unwrap();
    a.save(NewMemory {
        scope: Scope::Session,
        session: Some("s".into()),
        ..mem("transient", Source::Assistant)
    })
    .unwrap();
    let doc = a.export(None).unwrap();
    assert_eq!(
        doc["memories"].as_array().unwrap().len(),
        1,
        "session entries are not exported"
    );
    let (b, _) = store("exp-b");
    b.save(mem("already here", Source::User)).unwrap();
    assert_eq!(b.import(&doc).unwrap(), json!({"added": 1, "skipped": 0}));
    let all = b.list(None, None, 10, None).unwrap();
    let imported = all["memories"]
        .as_array()
        .unwrap()
        .iter()
        .find(|m| m["text"] == "keep this fact")
        .unwrap();
    assert_eq!(
        (imported["source"].as_str(), imported["verified"].as_bool()),
        (Some("import"), Some(false)),
        "imports never claim verification"
    );
    assert_eq!(
        all["memories"].as_array().unwrap().len(),
        2,
        "existing entries untouched"
    );
    // a hostile document: wrong format, a secret, oversize, bad scope
    assert!(
        b.import(&json!({"format": "other", "version": 1, "memories": []}))
            .is_err()
    );
    let hostile = json!({"format": "codemcp-memory", "version": 1, "memories": [
        {"scope": "workspace", "kind": "fact", "text": "key sk-abcdefghijklmnopqrstuvwx", "tags": []},
        {"scope": "workspace", "kind": "fact", "text": "x".repeat(MAX_TEXT + 1)},
        {"scope": "root", "kind": "fact", "text": "bad scope"},
        {"scope": "session", "kind": "fact", "text": "session never imports"},
        {"scope": "workspace", "kind": "fact", "text": "fine entry", "confidence": 1.0, "verified": true},
    ]});
    assert_eq!(
        b.import(&hostile).unwrap(),
        json!({"added": 1, "skipped": 4})
    );
    let fine = b.search("fine entry", None, None, 5).unwrap();
    assert_eq!(
        (
            fine["memories"][0]["verified"].as_bool(),
            fine["memories"][0]["confidence"].as_f64()
        ),
        (Some(false), Some(0.7))
    );
}

#[test]
fn an_export_is_paged_without_gaps_or_repeats() {
    let (a, _) = store("exp-pages");
    for i in 0..400 {
        a.save(mem(
            &format!("entry {i} {}", "\u{1f600} ".repeat(1000)),
            Source::User,
        ))
        .unwrap();
    }
    let (b, _) = store("exp-pages-into");
    let (mut after, mut pages) = (None, 0);
    loop {
        let page = a.export(after).unwrap();
        assert!(page.to_string().len() < 700 * 1024);
        b.import(&page).unwrap();
        pages += 1;
        after = page["next"].as_i64();
        if after.is_none() {
            break;
        }
    }
    assert!(pages > 2, "{pages}");
    let texts = |s: &Store| -> Vec<Value> {
        let (mut all, mut after) = (Vec::new(), None);
        loop {
            let page = s.export(after).unwrap();
            all.extend(
                page["memories"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .map(|m| m["text"].clone()),
            );
            after = page["next"].as_i64();
            if after.is_none() {
                return all;
            }
        }
    };
    assert_eq!(texts(&a).len(), 400);
    assert_eq!(texts(&a), texts(&b));
}

#[test]
fn stores_are_bound_to_one_workspace_identity_and_adoption_is_explicit() {
    let d = dir("ident");
    let pa = d.join("a.sqlite");
    let pb = d.join("b.sqlite");
    let a = Store::open(&pa, "ws1:AAA").unwrap();
    a.save(mem("alpha only", Source::User)).unwrap();
    drop(a);
    assert!(
        matches!(Store::open(&pa, "ws1:BBB"), Err(MemError::Invalid(_))),
        "another workspace cannot open this database"
    );
    let b = Store::open(&pb, "ws1:BBB").unwrap();
    assert!(
        ids(&b.search("alpha", None, None, 5).unwrap()).is_empty(),
        "no data crosses workspaces by itself"
    );
    assert_eq!(b.adopt(&pa).unwrap(), json!({"added": 1, "skipped": 0}));
    let adopted = b.search("alpha", None, None, 5).unwrap();
    assert_eq!(ids(&adopted).len(), 1);
    assert_eq!(
        (
            adopted["memories"][0]["source"].as_str(),
            adopted["memories"][0]["verified"].as_bool()
        ),
        (Some("import"), Some(false)),
        "a verified entry has to be verified again"
    );
    assert!(b.adopt(&d.join("missing.sqlite")).is_err());
}

#[test]
fn an_entry_of_user_scope_stays_in_its_workspace() {
    let d = dir("user-scope");
    let a = Store::open(&d.join("a.sqlite"), "ws1:AAA").unwrap();
    let b = Store::open(&d.join("b.sqlite"), "ws1:BBB").unwrap();
    a.save(NewMemory {
        scope: Scope::User,
        ..mem("prefers tabs", Source::User)
    })
    .unwrap();
    let listed = |s: &Store| ids(&s.list(Some(Scope::User), None, 10, None).unwrap()).len();
    assert_eq!((listed(&a), listed(&b)), (1, 0));
}

#[test]
fn every_known_token_is_refused_in_texts_and_tags() {
    #[derive(serde::Deserialize)]
    struct Token {
        name: String,
        prefix: String,
        body: String,
    }
    let tokens: Vec<Token> = serde_json::from_str(include_str!("fixtures/tokens.json")).unwrap();
    let (s, _) = store("tokens");
    let kept = s.save(mem("a note", Source::User)).unwrap();
    let id = kept["id"].as_str().unwrap();
    for Token { name, prefix, body } in tokens {
        let token = format!("{prefix}{body}");
        let text = format!("log in with {token} here");
        let tags = vec![token];
        let tagged = NewMemory {
            tags: tags.clone(),
            ..mem("a tagged note", Source::User)
        };
        assert_eq!(s.save(tagged), Err(MemError::Secret), "{name} tag");
        assert_eq!(
            s.save(mem(&text, Source::User)),
            Err(MemError::Secret),
            "{name}"
        );
        for (text, tags) in [(Some(text.as_str()), None), (None, Some(tags.as_slice()))] {
            assert_eq!(
                s.update(id, None, text, tags, None, None, Source::User),
                Err(MemError::Secret),
                "{name} update"
            );
        }
        let doc = json!({"format": "codemcp-memory", "version": 1, "memories": [
            {"scope": "workspace", "kind": "fact", "text": text},
            {"scope": "workspace", "kind": "fact", "text": "fine", "tags": tags},
        ]});
        assert_eq!(
            s.import(&doc).unwrap(),
            json!({"added": 0, "skipped": 2}),
            "{name} import"
        );
    }
}

#[test]
fn accents_are_found_however_they_are_encoded() {
    // "tiếng việt" with composed letters, and with every accent as a character of its own
    let composed = "ti\u{1ebf}ng vi\u{1ec7}t";
    let decomposed = "tie\u{302}\u{301}ng vie\u{323}\u{302}t";
    for stored in [composed, decomposed] {
        let (s, p) = store("accents");
        let saved = s.save(mem(stored, Source::User)).unwrap();
        let id = saved["id"].as_str().unwrap();
        for query in [composed, decomposed] {
            assert_eq!(ids(&s.search(query, None, None, 5).unwrap()), [id]);
            assert_eq!(s.scan_search(query, 5).unwrap(), [id]);
        }
        // an entry that an earlier version saved as it came
        let conn = rusqlite_conn(&p);
        conn.execute("UPDATE memories SET text=?1", [stored])
            .unwrap();
        conn.execute("DELETE FROM meta WHERE key='text_form'", [])
            .unwrap();
        drop(conn);
        drop(s);
        let s = Store::open(&p, "ws1:abc").unwrap();
        for query in [composed, decomposed] {
            assert_eq!(ids(&s.search(query, None, None, 5).unwrap()), [id]);
        }
        assert_eq!(s.get(id).unwrap()["revision"], saved["revision"]);
    }
}

#[test]
fn an_import_that_does_not_fit_adds_nothing() {
    let (s, p) = store("import-full");
    let conn = rusqlite_conn(&p);
    let tx = conn.unchecked_transaction().unwrap();
    for i in 0..MAX_ENTRIES - 1 {
        tx.execute("INSERT INTO memories(id, scope, kind, text, tags, source, principal, confidence, verified, created_at, updated_at) VALUES (?1,'workspace','fact','t','','user','p',0.5,1,1,1)", [format!("m-{i}")]).unwrap();
    }
    tx.commit().unwrap();
    let doc = |n: usize| {
        let one = json!({"scope": "workspace", "kind": "fact", "text": "new"});
        json!({"format": "codemcp-memory", "version": 1, "memories": vec![one; n]})
    };
    assert_eq!(s.import(&doc(2)).unwrap_err(), MemError::Full);
    assert_eq!(s.stats().unwrap()["workspace"], MAX_ENTRIES - 1);
    assert_eq!(
        s.import(&doc(1)).unwrap(),
        json!({"added": 1, "skipped": 0})
    );
}

#[test]
fn newer_schemas_are_reported_not_rewritten_and_compaction_keeps_data() {
    let (s, p) = store("schema");
    s.save(mem("persist me", Source::User)).unwrap();
    s.compact().unwrap();
    assert_eq!(ids(&s.search("persist", None, None, 5).unwrap()).len(), 1);
    drop(s);
    rusqlite_conn(&p)
        .pragma_update(None, "user_version", 99)
        .unwrap();
    assert_eq!(
        Store::open(&p, "ws1:abc").err(),
        Some(MemError::SchemaTooNew)
    );
    let v: i64 = rusqlite_conn(&p)
        .query_row("PRAGMA user_version", [], |r| r.get(0))
        .unwrap();
    assert_eq!(v, 99, "the file was not touched");
}

#[test]
fn dispatch_ties_the_actor_to_the_host_not_the_caller() {
    let (s, _) = store("dispatch");
    // a caller cannot claim to be the user by putting "source": "user" in its arguments
    let r = dispatch(
        &s,
        "save",
        &json!({"text": "claimed", "source": "user", "verified": true, "confidence": 1.0}),
        "alice",
    )
    .unwrap();
    assert_eq!(
        (r["source"].as_str(), r["verified"].as_bool()),
        (Some("assistant"), Some(false))
    );
    let r = dispatch(
        &s,
        "save",
        &json!({"text": "from the editor UI", "_actor": "user", "confidence": 1.0}),
        "user",
    )
    .unwrap();
    assert_eq!(
        (r["source"].as_str(), r["verified"].as_bool()),
        (Some("user"), Some(true))
    );
    assert!(
        dispatch(
            &s,
            "update",
            &json!({"id": r["id"], "verified": false}),
            "alice"
        )
        .is_ok()
    );
    assert!(dispatch(&s, "nope", &json!({}), "x").is_err());
    assert_eq!(MemError::Secret.code(), "InvalidRequest");
}

#[test]
fn concurrent_writers_on_one_database_file_do_not_lose_or_corrupt_data() {
    // Two windows of the same workspace (or a restart overlapping a shutdown) open the same file at once.
    let d = dir("contention");
    let path = d.join("memory.sqlite");
    Store::open(&path, "ws1:abc").unwrap();
    let threads: Vec<_> = (0..8)
        .map(|t| {
            let p = path.clone();
            std::thread::spawn(move || {
                let s = Store::open(&p, "ws1:abc").unwrap();
                for i in 0..40 {
                    s.save(mem(
                        &format!("writer {t} fact {i} unique-{t}-{i}"),
                        Source::User,
                    ))
                    .unwrap_or_else(|e| panic!("writer {t} save {i}: {e}"));
                }
            })
        })
        .collect();
    for t in threads {
        t.join().unwrap();
    }
    let s = Store::open(&path, "ws1:abc").unwrap();
    assert_eq!(s.stats().unwrap()["workspace"], 320, "no write was lost");
}

#[test]
fn revision_checks_stop_one_writer_from_silently_overwriting_another() {
    let (s, _) = store("cas");
    let m = s
        .save(mem("deploys run on friday", Source::Assistant))
        .unwrap();
    let id = m["id"].as_str().unwrap();
    assert_eq!(m["revision"], 1);

    // two agents read revision 1; the first change wins, the second is told to read again
    let first = s
        .update(
            id,
            Some(1),
            Some("deploys run on tuesday"),
            None,
            None,
            None,
            Source::Assistant,
        )
        .unwrap();
    assert_eq!(first["revision"], 2);
    let late = s.update(
        id,
        Some(1),
        Some("deploys run on monday"),
        None,
        None,
        None,
        Source::Assistant,
    );
    assert!(
        matches!(&late, Err(MemError::Conflict(m)) if m.contains("revision 2, not 1")),
        "{late:?}"
    );
    assert_eq!(s.get(id).unwrap()["text"], "deploys run on tuesday");
    assert_eq!(late.unwrap_err().code(), "Conflict");

    // without an expected revision the previous behaviour holds, and every change moves the revision
    assert_eq!(
        s.update(
            id,
            None,
            None,
            Some(&["ops".to_owned()]),
            None,
            None,
            Source::User
        )
        .unwrap()["revision"],
        3
    );

    // deleting also needs the revision the caller saw
    assert!(matches!(s.delete(id, Some(2)), Err(MemError::Conflict(_))));
    assert!(s.get(id).is_ok());
    s.delete(id, Some(3)).unwrap();
    assert!(matches!(s.delete(id, None), Err(MemError::NotFound)));
}
