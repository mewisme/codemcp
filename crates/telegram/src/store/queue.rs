//! Delivery outbox and activity log: bounded, sanitized, free of secrets and raw chat text.

use rusqlite::{OptionalExtension, Transaction, params};
use serde::{Deserialize, Serialize};

use super::{Result, Store, StoreError, clean, id_string, opt_id_string};

/// Maximum outbox rows kept; the oldest unsent rows are dropped beyond this.
pub const OUTBOX_CAP: i64 = 500;
/// Maximum activity rows kept.
pub const ACTIVITY_CAP: i64 = 1000;
/// Maximum outbox text length in chars.
pub const OUTBOX_TEXT_MAX: usize = 4096;
/// Maximum activity summary length in chars.
pub const SUMMARY_MAX: usize = 200;

/// Outbox row status.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum OutboxStatus {
    /// Waiting to be sent.
    Queued,
    /// Claimed by the sender.
    Sending,
    /// Delivered.
    Sent,
    /// Permanently failed.
    Failed,
    /// Outcome unknown (crash while sending); never re-sent silently.
    Unknown,
    /// Cancelled or evicted.
    Dropped,
}

impl OutboxStatus {
    fn as_str(self) -> &'static str {
        match self {
            Self::Queued => "queued",
            Self::Sending => "sending",
            Self::Sent => "sent",
            Self::Failed => "failed",
            Self::Unknown => "unknown",
            Self::Dropped => "dropped",
        }
    }
    fn parse(s: &str) -> Result<Self> {
        Ok(match s {
            "queued" => Self::Queued,
            "sending" => Self::Sending,
            "sent" => Self::Sent,
            "failed" => Self::Failed,
            "unknown" => Self::Unknown,
            "dropped" => Self::Dropped,
            _ => return Err(StoreError::Invalid),
        })
    }
}

/// Outbox message kind (free-form short label, e.g. `reply` or `notification`).
pub type OutboxKind = String;

/// One outbox row.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OutboxRow {
    /// Row id.
    pub id: i64,
    /// Bot the row belongs to.
    #[serde(with = "id_string")]
    pub bot_id: i64,
    /// Recipient user (private chat id equals the user id).
    #[serde(with = "id_string")]
    pub user_id: i64,
    /// Kind label.
    pub kind: OutboxKind,
    /// Already-sanitized text.
    pub text: String,
    /// Status.
    pub status: OutboxStatus,
    /// Delivery attempts so far.
    pub attempts: i64,
    /// Earliest next attempt.
    pub next_retry_at_ms: i64,
    /// Last error code.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error_code: Option<String>,
    /// Creation time.
    pub created_at_ms: i64,
    /// Policy revision the row was queued under.
    pub policy_revision: i64,
}

/// Outbox counts by status plus lifetime eviction counter.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OutboxCounts {
    /// Queued.
    pub queued: i64,
    /// Sending.
    pub sending: i64,
    /// Sent.
    pub sent: i64,
    /// Failed.
    pub failed: i64,
    /// Unknown.
    pub unknown: i64,
    /// Dropped.
    pub dropped: i64,
    /// Rows evicted because the outbox was full (lifetime).
    pub evicted: i64,
}

/// One activity log entry.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ActivityEntry {
    /// Row id.
    pub id: i64,
    /// Time.
    pub at_ms: i64,
    /// Event type.
    #[serde(rename = "type")]
    pub kind: String,
    /// Result label.
    pub result: String,
    /// Related user.
    #[serde(
        with = "opt_id_string",
        default,
        skip_serializing_if = "Option::is_none"
    )]
    pub user_id: Option<i64>,
    /// Sanitized summary.
    pub summary: String,
}

/// Cancel queued deliveries of an account.
pub(crate) fn cancel_queued(tx: &Transaction<'_>, bot_id: i64, user_id: i64) -> Result<()> {
    tx.execute(
        "UPDATE outbox SET status = 'dropped' WHERE bot_id = ?1 AND user_id = ?2 \
         AND status = 'queued'",
        params![bot_id, user_id],
    )?;
    Ok(())
}

/// Strip control characters, redact long token-looking runs and cap the length.
fn redact(s: &str, max: usize) -> String {
    let mut out = String::new();
    let mut run = String::new();
    let flush = |run: &mut String, out: &mut String| {
        if run.chars().count() >= 32 {
            out.push_str("[redacted]");
        } else {
            out.push_str(run);
        }
        run.clear();
    };
    for c in s.chars().filter(|c| !c.is_control()) {
        if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
            run.push(c);
        } else {
            flush(&mut run, &mut out);
            out.push(c);
        }
    }
    flush(&mut run, &mut out);
    out.chars().take(max).collect()
}

const OUTBOX_SELECT: &str = "SELECT id, bot_id, user_id, kind, text, status, attempts, \
     next_retry_at_ms, error_code, created_at_ms, policy_revision FROM outbox";

