#![allow(missing_docs)]

use codemcp_trace::{BeginInfo, CallFilter, ClearScope, Config, FinishInfo, Mark, TraceStore};
use serde_json::{Value, json};
use std::sync::{Arc, Mutex};

fn open(dir: &std::path::Path) -> Arc<TraceStore> {
    TraceStore::open(&Config {
        dir: dir.to_path_buf(),
    })
    .expect("open")
}

fn info(tool: &str) -> BeginInfo {
    BeginInfo {
        tool: tool.into(),
        category: "read".into(),
        principal: "p1".into(),
        ingress: "local".into(),
        summary: tool.into(),
        ..BeginInfo::default()
    }
}

fn fin(status: &str) -> FinishInfo {
    FinishInfo {
        status: status.into(),
        outcome: if status == "completed" {
            "ok".into()
        } else {
            "Err".into()
        },
        duration_ms: 5,
        sensitive: false,
        resource_id: None,
    }
}

fn filter() -> CallFilter {
    CallFilter {
        limit: 50,
        ..CallFilter::default()
    }
}

fn payload(s: &TraceStore, span: &str, kind: &str) -> String {
    let mut out = String::new();
    let mut off = 0;
    loop {
        let Some(p) = s.payload_page(span, kind, off, 64, None).unwrap() else {
            return out;
        };
        out += p["text"].as_str().unwrap();
        if p["eof"].as_bool().unwrap() {
            return out;
        }
        off = p["nextOffset"].as_u64().unwrap();
    }
}

#[test]
fn call_lifecycle_keeps_exact_result_and_masks_secrets() {
    let d = tempfile::tempdir().unwrap();
    let s = open(d.path());
    let span = s.begin(
        info("run_command"),
        &json!({"command": "echo hi", "env": {"API_KEY": "zzz-top-secret"}}),
    );
    s.mark(
        &span,
        Mark {
            event: "call.dispatched",
            status: Some("dispatched".into()),
            operation_id: Some("op-1".into()),
            workspace: Some("ws-a".into()),
            generation: Some(3),
            approval: Some("once".to_owned()),
            mode: Some("ask".to_owned()),
            detail: json!({}),
            ..Mark::default()
        },
    );
    let result = json!({"content": [{"type": "text", "text": "hello é Authorization: Bearer abcdefghijklmnop"}], "structuredContent": {"exitCode": 0}});
    s.finish(&span, fin("completed"), Ok(&result));
    s.flush();
    let got = s.get(&span).unwrap().unwrap();
    assert_eq!(got["call"]["status"], "completed");
    assert_eq!(got["call"]["operationId"], "op-1");
    assert_eq!(got["call"]["workspace"], "ws-a");
    assert_eq!(got["call"]["input"]["state"], "redacted");
    assert_eq!(got["call"]["output"]["state"], "redacted");
    assert_eq!(got["call"]["delivery"], "not_tracked");
    let types: Vec<&str> = got["events"]
        .as_array()
        .unwrap()
        .iter()
        .map(|e| e["type"].as_str().unwrap())
        .collect();
    assert_eq!(types, ["call.received", "call.dispatched", "call.finished"]);
    let input = payload(&s, &span, "input");
    assert!(
        input.contains("echo hi") && !input.contains("zzz-top-secret"),
        "{input}"
    );
    let out = payload(&s, &span, "output");
    assert!(
        out.contains("hello")
            && out.contains("é")
            && out.contains("exitCode")
            && !out.contains("abcdefghijklmnop"),
        "{out}"
    );
}

#[test]
fn metadata_only_and_sensitive_store_no_content() {
    let d = tempfile::tempdir().unwrap();
    let s = open(d.path());
    s.set_policy(&json!({"mode": "metadata_only"})).unwrap();
    let a = s.begin(info("read_file"), &json!({"path": "src/a.ts"}));
    s.finish(&a, fin("completed"), Ok(&json!({"content": []})));
    s.set_policy(&json!({"mode": "safe_full"})).unwrap();
    let mut i = info("read_file");
    i.sensitive = true;
    let b = s.begin(i, &json!({"path": ".env"}));
    let mut f = fin("completed");
    f.sensitive = true;
    s.finish(
        &b,
        f,
        Ok(&json!({"content": [{"type": "text", "text": "SECRET=1"}]})),
    );
    s.flush();
    let ga = s.get(&a).unwrap().unwrap();
    assert_eq!(ga["call"]["input"]["state"], "disabled_by_policy");
    assert_eq!(ga["call"]["output"]["state"], "disabled_by_policy");
    assert!(ga["payloads"].as_array().unwrap().is_empty());
    let gb = s.get(&b).unwrap().unwrap();
    assert_eq!(gb["call"]["input"]["state"], "omitted_sensitive");
    assert_eq!(gb["call"]["output"]["state"], "omitted_sensitive");
    assert!(gb["payloads"].as_array().unwrap().is_empty());
}

