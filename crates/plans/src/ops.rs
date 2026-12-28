//! Plan methods and the JSON dispatcher.

use crate::ledger::{Finding, Ledger, Step, lint, sha256_hex};
use crate::{
    MAX_BODY_BYTES, MAX_COMMENT, MAX_COMMENTS, MAX_DB_BYTES, MAX_LEDGER_VERSIONS, MAX_PLANS,
    MAX_REVISIONS, MAX_STATE_EVENTS, MAX_TITLE, PlanError, Store,
};
use rusqlite::{Connection, OptionalExtension, Transaction, TransactionBehavior, params};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use std::collections::HashMap;

type R<T> = Result<T, PlanError>;

const CHANGED: &str = "the plan changed since it was submitted; review again";
/// Events that only record a change of state; [`log`] keeps the newest [`MAX_STATE_EVENTS`] of them per plan.
const STATE_EVENTS: [&str; 4] = ["submitted", "withdrawn", "archived", "restored_archive"];
const NEXT_STEP: &str =
    "A person must approve this in the Control Center (Plans). Poll plan_status or plan_read.";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Actor {
    User,
    Assistant,
}

struct Who<'a> {
    actor: Actor,
    principal: &'a str,
}

impl Who<'_> {
    fn author(&self) -> String {
        match self.actor {
            Actor::User => "user".into(),
            Actor::Assistant => self.principal.chars().take(200).collect(),
        }
    }
    fn require_user(&self) -> R<()> {
        if self.actor == Actor::User {
            Ok(())
        } else {
            Err(PlanError::Forbidden)
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Approved {
    /// Absent in approvals recorded before the title was part of them.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    title: Option<String>,
    revision: i64,
    ledger_version: i64,
    body_hash: String,
    ledger_hash: String,
    approved_at_unix_ms: i64,
    approved_by: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Submitted {
    revision: i64,
    ledger_version: i64,
    body_hash: String,
    ledger_hash: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    session_handle: Option<String>,
}

struct Plan {
    id: String,
    title: String,
    status: String,
    archived: bool,
    ever_approved: bool,
    created_by: String,
    created_at: i64,
    updated_at: i64,
    approved: Option<Approved>,
    submitted: Option<Submitted>,
    progress_version: i64,
    completion: Option<Value>,
}

struct Rev {
    revision: i64,
    body: String,
    body_hash: String,
    author: String,
    created_at: i64,
}

struct Led {
    version: i64,
    ledger: Ledger,
    hash: String,
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| i64::try_from(d.as_millis()).unwrap_or(0))
}

fn new_plan_id() -> String {
    let mut b = [0u8; 6];
    let _ = getrandom::fill(&mut b);
    format!(
        "plan-{}",
        b.iter().map(|x| format!("{x:02x}")).collect::<String>()
    )
}

fn s<'a>(a: &'a Value, k: &str) -> Option<&'a str> {
    a.get(k).and_then(Value::as_str)
}
fn req_s<'a>(a: &'a Value, k: &str) -> R<&'a str> {
    s(a, k).ok_or_else(|| PlanError::Invalid(format!("{k} is required")))
}
fn req_i(a: &Value, k: &str) -> R<i64> {
    a.get(k)
        .and_then(Value::as_i64)
        .ok_or_else(|| PlanError::Invalid(format!("{k} must be an integer")))
}
fn opt_i(a: &Value, k: &str) -> R<Option<i64>> {
    match a.get(k) {
        None | Some(Value::Null) => Ok(None),
        Some(v) => v
            .as_i64()
            .map(Some)
            .ok_or_else(|| PlanError::Invalid(format!("{k} must be an integer"))),
    }
}
fn flag(a: &Value, k: &str) -> bool {
    a.get(k).and_then(Value::as_bool).unwrap_or(false)
}

fn check_title(t: &str) -> R<String> {
    let t = t.trim();
    if t.is_empty() || t.chars().count() > MAX_TITLE || t.chars().any(char::is_control) {
        return Err(PlanError::Invalid(format!(
            "title must be one line of 1-{MAX_TITLE} characters"
        )));
    }
    Ok(t.to_owned())
}

fn check_body_len(len: usize) -> R<()> {
    if len > MAX_BODY_BYTES {
        return Err(PlanError::Full(format!(
            "the body is limited to {MAX_BODY_BYTES} bytes"
        )));
    }
    Ok(())
}

fn check_body(b: &str) -> R<()> {
    check_body_len(b.len())?;
    if b.contains('\0') {
        return Err(PlanError::Invalid("the body must not contain NUL".into()));
    }
    Ok(())
}

fn ensure_active(p: &Plan) -> R<()> {
    if p.archived {
        Err(PlanError::Conflict(
            "the plan is archived; restore it first".into(),
        ))
    } else {
        Ok(())
    }
}

fn plan_row(c: &Connection, id: &str) -> R<Plan> {
    let raw = c
        .query_row(
            "SELECT plan_id,title,status,archived,ever_approved,created_by,created_at,updated_at,approved,submitted,\
             progress_version,completion FROM plans WHERE plan_id=?1",
            [id],
            |r| {
                Ok((
                    Plan {
                        id: r.get(0)?,
                        title: r.get(1)?,
                        status: r.get(2)?,
                        archived: r.get::<_, i64>(3)? != 0,
                        ever_approved: r.get::<_, i64>(4)? != 0,
                        created_by: r.get(5)?,
                        created_at: r.get(6)?,
                        updated_at: r.get(7)?,
                        approved: None,
                        submitted: None,
                        progress_version: r.get(10)?,
                        completion: None,
                    },
                    r.get::<_, Option<String>>(8)?,
                    r.get::<_, Option<String>>(9)?,
                    r.get::<_, Option<String>>(11)?,
                ))
            },
        )
        .optional()?;
    let (mut p, approved, submitted, completion) =
        raw.ok_or_else(|| PlanError::NotFound("no such plan".into()))?;
    let parse = |t: Option<String>| -> R<Option<Value>> {
        t.map(|t| serde_json::from_str(&t).map_err(|_| PlanError::Storage))
            .transpose()
    };
    p.approved = parse(approved)?
        .map(serde_json::from_value)
        .transpose()
        .map_err(|_| PlanError::Storage)?;
    p.submitted = parse(submitted)?
        .map(serde_json::from_value)
        .transpose()
        .map_err(|_| PlanError::Storage)?;
    p.completion = parse(completion)?;
    Ok(p)
}

fn head_rev(c: &Connection, id: &str) -> R<i64> {
    Ok(c.query_row(
        "SELECT COALESCE(MAX(revision),0) FROM revisions WHERE plan_id=?1",
        [id],
        |r| r.get(0),
    )?)
}
fn head_led(c: &Connection, id: &str) -> R<i64> {
    Ok(c.query_row(
        "SELECT COALESCE(MAX(version),0) FROM ledger_versions WHERE plan_id=?1",
        [id],
        |r| r.get(0),
    )?)
}

