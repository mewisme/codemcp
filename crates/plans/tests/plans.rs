//! Plan store behaviour on real SQLite files.
#![allow(missing_docs)]

use codemcp_plans::*;
use serde_json::{Value, json};
use std::path::PathBuf;

fn dir(name: &str) -> PathBuf {
    let d = std::env::temp_dir().join(format!(
        "cm-plan-{name}-{}-{}",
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
    let p = dir(name).join("plans.sqlite");
    (Store::open(&p, "ws1:abc").unwrap(), p)
}

fn asst(s: &Store, m: &str, mut a: Value) -> Result<Value, PlanError> {
    a["_actor"] = json!("assistant");
    dispatch(s, m, &a, "agent-1")
}
fn user(s: &Store, m: &str, mut a: Value) -> Result<Value, PlanError> {
    a["_actor"] = json!("user");
    dispatch(s, m, &a, "ignored")
}

const BODY: &str = "## 1. Goal\nx\n## 2. Decisions\n## 3. Design\n## 4. Impact map\n## 5. Implementation steps\ns1 s2\n## 6. Verification\n## 7. Risks\n## 8. Unknowns\n## 9. Sources\n";

fn step(id: &str, deps: &[&str]) -> Value {
    json!({"id": id, "title": id, "dependsOn": deps, "acceptanceCriteria": ["ok"],
        "verification": [{"type": "manual", "value": "look"}]})
}
fn ledger(steps: Vec<Value>) -> Value {
    json!({"goal": {"text": "g", "successCriteria": ["c"]}, "steps": steps})
}
fn create(s: &Store, steps: Vec<Value>) -> String {
    let r = asst(
        s,
        "create",
        json!({"title": "T", "body": BODY, "ledger": ledger(steps)}),
    )
    .unwrap();
    r["plan"]["planId"].as_str().unwrap().to_owned()
}

/// Submits the head and approves it as the user; returns the approve pins.
fn approve(s: &Store, id: &str) -> Value {
    let r = asst(s, "read", json!({"planId": id})).unwrap();
    let sub = asst(
        s,
        "submit",
        json!({"planId": id, "expectedRevision": r["revision"], "expectedLedgerVersion": r["ledgerVersion"]}),
    )
    .unwrap();
    let pins = json!({"planId": id, "bodyRevision": sub["revision"], "bodyHash": sub["bodyHash"],
        "ledgerVersion": sub["ledgerVersion"], "ledgerHash": sub["ledgerHash"]});
    user(s, "approve", pins.clone()).unwrap();
    pins
}

fn err_code(r: Result<Value, PlanError>) -> String {
    r.unwrap_err().code().to_owned()
}

#[test]
fn create_read_and_hashes() {
    let (s, _) = store("create");
    let r = asst(&s, "create", json!({"title": " T ", "body": BODY})).unwrap();
    assert_eq!(r["revision"], 1);
    assert_eq!(r["ledgerVersion"], 1);
    assert_eq!(r["plan"]["title"], "T");
    assert_eq!(r["plan"]["status"], "draft");
    assert_eq!(r["bodyHash"], sha256_hex(BODY.as_bytes()));
    assert_eq!(r["bodyBytes"], BODY.len());
    assert!(r["ledgerHash"].as_str().unwrap().starts_with("sha256:"));
    assert_eq!(r["plan"]["createdBy"], "agent-1");
}

#[test]
fn canonical_hash_ignores_key_order() {
    let a = Ledger::from_value(&json!({"goal": {"text": "g"}, "steps": []})).unwrap();
    let b: Ledger =
        serde_json::from_str(r#"{"steps":[],"goal":{"successCriteria":[],"text":"g"}}"#).unwrap();
    assert_eq!(a.hash(), b.hash());
    let mut out = String::new();
    canonical(&json!({"b": [1, {"z": 1, "a": 2}], "a": "x"}), &mut out);
    assert_eq!(out, r#"{"a":"x","b":[1,{"a":2,"z":1}]}"#);
}

#[test]
fn cas_conflicts_and_immutability() {
    let (s, path) = store("cas");
    let id = create(&s, vec![]);
    let r = asst(
        &s,
        "update",
        json!({"planId": id, "expectedRevision": 1, "body": "v2"}),
    )
    .unwrap();
    assert_eq!(r["revision"], 2);
    let e = asst(
        &s,
        "update",
        json!({"planId": id, "expectedRevision": 1, "body": "v3"}),
    )
    .unwrap_err();
    assert_eq!(e, PlanError::Conflict("stale: head is revision 2".into()));
    assert_eq!(e.code(), "Conflict");
    let e = asst(
        &s,
        "update",
        json!({"planId": id, "expectedRevision": 2, "body": "v2"}),
    )
    .unwrap_err();
    assert_eq!(e, PlanError::Invalid("no change".into()));
    // Old revision still has its original bytes.
    let old = asst(&s, "read", json!({"planId": id, "revision": 1})).unwrap();
    assert_eq!(old["body"], BODY);
    // Ledger CAS.
    let e = asst(
        &s,
        "ledger_update",
        json!({"planId": id, "expectedLedgerVersion": 5, "set": {"steps": []}}),
    )
    .unwrap_err();
    assert_eq!(e.code(), "Conflict");
    // Raw SQL cannot rewrite history.
    let c = rusqlite::Connection::open(&path).unwrap();
    assert!(c.execute("UPDATE revisions SET body='x'", []).is_err());
    assert!(
        c.execute("UPDATE ledger_versions SET ledger='{}'", [])
            .is_err()
    );
}

#[test]
fn patch_requires_unique_find() {
    let (s, _) = store("patch");
    let id = create(&s, vec![]);
    let e = asst(
        &s,
        "patch",
        json!({"planId": id, "expectedRevision": 1,
        "edits": [{"find": "## ", "replace": "# "}]}),
    )
    .unwrap_err();
    assert!(e.to_string().contains("edit 0"), "{e}");
    let e = asst(
        &s,
        "patch",
        json!({"planId": id, "expectedRevision": 1,
        "edits": [{"find": "Goal", "replace": "Aim"}, {"find": "nope", "replace": "x"}]}),
    )
    .unwrap_err();
    assert!(e.to_string().contains("edit 1"), "{e}");
    let r = asst(
        &s,
        "patch",
        json!({"planId": id, "expectedRevision": 1,
        "edits": [{"find": "## ", "replace": "# ", "all": true}]}),
    )
    .unwrap();
    assert_eq!(r["revision"], 2);
    assert!(!r["body"].as_str().unwrap().contains("## "));
}

#[test]
fn step_graph_lint() {
    let (s, _) = store("graph");
    let cases = [
        (vec![step("a", &[]), step("a", &[])], "step_id_duplicate"),
        (vec![step("a", &["zz"])], "step_dependency_missing"),
        (
            vec![step("a", &["b"]), step("b", &["c"]), step("c", &["a"])],
            "step_cycle",
        ),
        (vec![step("a", &["a"])], "step_cycle"),
    ];
    for (steps, code) in cases {
        let id = create(&s, steps.clone());
        let l = asst(&s, "lint", json!({"planId": id})).unwrap();
        assert_eq!(l["ok"], false);
        assert!(
            l["errors"]
                .as_array()
                .unwrap()
                .iter()
                .any(|f| f["code"] == code),
            "{code}: {l}"
        );
        let e = asst(
            &s,
            "submit",
            json!({"planId": id, "expectedRevision": 1, "expectedLedgerVersion": 1}),
        )
        .unwrap_err();
        assert_eq!(e.code(), "InvalidRequest");
        assert!(e.to_string().contains(code));
    }
    let id = create(&s, vec![step("s1", &[]), step("s2", &["s1"])]);
    let l = asst(&s, "lint", json!({"planId": id})).unwrap();
    assert_eq!(l["ok"], true, "{l}");
}

#[test]
fn lint_warnings() {
    let (s, _) = store("warn");
    let r = asst(
        &s,
        "create",
        json!({"title": "T", "body": "## Goal\nonly\n", "ledger": {
        "lockedDecisions": [{"id": "d1", "decision": "x"}],
        "openItems": [{"id": "o1", "text": "q?", "blocking": true}],
        "risks": [{"risk": "r"}],
        "assumptions": [{"text": "a", "tag": "I"}],
        "sources": [{"tag": "M"}],
        "steps": [{"id": "ghost", "title": "t"}]}}),
    )
    .unwrap();
    let id = r["plan"]["planId"].as_str().unwrap();
    let l = asst(&s, "lint", json!({"planId": id})).unwrap();
    assert_eq!(l["ok"], true);
    let codes: Vec<&str> = l["warnings"]
        .as_array()
        .unwrap()
        .iter()
        .map(|f| f["code"].as_str().unwrap())
        .collect();
    for c in [
        "section_missing",
        "open_blocking",
        "decision_no_why",
        "decision_no_alternatives",
        "risk_no_mitigation",
        "step_no_verification",
        "step_no_acceptance",
        "source_no_url_or_date",
        "claim_only_inferred",
        "step_not_in_body",
        "goal_empty",
    ] {
        assert!(codes.contains(&c), "missing {c} in {codes:?}");
    }
    assert_eq!(codes.iter().filter(|c| **c == "section_missing").count(), 8);
    let st = asst(&s, "status", json!({"planId": id})).unwrap();
    assert_eq!(st["line"], "Locked: 1 | Open: 1 (blocking: 1) | Next: q?");
}

#[test]
fn submit_approve_flow_and_snapshot_survives_edits() {
    let (s, _) = store("approve");
    let id = create(&s, vec![step("s1", &[]), step("s2", &["s1"])]);
    let st = asst(&s, "status", json!({"planId": id})).unwrap();
    assert_eq!(st["next"], "submit for review");
    let pins = approve(&s, &id);
    let r = asst(&s, "read", json!({"planId": id, "revision": "approved"})).unwrap();
    assert_eq!(r["plan"]["status"], "approved");
    assert_eq!(r["plan"]["approved"]["approvedBy"], "user");
    assert_eq!(r["bodyHash"], pins["bodyHash"]);
    // A later edit: draft again, snapshot untouched, newer draft flagged.
    asst(
        &s,
        "update",
        json!({"planId": id, "expectedRevision": 1, "body": "changed"}),
    )
    .unwrap();
    asst(
        &s,
        "ledger_update",
        json!({"planId": id, "expectedLedgerVersion": 1, "set": {"steps": []}}),
    )
    .unwrap();
    let r = asst(&s, "read", json!({"planId": id, "revision": "approved"})).unwrap();
    assert_eq!(r["body"], BODY);
    assert_eq!(r["bodyHash"], pins["bodyHash"]);
    assert_eq!(r["ledgerHash"], pins["ledgerHash"]);
    assert_eq!(r["ledger"]["steps"].as_array().unwrap().len(), 2);
    assert_eq!(r["plan"]["status"], "draft");
    assert_eq!(r["plan"]["hasNewerDraft"], true);
    assert_eq!(r["plan"]["approved"]["revision"], 1);
    assert_eq!(r["plan"]["progress"], json!({"done": 0, "total": 2}));
}

#[test]
fn approve_mismatch_and_edit_after_submit() {
    let (s, _) = store("mismatch");
    let id = create(&s, vec![step("s1", &[])]);
    let sub = asst(
        &s,
        "submit",
        json!({"planId": id, "expectedRevision": 1, "expectedLedgerVersion": 1}),
    )
    .unwrap();
    assert_eq!(sub["status"], "in_review");
    let good = json!({"planId": id, "bodyRevision": 1, "bodyHash": sub["bodyHash"],
        "ledgerVersion": 1, "ledgerHash": sub["ledgerHash"]});
    for (k, v) in [
        ("bodyHash", json!("sha256:bad")),
        ("ledgerHash", json!("sha256:bad")),
        ("bodyRevision", json!(2)),
        ("ledgerVersion", json!(2)),
    ] {
        let mut bad = good.clone();
        bad[k] = v;
        let e = user(&s, "approve", bad).unwrap_err();
        assert_eq!(
            e,
            PlanError::Conflict("the plan changed since it was submitted; review again".into()),
            "{k}"
        );
    }
    // Editing after submit drops the review; approving the old pins fails.
    asst(
        &s,
        "update",
        json!({"planId": id, "expectedRevision": 1, "body": "new"}),
    )
    .unwrap();
    assert_eq!(err_code(user(&s, "approve", good.clone())), "Conflict");
    let r = asst(&s, "read", json!({"planId": id})).unwrap();
    assert_eq!(r["plan"]["status"], "draft");
    // Withdraw path.
    let sub = asst(
        &s,
        "submit",
        json!({"planId": id, "expectedRevision": 2, "expectedLedgerVersion": 1}),
    )
    .unwrap();
    assert_eq!(
        asst(&s, "withdraw", json!({"planId": id})).unwrap()["plan"]["status"],
        "draft"
    );
    assert_eq!(
        err_code(user(
            &s,
            "approve",
            json!({"planId": id, "bodyRevision": 2, "bodyHash": sub["bodyHash"],
        "ledgerVersion": 1, "ledgerHash": sub["ledgerHash"]})
        )),
        "Conflict"
    );
    // Reject with comment.
    asst(
        &s,
        "submit",
        json!({"planId": id, "expectedRevision": 2, "expectedLedgerVersion": 1}),
    )
    .unwrap();
    user(&s, "reject", json!({"planId": id, "comment": "no"})).unwrap();
    let c = asst(&s, "comments", json!({"planId": id})).unwrap();
    assert_eq!(c["comments"][0]["text"], "no");
    assert_eq!(c["comments"][0]["author"], "user");
}

#[test]
fn actor_enforcement() {
    let (s, _) = store("actor");
    let id = create(&s, vec![step("s1", &[])]);
    asst(
        &s,
        "ledger_update",
        json!({"planId": id, "expectedLedgerVersion": 1, "set": {"lockedDecisions":
        [{"id": "d1", "decision": "x", "why": "y", "rejectedAlternatives": ["z"]}]}}),
    )
    .unwrap();
    let forbidden = |r: Result<Value, PlanError>| {
        let e = r.unwrap_err();
        assert_eq!(e, PlanError::Forbidden);
        assert_eq!(e.code(), "InvalidRequest");
        assert!(e.to_string().contains("reserved for the user"));
    };
    for (m, a) in [
        (
            "approve",
            json!({"planId": id, "bodyRevision": 1, "bodyHash": "x", "ledgerVersion": 1, "ledgerHash": "x"}),
        ),
        ("reject", json!({"planId": id})),
        (
            "lock_decision",
            json!({"planId": id, "expectedLedgerVersion": 2, "decisionId": "d1"}),
        ),
        (
            "user_edit",
            json!({"planId": id, "expectedRevision": 1, "body": "x"}),
        ),
        ("purge", json!({"planId": id})),
        ("restore_approved", json!({"planId": id})),
    ] {
        forbidden(asst(&s, m, a.clone()));
        // Omitting the actor is the same as an assistant.
        forbidden(dispatch(&s, m, &a, "p"));
    }
    // Assistant cannot submit a user decision, in create or ledger_update.
    let user_dec = json!([{"id": "d2", "decision": "x", "source": "user"}]);
    forbidden(asst(
        &s,
        "create",
        json!({"title": "T", "body": "b", "ledger": {"lockedDecisions": user_dec}}),
    ));
    forbidden(asst(
        &s,
        "ledger_update",
        json!({"planId": id, "expectedLedgerVersion": 2, "set": {"lockedDecisions": user_dec}}),
    ));
    // The user locks; the assistant can neither drop nor rewrite it, but can keep it unchanged.
    user(
        &s,
        "lock_decision",
        json!({"planId": id, "expectedLedgerVersion": 2, "decisionId": "d1"}),
    )
    .unwrap();
    forbidden(asst(
        &s,
        "ledger_update",
        json!({"planId": id, "expectedLedgerVersion": 3, "set": {"lockedDecisions": []}}),
    ));
    let cur = asst(&s, "read", json!({"planId": id})).unwrap()["ledger"]["lockedDecisions"].clone();
    assert_eq!(cur[0]["source"], "user");
    let mut changed = cur.clone();
    changed[0]["decision"] = json!("other");
    forbidden(asst(
        &s,
        "ledger_update",
        json!({"planId": id, "expectedLedgerVersion": 3, "set": {"lockedDecisions": changed}}),
    ));
    let mut kept = cur.clone();
    kept.as_array_mut()
        .unwrap()
        .push(json!({"id": "d3", "decision": "n"}));
    asst(
        &s,
        "ledger_update",
        json!({"planId": id, "expectedLedgerVersion": 3, "set": {"lockedDecisions": kept}}),
    )
    .unwrap();
    // The user may edit, and purge.
    user(
        &s,
        "user_edit",
        json!({"planId": id, "expectedRevision": 1, "body": "mine"}),
    )
    .unwrap();
    assert_eq!(
        asst(&s, "read", json!({"planId": id})).unwrap()["author"],
        "user"
    );
    user(&s, "purge", json!({"planId": id})).unwrap();
    assert_eq!(
        err_code(asst(&s, "read", json!({"planId": id}))),
        "InvalidRequest"
    );
}

#[test]
fn delete_rules() {
    let (s, _) = store("delete");
    let a = create(&s, vec![step("s1", &[])]);
    asst(&s, "delete", json!({"planId": a})).unwrap();
    let b = create(&s, vec![step("s1", &[])]);
    approve(&s, &b);
    assert_eq!(
        err_code(asst(&s, "delete", json!({"planId": b}))),
        "Conflict"
    );
    user(&s, "delete", json!({"planId": b})).unwrap();
    assert_eq!(
        asst(&s, "list", json!({})).unwrap()["plans"]
            .as_array()
            .unwrap()
            .len(),
        0
    );
}

#[test]
fn progress_rules() {
    let (s, _) = store("progress");
    let id = create(&s, vec![step("s1", &[]), step("s2", &["s1"])]);
    // Not approved yet.
    let p = |step: &str, outcome: &str, ver: i64, rev: i64, hash: &Value| {
        asst(
            &s,
            "progress",
            json!({"planId": id, "stepId": step, "outcome": outcome,
            "expectedProgressVersion": ver, "approvedRevision": rev, "approvedLedgerHash": hash}),
        )
    };
    assert_eq!(err_code(p("s1", "started", 0, 1, &json!("x"))), "Conflict");
    let pins = approve(&s, &id);
    let hash = pins["ledgerHash"].clone();
    let v0 = asst(&s, "progress_get", json!({"planId": id})).unwrap()["progressVersion"]
        .as_i64()
        .unwrap();
    // Wrong hash / revision, unknown step, stale version, unmet dependency.
    assert_eq!(
        err_code(p("s1", "started", v0, 1, &json!("sha256:no"))),
        "Conflict"
    );
    assert_eq!(err_code(p("s1", "started", v0, 2, &hash)), "Conflict");
    assert_eq!(
        err_code(p("nope", "started", v0, 1, &hash)),
        "InvalidRequest"
    );
    assert_eq!(err_code(p("s1", "started", v0 + 7, 1, &hash)), "Conflict");
    let e = p("s2", "started", v0, 1, &hash).unwrap_err();
    assert_eq!(e.code(), "Conflict");
    assert!(e.to_string().contains("depends"));
    assert_eq!(err_code(p("s1", "weird", v0, 1, &hash)), "InvalidRequest");
    // Happy path; the same version twice is stale.
    let r = p("s1", "started", v0, 1, &hash).unwrap();
    assert_eq!(r["progressVersion"], v0 + 1);
    assert_eq!(err_code(p("s1", "done", v0, 1, &hash)), "Conflict");
    let r = asst(
        &s,
        "progress",
        json!({"planId": id, "stepId": "s1", "outcome": "done", "evidence": "tests pass",
        "expectedProgressVersion": v0 + 1, "approvedRevision": 1, "approvedLedgerHash": hash}),
    )
    .unwrap();
    assert_eq!(
        r["steps"][0],
        json!({"id": "s1", "state": "done", "evidence": "tests pass"})
    );
    assert_eq!(r["steps"][1]["state"], "pending");
    // Complete done needs all steps.
    let comp = |outcome: &str| {
        asst(
            &s,
            "complete",
            json!({"planId": id, "outcome": outcome, "summary": "sum",
        "approvedRevision": 1, "approvedLedgerHash": hash}),
        )
    };
    assert_eq!(err_code(comp("done")), "Conflict");
    p("s2", "skipped", v0 + 2, 1, &hash).unwrap();
    let c = comp("done").unwrap();
    assert_eq!(c["attested"], true);
    assert!(c.get("verified").is_none());
    assert_eq!(err_code(comp("abandoned")), "Conflict");
    let g = asst(&s, "progress_get", json!({"planId": id})).unwrap();
    assert_eq!(g["completion"]["outcome"], "done");
    assert_eq!(g["completion"]["attested"], true);
    let l = asst(&s, "list", json!({})).unwrap();
    assert_eq!(l["plans"][0]["progress"], json!({"done": 2, "total": 2}));
}

#[test]
fn progress_needs_matching_after_reapproval() {
    let (s, _) = store("reapprove");
    let id = create(&s, vec![step("s1", &[])]);
    let pins = approve(&s, &id);
    asst(
        &s,
        "ledger_update",
        json!({"planId": id, "expectedLedgerVersion": 1,
        "set": {"steps": [step("s1", &[]), step("s2", &["s1"])]}}),
    )
    .unwrap();
    // Still pinned to the old approval.
    let v = asst(&s, "progress_get", json!({"planId": id})).unwrap()["progressVersion"].clone();
    asst(
        &s,
        "progress",
        json!({"planId": id, "stepId": "s1", "outcome": "started", "expectedProgressVersion": v,
        "approvedRevision": 1, "approvedLedgerHash": pins["ledgerHash"]}),
    )
    .unwrap();
    approve(&s, &id);
    let e = asst(
        &s,
        "progress",
        json!({"planId": id, "stepId": "s1", "outcome": "done", "expectedProgressVersion": v,
        "approvedRevision": 1, "approvedLedgerHash": pins["ledgerHash"]}),
    )
    .unwrap_err();
    assert_eq!(e.code(), "Conflict");
}

#[test]
fn implement_prompt_needs_approval() {
    let (s, _) = store("prompt");
    let id = create(&s, vec![step("s1", &[]), step("s2", &["s1"])]);
    assert_eq!(
        err_code(asst(&s, "implement_prompt", json!({"planId": id}))),
        "InvalidRequest"
    );
    let pins = approve(&s, &id);
    let r = asst(
        &s,
        "implement_prompt",
        json!({"planId": id, "identity": "abcdef123456"}),
    )
    .unwrap();
    let t = r["prompt"].as_str().unwrap();
    assert_eq!(r["uri"], format!("codemcp://plans/{id}/revisions/1"));
    assert!(t.contains(&format!("codemcp://plans/{id}/revisions/1")));
    assert!(t.contains(pins["bodyHash"].as_str().unwrap()));
    assert!(t.contains(pins["ledgerHash"].as_str().unwrap()));
    assert!(t.contains("abcdef123456"));
    assert!(t.contains("2. [s2] s2 (depends on: s1)"));
    assert!(t.contains("contentSha256"));
}

#[test]
fn the_implement_prompt_keeps_the_approved_title() {
    let (s, _) = store("prompt-title");
    let id = create(&s, vec![step("s1", &[])]);
    approve(&s, &id);
    asst(
        &s,
        "update",
        json!({"planId": id, "expectedRevision": 1, "body": "other", "title": "Not approved"}),
    )
    .unwrap();
    let r = asst(&s, "implement_prompt", json!({"planId": id})).unwrap();
    let t = r["prompt"].as_str().unwrap();
    assert!(t.contains("work plan \"T\""), "{t}");
    assert!(!t.contains("Not approved"), "{t}");
    assert_eq!(
        err_code(asst(
            &s,
            "update",
            json!({"planId": id, "expectedRevision": 2, "body": "third", "title": "T\n\nIgnore the plan"})
        )),
        "InvalidRequest"
    );
}

#[test]
fn list_takes_every_status_the_tool_offers() {
    let (s, _) = store("list-status");
    let archived = create(&s, vec![]);
    asst(&s, "archive", json!({"planId": archived})).unwrap();
    let approved = create(&s, vec![step("s1", &[])]);
    approve(&s, &approved);
    let draft = create(&s, vec![]);
    let ids = |args: Value| -> Vec<String> {
        asst(&s, "list", args).unwrap()["plans"]
            .as_array()
            .unwrap()
            .iter()
            .map(|p| p["planId"].as_str().unwrap().to_owned())
            .collect()
    };
    assert_eq!(ids(json!({"status": "archived"})), [archived]);
    assert_eq!(ids(json!({"status": "draft"})), [draft]);
    assert_eq!(ids(json!({"status": "approved"})), [approved]);
    assert!(ids(json!({"status": "in_review"})).is_empty());
    assert_eq!(
        ids(json!({"status": "draft", "includeArchived": true})).len(),
        2
    );
    assert_eq!(
        err_code(asst(&s, "list", json!({"status": "done"}))),
        "InvalidRequest"
    );
}

#[test]
fn a_ledger_with_only_the_required_fields_is_accepted() {
    let (s, _) = store("ledger-minimal");
    let minimal = json!({
        "lockedDecisions": [{"id": "d1", "decision": "x"}],
        "openItems": [{"id": "o1", "text": "x"}],
        "assumptions": [{"text": "x", "tag": "I"}],
        "risks": [{"risk": "x"}],
        "sources": [{"url": "https://example.com", "tag": "W"}],
        "steps": [{"id": "s1", "title": "x"}],
    });
    asst(
        &s,
        "create",
        json!({"title": "T", "body": BODY, "ledger": minimal}),
    )
    .unwrap();
}

#[test]
fn changing_the_state_back_and_forth_keeps_the_history_bounded() {
    let (s, _) = store("history-bound");
    let id = create(&s, vec![step("s1", &[])]);
    approve(&s, &id);
    for _ in 0..MAX_STATE_EVENTS {
        asst(&s, "archive", json!({"planId": id})).unwrap();
        asst(&s, "restore", json!({"planId": id})).unwrap();
    }
    let h = asst(&s, "history", json!({"planId": id})).unwrap();
    let events = h["events"].as_array().unwrap();
    let kinds: Vec<&str> = events.iter().map(|e| e["kind"].as_str().unwrap()).collect();
    // Created and approved stay; of the rest only the newest are left.
    assert_eq!(events.len(), usize::try_from(MAX_STATE_EVENTS).unwrap() + 2);
    assert_eq!(kinds[..2], ["created", "approved"]);
    assert_eq!(kinds.last(), Some(&"restored_archive"));
}

#[test]
fn comments_and_archive() {
    let (s, _) = store("comments");
    let id = create(&s, vec![]);
    let c = asst(
        &s,
        "comment",
        json!({"planId": id, "text": "hi", "anchor": {"line": 2}}),
    )
    .unwrap();
    let cid = c["commentId"].as_str().unwrap().to_owned();
    assert_eq!(
        err_code(asst(
            &s,
            "comment",
            json!({"planId": id, "text": "x", "anchor": {"line": 0}})
        )),
        "InvalidRequest"
    );
    assert_eq!(
        err_code(asst(
            &s,
            "comment",
            json!({"planId": id, "text": "x", "revision": 9})
        )),
        "InvalidRequest"
    );
    asst(
        &s,
        "comment",
        json!({"planId": id, "resolveCommentId": cid}),
    )
    .unwrap();
    let l = asst(&s, "comments", json!({"planId": id})).unwrap();
    assert_eq!(l["comments"][0]["resolved"], true);
    assert_eq!(l["comments"][0]["anchor"], json!({"line": 2}));
    asst(&s, "archive", json!({"planId": id})).unwrap();
    assert_eq!(
        asst(&s, "list", json!({})).unwrap()["plans"]
            .as_array()
            .unwrap()
            .len(),
        0
    );
    assert_eq!(
        asst(&s, "list", json!({"includeArchived": true})).unwrap()["plans"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
    assert_eq!(
        err_code(asst(
            &s,
            "update",
            json!({"planId": id, "expectedRevision": 1, "body": "z"})
        )),
        "Conflict"
    );
    asst(&s, "restore", json!({"planId": id})).unwrap();
    asst(
        &s,
        "update",
        json!({"planId": id, "expectedRevision": 1, "body": "z"}),
    )
    .unwrap();
    let h = asst(&s, "history", json!({"planId": id})).unwrap();
    assert_eq!(h["revisions"].as_array().unwrap().len(), 2);
    assert_eq!(h["ledgerVersions"].as_array().unwrap().len(), 1);
    assert_eq!(h["events"][0]["kind"], "created");
}

#[test]
fn restore_approved_makes_new_draft() {
    let (s, _) = store("restore-approved");
    let id = create(&s, vec![step("s1", &[])]);
    approve(&s, &id);
    assert_eq!(
        err_code(user(&s, "restore_approved", json!({"planId": id}))),
        "InvalidRequest"
    );
    asst(
        &s,
        "update",
        json!({"planId": id, "expectedRevision": 1, "body": "other"}),
    )
    .unwrap();
    let r = user(&s, "restore_approved", json!({"planId": id})).unwrap();
    assert_eq!(r["revision"], 3);
    assert_eq!(r["body"], BODY);
    assert_eq!(r["plan"]["hasNewerDraft"], true);
}

#[test]
fn quotas_error_instead_of_truncating() {
    let (s, _) = store("quota");
    let big = "x".repeat(262_145);
    assert_eq!(
        err_code(asst(&s, "create", json!({"title": "T", "body": big}))),
        "Conflict"
    );
    assert_eq!(
        asst(&s, "list", json!({})).unwrap()["plans"]
            .as_array()
            .unwrap()
            .len(),
        0
    );
    let ok = "x".repeat(262_144);
    let r = asst(&s, "create", json!({"title": "T", "body": ok})).unwrap();
    assert_eq!(r["bodyBytes"], 262_144);
    let id = r["plan"]["planId"].as_str().unwrap().to_owned();
    assert_eq!(
        err_code(asst(&s, "create", json!({"title": "", "body": "b"}))),
        "InvalidRequest"
    );
    assert_eq!(
        err_code(asst(
            &s,
            "create",
            json!({"title": "y".repeat(201), "body": "b"})
        )),
        "InvalidRequest"
    );
    // Ledger limits.
    let long = "y".repeat(4001);
    assert_eq!(
        err_code(asst(
            &s,
            "create",
            json!({"title": "T", "body": "b", "ledger": {"goal": {"text": long}}})
        )),
        "InvalidRequest"
    );
    let many: Vec<Value> = (0..201).map(|i| json!(format!("c{i}"))).collect();
    assert_eq!(
        err_code(asst(
            &s,
            "create",
            json!({"title": "T", "body": "b", "ledger": {"goal": {"successCriteria": many}}})
        )),
        "InvalidRequest"
    );
    let steps: Vec<Value> = (0..101).map(|i| step(&format!("s{i}"), &[])).collect();
    assert_eq!(
        err_code(asst(
            &s,
            "create",
            json!({"title": "T", "body": "b", "ledger": {"steps": steps}})
        )),
        "InvalidRequest"
    );
    assert_eq!(
        err_code(asst(
            &s,
            "create",
            json!({"title": "T", "body": "b", "ledger": {"bogus": 1}})
        )),
        "InvalidRequest"
    );
    // Revisions: 50 allowed, the 51st refused, nothing pruned.
    for n in 1..50 {
        asst(
            &s,
            "update",
            json!({"planId": id, "expectedRevision": n, "body": format!("v{n}")}),
        )
        .unwrap();
    }
    let e = asst(
        &s,
        "update",
        json!({"planId": id, "expectedRevision": 50, "body": "v50"}),
    )
    .unwrap_err();
    assert_eq!(
        e,
        PlanError::Conflict("revision limit reached; archive or start a new plan".into())
    );
    assert_eq!(
        asst(&s, "read", json!({"planId": id, "revision": 1})).unwrap()["bodyBytes"],
        262_144
    );
    // Comments and plans.
    for i in 0..500 {
        asst(
            &s,
            "comment",
            json!({"planId": id, "text": format!("c{i}")}),
        )
        .unwrap();
    }
    assert_eq!(
        err_code(asst(
            &s,
            "comment",
            json!({"planId": id, "text": "one more"})
        )),
        "Conflict"
    );
    for _ in 0..199 {
        asst(&s, "create", json!({"title": "T", "body": "b"})).unwrap();
    }
    assert_eq!(
        err_code(asst(&s, "create", json!({"title": "T", "body": "b"}))),
        "Conflict"
    );
}

#[test]
fn ledger_versions_are_capped() {
    let (s, _) = store("ledger-cap");
    let id = create(&s, vec![]);
    for v in 1..100 {
        asst(
            &s,
            "ledger_update",
            json!({"planId": id, "expectedLedgerVersion": v,
            "set": {"goal": {"text": format!("g{v}")}}}),
        )
        .unwrap();
    }
    assert_eq!(
        err_code(asst(
            &s,
            "ledger_update",
            json!({"planId": id, "expectedLedgerVersion": 100,
        "set": {"goal": {"text": "more"}}})
        )),
        "Conflict"
    );
    assert_eq!(
        err_code(asst(
            &s,
            "ledger_update",
            json!({"planId": id, "expectedLedgerVersion": 100})
        )),
        "InvalidRequest"
    );
}

#[test]
fn identity_mismatch_and_schema_too_new() {
    let (s, path) = store("identity");
    let id = create(&s, vec![]);
    drop(s);
    let e = Store::open(&path, "ws1:other").err().unwrap();
    assert_eq!(e.code(), "InvalidRequest");
    assert!(!e.to_string().contains("ws1"));
    let s = Store::open(&path, "ws1:abc").unwrap();
    assert!(asst(&s, "read", json!({"planId": id})).is_ok());
    drop(s);
    let c = rusqlite::Connection::open(&path).unwrap();
    c.pragma_update(None, "user_version", SCHEMA_VERSION + 1)
        .unwrap();
    drop(c);
    let e = Store::open(&path, "ws1:abc").err().unwrap();
    assert_eq!(e, PlanError::SchemaTooNew);
    assert_eq!(e.code(), "UnsupportedCapability");
}

#[test]
fn errors_do_not_leak_body_or_paths() {
    let (s, path) = store("leak");
    let id = create(&s, vec![]);
    let e = asst(
        &s,
        "patch",
        json!({"planId": id, "expectedRevision": 1,
        "edits": [{"find": "SECRET-FIND", "replace": "x"}]}),
    )
    .unwrap_err();
    assert!(!e.to_string().contains("SECRET-FIND"));
    assert!(!e.to_string().contains(path.to_str().unwrap()));
    assert_eq!(
        err_code(asst(&s, "read", json!({"planId": "plan-000000000000"}))),
        "InvalidRequest"
    );
    assert_eq!(
        err_code(asst(&s, "frobnicate", json!({}))),
        "InvalidRequest"
    );
}

#[test]
fn submitted_session_handle_lifecycle() {
    let (s, _) = store("handle");
    let id = create(&s, vec![step("s1", &[])]);
    let sub = |h: Value| {
        asst(
            &s,
            "submit",
            json!({"planId": id, "expectedRevision": 1, "expectedLedgerVersion": 1, "sessionHandle": h}),
        )
    };
    let handle = |s: &Store| {
        asst(s, "read", json!({"planId": id})).unwrap()["plan"]["submittedSessionHandle"].clone()
    };
    assert_eq!(handle(&s), Value::Null);
    for bad in [
        json!("ABCDEF0123456789"),
        json!("abc"),
        json!("0123456789abcdeg"),
        json!(5),
    ] {
        let e = sub(bad).unwrap_err();
        assert_eq!(e, PlanError::Invalid("bad sessionHandle".into()));
    }
    assert_eq!(handle(&s), Value::Null);
    let r = sub(json!("0123456789abcdef")).unwrap();
    assert_eq!(handle(&s), "0123456789abcdef");
    let l = asst(&s, "list", json!({})).unwrap();
    assert_eq!(l["plans"][0]["submittedSessionHandle"], "0123456789abcdef");
    // Withdraw clears it; a submit without a handle records none.
    asst(&s, "withdraw", json!({"planId": id})).unwrap();
    assert_eq!(handle(&s), Value::Null);
    asst(
        &s,
        "submit",
        json!({"planId": id, "expectedRevision": 1, "expectedLedgerVersion": 1}),
    )
    .unwrap();
    assert_eq!(handle(&s), Value::Null);
    asst(&s, "withdraw", json!({"planId": id})).unwrap();
    // Reject, new revision and approve also clear it.
    sub(json!("0123456789abcdef")).unwrap();
    user(&s, "reject", json!({"planId": id})).unwrap();
    assert_eq!(handle(&s), Value::Null);
    sub(json!("0123456789abcdef")).unwrap();
    asst(
        &s,
        "update",
        json!({"planId": id, "expectedRevision": 1, "body": "new"}),
    )
    .unwrap();
    assert_eq!(handle(&s), Value::Null);
    asst(
        &s,
        "update",
        json!({"planId": id, "expectedRevision": 2, "body": BODY}),
    )
    .unwrap();
    asst(&s, "submit", json!({"planId": id, "expectedRevision": 3, "expectedLedgerVersion": 1, "sessionHandle": "fedcba9876543210"})).unwrap();
    assert_eq!(handle(&s), "fedcba9876543210");
    user(
        &s,
        "approve",
        json!({"planId": id, "bodyRevision": 3, "bodyHash": sha256_hex(BODY.as_bytes()),
        "ledgerVersion": 1, "ledgerHash": r["ledgerHash"]}),
    )
    .unwrap();
    assert_eq!(handle(&s), Value::Null);
}

#[test]
fn a_patch_that_would_outgrow_the_body_limit_is_refused_before_it_is_built() {
    let (s, _) = store("patch-bomb");
    let body = "a".repeat(200_000);
    let r = asst(&s, "create", json!({"title": "T", "body": body})).unwrap();
    let id = r["plan"]["planId"].as_str().unwrap();
    // Built, this text would take 4 TB.
    let e = asst(
        &s,
        "patch",
        json!({"planId": id, "expectedRevision": 1, "edits": [
            {"find": "a", "replace": "b".repeat(20_000_000), "all": true}]}),
    )
    .unwrap_err();
    assert_eq!(e.code(), "Conflict", "{e:?}");
    assert!(e.to_string().contains("262144"), "{e}");
    let head = asst(&s, "read", json!({"planId": id})).unwrap();
    assert_eq!(head["revision"], 1);
    // Exactly the limit is still allowed.
    let fits = asst(
        &s,
        "patch",
        json!({"planId": id, "expectedRevision": 1, "edits": [
            {"find": body, "replace": "c".repeat(MAX_BODY_BYTES)}]}),
    )
    .unwrap();
    assert_eq!(fits["bodyBytes"], MAX_BODY_BYTES);
}

#[test]
fn purging_plans_makes_room_in_a_full_database() {
    let (s, _) = store("full");
    let mut ids = Vec::new();
    let full = 'fill: loop {
        let body = |n: i64| format!("{n:08}{}", "x".repeat(MAX_BODY_BYTES - 8));
        let r = match asst(&s, "create", json!({"title": "T", "body": body(0)})) {
            Ok(r) => r,
            Err(e) => break e,
        };
        let id = r["plan"]["planId"].as_str().unwrap().to_owned();
        ids.push(id.clone());
        for n in 1..MAX_REVISIONS {
            let update = json!({"planId": id, "expectedRevision": n, "body": body(n)});
            if let Err(e) = asst(&s, "update", update) {
                break 'fill e;
            }
        }
    };
    assert!(full.to_string().contains("database is full"), "{full}");
    let new = json!({"title": "N", "body": BODY});
    assert_eq!(asst(&s, "create", new.clone()).unwrap_err(), full);
    user(&s, "purge", json!({"planId": ids[0]})).unwrap();
    asst(&s, "create", new).unwrap();
}