#[test]
fn error_result_is_captured_as_error_payload() {
    let d = tempfile::tempdir().unwrap();
    let s = open(d.path());
    let span = s.begin(info("edit_file"), &json!({}));
    s.finish(
        &span,
        fin("denied"),
        Err(("ApprovalDenied", "the user denied this action")),
    );
    s.flush();
    let g = s.get(&span).unwrap().unwrap();
    assert_eq!(g["call"]["status"], "denied");
    assert!(payload(&s, &span, "error").contains("ApprovalDenied"));
    assert_eq!(
        s.list(&CallFilter {
            status: Some("denied".into()),
            ..filter()
        })
        .unwrap()["total"],
        1
    );
}

#[test]
fn history_and_sequence_survive_restart_and_open_calls_become_unknown() {
    let d = tempfile::tempdir().unwrap();
    let (done, open_span, head1);
    {
        let s = open(d.path());
        done = s.begin(info("a"), &json!({}));
        s.finish(&done, fin("completed"), Ok(&json!({"content": []})));
        open_span = s.begin(info("b"), &json!({}));
        s.flush();
        head1 = s.head();
    }
    let s = open(d.path());
    assert!(s.head() > head1, "recovery event extends the sequence");
    let g = s.get(&open_span).unwrap().unwrap();
    assert_eq!(g["call"]["status"], "unknown");
    assert_eq!(g["call"]["outcome"], "interrupted");
    assert_eq!(
        s.get(&done).unwrap().unwrap()["call"]["status"],
        "completed"
    );
    let again = s.begin(info("c"), &json!({}));
    s.flush();
    assert!(
        s.get(&again).unwrap().unwrap()["call"]["firstSeq"]
            .as_u64()
            .unwrap()
            > head1
    );
}

#[test]
fn clear_all_bumps_epoch_never_reuses_seq_and_late_writers_do_not_resurrect() {
    let d = tempfile::tempdir().unwrap();
    let s = open(d.path());
    let old = s.begin(info("a"), &json!({}));
    s.finish(&old, fin("completed"), Ok(&json!({"content": []})));
    let running = s.begin(info("b"), &json!({}));
    s.flush();
    let head = s.head();
    let r = s.clear(ClearScope::All).unwrap();
    assert_eq!(r["deletedCalls"], 1);
    assert_eq!(r["keptRunning"], 1);
    assert!(s.get(&old).unwrap().is_none());
    assert!(s.epoch() >= 2);
    // A stale payload read from before the clear is refused.
    assert!(s.payload_page(&running, "input", 0, 10, Some(1)).is_err());
    // The running call finishes after the clear and keeps its own record.
    s.finish(&running, fin("completed"), Ok(&json!({"content": []})));
    // A call that was cleared while running would be dropped, not recreated.
    s.clear(ClearScope::Span(running.clone())).unwrap();
    s.finish(&running, fin("failed"), Err(("X", "y")));
    s.flush();
    assert!(s.get(&running).unwrap().is_none());
    assert!(s.head() > head);
}

#[test]
fn paging_filters_and_counts_cover_more_than_200_rows() {
    let d = tempfile::tempdir().unwrap();
    let s = open(d.path());
    for i in 0..230 {
        let span = s.begin(
            info(if i % 2 == 0 { "read_file" } else { "edit_file" }),
            &json!({"i": i}),
        );
        s.finish(
            &span,
            fin(if i % 10 == 0 { "failed" } else { "completed" }),
            Ok(&json!({"content": []})),
        );
    }
    s.flush();
    let mut seen = 0;
    let mut cursor = None;
    loop {
        let page = s
            .list(&CallFilter {
                before_seq: cursor,
                limit: 100,
                ..CallFilter::default()
            })
            .unwrap();
        seen += page["calls"].as_array().unwrap().len();
        assert_eq!(page["total"], 230);
        match page["nextCursor"].as_u64() {
            Some(c) => cursor = Some(c),
            None => break,
        }
    }
    assert_eq!(seen, 230);
    let f = s
        .list(&CallFilter {
            tool: Some("edit_file".into()),
            ..filter()
        })
        .unwrap();
    assert_eq!(f["total"], 115);
    assert_eq!(f["counts"]["failed"], 23);
    assert_eq!(
        s.list(&CallFilter {
            text: Some("100%".into()),
            ..filter()
        })
        .unwrap()["total"],
        0
    );
}