fn load_rev(c: &Connection, id: &str, n: i64) -> R<Rev> {
    c.query_row(
        "SELECT revision,body,body_hash,author,created_at FROM revisions WHERE plan_id=?1 AND revision=?2",
        params![id, n],
        |r| {
            Ok(Rev {
                revision: r.get(0)?,
                body: r.get(1)?,
                body_hash: r.get(2)?,
                author: r.get(3)?,
                created_at: r.get(4)?,
            })
        },
    )
    .optional()?
    .ok_or_else(|| PlanError::NotFound("no such revision".into()))
}

fn load_led(c: &Connection, id: &str, v: i64) -> R<Led> {
    let (text, hash): (String, String) = c
        .query_row(
            "SELECT ledger,ledger_hash FROM ledger_versions WHERE plan_id=?1 AND version=?2",
            params![id, v],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?
        .ok_or_else(|| PlanError::NotFound("no such ledger version".into()))?;
    let ledger = serde_json::from_str(&text).map_err(|_| PlanError::Storage)?;
    Ok(Led {
        version: v,
        ledger,
        hash,
    })
}

type StepStates = HashMap<String, (String, Option<String>)>;

fn progress_states(c: &Connection, id: &str) -> R<StepStates> {
    let mut st = c.prepare("SELECT step_id,state,evidence FROM progress WHERE plan_id=?1")?;
    let rows = st.query_map([id], |r| Ok((r.get(0)?, (r.get(1)?, r.get(2)?))))?;
    Ok(rows.collect::<Result<_, _>>()?)
}

fn finished(states: &StepStates, id: &str) -> bool {
    states
        .get(id)
        .is_some_and(|(s, _)| s == "done" || s == "skipped")
}

fn summary(c: &Connection, p: &Plan) -> R<Value> {
    let hr = head_rev(c, &p.id)?;
    let hl = head_led(c, &p.id)?;
    let (approved, newer, progress) = match &p.approved {
        Some(a) => {
            let led = load_led(c, &p.id, a.ledger_version)?;
            let states = progress_states(c, &p.id)?;
            let done = led
                .ledger
                .steps
                .iter()
                .filter(|s| finished(&states, &s.id))
                .count();
            (
                serde_json::to_value(a).map_err(|_| PlanError::Storage)?,
                hr != a.revision || hl != a.ledger_version,
                json!({"done": done, "total": led.ledger.steps.len()}),
            )
        }
        None => (Value::Null, false, Value::Null),
    };
    Ok(json!({
        "planId": p.id, "title": p.title, "status": p.status, "archived": p.archived,
        "revision": hr, "ledgerVersion": hl, "approved": approved, "hasNewerDraft": newer,
        "progress": progress, "createdBy": p.created_by, "createdAtUnixMs": p.created_at,
        "submittedSessionHandle": match (&p.status[..], &p.submitted) {
            ("in_review", Some(Submitted { session_handle: Some(h), .. })) => json!(h),
            _ => Value::Null,
        },
        "updatedAtUnixMs": p.updated_at,
    }))
}

fn log(c: &Connection, plan: &str, kind: &str, who: &Who, detail: &str) -> R<()> {
    c.execute(
        "INSERT INTO events(plan_id,kind,at,actor,detail) VALUES (?1,?2,?3,?4,?5)",
        params![plan, kind, now_ms(), who.author(), detail],
    )?;
    // Nothing else limits how often a client changes the state back and forth.
    if STATE_EVENTS.contains(&kind) {
        let kinds = STATE_EVENTS.map(|k| format!("'{k}'")).join(",");
        c.execute(
            &format!(
                "DELETE FROM events WHERE plan_id=?1 AND kind IN ({kinds}) AND id NOT IN \
                 (SELECT id FROM events WHERE plan_id=?1 AND kind IN ({kinds}) ORDER BY id DESC LIMIT ?2)"
            ),
            params![plan, MAX_STATE_EVENTS],
        )?;
    }
    Ok(())
}

fn to_draft(c: &Connection, id: &str) -> R<()> {
    c.execute(
        "UPDATE plans SET status='draft', submitted=NULL, updated_at=?2 WHERE plan_id=?1",
        params![id, now_ms()],
    )?;
    Ok(())
}

fn insert_rev(c: &Connection, id: &str, body: &str, who: &Who, note: Option<&str>) -> R<i64> {
    check_body(body)?;
    let head = head_rev(c, id)?;
    if head >= MAX_REVISIONS {
        return Err(PlanError::Conflict(
            "revision limit reached; archive or start a new plan".into(),
        ));
    }
    let n = head + 1;
    c.execute(
        "INSERT INTO revisions(plan_id,revision,body,body_hash,author,created_at,note) VALUES (?1,?2,?3,?4,?5,?6,?7)",
        params![id, n, body, sha256_hex(body.as_bytes()), who.author(), now_ms(), note],
    )?;
    Ok(n)
}

fn insert_led(c: &Connection, id: &str, l: &Ledger, who: &Who) -> R<i64> {
    let head = head_led(c, id)?;
    if head >= MAX_LEDGER_VERSIONS {
        return Err(PlanError::Conflict(
            "ledger version limit reached; archive or start a new plan".into(),
        ));
    }
    let n = head + 1;
    c.execute(
        "INSERT INTO ledger_versions(plan_id,version,ledger,ledger_hash,author,created_at) VALUES (?1,?2,?3,?4,?5,?6)",
        params![id, n, l.to_value().to_string(), l.hash(), who.author(), now_ms()],
    )?;
    Ok(n)
}

/// Rejects an assistant ledger that forges, drops or rewrites a user-locked decision.
fn check_locks(who: &Who, prev: &Ledger, new: &Ledger) -> R<()> {
    if who.actor == Actor::User {
        return Ok(());
    }
    use crate::ledger::DecisionSource::User;
    let ok_new = new
        .locked_decisions
        .iter()
        .filter(|d| d.source == User)
        .all(|d| prev.locked_decisions.contains(d));
    let ok_old = prev
        .locked_decisions
        .iter()
        .filter(|d| d.source == User)
        .all(|d| new.locked_decisions.contains(d));
    if ok_new && ok_old {
        Ok(())
    } else {
        Err(PlanError::Forbidden)
    }
}

fn parse_sel(a: &Value) -> R<Option<&Value>> {
    Ok(a.get("revision").filter(|v| !v.is_null()))
}

impl Store {
    fn tx(&self, grow: bool) -> R<Transaction<'_>> {
        if grow {
            let pragma = |name: &str| -> R<i64> {
                Ok(self
                    .conn
                    .query_row(&format!("PRAGMA {name}"), [], |r| r.get(0))?)
            };
            // Deleting a plan does not shrink the file: its pages are free and used again by the next write.
            let used = pragma("page_count")? - pragma("freelist_count")?;
            if used.saturating_mul(pragma("page_size")?) >= MAX_DB_BYTES {
                return Err(PlanError::Conflict(
                    "the plan database is full; delete or purge plans first".into(),
                ));
            }
        }
        Ok(Transaction::new_unchecked(
            &self.conn,
            TransactionBehavior::Immediate,
        )?)
    }

    fn read_at(&self, c: &Connection, p: &Plan, sel: Option<&Value>, led: Option<i64>) -> R<Value> {
        let (rev, default_led) = match sel {
            None => (head_rev(c, &p.id)?, None),
            Some(Value::String(t)) if t == "latest" => (head_rev(c, &p.id)?, None),
            Some(Value::String(t)) if t == "approved" => {
                let a = p
                    .approved
                    .as_ref()
                    .ok_or_else(|| PlanError::Invalid("no approved revision".into()))?;
                (a.revision, Some(a.ledger_version))
            }
            Some(v) => (
                v.as_i64().ok_or_else(|| {
                    PlanError::Invalid("revision must be an integer, latest or approved".into())
                })?,
                None,
            ),
        };
        let lv = match led.or(default_led) {
            Some(v) => v,
            None => head_led(c, &p.id)?,
        };
        let r = load_rev(c, &p.id, rev)?;
        let l = load_led(c, &p.id, lv)?;
        Ok(json!({
            "plan": summary(c, p)?, "revision": r.revision, "body": r.body, "bodyHash": r.body_hash,
            "bodyBytes": r.body.len(), "ledgerVersion": l.version, "ledger": l.ledger.to_value(),
            "ledgerHash": l.hash, "author": r.author, "createdAtUnixMs": r.created_at,
        }))
    }

    fn create(&self, a: &Value, who: &Who) -> R<Value> {
        let title = check_title(req_s(a, "title")?)?;
        let body = req_s(a, "body")?;
        let ledger = match a.get("ledger").filter(|v| !v.is_null()) {
            Some(v) => Ledger::from_value(v)?,
            None => Ledger::default(),
        };
        check_locks(who, &Ledger::default(), &ledger)?;
        let tx = self.tx(true)?;
        let n: i64 = tx.query_row("SELECT COUNT(*) FROM plans", [], |r| r.get(0))?;
        if n >= MAX_PLANS {
            return Err(PlanError::Full(format!(
                "a workspace holds at most {MAX_PLANS} plans; delete or purge one first"
            )));
        }
        let id = new_plan_id();
        let now = now_ms();
        tx.execute(
            "INSERT INTO plans(plan_id,title,status,created_by,created_at,updated_at) VALUES (?1,?2,'draft',?3,?4,?4)",
            params![id, title, who.author(), now],
        )?;
        insert_rev(&tx, &id, body, who, None)?;
        insert_led(&tx, &id, &ledger, who)?;
        log(&tx, &id, "created", who, "revision 1")?;
        let p = plan_row(&tx, &id)?;
        let out = self.read_at(&tx, &p, None, None)?;
        tx.commit()?;
        Ok(out)
    }

    fn write_body(&self, a: &Value, who: &Who, body: Option<String>) -> R<Value> {
        let id = req_s(a, "planId")?;
        let expected = req_i(a, "expectedRevision")?;
        let tx = self.tx(true)?;
        let p = plan_row(&tx, id)?;
        ensure_active(&p)?;
        let head = head_rev(&tx, id)?;
        if head != expected {
            return Err(PlanError::Conflict(format!(
                "stale: head is revision {head}"
            )));
        }
        let cur = load_rev(&tx, id, head)?;
        let new_body = match body {
            Some(b) => b,
            None => apply_edits(&cur.body, a.get("edits"))?,
        };
        if new_body == cur.body {
            return Err(PlanError::Invalid("no change".into()));
        }
        let note = s(a, "note").map(|n| n.chars().take(500).collect::<String>());
        let n = insert_rev(&tx, id, &new_body, who, note.as_deref())?;
        if let Some(t) = s(a, "title") {
            tx.execute(
                "UPDATE plans SET title=?2 WHERE plan_id=?1",
                params![id, check_title(t)?],
            )?;
        }
        to_draft(&tx, id)?;
        log(&tx, id, "revision", who, &format!("revision {n}"))?;
        let p = plan_row(&tx, id)?;
        let out = self.read_at(&tx, &p, None, None)?;
        tx.commit()?;
        Ok(out)
    }

    fn ledger_update(&self, a: &Value, who: &Who) -> R<Value> {
        let id = req_s(a, "planId")?;
        let expected = req_i(a, "expectedLedgerVersion")?;
        let tx = self.tx(true)?;
        let p = plan_row(&tx, id)?;
        ensure_active(&p)?;
        let head = head_led(&tx, id)?;
        if head != expected {
            return Err(PlanError::Conflict(format!(
                "stale: head is ledger version {head}"
            )));
        }
        let prev = load_led(&tx, id, head)?;
        let new_val = match (
            a.get("ledger").filter(|v| !v.is_null()),
            a.get("set").filter(|v| !v.is_null()),
        ) {
            (Some(l), None) => l.clone(),
            (None, Some(set)) => {
                let set = set
                    .as_object()
                    .ok_or_else(|| PlanError::Invalid("set must be an object".into()))?;
                let mut base = prev.ledger.to_value();
                let obj = base.as_object_mut().ok_or(PlanError::Storage)?;
                for (k, v) in set {
                    if !obj.contains_key(k) {
                        return Err(PlanError::Invalid(format!("unknown ledger key {k}")));
                    }
                    obj.insert(k.clone(), v.clone());
                }
                base
            }
            _ => {
                return Err(PlanError::Invalid(
                    "exactly one of ledger or set is required".into(),
                ));
            }
        };
        let new = Ledger::from_value(&new_val)?;
        check_locks(who, &prev.ledger, &new)?;
        if new.hash() == prev.hash {
            return Err(PlanError::Invalid("no change".into()));
        }
        let n = insert_led(&tx, id, &new, who)?;
        to_draft(&tx, id)?;
        log(&tx, id, "ledger", who, &format!("ledger version {n}"))?;
        let p = plan_row(&tx, id)?;
        let out = self.read_at(&tx, &p, None, None)?;
        tx.commit()?;
        Ok(out)
    }

    fn comment(&self, a: &Value, who: &Who) -> R<Value> {
        let id = req_s(a, "planId")?;
        let tx = self.tx(true)?;
        let p = plan_row(&tx, id)?;
        if let Some(cid) = s(a, "resolveCommentId") {
            let out = resolve(&tx, &p, cid)?;
            tx.commit()?;
            return Ok(out);
        }
        let text = req_s(a, "text")?.trim();
        if text.is_empty() || text.chars().count() > MAX_COMMENT {
            return Err(PlanError::Invalid(format!(
                "comment text must be 1-{MAX_COMMENT} characters"
            )));
        }
        let rev = match opt_i(a, "revision")? {
            Some(r) => r,
            None => head_rev(&tx, id)?,
        };
        load_rev(&tx, id, rev)?;
        let anchor = match a.get("anchor").filter(|v| !v.is_null()) {
            Some(v) => Some(check_anchor(v)?),
            None => None,
        };
        let out = add_comment(&tx, id, rev, anchor, text, &who.author())?;
        tx.commit()?;
        Ok(out)
    }

    fn submit(&self, a: &Value, who: &Who) -> R<Value> {
        let id = req_s(a, "planId")?;
        let er = req_i(a, "expectedRevision")?;
        let el = req_i(a, "expectedLedgerVersion")?;
        let session_handle = match a.get("sessionHandle").filter(|v| !v.is_null()) {
            None => None,
            Some(v) => match v.as_str() {
                Some(h)
                    if h.len() == 16
                        && h.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')) =>
                {
                    Some(h.to_owned())
                }
                _ => return Err(PlanError::Invalid("bad sessionHandle".into())),
            },
        };
        let tx = self.tx(false)?;
        let p = plan_row(&tx, id)?;
        ensure_active(&p)?;
        if p.status != "draft" {
            return Err(PlanError::Invalid("only a draft can be submitted".into()));
        }
        let (hr, hl) = (head_rev(&tx, id)?, head_led(&tx, id)?);
        if hr != er {
            return Err(PlanError::Conflict(format!("stale: head is revision {hr}")));
        }
        if hl != el {
            return Err(PlanError::Conflict(format!(
                "stale: head is ledger version {hl}"
            )));
        }
        let rev = load_rev(&tx, id, hr)?;
        let led = load_led(&tx, id, hl)?;
        let (errors, warnings) = lint(&p.title, &rev.body, &led.ledger);
        if !errors.is_empty() {
            let mut codes: Vec<&str> = errors.iter().map(|e| e.code.as_str()).collect();
            codes.dedup();
            return Err(PlanError::Invalid(format!(
                "lint errors block submission: {}",
                codes.join(", ")
            )));
        }
        let sub = Submitted {
            revision: hr,
            ledger_version: hl,
            body_hash: rev.body_hash.clone(),
            ledger_hash: led.hash.clone(),
            session_handle,
        };
        tx.execute(
            "UPDATE plans SET status='in_review', submitted=?2, updated_at=?3 WHERE plan_id=?1",
            params![
                id,
                serde_json::to_string(&sub).map_err(|_| PlanError::Storage)?,
                now_ms()
            ],
        )?;
        log(
            &tx,
            id,
            "submitted",
            who,
            &format!("revision {hr}, ledger {hl}"),
        )?;
        tx.commit()?;
        Ok(json!({
            "planId": id, "status": "in_review", "revision": hr, "ledgerVersion": hl,
            "bodyHash": rev.body_hash, "ledgerHash": led.hash, "warnings": findings(&warnings),
            "nextStep": NEXT_STEP,
        }))
    }

    fn approve(&self, a: &Value, who: &Who) -> R<Value> {
        who.require_user()?;
        let id = req_s(a, "planId")?;
        let br = req_i(a, "bodyRevision")?;
        let bh = req_s(a, "bodyHash")?;
        let lv = req_i(a, "ledgerVersion")?;
        let lh = req_s(a, "ledgerHash")?;
        let tx = self.tx(false)?;
        let p = plan_row(&tx, id)?;
        ensure_active(&p)?;
        match p.status.as_str() {
            "in_review" => {}
            "approved" => return Err(PlanError::Invalid("the plan is already approved".into())),
            _ => return Err(PlanError::Conflict(CHANGED.into())),
        }
        let sub = p
            .submitted
            .clone()
            .ok_or_else(|| PlanError::Conflict(CHANGED.into()))?;
        if sub.revision != br
            || sub.body_hash != bh
            || sub.ledger_version != lv
            || sub.ledger_hash != lh
        {
            return Err(PlanError::Conflict(CHANGED.into()));
        }
        let (hr, hl) = (head_rev(&tx, id)?, head_led(&tx, id)?);
        if hr != br || hl != lv {
            return Err(PlanError::Conflict(CHANGED.into()));
        }
        if load_rev(&tx, id, hr)?.body_hash != bh || load_led(&tx, id, hl)?.hash != lh {
            return Err(PlanError::Conflict(CHANGED.into()));
        }
        let snap = Approved {
            title: Some(p.title.clone()),
            revision: br,
            ledger_version: lv,
            body_hash: bh.to_owned(),
            ledger_hash: lh.to_owned(),
            approved_at_unix_ms: now_ms(),
            approved_by: "user".into(),
        };
        tx.execute(
            "UPDATE plans SET status='approved', approved=?2, submitted=NULL, ever_approved=1, completion=NULL, \
             progress_version=progress_version+1, updated_at=?3 WHERE plan_id=?1",
            params![
                id,
                serde_json::to_string(&snap).map_err(|_| PlanError::Storage)?,
                now_ms()
            ],
        )?;
        tx.execute("DELETE FROM progress WHERE plan_id=?1", [id])?;
        log(
            &tx,
            id,
            "approved",
            who,
            &format!("revision {br}, ledger {lv}"),
        )?;
        let p = plan_row(&tx, id)?;
        let out = summary(&tx, &p)?;
        tx.commit()?;
        Ok(json!({"plan": out}))
    }

    fn reject(&self, a: &Value, who: &Who) -> R<Value> {
        who.require_user()?;
        let id = req_s(a, "planId")?;
        let tx = self.tx(true)?;
        let p = plan_row(&tx, id)?;
        ensure_active(&p)?;
        if p.status != "in_review" {
            return Err(PlanError::Invalid("the plan is not in review".into()));
        }
        to_draft(&tx, id)?;
        if let Some(t) = s(a, "comment").map(str::trim).filter(|t| !t.is_empty()) {
            if t.chars().count() > MAX_COMMENT {
                return Err(PlanError::Invalid(format!(
                    "comment text must be 1-{MAX_COMMENT} characters"
                )));
            }
            let rev = head_rev(&tx, id)?;
            add_comment(&tx, id, rev, None, t, "user")?;
        }
        log(&tx, id, "rejected", who, "")?;
        let p = plan_row(&tx, id)?;
        let out = summary(&tx, &p)?;
        tx.commit()?;
        Ok(json!({"plan": out}))
    }

    fn lock_decision(&self, a: &Value, who: &Who) -> R<Value> {
        who.require_user()?;
        let id = req_s(a, "planId")?;
        let expected = req_i(a, "expectedLedgerVersion")?;
        let did = req_s(a, "decisionId")?;
        let tx = self.tx(true)?;
        let p = plan_row(&tx, id)?;
        ensure_active(&p)?;
        let head = head_led(&tx, id)?;
        if head != expected {
            return Err(PlanError::Conflict(format!(
                "stale: head is ledger version {head}"
            )));
        }
        let mut led = load_led(&tx, id, head)?.ledger;
        let d = led
            .locked_decisions
            .iter_mut()
            .find(|d| d.id == did)
            .ok_or_else(|| PlanError::NotFound("no such decision".into()))?;
        if d.source == crate::ledger::DecisionSource::User {
            return Err(PlanError::Invalid("the decision is already locked".into()));
        }
        d.source = crate::ledger::DecisionSource::User;
        let n = insert_led(&tx, id, &led, who)?;
        to_draft(&tx, id)?;
        log(
            &tx,
            id,
            "locked",
            who,
            &format!("decision {did}, ledger version {n}"),
        )?;
        let p = plan_row(&tx, id)?;
        let out = self.read_at(&tx, &p, None, None)?;
        tx.commit()?;
        Ok(out)
    }

    fn restore_approved(&self, a: &Value, who: &Who) -> R<Value> {
        who.require_user()?;
        let id = req_s(a, "planId")?;
        let tx = self.tx(true)?;
        let p = plan_row(&tx, id)?;
        ensure_active(&p)?;
        let ap = p
            .approved
            .clone()
            .ok_or_else(|| PlanError::Invalid("no approved revision".into()))?;
        let (hr, hl) = (head_rev(&tx, id)?, head_led(&tx, id)?);
        let mut changed = false;
        if load_rev(&tx, id, hr)?.body_hash != ap.body_hash {
            let body = load_rev(&tx, id, ap.revision)?.body;
            insert_rev(
                &tx,
                id,
                &body,
                who,
                Some("restored from the approved revision"),
            )?;
            changed = true;
        }
        if load_led(&tx, id, hl)?.hash != ap.ledger_hash {
            let l = load_led(&tx, id, ap.ledger_version)?.ledger;
            insert_led(&tx, id, &l, who)?;
            changed = true;
        }
        if !changed {
            return Err(PlanError::Invalid("no change".into()));
        }
        to_draft(&tx, id)?;
        log(
            &tx,
            id,
            "restored",
            who,
            "approved content restored as a new draft",
        )?;
        let p = plan_row(&tx, id)?;
        let out = self.read_at(&tx, &p, None, None)?;
        tx.commit()?;
        Ok(out)
    }

    fn delete(&self, a: &Value, who: &Who, purge: bool) -> R<Value> {
        let id = req_s(a, "planId")?;
        if purge {
            who.require_user()?;
        }
        let tx = self.tx(false)?;
        let p = plan_row(&tx, id)?;
        if !purge && who.actor == Actor::Assistant && p.ever_approved {
            return Err(PlanError::Conflict(
                "an approved plan can only be deleted by the user".into(),
            ));
        }
        tx.execute("DELETE FROM plans WHERE plan_id=?1", [id])?;
        tx.commit()?;
        Ok(json!({"planId": id, "deleted": true}))
    }

    fn set_archived(&self, a: &Value, who: &Who, archived: bool) -> R<Value> {
        let id = req_s(a, "planId")?;
        let tx = self.tx(false)?;
        let p = plan_row(&tx, id)?;
        if p.archived != archived {
            tx.execute(
                "UPDATE plans SET archived=?2, updated_at=?3 WHERE plan_id=?1",
                params![id, i64::from(archived), now_ms()],
            )?;
            log(
                &tx,
                id,
                if archived {
                    "archived"
                } else {
                    "restored_archive"
                },
                who,
                "",
            )?;
        }
        let p = plan_row(&tx, id)?;
        let out = summary(&tx, &p)?;
        tx.commit()?;
        Ok(json!({"plan": out}))
    }

    fn withdraw(&self, a: &Value, who: &Who) -> R<Value> {
        let id = req_s(a, "planId")?;
        let tx = self.tx(false)?;
        let p = plan_row(&tx, id)?;
        ensure_active(&p)?;
        if p.status != "in_review" {
            return Err(PlanError::Invalid("the plan is not in review".into()));
        }
        to_draft(&tx, id)?;
        log(&tx, id, "withdrawn", who, "")?;
        let p = plan_row(&tx, id)?;
        let out = summary(&tx, &p)?;
        tx.commit()?;
        Ok(json!({"plan": out}))
    }

    fn list(&self, a: &Value) -> R<Value> {
        // Archived is a flag beside the status, but a caller asks for it like for one.
        let (status, archived) = match s(a, "status") {
            Some("archived") => (None, Some(true)),
            Some(st) if !["draft", "in_review", "approved"].contains(&st) => {
                return Err(PlanError::Invalid(
                    "status must be draft, in_review, approved or archived".into(),
                ));
            }
            st => (st, (!flag(a, "includeArchived")).then_some(false)),
        };
        let limit = opt_i(a, "limit")?.unwrap_or(100);
        if !(1..=200).contains(&limit) {
            return Err(PlanError::Invalid("limit must be 1-200".into()));
        }
        let mut st = self.conn.prepare(
            "SELECT plan_id FROM plans WHERE (?1 IS NULL OR status=?1) AND (?2 IS NULL OR archived=?2) \
             ORDER BY updated_at DESC, rowid DESC LIMIT ?3",
        )?;
        let ids: Vec<String> = st
            .query_map(params![status, archived, limit], |r| r.get(0))?
            .collect::<Result<_, _>>()?;
        let plans = ids
            .iter()
            .map(|id| summary(&self.conn, &plan_row(&self.conn, id)?))
            .collect::<R<Vec<_>>>()?;
        Ok(json!({"plans": plans}))
    }

    fn history(&self, a: &Value) -> R<Value> {
        let id = req_s(a, "planId")?;
        plan_row(&self.conn, id)?;
        let mut st = self.conn.prepare(
            "SELECT revision,body_hash,author,created_at,note FROM revisions WHERE plan_id=?1 ORDER BY revision",
        )?;
        let revisions: Vec<Value> = st
            .query_map([id], |r| {
                let note: Option<String> = r.get(4)?;
                let mut o = json!({"revision": r.get::<_, i64>(0)?, "bodyHash": r.get::<_, String>(1)?,
                    "author": r.get::<_, String>(2)?, "createdAtUnixMs": r.get::<_, i64>(3)?});
                if let (Some(n), Some(m)) = (note, o.as_object_mut()) {
                    m.insert("note".into(), Value::String(n));
                }
                Ok(o)
            })?
            .collect::<Result<_, _>>()?;
        let mut st = self.conn.prepare(
            "SELECT version,ledger_hash,author,created_at FROM ledger_versions WHERE plan_id=?1 ORDER BY version",
        )?;
        let ledger_versions: Vec<Value> = st
            .query_map([id], |r| {
                Ok(
                    json!({"version": r.get::<_, i64>(0)?, "ledgerHash": r.get::<_, String>(1)?,
                    "author": r.get::<_, String>(2)?, "createdAtUnixMs": r.get::<_, i64>(3)?}),
                )
            })?
            .collect::<Result<_, _>>()?;
        let mut st = self
            .conn
            .prepare("SELECT kind,at,actor,detail FROM events WHERE plan_id=?1 ORDER BY id")?;
        let events: Vec<Value> = st
            .query_map([id], |r| {
                Ok(
                    json!({"kind": r.get::<_, String>(0)?, "at": r.get::<_, i64>(1)?,
                    "actor": r.get::<_, String>(2)?, "detail": r.get::<_, String>(3)?}),
                )
            })?
            .collect::<Result<_, _>>()?;
        Ok(json!({"revisions": revisions, "ledgerVersions": ledger_versions, "events": events}))
    }

    fn comments(&self, a: &Value) -> R<Value> {
        let id = req_s(a, "planId")?;
        plan_row(&self.conn, id)?;
        let rev = opt_i(a, "revision")?;
        let mut st = self.conn.prepare(
            "SELECT id,revision,anchor,text,author,created_at,resolved FROM comments \
             WHERE plan_id=?1 AND (?2 IS NULL OR revision=?2) ORDER BY id",
        )?;
        let comments: Vec<Value> = st
            .query_map(params![id, rev], |r| {
                let anchor: Option<String> = r.get(2)?;
                let mut o = json!({"commentId": format!("c-{}", r.get::<_, i64>(0)?),
                    "revision": r.get::<_, i64>(1)?, "text": r.get::<_, String>(3)?,
                    "author": r.get::<_, String>(4)?, "createdAtUnixMs": r.get::<_, i64>(5)?,
                    "resolved": r.get::<_, i64>(6)? != 0});
                if let (Some(t), Some(m)) = (anchor, o.as_object_mut())
                    && let Ok(v) = serde_json::from_str::<Value>(&t)
                {
                    m.insert("anchor".into(), v);
                }
                Ok(o)
            })?
            .collect::<Result<_, _>>()?;
        Ok(json!({"comments": comments}))
    }

    fn lint(&self, a: &Value) -> R<Value> {
        let id = req_s(a, "planId")?;
        let p = plan_row(&self.conn, id)?;
        let rev = match parse_sel(a)? {
            None => head_rev(&self.conn, id)?,
            Some(Value::String(t)) if t == "latest" => head_rev(&self.conn, id)?,
            Some(Value::String(t)) if t == "approved" => {
                p.approved
                    .as_ref()
                    .ok_or_else(|| PlanError::Invalid("no approved revision".into()))?
                    .revision
            }
            Some(v) => v
                .as_i64()
                .ok_or_else(|| PlanError::Invalid("revision must be an integer".into()))?,
        };
        let lv = match opt_i(a, "ledgerVersion")? {
            Some(v) => v,
            None => head_led(&self.conn, id)?,
        };
        let r = load_rev(&self.conn, id, rev)?;
        let l = load_led(&self.conn, id, lv)?;
        let (e, w) = lint(&p.title, &r.body, &l.ledger);
        Ok(json!({"errors": findings(&e), "warnings": findings(&w), "ok": e.is_empty()}))
    }

    fn status(&self, a: &Value) -> R<Value> {
        let id = req_s(a, "planId")?;
        let p = plan_row(&self.conn, id)?;
        let rev = load_rev(&self.conn, id, head_rev(&self.conn, id)?)?;
        let led = load_led(&self.conn, id, head_led(&self.conn, id)?)?.ledger;
        let (errors, _) = lint(&p.title, &rev.body, &led);
        let blocking: Vec<&crate::ledger::OpenItem> =
            led.open_items.iter().filter(|o| o.blocking).collect();
        let next = if let Some(o) = blocking.first() {
            o.text.clone()
        } else if p.archived {
            "restore the plan".to_owned()
        } else {
            match p.status.as_str() {
                "draft" if errors.is_empty() => "submit for review".to_owned(),
                "draft" => "fix lint errors".to_owned(),
                "in_review" => "wait for a person to review in the Control Center".to_owned(),
                _ => "implement the approved revision".to_owned(),
            }
        };
        let (n, m, k) = (
            led.locked_decisions.len(),
            led.open_items.len(),
            blocking.len(),
        );
        Ok(json!({
            "planId": id, "locked": n, "open": m, "blocking": k, "next": next,
            "line": format!("Locked: {n} | Open: {m} (blocking: {k}) | Next: {next}"),
        }))
    }

    fn implement_prompt(&self, a: &Value) -> R<Value> {
        let id = req_s(a, "planId")?;
        let p = plan_row(&self.conn, id)?;
        let ap = p
            .approved
            .clone()
            .ok_or_else(|| PlanError::Invalid("the plan has no approved revision".into()))?;
        let led = load_led(&self.conn, id, ap.ledger_version)?.ledger;
        let ident = match s(a, "identity") {
            Some(i) => i.chars().take(64).collect::<String>(),
            None => sha256_hex(self.identity.as_bytes())
                .trim_start_matches("sha256:")
                .chars()
                .take(12)
                .collect(),
        };
        let uri = format!("codemcp://plans/{id}/revisions/{}", ap.revision);
        let mut t = String::new();
        // The current title may be one nobody approved. One line only: older approvals allowed line breaks.
        let title = ap
            .title
            .as_deref()
            .filter(|t| !t.chars().any(char::is_control))
            .map_or(String::new(), |t| format!("\"{t}\" "));
        t.push_str(&format!(
            "Implement the approved CodeMCP work plan {title}({id}).\n\n"
        ));
        t.push_str(&format!("Pinned revision: {uri}\n"));
        t.push_str(&format!("Body hash: {}\n", ap.body_hash));
        t.push_str(&format!(
            "Ledger hash: {} (ledger version {})\n",
            ap.ledger_hash, ap.ledger_version
        ));
        t.push_str(&format!("Workspace identity: {ident}\n\n"));
        t.push_str(
            "Before you change anything, read the pinned revision with resource_read, verify the hash with plan_read \
             (contentSha256), and stop if they differ. Work only in the active workspace. Report each step with \
             plan_progress (pass approvedRevision, approvedLedgerHash and the current expectedProgressVersion) and \
             finish with plan_complete.\n\nSteps:\n",
        );
        for (i, st) in led.steps.iter().enumerate() {
            t.push_str(&format!("{}. [{}] {}", i + 1, st.id, st.title));
            if !st.depends_on.is_empty() {
                t.push_str(&format!(" (depends on: {})", st.depends_on.join(", ")));
            }
            t.push('\n');
            for c in &st.acceptance_criteria {
                t.push_str(&format!("   - accept: {c}\n"));
            }
        }
        Ok(json!({
            "prompt": t, "uri": uri, "bodyHash": ap.body_hash, "ledgerHash": ap.ledger_hash,
            "revision": ap.revision, "ledgerVersion": ap.ledger_version,
        }))
    }

    fn progress_view(&self, c: &Connection, p: &Plan) -> R<Value> {
        let ap = p
            .approved
            .as_ref()
            .ok_or_else(|| PlanError::Conflict("the plan has no approved revision".into()))?;
        let led = load_led(c, &p.id, ap.ledger_version)?.ledger;
        let states = progress_states(c, &p.id)?;
        let steps: Vec<Value> = led
            .steps
            .iter()
            .map(|st| {
                let (state, ev) = states
                    .get(&st.id)
                    .cloned()
                    .unwrap_or_else(|| ("pending".into(), None));
                let mut o = json!({"id": st.id, "state": state});
                if let (Some(e), Some(m)) = (ev, o.as_object_mut()) {
                    m.insert("evidence".into(), Value::String(e));
                }
                o
            })
            .collect();
        Ok(
            json!({"progressVersion": p.progress_version, "steps": steps,
            "completion": p.completion.clone().unwrap_or(Value::Null)}),
        )
    }

    fn pinned<'p>(&self, a: &Value, p: &'p Plan) -> R<&'p Approved> {
        let ap = p
            .approved
            .as_ref()
            .ok_or_else(|| PlanError::Conflict("the plan has no approved revision".into()))?;
        if req_i(a, "approvedRevision")? != ap.revision
            || req_s(a, "approvedLedgerHash")? != ap.ledger_hash
        {
            return Err(PlanError::Conflict(
                "approvedRevision or approvedLedgerHash does not match the approved snapshot"
                    .into(),
            ));
        }
        Ok(ap)
    }

    fn progress(&self, a: &Value, who: &Who) -> R<Value> {
        let id = req_s(a, "planId")?;
        let step_id = req_s(a, "stepId")?;
        let outcome = req_s(a, "outcome")?;
        if !["started", "done", "blocked", "skipped"].contains(&outcome) {
            return Err(PlanError::Invalid(
                "outcome must be started, done, blocked or skipped".into(),
            ));
        }
        let expected = req_i(a, "expectedProgressVersion")?;
        let evidence = s(a, "evidence");
        if evidence.is_some_and(|e| e.chars().count() > 2000) {
            return Err(PlanError::Invalid(
                "evidence is limited to 2000 characters".into(),
            ));
        }
        let tx = self.tx(true)?;
        let p = plan_row(&tx, id)?;
        ensure_active(&p)?;
        let ap = self.pinned(a, &p)?.clone();
        if p.completion.is_some() {
            return Err(PlanError::Conflict("the plan is already completed".into()));
        }
        let led = load_led(&tx, id, ap.ledger_version)?.ledger;
        let step: &Step = led
            .steps
            .iter()
            .find(|st| st.id == step_id)
            .ok_or_else(|| PlanError::Invalid("unknown step".into()))?;
        if p.progress_version != expected {
            return Err(PlanError::Conflict(format!(
                "stale: progress version is {}",
                p.progress_version
            )));
        }
        let states = progress_states(&tx, id)?;
        if (outcome == "started" || outcome == "done")
            && !step.depends_on.iter().all(|d| finished(&states, d))
        {
            return Err(PlanError::Conflict(
                "the step depends on steps that are not done or skipped".into(),
            ));
        }
        tx.execute(
            "INSERT INTO progress(plan_id,step_id,state,evidence,at) VALUES (?1,?2,?3,?4,?5) \
             ON CONFLICT(plan_id,step_id) DO UPDATE SET state=excluded.state, evidence=excluded.evidence, at=excluded.at",
            params![id, step_id, outcome, evidence, now_ms()],
        )?;
        tx.execute(
            "UPDATE plans SET progress_version=progress_version+1, updated_at=?2 WHERE plan_id=?1",
            params![id, now_ms()],
        )?;
        log(&tx, id, "progress", who, &format!("{step_id}: {outcome}"))?;
        let p = plan_row(&tx, id)?;
        let out = self.progress_view(&tx, &p)?;
        tx.commit()?;
        Ok(out)
    }

    fn complete(&self, a: &Value, who: &Who) -> R<Value> {
        let id = req_s(a, "planId")?;
        let outcome = req_s(a, "outcome")?;
        if outcome != "done" && outcome != "abandoned" {
            return Err(PlanError::Invalid(
                "outcome must be done or abandoned".into(),
            ));
        }
        let summary_text = req_s(a, "summary")?;
        if summary_text.chars().count() > 4000 {
            return Err(PlanError::Invalid(
                "summary is limited to 4000 characters".into(),
            ));
        }
        let tx = self.tx(true)?;
        let p = plan_row(&tx, id)?;
        ensure_active(&p)?;
        let ap = self.pinned(a, &p)?.clone();
        if p.completion.is_some() {
            return Err(PlanError::Conflict("the plan is already completed".into()));
        }
        if outcome == "done" {
            let led = load_led(&tx, id, ap.ledger_version)?.ledger;
            let states = progress_states(&tx, id)?;
            if !led.steps.iter().all(|st| finished(&states, &st.id)) {
                return Err(PlanError::Conflict(
                    "every step must be done or skipped before the plan is done".into(),
                ));
            }
        }
        let rec = json!({"outcome": outcome, "summary": summary_text, "at": now_ms(),
            "attested": true, "by": who.author()});
        tx.execute(
            "UPDATE plans SET completion=?2, progress_version=progress_version+1, updated_at=?3 WHERE plan_id=?1",
            params![id, rec.to_string(), now_ms()],
        )?;
        log(&tx, id, "completed", who, outcome)?;
        tx.commit()?;
        Ok(
            json!({"planId": id, "outcome": outcome, "summary": summary_text,
            "at": rec["at"], "attested": true}),
        )
    }
}