fn outbox_row(r: &rusqlite::Row<'_>) -> rusqlite::Result<Result<OutboxRow>> {
    let status: String = r.get(5)?;
    let row = (
        r.get(0)?,
        r.get(1)?,
        r.get(2)?,
        r.get(3)?,
        r.get(4)?,
        r.get(6)?,
        r.get(7)?,
        r.get(8)?,
        r.get(9)?,
        r.get(10)?,
    );
    Ok(OutboxStatus::parse(&status).map(|status| OutboxRow {
        id: row.0,
        bot_id: row.1,
        user_id: row.2,
        kind: row.3,
        text: row.4,
        status,
        attempts: row.5,
        next_retry_at_ms: row.6,
        error_code: row.7,
        created_at_ms: row.8,
        policy_revision: row.9,
    }))
}

impl Store {
    /// Queue a safe, already-sanitized message (truncated to 4096 chars). When the outbox exceeds
    /// [`OUTBOX_CAP`] the oldest non-sending rows are evicted and counted.
    ///
    /// # Errors
    /// Database failure.
    pub fn enqueue(
        &self,
        bot_id: i64,
        user_id: i64,
        kind: &str,
        text: &str,
        policy_revision: i64,
        now_ms: i64,
    ) -> Result<i64> {
        self.write(|tx| {
            tx.execute(
                "INSERT INTO outbox (bot_id, user_id, kind, text, status, next_retry_at_ms, \
                 created_at_ms, policy_revision) VALUES (?1, ?2, ?3, ?4, 'queued', ?5, ?5, ?6)",
                params![
                    bot_id,
                    user_id,
                    clean(kind, 32),
                    text.chars()
                        .filter(|c| !c.is_control() || *c == '\n')
                        .take(OUTBOX_TEXT_MAX)
                        .collect::<String>(),
                    now_ms,
                    policy_revision
                ],
            )?;
            let id = tx.last_insert_rowid();
            let over: i64 = tx
                .query_row("SELECT COUNT(*) FROM outbox", [], |r| r.get::<_, i64>(0))?
                - OUTBOX_CAP;
            if over > 0 {
                let n = tx.execute(
                    "DELETE FROM outbox WHERE id IN (SELECT id FROM outbox WHERE status != \
                     'sending' AND id != ?2 ORDER BY id LIMIT ?1)",
                    params![over, id],
                )?;
                tx.execute(
                    "UPDATE settings SET outbox_dropped = outbox_dropped + ?1 WHERE id = 1",
                    [n as i64],
                )?;
            }
            Ok(id)
        })
    }

    /// Claim the oldest due queued row, marking it `sending` and counting the attempt.
    ///
    /// # Errors
    /// Database failure.
    pub fn claim_next_due(&self, now_ms: i64) -> Result<Option<OutboxRow>> {
        self.write(|tx| {
            let id: Option<i64> = tx
                .query_row(
                    "SELECT id FROM outbox WHERE status = 'queued' AND next_retry_at_ms <= ?1 \
                     ORDER BY id LIMIT 1",
                    [now_ms],
                    |r| r.get(0),
                )
                .optional()?;
            let Some(id) = id else { return Ok(None) };
            tx.execute(
                "UPDATE outbox SET status = 'sending', attempts = attempts + 1 WHERE id = ?1",
                [id],
            )?;
            tx.query_row(&format!("{OUTBOX_SELECT} WHERE id = ?1"), [id], outbox_row)?
                .map(Some)
        })
    }

    fn finish(
        &self,
        id: i64,
        status: OutboxStatus,
        error: Option<&str>,
        retry_at: Option<i64>,
    ) -> Result<bool> {
        self.write(|tx| {
            Ok(tx.execute(
                "UPDATE outbox SET status = ?2, error_code = ?3, \
                 next_retry_at_ms = COALESCE(?4, next_retry_at_ms) \
                 WHERE id = ?1 AND status = 'sending'",
                params![id, status.as_str(), error.map(|e| clean(e, 64)), retry_at],
            )? > 0)
        })
    }

    /// Mark a claimed row delivered. Returns false when it was no longer `sending`.
    ///
    /// # Errors
    /// Database failure.
    pub fn mark_sent(&self, id: i64) -> Result<bool> {
        self.finish(id, OutboxStatus::Sent, None, None)
    }

    /// Mark a claimed row permanently failed.
    ///
    /// # Errors
    /// Database failure.
    pub fn mark_failed(&self, id: i64, error_code: &str) -> Result<bool> {
        self.finish(id, OutboxStatus::Failed, Some(error_code), None)
    }

    /// Return a claimed row to the queue for a later retry.
    ///
    /// # Errors
    /// Database failure.
    pub fn mark_retry(&self, id: i64, error_code: &str, next_retry_at_ms: i64) -> Result<bool> {
        self.finish(
            id,
            OutboxStatus::Queued,
            Some(error_code),
            Some(next_retry_at_ms),
        )
    }