#[test]
fn events_replay_detects_gap_and_listener_gets_committed_events() {
    let d = tempfile::tempdir().unwrap();
    let s = open(d.path());
    let seen: Arc<Mutex<Vec<Value>>> = Arc::default();
    let sink = Arc::clone(&seen);
    s.set_listener(Arc::new(move |ev| sink.lock().unwrap().extend(ev)));
    let a = s.begin(info("a"), &json!({}));
    s.finish(&a, fin("completed"), Ok(&json!({"content": []})));
    s.flush();
    let got = seen.lock().unwrap().clone();
    assert!(
        got.len() >= 2
            && got[0]["type"] == "call.received"
            && got.last().unwrap()["call"]["status"] == "completed"
    );
    let seqs: Vec<u64> = got.iter().map(|e| e["seq"].as_u64().unwrap()).collect();
    assert!(seqs.windows(2).all(|w| w[0] < w[1]));
    let (ev, head, gap) = s.events_after(0, 100, None).unwrap();
    assert_eq!(ev.len(), got.len());
    assert!(gap.is_none() && head == s.head());
    let (_, _, gap) = s.events_after(head + 50, 10, None).unwrap();
    assert_eq!(gap.unwrap()["reason"], "ahead_of_store");
    s.clear(ClearScope::All).unwrap();
    let (_, _, gap) = s.events_after(1, 10, None).unwrap();
    assert_eq!(gap.unwrap()["reason"], "retention");
}

/// The status of a call once it is not open any more.
fn closed(s: &TraceStore, span: &str) -> String {
    let mut status = String::new();
    for _ in 0..500 {
        let v = s.get(span).unwrap().expect("the call is kept");
        status = v["call"]["status"].as_str().unwrap().to_owned();
        if status != "received" {
            break;
        }
        std::thread::sleep(std::time::Duration::from_millis(20));
    }
    status
}

#[test]
fn a_call_whose_end_did_not_fit_the_queue_is_closed_all_the_same() {
    let d = tempfile::tempdir().unwrap();
    let s = open(d.path());
    let busy = Arc::new(Mutex::new(()));
    let gate = Arc::clone(&busy);
    // The listener runs on the writer: while it is held, nothing leaves the queue.
    s.set_listener(Arc::new(move |_| drop(gate.lock())));
    let early = s.begin(info("early"), &json!({}));
    s.flush();
    let held = busy.lock().unwrap();
    let late = s.begin(info("late"), &json!({}));
    // More than the queue and the batch the writer may have taken hold.
    for _ in 0..4_500 {
        s.mark(&early, Mark::default());
    }
    assert_ne!(s.health()["dropped"], 0);
    s.finish(&early, fin("completed"), Ok(&json!({"content": []})));
    // The beginning of this one is still in the queue when its end is lost.
    s.finish(&late, fin("failed"), Err(("Internal", "x")));
    drop(held);
    assert_eq!(closed(&s, &early), "completed");
    assert_eq!(closed(&s, &late), "failed");
    s.clear(ClearScope::All).unwrap();
    assert!(s.get(&early).unwrap().is_none(), "history can be cleared");
}

#[test]
fn workspace_scope_hides_other_workspaces_but_not_unbound_rejections() {
    let d = tempfile::tempdir().unwrap();
    let s = open(d.path());
    let a = s.begin(info("a"), &json!({}));
    s.mark(
        &a,
        Mark {
            event: "call.dispatched",
            status: Some("dispatched".into()),
            operation_id: Some("o1".into()),
            workspace: Some("ws-a".into()),
            generation: Some(1),
            approval: None.map(str::to_owned),
            mode: None.map(str::to_owned),
            detail: json!({}),
            ..Mark::default()
        },
    );
    let b = s.begin(info("b"), &json!({}));
    s.mark(
        &b,
        Mark {
            event: "call.dispatched",
            status: Some("dispatched".into()),
            operation_id: Some("o2".into()),
            workspace: Some("ws-b".into()),
            generation: Some(1),
            approval: None.map(str::to_owned),
            mode: None.map(str::to_owned),
            detail: json!({}),
            ..Mark::default()
        },
    );
    let rejected = s.begin(info("c"), &json!({}));
    s.finish(&rejected, fin("denied"), Err(("RateLimited", "slow")));
    s.flush();
    let l = s
        .list(&CallFilter {
            workspace: Some("ws-a".into()),
            ..filter()
        })
        .unwrap();
    let tools: Vec<&str> = l["calls"]
        .as_array()
        .unwrap()
        .iter()
        .map(|c| c["tool"].as_str().unwrap())
        .collect();
    assert!(tools.contains(&"a") && tools.contains(&"c") && !tools.contains(&"b"));
    let (ev, _, _) = s.events_after(0, 100, Some("ws-a")).unwrap();
    assert!(ev.iter().all(|e| e["call"]["workspace"] != "ws-b"));
}