fn findings(v: &[Finding]) -> Value {
    serde_json::to_value(v).unwrap_or(Value::Null)
}

fn check_anchor(v: &Value) -> R<String> {
    let o = v
        .as_object()
        .ok_or_else(|| PlanError::Invalid("anchor must be an object".into()))?;
    let mut out = Map::new();
    for (k, val) in o {
        match (k.as_str(), val) {
            ("line", Value::Number(n)) if n.as_i64().is_some_and(|l| l >= 1) => {
                out.insert(k.clone(), val.clone());
            }
            ("text", Value::String(t)) if t.chars().count() <= MAX_COMMENT => {
                out.insert(k.clone(), val.clone());
            }
            _ => {
                return Err(PlanError::Invalid(
                    "anchor takes a positive line and/or text".into(),
                ));
            }
        }
    }
    Ok(Value::Object(out).to_string())
}

fn add_comment(
    tx: &Transaction<'_>,
    id: &str,
    rev: i64,
    anchor: Option<String>,
    text: &str,
    author: &str,
) -> R<Value> {
    let n: i64 = tx.query_row(
        "SELECT COUNT(*) FROM comments WHERE plan_id=?1",
        [id],
        |r| r.get(0),
    )?;
    if n >= MAX_COMMENTS {
        return Err(PlanError::Full(format!(
            "a plan holds at most {MAX_COMMENTS} comments"
        )));
    }
    let at = now_ms();
    tx.execute(
        "INSERT INTO comments(plan_id,revision,anchor,text,author,created_at) VALUES (?1,?2,?3,?4,?5,?6)",
        params![id, rev, anchor, text, author, at],
    )?;
    let cid = tx.last_insert_rowid();
    tx.execute(
        "INSERT INTO events(plan_id,kind,at,actor,detail) VALUES (?1,'comment',?2,?3,?4)",
        params![id, at, author, format!("c-{cid}")],
    )?;
    tx.execute(
        "UPDATE plans SET updated_at=?2 WHERE plan_id=?1",
        params![id, at],
    )?;
    let commentary = json!({"commentId": format!("c-{cid}"), "revision": rev, "text": text,
        "author": author, "createdAtUnixMs": at, "resolved": false});
    Ok(commentary)
}