    /// Mark a claimed row's outcome unknown (never re-sent automatically).
    ///
    /// # Errors
    /// Database failure.
    pub fn mark_unknown(&self, id: i64, error_code: &str) -> Result<bool> {
        self.finish(id, OutboxStatus::Unknown, Some(error_code), None)
    }

    /// Startup recovery: rows left `sending` become `unknown`. Returns how many.
    ///
    /// # Errors
    /// Database failure.
    pub fn recover_outbox(&self) -> Result<usize> {
        self.write(|tx| {
            Ok(tx.execute(
                "UPDATE outbox SET status = 'unknown', error_code = 'interrupted' \
                 WHERE status = 'sending'",
                [],
            )?)
        })
    }

    /// Delete finished rows created before `older_than_ms`; returns how many.
    ///
    /// # Errors
    /// Database failure.
    pub fn purge_outbox(&self, older_than_ms: i64) -> Result<usize> {
        self.write(|tx| {
            Ok(tx.execute(
                "DELETE FROM outbox WHERE created_at_ms < ?1 \
                 AND status IN ('sent','failed','unknown','dropped')",
                [older_than_ms],
            )?)
        })
    }

    /// One outbox row.
    ///
    /// # Errors
    /// Database failure.
    pub fn outbox_row(&self, id: i64) -> Result<Option<OutboxRow>> {
        self.read(|c| {
            c.query_row(&format!("{OUTBOX_SELECT} WHERE id = ?1"), [id], outbox_row)
                .optional()?
                .transpose()
        })
    }

    /// Queue health counts.
    ///
    /// # Errors
    /// Database failure.
    pub fn outbox_counts(&self) -> Result<OutboxCounts> {
        self.read(|c| {
            let mut counts = OutboxCounts {
                evicted: c.query_row(
                    "SELECT outbox_dropped FROM settings WHERE id = 1",
                    [],
                    |r| r.get(0),
                )?,
                ..OutboxCounts::default()
            };
            let mut st = c.prepare("SELECT status, COUNT(*) FROM outbox GROUP BY status")?;
            for r in st.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?)))? {
                let (s, n) = r?;
                match OutboxStatus::parse(&s)? {
                    OutboxStatus::Queued => counts.queued = n,
                    OutboxStatus::Sending => counts.sending = n,
                    OutboxStatus::Sent => counts.sent = n,
                    OutboxStatus::Failed => counts.failed = n,
                    OutboxStatus::Unknown => counts.unknown = n,
                    OutboxStatus::Dropped => counts.dropped = n,
                }
            }
            Ok(counts)
        })
    }

    /// Append an activity entry (summary stripped of control chars, long token-like runs redacted,
    /// capped at 200 chars); keeps at most [`ACTIVITY_CAP`] rows.
    ///
    /// # Errors
    /// Database failure.
    pub fn record_activity(
        &self,
        now_ms: i64,
        kind: &str,
        result: &str,
        user_id: Option<i64>,
        summary: &str,
    ) -> Result<i64> {
        self.write(|tx| {
            tx.execute(
                "INSERT INTO activity (at_ms, type, result, user_id, summary) \
                 VALUES (?1, ?2, ?3, ?4, ?5)",
                params![
                    now_ms,
                    clean(kind, 64),
                    clean(result, 64),
                    user_id,
                    redact(summary, SUMMARY_MAX)
                ],
            )?;
            let id = tx.last_insert_rowid();
            tx.execute("DELETE FROM activity WHERE id <= ?1", [id - ACTIVITY_CAP])?;
            Ok(id)
        })
    }

    /// Newest-first entries with `id < before`, at most `limit` (clamped to 1..=200).
    ///
    /// # Errors
    /// Database failure.
    pub fn list_activity(&self, limit: usize, before: Option<i64>) -> Result<Vec<ActivityEntry>> {
        self.read(|c| {
            let mut st = c.prepare(
                "SELECT id, at_ms, type, result, user_id, summary FROM activity \
                 WHERE id < ?1 ORDER BY id DESC LIMIT ?2",
            )?;
            let rows = st.query_map(
                params![before.unwrap_or(i64::MAX), limit.clamp(1, 200) as i64],
                |r| {
                    Ok(ActivityEntry {
                        id: r.get(0)?,
                        at_ms: r.get(1)?,
                        kind: r.get(2)?,
                        result: r.get(3)?,
                        user_id: r.get(4)?,
                        summary: r.get(5)?,
                    })
                },
            )?;
            Ok(rows.collect::<std::result::Result<_, _>>()?)
        })
    }

    /// Delete activity older than `older_than_ms`; returns how many.
    ///
    /// # Errors
    /// Database failure.
    pub fn purge_activity(&self, older_than_ms: i64) -> Result<usize> {
        self.write(|tx| Ok(tx.execute("DELETE FROM activity WHERE at_ms < ?1", [older_than_ms])?))
    }
}