#[test]
fn ttl_and_count_retention_evict_oldest_finished_only() {
    let d = tempfile::tempdir().unwrap();
    let s = open(d.path());
    s.set_policy(&json!({"maxCalls": 100})).unwrap();
    for _ in 0..130 {
        let x = s.begin(info("a"), &json!({}));
        s.finish(&x, fin("completed"), Ok(&json!({"content": []})));
    }
    let keep = s.begin(info("running"), &json!({}));
    s.sweep().unwrap();
    s.flush();
    let l = s.list(&filter()).unwrap();
    assert_eq!(l["total"], 100);
    assert!(s.get(&keep).unwrap().is_some(), "open calls are protected");
    // Newest finished calls survive.
    let newest = &l["calls"][1];
    assert_eq!(newest["tool"], "a");
}

#[test]
fn payload_cap_marks_capped_and_pages_are_valid_utf8() {
    let d = tempfile::tempdir().unwrap();
    let s = open(d.path());
    s.set_policy(&json!({"maxPayloadBytes": 1024})).unwrap();
    let big = "é".repeat(2000);
    let span = s.begin(info("read_file"), &json!({}));
    s.finish(
        &span,
        fin("completed"),
        Ok(&json!({"content": [{"type": "text", "text": big}]})),
    );
    s.flush();
    let g = s.get(&span).unwrap().unwrap();
    assert_eq!(g["call"]["output"]["state"], "capped");
    let out = payload(&s, &span, "output");
    assert!(out.len() <= 1024 && !out.contains('\u{fffd}'));
}

#[test]
fn corrupt_database_is_quarantined_not_deleted() {
    let d = tempfile::tempdir().unwrap();
    {
        let s = open(d.path());
        s.begin(info("a"), &json!({}));
        s.flush();
    }
    std::thread::sleep(std::time::Duration::from_millis(500)); // the first store's writer thread closes its files
    std::fs::write(
        d.path().join("trace.db"),
        b"this is not a database at all, just bytes",
    )
    .unwrap();
    for ext in ["-wal", "-shm"] {
        let _ = std::fs::remove_file(d.path().join(format!("trace.db{ext}")));
    }
    let s = open(d.path());
    assert_eq!(s.health()["recoveredFromCorruption"], true);
    assert!(std::fs::read_dir(d.path()).unwrap().any(|e| {
        e.unwrap()
            .file_name()
            .to_string_lossy()
            .contains(".corrupt-")
    }));
    let x = s.begin(info("after"), &json!({}));
    s.flush();
    assert!(s.get(&x).unwrap().is_some());
}

fn set_aside(dir: &std::path::Path) -> Vec<String> {
    std::fs::read_dir(dir)
        .unwrap()
        .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
        .filter(|n| n.contains(".corrupt-"))
        .collect()
}

/// Waits until the first store's writer and checker have closed their files.
fn closed_files() {
    std::thread::sleep(std::time::Duration::from_millis(500));
}

#[test]
fn a_database_that_is_only_locked_is_not_set_aside() {
    let d = tempfile::tempdir().unwrap();
    open(d.path()).flush();
    closed_files();
    let holder = rusqlite::Connection::open(d.path().join("trace.db")).unwrap();
    holder
        .execute_batch("PRAGMA locking_mode=EXCLUSIVE; CREATE TABLE held(x);")
        .unwrap();
    assert!(
        TraceStore::open(&Config {
            dir: d.path().to_path_buf()
        })
        .is_err()
    );
    assert!(set_aside(d.path()).is_empty());
}

#[test]
fn damage_found_beside_the_store_is_reported_and_set_aside_at_the_next_start() {
    let d = tempfile::tempdir().unwrap();
    {
        let s = open(d.path());
        for _ in 0..40 {
            s.begin(info("a"), &json!({"text": "x ".repeat(2000)}));
        }
        s.flush();
    }
    closed_files();
    // Break one page of the payload file: nothing the start reads.
    let path = d.path().join("trace-payload.db");
    let mut bytes = std::fs::read(&path).unwrap();
    let page = usize::from(u16::from_be_bytes([bytes[16], bytes[17]]));
    let at = bytes.len() - page;
    bytes[at..].fill(0xAB);
    std::fs::write(&path, bytes).unwrap();
    {
        let s = open(d.path());
        assert_eq!(s.health()["recoveredFromCorruption"], false);
        for _ in 0..200 {
            if s.health()["state"] == "degraded" && d.path().join("damaged").exists() {
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(20));
        }
        assert_eq!(s.health()["state"], "degraded");
        assert!(d.path().join("damaged").exists());
    }
    closed_files();
    let s = open(d.path());
    assert_eq!(s.health()["recoveredFromCorruption"], true);
    assert_eq!(s.health()["state"], "ok");
    assert!(!set_aside(d.path()).is_empty());
    assert!(!d.path().join("damaged").exists());
}