fn resolve(tx: &Transaction<'_>, p: &Plan, cid: &str) -> R<Value> {
    let n: i64 = cid
        .strip_prefix("c-")
        .and_then(|d| d.parse().ok())
        .ok_or_else(|| PlanError::Invalid("invalid commentId".into()))?;
    let changed = tx.execute(
        "UPDATE comments SET resolved=1 WHERE id=?1 AND plan_id=?2",
        params![n, p.id],
    )?;
    if changed == 0 {
        return Err(PlanError::NotFound("no such comment".into()));
    }
    Ok(json!({"commentId": cid, "resolved": true}))
}

fn apply_edits(body: &str, edits: Option<&Value>) -> R<String> {
    let edits = edits
        .and_then(Value::as_array)
        .filter(|e| !e.is_empty())
        .ok_or_else(|| PlanError::Invalid("edits must be a non-empty array".into()))?;
    let mut out = body.to_owned();
    for (i, e) in edits.iter().enumerate() {
        let find = s(e, "find")
            .filter(|f| !f.is_empty())
            .ok_or_else(|| PlanError::Invalid(format!("edit {i}: find is required")))?;
        let replace = s(e, "replace")
            .ok_or_else(|| PlanError::Invalid(format!("edit {i}: replace is required")))?;
        let count = out.matches(find).count();
        if count == 0 {
            return Err(PlanError::Invalid(format!("edit {i}: find text not found")));
        }
        if count > 1 && !flag(e, "all") {
            return Err(PlanError::Invalid(format!(
                "edit {i}: find text occurs {count} times; make it unique or set all"
            )));
        }
        // Checked before the text is built: a short `find` with a long `replace` can multiply it past any memory.
        let len = count
            .checked_mul(replace.len())
            .and_then(|added| added.checked_add(out.len() - count * find.len()))
            .unwrap_or(usize::MAX);
        check_body_len(len)?;
        out = out.replace(find, replace);
    }
    Ok(out)
}