#[test]
fn set_aside_copies_go_with_a_clear_of_everything_and_with_their_age() {
    let d = tempfile::tempdir().unwrap();
    let s = open(d.path());
    s.flush(); // the sweep at start is over
    let old = d.path().join("trace-payload.db.corrupt-1000");
    let new = d.path().join(format!(
        "trace.db.corrupt-{}",
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_millis()
    ));
    let other = d.path().join("notes.corrupt-1000");
    for f in [&old, &new, &other] {
        std::fs::write(f, b"x").unwrap();
    }
    assert_eq!(s.sweep().unwrap()["removedCopies"], 1);
    assert!(!old.exists() && new.exists(), "only the expired copy goes");
    s.clear(ClearScope::Workspace("ws".into())).unwrap();
    assert!(new.exists(), "a workspace's history is not all of it");
    let r = s.clear(ClearScope::All).unwrap();
    assert_eq!(
        (r["removedCopies"].clone(), r["keptCopies"].clone()),
        (json!(1), json!(0))
    );
    assert!(!new.exists() && other.exists());
}

#[test]
fn an_error_of_a_call_without_content_keeps_the_code_only() {
    let d = tempfile::tempdir().unwrap();
    let s = open(d.path());
    let mut i = info("browser");
    i.sensitive = true;
    let withheld = s.begin(i, &json!({}));
    let mut f = fin("failed");
    f.sensitive = true;
    s.finish(&withheld, f, Err(("ScriptError", "page says hunter2")));
    s.set_policy(&json!({"mode": "metadata_only"})).unwrap();
    let bare = s.begin(info("read_file"), &json!({}));
    s.finish(
        &bare,
        fin("failed"),
        Err(("NotFound", "no file salaries.csv")),
    );
    s.flush();
    for (span, code) in [(&withheld, "ScriptError"), (&bare, "NotFound")] {
        let text = payload(&s, span, "error");
        assert_eq!(
            serde_json::from_str::<Value>(&text).unwrap(),
            json!({"code": code})
        );
    }
}

#[test]
fn lost_events_are_counted_in_full_when_batches_failed_to_commit() {
    let d = tempfile::tempdir().unwrap();
    let s = open(d.path());
    s.flush();
    let other = rusqlite::Connection::open(d.path().join("trace.db")).unwrap();
    other
        .execute_batch(
            "CREATE TRIGGER fail_calls BEFORE INSERT ON calls BEGIN SELECT RAISE(ABORT, 'full'); END;",
        )
        .unwrap();
    for _ in 0..2 {
        s.begin(info("a"), &json!({}));
        s.flush();
    }
    other.execute_batch("DROP TRIGGER fail_calls;").unwrap();
    s.begin(info("b"), &json!({}));
    s.flush();
    let reported: u64 = other
        .prepare("SELECT detail FROM events WHERE type='capture.gap'")
        .unwrap()
        .query_map([], |r| r.get::<_, String>(0))
        .unwrap()
        .map(|d| {
            serde_json::from_str::<Value>(&d.unwrap()).unwrap()["dropped"]
                .as_u64()
                .unwrap()
        })
        .sum();
    assert_eq!(json!(reported), s.health()["dropped"]);
}

#[test]
fn waiting_payloads_are_bounded_in_bytes_and_the_calls_are_kept() {
    let d = tempfile::tempdir().unwrap();
    let s = open(d.path());
    s.set_policy(&json!({"maxPayloadBytes": 1024 * 1024}))
        .unwrap();
    let busy = Arc::new(Mutex::new(()));
    let gate = Arc::clone(&busy);
    // The listener runs on the writer: while it is held, nothing leaves the queue.
    s.set_listener(Arc::new(move |_| drop(gate.lock())));
    let held = busy.lock().unwrap();
    s.begin(info("first"), &json!({}));
    let big = json!("x ".repeat(512 * 1024));
    let spans: Vec<String> = (0..40).map(|_| s.begin(info("big"), &big)).collect();
    drop(held);
    s.flush();
    let states: Vec<String> = spans
        .iter()
        .map(|span| {
            s.get(span).unwrap().expect("the call is kept")["call"]["input"]["state"]
                .as_str()
                .unwrap()
                .to_owned()
        })
        .collect();
    let dropped = states
        .iter()
        .filter(|s| *s == "dropped_backpressure")
        .count();
    assert!((1..40).contains(&dropped), "{states:?}");
    // The budget comes back once the writer is through.
    let next = s.begin(info("after"), &big);
    s.flush();
    assert_ne!(
        s.get(&next).unwrap().unwrap()["call"]["input"]["state"],
        "dropped_backpressure"
    );
}