/// JSON dispatch used by the NAPI module: one call = one method with JSON arguments, JSON result.
///
/// `_actor` inside `args` is chosen by the host (`"user"` for the editor UI, anything else is an assistant); user-only
/// methods are refused for assistants.
pub fn dispatch(
    store: &Store,
    method: &str,
    args: &Value,
    principal: &str,
) -> Result<Value, PlanError> {
    let actor = if s(args, "_actor") == Some("user") {
        Actor::User
    } else {
        Actor::Assistant
    };
    let who = Who { actor, principal };
    let c = &store.conn;
    match method {
        "list" => store.list(args),
        "read" | "revision" => {
            let id = req_s(args, "planId")?;
            if method == "revision" && args.get("revision").is_none_or(Value::is_null) {
                return Err(PlanError::Invalid("revision must be an integer".into()));
            }
            let p = plan_row(c, id)?;
            store.read_at(c, &p, parse_sel(args)?, opt_i(args, "ledgerVersion")?)
        }
        "history" => store.history(args),
        "comments" => store.comments(args),
        "lint" => store.lint(args),
        "status" => store.status(args),
        "implement_prompt" => store.implement_prompt(args),
        "progress_get" => {
            let p = plan_row(c, req_s(args, "planId")?)?;
            store.progress_view(c, &p)
        }
        "create" => store.create(args, &who),
        "update" => store.write_body(args, &who, Some(req_s(args, "body")?.to_owned())),
        "patch" => store.write_body(args, &who, None),
        "ledger_update" => store.ledger_update(args, &who),
        "comment" | "resolve_comment" => {
            if method == "resolve_comment" {
                let mut a = args.clone();
                if let Some(o) = a.as_object_mut() {
                    let cid = o.get("commentId").cloned().unwrap_or(Value::Null);
                    o.insert("resolveCommentId".into(), cid);
                }
                return store.comment(&a, &who);
            }
            store.comment(args, &who)
        }
        "withdraw" => store.withdraw(args, &who),
        "submit" => store.submit(args, &who),
        "archive" => store.set_archived(args, &who, true),
        "restore" => store.set_archived(args, &who, false),
        "delete" => store.delete(args, &who, false),
        "progress" => store.progress(args, &who),
        "complete" => store.complete(args, &who),
        "approve" => store.approve(args, &who),
        "reject" => store.reject(args, &who),
        "lock_decision" => store.lock_decision(args, &who),
        "user_edit" => {
            who.require_user()?;
            store.write_body(args, &who, Some(req_s(args, "body")?.to_owned()))
        }
        "purge" => store.delete(args, &who, true),
        "restore_approved" => store.restore_approved(args, &who),
        _ => Err(PlanError::Invalid(format!("unknown method {method}"))),
    }
}