#[test]
fn large_payloads_are_swept_to_the_quota_before_many_calls_arrive() {
    let d = tempfile::tempdir().unwrap();
    let s = open(d.path());
    s.set_policy(&json!({"maxBytes": 8 * 1024 * 1024, "maxPayloadBytes": 1024 * 1024}))
        .unwrap();
    let big = json!("x ".repeat(512 * 1024));
    for _ in 0..12 {
        let span = s.begin(info("big"), &big);
        s.finish(&span, fin("completed"), Ok(&json!({"content": []})));
        s.flush();
    }
    let h = s.health();
    let used = h["indexBytes"].as_u64().unwrap() + h["payloadBytes"].as_u64().unwrap();
    assert!(used <= 8 * 1024 * 1024, "{used}");
}

#[test]
fn a_search_also_matches_the_callers_it_is_given() {
    let d = tempfile::tempdir().unwrap();
    let s = open(d.path());
    let mut i = info("read_file");
    i.principal = "oauth:abc".into();
    s.begin(i, &json!({}));
    s.begin(info("read_file"), &json!({}));
    s.flush();
    let f = CallFilter {
        text: Some("Claude".into()),
        text_principals: vec!["oauth:abc".into()],
        status: Some("running".into()),
        ..filter()
    };
    let page = s.list(&f).unwrap();
    assert_eq!(page["total"], 1);
    assert_eq!(page["calls"][0]["principal"], "oauth:abc");
}

#[cfg(unix)]
#[test]
fn symlinked_directory_is_refused() {
    let d = tempfile::tempdir().unwrap();
    let real = d.path().join("real");
    std::fs::create_dir(&real).unwrap();
    let link = d.path().join("link");
    std::os::unix::fs::symlink(&real, &link).unwrap();
    assert!(TraceStore::open(&Config { dir: link }).is_err());
}

#[test]
fn export_has_a_manifest_and_payloads_only_on_request() {
    let d = tempfile::tempdir().unwrap();
    let s = open(d.path());
    let span = s.begin(info("run_command"), &json!({"command": "ls"}));
    s.finish(
        &span,
        fin("completed"),
        Ok(&json!({"content": [{"type": "text", "text": "ok"}]})),
    );
    s.flush();
    let e = s.export(&filter(), true, None).unwrap();
    assert!(e["nextCursor"].is_null());
    assert_eq!(e["manifest"]["count"], 1);
    assert_eq!(e["manifest"]["includesPayloads"], true);
    assert_eq!(e["calls"][0]["payloads"].as_array().unwrap().len(), 2);
    let none = s.export(&filter(), false, None).unwrap();
    assert!(none["calls"][0].get("payloads").is_none());
}

#[test]
fn export_pages_stay_small_and_together_hold_every_byte() {
    let d = tempfile::tempdir().unwrap();
    let s = open(d.path());
    s.set_policy(&json!({"mode": "debug", "debugMinutes": 5}))
        .unwrap();
    // The control characters grow six times as JSON: this one payload fills several pages.
    let long = "é\u{1}\"line\"\n".repeat(60_000);
    let mut spans = Vec::new();
    for text in ["first", &long, "last"] {
        let span = s.begin(info("a"), &json!({"n": 1}));
        s.finish(&span, fin("completed"), Ok(&json!(text)));
        spans.insert(0, span);
    }
    s.flush();
    let mut texts: Vec<(String, String)> = Vec::new();
    let (mut from, mut pages) = (None, 0);
    let manifest = loop {
        let page = s.export(&filter(), true, from.take()).unwrap();
        assert!(page.to_string().len() < 600 * 1024);
        pages += 1;
        for call in page["calls"].as_array().unwrap() {
            let span = call["spanId"].as_str().unwrap();
            if texts.last().is_none_or(|(last, _)| last != span) {
                texts.push((span.to_owned(), String::new()));
            }
            for p in call["payloads"].as_array().unwrap() {
                if p["kind"] == "output" {
                    texts.last_mut().unwrap().1 += p["text"].as_str().unwrap();
                }
            }
        }
        match serde_json::from_value(page["nextCursor"].clone()).unwrap() {
            Some(next) => from = Some(next),
            None => break page["manifest"].clone(),
        }
    };
    assert!(pages > 2, "{pages}");
    assert_eq!(manifest["count"], 3);
    let want: Vec<(String, String)> = spans
        .into_iter()
        .zip(["last", &long, "first"].map(str::to_owned))
        .collect();
    assert!(texts == want, "a payload was lost, repeated or reordered");
}

#[test]
fn an_export_does_not_go_on_after_the_history_was_cleared() {
    let d = tempfile::tempdir().unwrap();
    let s = open(d.path());
    let big = "x".repeat(200_000);
    for _ in 0..4 {
        let span = s.begin(info("a"), &json!({}));
        s.finish(&span, fin("completed"), Ok(&json!(big)));
    }
    s.flush();
    let page = s.export(&filter(), true, None).unwrap();
    let next = serde_json::from_value(page["nextCursor"].clone()).unwrap();
    s.clear(ClearScope::All).unwrap();
    assert!(s.export(&filter(), true, Some(next)).is_err());
}

#[test]
fn policy_rejects_unknown_fields_and_debug_expires() {
    let d = tempfile::tempdir().unwrap();
    let s = open(d.path());
    assert!(s.set_policy(&json!({"nope": 1})).is_err());
    assert!(s.set_policy(&json!({"ttlDays": "x"})).is_err());
    let p = s
        .set_policy(&json!({"mode": "debug", "debugMinutes": 5}))
        .unwrap();
    assert!(p.debug_expires_ms.is_some());
    let h = s.health();
    assert_eq!(h["policy"]["mode"], "debug");
    assert_eq!(h["state"], "ok");
}

#[test]
fn storage_failure_degrades_capture_visibly_and_never_blocks_the_caller() {
    let d = tempfile::tempdir().unwrap();
    let s = open(d.path());
    let ok = s.begin(info("before"), &json!({}));
    s.flush();
    assert!(s.get(&ok).unwrap().is_some());
    // Force an INSERT failure without destroying the schema (which SQLite may reprepare
    // differently on Windows depending on the active writer connection).
    let other = rusqlite::Connection::open(d.path().join("trace.db")).unwrap();
    other.execute_batch("CREATE TRIGGER fail_new_calls BEFORE INSERT ON calls BEGIN SELECT RAISE(FAIL, 'simulated storage failure'); END; CREATE TRIGGER fail_new_events BEFORE INSERT ON events BEGIN SELECT RAISE(FAIL, 'simulated storage failure'); END;").unwrap();
    drop(other);
    let t = std::time::Instant::now();
    // A cached SQLite statement may survive the cross-connection schema change
    // for one batch on busy Windows runners; exercise subsequent fresh batches.
    for _ in 0..10 {
        let span = s.begin(info("during"), &json!({"x": 1}));
        s.finish(&span, fin("completed"), Ok(&json!({"content": []})));
        s.flush();
        if s.health()["state"] == "degraded" {
            break;
        }
    }
    assert!(
        t.elapsed() < std::time::Duration::from_secs(5),
        "the caller is never held by storage"
    );
    let h = s.health();
    assert_eq!(h["state"], "degraded");
    assert!(h["dropped"].as_u64().unwrap() >= 1);
    assert!(h["lastError"].is_string());
    assert!(
        !h["lastError"].as_str().unwrap().contains("trace.db"),
        "no paths in diagnostics"
    );
}

#[test]
#[ignore = "measurement, run by hand: cargo test -p codemcp-trace --test store -- --ignored --nocapture"]
fn measure_throughput_and_growth() {
    let d = tempfile::tempdir().unwrap();
    let s = open(d.path());
    let big = "x".repeat(64 * 1024);
    let t = std::time::Instant::now();
    let mut enqueue_max = std::time::Duration::ZERO;
    for i in 0..3000 {
        let e = std::time::Instant::now();
        let span = s.begin(info("read_file"), &json!({"path": format!("src/f{i}.ts")}));
        s.finish(
            &span,
            fin("completed"),
            Ok(&json!({"content": [{"type": "text", "text": big}]})),
        );
        enqueue_max = enqueue_max.max(e.elapsed());
    }
    let enqueued = t.elapsed();
    s.flush();
    let committed = t.elapsed();
    let h = s.health();
    let q = std::time::Instant::now();
    let page = s
        .list(&CallFilter {
            text: Some("f2999".into()),
            ..filter()
        })
        .unwrap();
    let search = q.elapsed();
    println!(
        "calls=3000 payload=64KiB enqueue_total={enqueued:?} worst_single_enqueue={enqueue_max:?} commit_total={committed:?} indexBytes={} payloadBytes={} dropped={} search={search:?} hit={}",
        h["indexBytes"], h["payloadBytes"], h["dropped"], page["total"]
    );
}

#[test]
fn health_reports_real_storage_use() {
    let d = tempfile::tempdir().unwrap();
    let s = open(d.path());
    let span = s.begin(info("read_file"), &json!({"p": "x".repeat(10_000)}));
    s.finish(
        &span,
        fin("completed"),
        Ok(&json!({"content": [{"type": "text", "text": "y".repeat(50_000)}]})),
    );
    s.flush();
    let h = s.health();
    assert!(h["indexBytes"].as_u64().unwrap() > 0, "{h}");
    assert!(h["payloadBytes"].as_u64().unwrap() >= 50_000, "{h}");
}

#[test]
fn byte_quota_evicts_oldest_finished_calls_first() {
    let d = tempfile::tempdir().unwrap();
    let s = open(d.path());
    s.set_policy(&json!({"maxBytes": 8 * 1024 * 1024})).unwrap();
    let body = "z".repeat(200 * 1024);
    let mut spans = Vec::new();
    for _ in 0..60 {
        let span = s.begin(info("read_file"), &json!({}));
        s.finish(
            &span,
            fin("completed"),
            Ok(&json!({"content": [{"type": "text", "text": body}]})),
        );
        spans.push(span);
    }
    s.flush();
    s.sweep().unwrap();
    let h = s.health();
    let used = h["indexBytes"].as_u64().unwrap() + h["payloadBytes"].as_u64().unwrap();
    assert!(used <= 8 * 1024 * 1024, "{used}");
    assert!(s.get(&spans[0]).unwrap().is_none(), "the oldest went first");
    assert!(
        s.get(spans.last().unwrap()).unwrap().is_some(),
        "the newest stays"
    );
}

#[test]
fn ttl_removes_old_finished_calls_but_not_old_running_ones() {
    let d = tempfile::tempdir().unwrap();
    let s = open(d.path());
    let old = s.begin(info("old"), &json!({}));
    s.finish(&old, fin("completed"), Ok(&json!({"content": []})));
    let open_call = s.begin(info("still-open"), &json!({}));
    let fresh = s.begin(info("fresh"), &json!({}));
    s.finish(&fresh, fin("completed"), Ok(&json!({"content": []})));
    s.flush();
    // Age the first call by 40 days and the open one too (an open call is protected whatever its age).
    let other = rusqlite::Connection::open(d.path().join("trace.db")).unwrap();
    let forty_days_ms = 40_i64 * 86_400_000;
    other
        .execute("UPDATE calls SET started_ms = started_ms - ?1, finished_ms = CASE WHEN finished_ms IS NULL THEN NULL ELSE finished_ms - ?1 END WHERE span_id IN (?2, ?3)", rusqlite::params![forty_days_ms, old, open_call])
        .unwrap();
    s.set_policy(&json!({"ttlDays": 30})).unwrap();
    s.sweep().unwrap();
    assert!(s.get(&old).unwrap().is_none(), "past the TTL");
    assert!(
        s.get(&open_call).unwrap().is_some(),
        "an open call is never swept"
    );
    assert!(s.get(&fresh).unwrap().is_some());
    assert!(
        s.payload_page(&old, "input", 0, 10, None)
            .unwrap()
            .is_none(),
        "its payload went with it"
    );
}

#[test]
fn a_started_resource_is_a_link_on_the_finished_call() {
    let d = tempfile::tempdir().unwrap();
    let s = open(d.path());
    let span = s.begin(info("process_start"), &json!({"command": "sleep"}));
    let mut f = fin("completed");
    f.resource_id = Some("proc-7".into());
    s.finish(&span, f, Ok(&json!({"content": []})));
    s.flush();
    let g = s.get(&span).unwrap().unwrap();
    assert_eq!(g["call"]["status"], "completed", "the call is over");
    assert_eq!(
        g["call"]["resourceId"], "proc-7",
        "the resource is named, not claimed finished"
    );
    let (ev, _, _) = s.events_after(0, 50, None).unwrap();
    assert!(ev.iter().any(|e| e["call"]["resourceId"] == "proc-7"));
}

#[test]
fn a_store_written_before_a_column_existed_is_upgraded_in_place_without_losing_rows() {
    let d = tempfile::tempdir().unwrap();
    let kept;
    {
        let s = open(d.path());
        kept = s.begin(info("old-call"), &json!({"a": 1}));
        s.finish(&kept, fin("completed"), Ok(&json!({"content": []})));
        s.flush();
    }
    std::thread::sleep(std::time::Duration::from_millis(500)); // the first store's writer thread closes its files
    rusqlite::Connection::open(d.path().join("trace.db"))
        .unwrap()
        .execute_batch("ALTER TABLE calls DROP COLUMN resource_id;")
        .unwrap();
    let s = open(d.path());
    assert_eq!(s.get(&kept).unwrap().unwrap()["call"]["tool"], "old-call");
    let span = s.begin(info("new-call"), &json!({}));
    let mut f = fin("completed");
    f.resource_id = Some("proc-2".into());
    s.finish(&span, f, Ok(&json!({"content": []})));
    s.flush();
    assert_eq!(
        s.get(&span).unwrap().unwrap()["call"]["resourceId"],
        "proc-2"
    );
    assert_eq!(s.list(&filter()).unwrap()["total"], 2);
}
