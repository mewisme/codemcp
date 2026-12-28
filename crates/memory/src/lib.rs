//! Durable per-workspace memory with provenance, kept in a private SQLite database (never in the project tree).
//!
//! Design rules:
//! * Memory is separate from the transient context cache: nothing here is derived automatically from files.
//! * Every entry records who wrote it (`source`, `principal`), when, with what confidence and whether a *user* verified
//!   it. Only a user can mark an entry verified; assistant- or tool-written entries are never treated as fact.
//! * Lexical search uses FTS5 (bm25) with deterministic tie-breaking; text is size-limited and credentials are refused.
//! * The schema is versioned; a database written by a newer version is reported, never rewritten.

use rusqlite::{Connection, OptionalExtension, params};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::path::Path;
use unicode_normalization::{UnicodeNormalization, is_nfc};

/// Schema version this build writes.
pub const SCHEMA_VERSION: i64 = 1;
/// Longest memory text in characters.
pub const MAX_TEXT: usize = 8192;
/// Most JSON bytes of entries in one export page (a single larger entry still makes a page): it fits in one message frame.
const EXPORT_PAGE_BYTES: usize = 512 * 1024;
/// Most workspace/user entries a store holds; session entries are evicted first, others are never dropped silently.
pub const MAX_ENTRIES: i64 = 5000;
/// Session entries kept before the oldest are evicted.
pub const MAX_SESSION_ENTRIES: i64 = 500;

/// Failure kinds (mapped to protocol error codes by callers).
#[derive(Debug, thiserror::Error, PartialEq, Eq)]
pub enum MemError {
    /// Bad input.
    #[error("{0}")]
    Invalid(String),
    /// The text looks like a credential.
    #[error("the text looks like a credential or secret and is not stored")]
    Secret,
    /// No such entry.
    #[error("no such memory")]
    NotFound,
    /// The store is full; the user must delete entries.
    #[error("the memory store is full; delete entries first")]
    Full,
    /// Database written by a newer version.
    #[error("the memory database was written by a newer version")]
    SchemaTooNew,
    /// The entry changed since the caller read it.
    #[error("{0}")]
    Conflict(String),
    /// Storage failure (sanitized).
    #[error("memory storage error")]
    Storage,
}

impl MemError {
    /// Protocol error code name for this failure.
    pub fn code(&self) -> &'static str {
        match self {
            Self::Invalid(_) | Self::Secret | Self::NotFound => "InvalidRequest",
            Self::Full | Self::Conflict(_) => "Conflict",
            Self::SchemaTooNew => "UnsupportedCapability",
            Self::Storage => "Internal",
        }
    }
}

impl From<rusqlite::Error> for MemError {
    fn from(_: rusqlite::Error) -> Self {
        MemError::Storage
    }
}

/// Where an entry applies.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Scope {
    /// One conversation/session; evicted automatically.
    Session,
    /// This workspace.
    Workspace,
    /// About the person rather than the project. Kept in this workspace's store like the others: no other workspace sees it.
    User,
}

impl Scope {
    fn as_str(self) -> &'static str {
        match self {
            Scope::Session => "session",
            Scope::Workspace => "workspace",
            Scope::User => "user",
        }
    }
    fn parse(s: &str) -> Result<Self, MemError> {
        match s {
            "session" => Ok(Scope::Session),
            "workspace" => Ok(Scope::Workspace),
            "user" => Ok(Scope::User),
            _ => Err(MemError::Invalid(
                "scope must be session, workspace or user".into(),
            )),
        }
    }
}

/// Who produced an entry.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Source {
    /// Written or confirmed by the user in the editor UI.
    User,
    /// Written by an MCP caller acting as an assistant.
    Assistant,
    /// Produced by a tool.
    Tool,
    /// Imported from an export file.
    Import,
}

impl Source {
    fn as_str(self) -> &'static str {
        match self {
            Source::User => "user",
            Source::Assistant => "assistant",
            Source::Tool => "tool",
            Source::Import => "import",
        }
    }
}

/// Input for [`Store::save`].
#[derive(Debug, Clone)]
pub struct NewMemory {
    /// Scope.
    pub scope: Scope,
    /// Session id (required for session scope).
    pub session: Option<String>,
    /// `fact`, `observation`, `preference` or `instruction`.
    pub kind: String,
    /// The text.
    pub text: String,
    /// Free tags.
    pub tags: Vec<String>,
    /// Writer class.
    pub source: Source,
    /// Authenticated principal.
    pub principal: String,
    /// Writer's confidence 0..=1.
    pub confidence: f64,
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| i64::try_from(d.as_millis()).unwrap_or(0))
}

fn new_id() -> String {
    let mut b = [0u8; 8];
    let _ = getrandom::fill(&mut b);
    format!(
        "m-{}",
        b.iter().map(|x| format!("{x:02x}")).collect::<String>()
    )
}

/// Heuristic credential detector: refuses what must never be remembered.
pub fn looks_secret(text: &str) -> bool {
    let t = text;
    let has_run = |prefix: &str, min: usize| {
        t.match_indices(prefix).any(|(i, _)| {
            t[i + prefix.len()..]
                .chars()
                .take_while(|c| c.is_ascii_alphanumeric() || *c == '_' || *c == '-')
                .count()
                >= min
        })
    };
    // The same kinds as the output masking (workspace/redact.ts); tests/fixtures/tokens.json holds both to it.
    let github = ["ghp_", "gho_", "ghu_", "ghs_", "ghr_"];
    let slack = ["xoxa-", "xoxb-", "xoxp-", "xoxr-", "xoxs-"];
    if has_run("sk-", 16)
        || github.iter().any(|p| has_run(p, 20))
        || slack.iter().any(|p| has_run(p, 10))
    {
        return true;
    }
    if t.contains("-----BEGIN") && t.contains("PRIVATE KEY") {
        return true;
    }
    if t.match_indices("AKIA").any(|(i, _)| {
        t[i + 4..]
            .chars()
            .take_while(char::is_ascii_uppercase_or_digit)
            .count()
            >= 16
    }) {
        return true;
    }
    // JWT: three base64url segments starting with eyJ
    if t.split_whitespace()
        .any(|w| w.starts_with("eyJ") && w.matches('.').count() == 2 && w.len() > 30)
    {
        return true;
    }
    let lower = t.to_ascii_lowercase();
    for key in ["password", "passwd", "secret", "api_key", "apikey", "token"] {
        let mut from = 0;
        while let Some(i) = lower[from..].find(key) {
            let rest = &t[from + i + key.len()..];
            let rest = rest.trim_start_matches([' ', '"', '\'']);
            if let Some(v) = rest.strip_prefix(['=', ':']) {
                let v = v.trim_start_matches([' ', '"', '\'']);
                if v.chars()
                    .take_while(|c| !c.is_whitespace() && *c != '"' && *c != '\'')
                    .count()
                    >= 12
                {
                    return true;
                }
            }
            from += i + key.len();
        }
    }
    t.to_ascii_lowercase().contains("bearer ")
        && t.split_whitespace().any(|w| {
            w.len() >= 24
                && w.chars()
                    .all(|c| c.is_ascii_alphanumeric() || "-_.~+/=".contains(c))
        })
}

trait AsciiUpperDigit {
    fn is_ascii_uppercase_or_digit(&self) -> bool;
}
impl AsciiUpperDigit for char {
    fn is_ascii_uppercase_or_digit(&self) -> bool {
        self.is_ascii_uppercase() || self.is_ascii_digit()
    }
}

/// A memory store.
pub struct Store {
    conn: Connection,
}

const MIGRATION_1: &str = "
CREATE TABLE memories(
  rowid INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  scope TEXT NOT NULL CHECK(scope IN ('session','workspace','user')),
  session TEXT,
  kind TEXT NOT NULL CHECK(kind IN ('fact','observation','preference','instruction')),
  text TEXT NOT NULL,
  tags TEXT NOT NULL DEFAULT '',
  source TEXT NOT NULL CHECK(source IN ('user','assistant','tool','import')),
  principal TEXT NOT NULL,
  confidence REAL NOT NULL CHECK(confidence >= 0 AND confidence <= 1),
  verified INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1
);
CREATE INDEX memories_scope ON memories(scope, rowid);
CREATE VIRTUAL TABLE memories_fts USING fts5(text, tags, content='memories', content_rowid='rowid', tokenize='porter unicode61');
CREATE TRIGGER memories_ai AFTER INSERT ON memories BEGIN
  INSERT INTO memories_fts(rowid, text, tags) VALUES (new.rowid, new.text, new.tags);
END;
CREATE TRIGGER memories_ad AFTER DELETE ON memories BEGIN
  INSERT INTO memories_fts(memories_fts, rowid, text, tags) VALUES ('delete', old.rowid, old.text, old.tags);
END;
CREATE TRIGGER memories_au AFTER UPDATE ON memories BEGIN
  INSERT INTO memories_fts(memories_fts, rowid, text, tags) VALUES ('delete', old.rowid, old.text, old.tags);
  INSERT INTO memories_fts(rowid, text, tags) VALUES (new.rowid, new.text, new.tags);
END;
CREATE TABLE meta(key TEXT PRIMARY KEY, value TEXT NOT NULL);
";

const COLS: &str = "id, scope, session, kind, text, tags, source, principal, confidence, verified, created_at, updated_at, rowid, revision";

fn row_json(r: &rusqlite::Row<'_>) -> rusqlite::Result<Value> {
    let tags: String = r.get(5)?;
    Ok(json!({
        "id": r.get::<_, String>(0)?, "scope": r.get::<_, String>(1)?, "session": r.get::<_, Option<String>>(2)?,
        "kind": r.get::<_, String>(3)?, "text": r.get::<_, String>(4)?,
        "tags": tags.split('\u{1f}').filter(|t| !t.is_empty()).collect::<Vec<_>>(),
        "source": r.get::<_, String>(6)?, "principal": r.get::<_, String>(7)?, "confidence": r.get::<_, f64>(8)?,
        "verified": r.get::<_, i64>(9)? != 0, "createdAtUnixMs": r.get::<_, i64>(10)?, "updatedAtUnixMs": r.get::<_, i64>(11)?,
        "seq": r.get::<_, i64>(12)?, "revision": r.get::<_, i64>(13)?,
    }))
}

/// The one stored form of a text: a letter with its accents composed. The search index and queries split decomposed text apart.
fn composed(text: &str) -> String {
    text.nfc().collect()
}

fn tags_join(tags: &[String]) -> Result<String, MemError> {
    let tags: Vec<String> = tags.iter().map(|t| composed(t)).collect();
    if tags.len() > 16
        || tags.iter().any(|t| {
            t.is_empty()
                || t.chars().count() > 40
                || t.chars().any(|c| c.is_control() || c == '\u{1f}')
        })
    {
        return Err(MemError::Invalid(
            "at most 16 tags of 1-40 printable characters".into(),
        ));
    }
    if tags.iter().any(|t| looks_secret(t)) {
        return Err(MemError::Secret);
    }
    Ok(tags.join("\u{1f}"))
}

/// Brings entries saved before texts were composed into the form that searches expect, once per database.
fn compose_older_entries(conn: &Connection) -> Result<(), MemError> {
    let done: Option<String> = conn
        .query_row("SELECT value FROM meta WHERE key='text_form'", [], |r| {
            r.get(0)
        })
        .optional()?;
    if done.is_some() {
        return Ok(());
    }
    let tx = conn.unchecked_transaction()?;
    let rows: Vec<(i64, String, String)> = tx
        .prepare("SELECT rowid, text, tags FROM memories")?
        .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?
        .collect::<Result<_, _>>()?;
    for (rowid, text, tags) in rows {
        if !is_nfc(&text) || !is_nfc(&tags) {
            tx.execute(
                "UPDATE memories SET text=?2, tags=?3 WHERE rowid=?1",
                params![rowid, composed(&text), composed(&tags)],
            )?;
        }
    }
    tx.execute(
        "INSERT OR REPLACE INTO meta(key, value) VALUES ('text_form', 'nfc')",
        [],
    )?;
    tx.commit()?;
    Ok(())
}

impl Store {
    /// Opens (creating and migrating) the database at `path` for the workspace `identity`.
    pub fn open(path: &Path, identity: &str) -> Result<Self, MemError> {
        let conn = Connection::open(path)?;
        conn.pragma_update(None, "journal_mode", "WAL")?;
        conn.pragma_update(None, "synchronous", "NORMAL")?;
        let v: i64 = conn.query_row("PRAGMA user_version", [], |r| r.get(0))?;
        if v > SCHEMA_VERSION {
            return Err(MemError::SchemaTooNew);
        }
        if v == 0 {
            let tx = conn.unchecked_transaction()?;
            tx.execute_batch(MIGRATION_1)?;
            tx.execute(
                "INSERT INTO meta(key, value) VALUES ('workspace_identity', ?1), ('text_form', 'nfc')",
                [identity],
            )?;
            tx.pragma_update(None, "user_version", SCHEMA_VERSION)?;
            tx.commit()?;
        } else {
            let stored: Option<String> = conn
                .query_row(
                    "SELECT value FROM meta WHERE key='workspace_identity'",
                    [],
                    |r| r.get(0),
                )
                .optional()?;
            if stored.as_deref() != Some(identity) {
                return Err(MemError::Invalid(
                    "this database belongs to a different workspace".into(),
                ));
            }
            compose_older_entries(&conn)?;
        }
        Ok(Self { conn })
    }

    fn validate_text(text: &str) -> Result<(), MemError> {
        if text.trim().is_empty() || text.chars().count() > MAX_TEXT {
            return Err(MemError::Invalid(format!(
                "text must be 1-{MAX_TEXT} characters"
            )));
        }
        if text.chars().any(|c| c == '\0') {
            return Err(MemError::Invalid("text must not contain NUL".into()));
        }
        if looks_secret(text) {
            return Err(MemError::Secret);
        }
        Ok(())
    }

    /// Stores a new entry. Assistant/tool/import entries are never verified and their confidence is capped.
    pub fn save(&self, mut n: NewMemory) -> Result<Value, MemError> {
        n.text = composed(&n.text);
        Self::validate_text(&n.text)?;
        if !["fact", "observation", "preference", "instruction"].contains(&n.kind.as_str()) {
            return Err(MemError::Invalid(
                "kind must be fact, observation, preference or instruction".into(),
            ));
        }
        if !(0.0..=1.0).contains(&n.confidence) {
            return Err(MemError::Invalid(
                "confidence must be between 0 and 1".into(),
            ));
        }
        if n.scope == Scope::Session && n.session.as_deref().is_none_or(str::is_empty) {
            return Err(MemError::Invalid("session scope needs a session id".into()));
        }
        let tags = tags_join(&n.tags)?;
        let user = n.source == Source::User;
        let confidence = if user {
            n.confidence
        } else {
            n.confidence.min(0.7)
        };
        let durable: i64 = self.conn.query_row(
            "SELECT COUNT(*) FROM memories WHERE scope != 'session'",
            [],
            |r| r.get(0),
        )?;
        if n.scope != Scope::Session && durable >= MAX_ENTRIES {
            return Err(MemError::Full);
        }
        let id = new_id();
        let t = now_ms();
        self.conn.execute(
            "INSERT INTO memories(id, scope, session, kind, text, tags, source, principal, confidence, verified, created_at, updated_at) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?11)",
            params![id, n.scope.as_str(), n.session, n.kind, n.text, tags, n.source.as_str(), n.principal, confidence, i64::from(user), t],
        )?;
        if n.scope == Scope::Session {
            self.conn.execute(
                "DELETE FROM memories WHERE scope='session' AND rowid NOT IN (SELECT rowid FROM memories WHERE scope='session' ORDER BY rowid DESC LIMIT ?1)",
                [MAX_SESSION_ENTRIES],
            )?;
        }
        self.get(&id)
    }

    /// One entry.
    pub fn get(&self, id: &str) -> Result<Value, MemError> {
        self.conn
            .query_row(
                &format!("SELECT {COLS} FROM memories WHERE id=?1"),
                [id],
                row_json,
            )
            .optional()?
            .ok_or(MemError::NotFound)
    }

    /// Entries newest first; `before_seq` pages backwards.
    pub fn list(
        &self,
        scope: Option<Scope>,
        session: Option<&str>,
        limit: usize,
        before_seq: Option<i64>,
    ) -> Result<Value, MemError> {
        let limit = i64::try_from(limit.clamp(1, 200)).unwrap_or(200);
        let mut stmt = self.conn.prepare(&format!(
            "SELECT {COLS} FROM memories WHERE (?1 IS NULL OR scope=?1) AND (?2 IS NULL OR session=?2) AND (?3 IS NULL OR rowid < ?3) ORDER BY rowid DESC LIMIT ?4"
        ))?;
        let rows = stmt
            .query_map(
                params![scope.map(Scope::as_str), session, before_seq, limit],
                row_json,
            )?
            .collect::<Result<Vec<_>, _>>()?;
        let next = if rows.len() as i64 == limit {
            rows.last().and_then(|r| r["seq"].as_i64())
        } else {
            None
        };
        Ok(json!({"memories": rows, "nextBeforeSeq": next}))
    }

    /// Turns free text into a safe FTS5 query: words are quoted (so operators and punctuation have no meaning), all
    /// must match, and the last one matches as a prefix.
    pub fn fts_query(q: &str) -> Result<String, MemError> {
        let words: Vec<String> = composed(q)
            .split(|c: char| !c.is_alphanumeric())
            .filter(|w| !w.is_empty())
            .take(12)
            .map(str::to_owned)
            .collect();
        if words.is_empty() {
            return Err(MemError::Invalid(
                "the query has no searchable words".into(),
            ));
        }
        let last = words.len() - 1;
        Ok(words
            .iter()
            .enumerate()
            .map(|(i, w)| {
                if i == last {
                    format!("\"{w}\"*")
                } else {
                    format!("\"{w}\"")
                }
            })
            .collect::<Vec<_>>()
            .join(" "))
    }

    /// Ranked lexical search (bm25), ties broken by recency, so results are deterministic.
    pub fn search(
        &self,
        query: &str,
        scope: Option<Scope>,
        session: Option<&str>,
        limit: usize,
    ) -> Result<Value, MemError> {
        let fts = Self::fts_query(query)?;
        let limit = i64::try_from(limit.clamp(1, 100)).unwrap_or(100);
        let mut stmt = self.conn.prepare(&format!(
            "SELECT {} FROM memories m JOIN memories_fts f ON f.rowid = m.rowid WHERE memories_fts MATCH ?1 AND (?2 IS NULL OR m.scope=?2) AND (?3 IS NULL OR m.session=?3) ORDER BY bm25(memories_fts), m.rowid DESC LIMIT ?4",
            COLS.split(", ").map(|c| format!("m.{c}")).collect::<Vec<_>>().join(", ")
        ))?;
        let rows = stmt
            .query_map(
                params![fts, scope.map(Scope::as_str), session, limit],
                row_json,
            )?
            .collect::<Result<Vec<_>, _>>()?;
        Ok(json!({"memories": rows}))
    }

    /// Edits text, tags, confidence or verification. Only `actor == User` may verify an entry; any change of the text by a
    /// non-user clears verification, because the verified claim no longer describes what is stored.
    #[allow(clippy::too_many_arguments)]
    pub fn update(
        &self,
        id: &str,
        expected_revision: Option<i64>,
        text: Option<&str>,
        tags: Option<&[String]>,
        confidence: Option<f64>,
        verified: Option<bool>,
        actor: Source,
    ) -> Result<Value, MemError> {
        let cur = self.get(id)?;
        Self::check_revision(&cur, expected_revision)?;
        let mut new_text = cur["text"].as_str().unwrap_or_default().to_owned();
        let mut was_verified = cur["verified"].as_bool().unwrap_or(false);
        if let Some(t) = text {
            new_text = composed(t);
            Self::validate_text(&new_text)?;
            if actor != Source::User {
                was_verified = false;
            }
        }
        if let Some(v) = verified {
            if v && actor != Source::User {
                return Err(MemError::Invalid(
                    "only the user can verify a memory".into(),
                ));
            }
            was_verified = v;
        }
        let new_tags = match tags {
            Some(t) => tags_join(t)?,
            None => cur["tags"]
                .as_array()
                .map(|a| {
                    a.iter()
                        .filter_map(|v| v.as_str())
                        .collect::<Vec<_>>()
                        .join("\u{1f}")
                })
                .unwrap_or_default(),
        };
        let mut conf = confidence.unwrap_or_else(|| cur["confidence"].as_f64().unwrap_or(0.5));
        if !(0.0..=1.0).contains(&conf) {
            return Err(MemError::Invalid(
                "confidence must be between 0 and 1".into(),
            ));
        }
        if actor != Source::User {
            conf = conf.min(0.7);
        }
        let changed = self.conn.execute("UPDATE memories SET text=?2, tags=?3, confidence=?4, verified=?5, updated_at=?6, revision=revision+1 WHERE id=?1 AND revision=?7", params![id, new_text, new_tags, conf, i64::from(was_verified), now_ms(), cur["revision"].as_i64()])?;
        if changed == 0 {
            return Err(MemError::Conflict(
                "the memory changed while it was being updated; read it again".into(),
            ));
        }
        self.get(id)
    }

    fn check_revision(cur: &Value, expected: Option<i64>) -> Result<(), MemError> {
        match expected {
            Some(e) if cur["revision"].as_i64() != Some(e) => Err(MemError::Conflict(format!(
                "the memory is at revision {}, not {e}; read it again before changing it",
                cur["revision"]
            ))),
            _ => Ok(()),
        }
    }

    /// Deletes an entry; with `expected_revision` only if nobody changed it since the caller read it.
    pub fn delete(&self, id: &str, expected_revision: Option<i64>) -> Result<(), MemError> {
        let cur = self.get(id)?;
        Self::check_revision(&cur, expected_revision)?;
        if self.conn.execute(
            "DELETE FROM memories WHERE id=?1 AND revision=?2",
            params![id, cur["revision"].as_i64()],
        )? == 0
        {
            return Err(MemError::Conflict(
                "the memory changed while it was being deleted; read it again".into(),
            ));
        }
        Ok(())
    }

    /// Drops every entry of one session.
    pub fn delete_session(&self, session: &str) -> Result<usize, MemError> {
        Ok(self.conn.execute(
            "DELETE FROM memories WHERE scope='session' AND session=?1",
            [session],
        )?)
    }

    /// One page of the export of durable entries (workspace and user scope), oldest first; secrets cannot be in it. A page
    /// is a document [`Store::import`] takes. `next` is the `after` of the following page, absent on the last one.
    pub fn export(&self, after: Option<i64>) -> Result<Value, MemError> {
        let mut stmt = self.conn.prepare(&format!(
            "SELECT {COLS} FROM memories WHERE scope != 'session' AND rowid > ?1 ORDER BY rowid"
        ))?;
        let mut rows = stmt.query_map([after.unwrap_or(0)], row_json)?;
        let (mut page, mut bytes, mut next) = (Vec::new(), 0, None);
        for row in rows.by_ref() {
            let row = row?;
            bytes += row.to_string().len();
            if bytes > EXPORT_PAGE_BYTES && !page.is_empty() {
                next = page.last().map(|r: &Value| r["seq"].clone());
                break;
            }
            page.push(row);
        }
        let mut doc = json!({"format": "codemcp-memory", "version": 1, "memories": page});
        if let Some(next) = next {
            doc["next"] = next;
        }
        Ok(doc)
    }

    /// Imports a document produced by [`Store::export`]. Entries are re-validated (size, secrets), get new ids, are marked
    /// `import` and unverified, and nothing existing is changed. Returns how many were added and skipped. When they do not
    /// all fit, none is added, so that repeating the import cannot add some twice.
    pub fn import(&self, doc: &Value) -> Result<Value, MemError> {
        if doc["format"] != "codemcp-memory" || doc["version"] != 1 {
            return Err(MemError::Invalid("not a CodeMCP memory export".into()));
        }
        let items = doc["memories"]
            .as_array()
            .ok_or_else(|| MemError::Invalid("memories must be a list".into()))?;
        if items.len() > 5000 {
            return Err(MemError::Invalid("too many entries".into()));
        }
        // One commit for the whole document; a return before it rolls everything back.
        let tx = self.conn.unchecked_transaction()?;
        let (mut added, mut skipped) = (0, 0);
        for m in items {
            let scope = m["scope"]
                .as_str()
                .map(Scope::parse)
                .transpose()
                .ok()
                .flatten();
            let (Some(scope), Some(text), Some(kind)) =
                (scope, m["text"].as_str(), m["kind"].as_str())
            else {
                skipped += 1;
                continue;
            };
            if scope == Scope::Session {
                skipped += 1;
                continue;
            }
            let tags: Vec<String> = m["tags"]
                .as_array()
                .map(|a| {
                    a.iter()
                        .filter_map(|t| t.as_str().map(str::to_owned))
                        .collect()
                })
                .unwrap_or_default();
            let n = NewMemory {
                scope,
                session: None,
                kind: kind.to_owned(),
                text: text.to_owned(),
                tags,
                source: Source::Import,
                principal: "import".into(),
                confidence: m["confidence"].as_f64().unwrap_or(0.5).clamp(0.0, 0.7),
            };
            match self.save(n) {
                Ok(_) => added += 1,
                Err(MemError::Full) => return Err(MemError::Full),
                Err(_) => skipped += 1,
            }
        }
        tx.commit()?;
        Ok(json!({"added": added, "skipped": skipped}))
    }

    /// Copies durable entries from another store file into this one (explicit identity migration). They arrive as with
    /// [`Store::import`]: re-validated, with new ids, marked `import` and unverified, also those a user had verified. The
    /// source database is only read.
    pub fn adopt(&self, other: &Path) -> Result<Value, MemError> {
        let src = Connection::open_with_flags(other, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)?;
        let v: i64 = src.query_row("PRAGMA user_version", [], |r| r.get(0))?;
        if v != SCHEMA_VERSION {
            return Err(MemError::Invalid(
                "the other database has an unsupported schema version".into(),
            ));
        }
        let mut stmt = src.prepare(&format!(
            "SELECT {COLS} FROM memories WHERE scope != 'session' ORDER BY rowid"
        ))?;
        let rows = stmt
            .query_map([], row_json)?
            .collect::<Result<Vec<_>, _>>()?;
        self.import(&json!({"format": "codemcp-memory", "version": 1, "memories": rows}))
    }

    /// Reclaims space and refreshes the search index.
    pub fn compact(&self) -> Result<(), MemError> {
        self.conn.execute(
            "INSERT INTO memories_fts(memories_fts) VALUES('optimize')",
            [],
        )?;
        self.conn.execute_batch("PRAGMA optimize; VACUUM;")?;
        Ok(())
    }

    /// Counts per scope.
    pub fn stats(&self) -> Result<Value, MemError> {
        let c = |s: &str| -> Result<i64, MemError> {
            Ok(self
                .conn
                .query_row("SELECT COUNT(*) FROM memories WHERE scope=?1", [s], |r| {
                    r.get(0)
                })?)
        };
        Ok(
            json!({"session": c("session")?, "workspace": c("workspace")?, "user": c("user")?, "schemaVersion": SCHEMA_VERSION, "maxEntries": MAX_ENTRIES}),
        )
    }

    /// Slow reference implementation used to check and benchmark FTS: scans every row.
    pub fn scan_search(&self, query: &str, limit: usize) -> Result<Vec<String>, MemError> {
        let words: Vec<String> = composed(query)
            .split(|c: char| !c.is_alphanumeric())
            .filter(|w| !w.is_empty())
            .map(str::to_lowercase)
            .collect();
        let mut stmt = self
            .conn
            .prepare("SELECT id, text FROM memories ORDER BY rowid DESC")?;
        let rows = stmt
            .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?
            .collect::<Result<Vec<_>, _>>()?;
        Ok(rows
            .into_iter()
            .filter(|(_, t)| {
                let l = t.to_lowercase();
                words.iter().all(|w| l.contains(w.as_str()))
            })
            .take(limit)
            .map(|(i, _)| i)
            .collect())
    }
}

/// JSON dispatch used by the NAPI module: one call = one method with JSON arguments, JSON result.
pub fn dispatch(
    store: &Store,
    method: &str,
    args: &Value,
    principal: &str,
) -> Result<Value, MemError> {
    let s = |k: &str| args.get(k).and_then(Value::as_str);
    let scope = || s("scope").map(Scope::parse).transpose();
    let limit =
        || usize::try_from(args.get("limit").and_then(Value::as_u64).unwrap_or(20)).unwrap_or(20);
    let tags = || -> Vec<String> {
        args.get("tags")
            .and_then(Value::as_array)
            .map(|a| {
                a.iter()
                    .filter_map(|t| t.as_str().map(str::to_owned))
                    .collect()
            })
            .unwrap_or_default()
    };
    // `actor` is chosen by the host (MCP caller = assistant, editor UI = user); the caller's arguments cannot set it.
    let actor = match args.get("_actor").and_then(Value::as_str) {
        Some("user") => Source::User,
        Some("tool") => Source::Tool,
        _ => Source::Assistant,
    };
    match method {
        "save" => store.save(NewMemory {
            scope: scope()?.unwrap_or(Scope::Workspace),
            session: s("session").map(str::to_owned),
            kind: s("kind").unwrap_or("observation").to_owned(),
            text: s("text")
                .ok_or_else(|| MemError::Invalid("text is required".into()))?
                .to_owned(),
            tags: tags(),
            source: actor,
            principal: principal.to_owned(),
            confidence: args
                .get("confidence")
                .and_then(Value::as_f64)
                .unwrap_or(0.5),
        }),
        "get" => store.get(s("id").ok_or_else(|| MemError::Invalid("id is required".into()))?),
        "list" => store.list(
            scope()?,
            s("session"),
            limit(),
            args.get("beforeSeq").and_then(Value::as_i64),
        ),
        "search" => store.search(
            s("query").ok_or_else(|| MemError::Invalid("query is required".into()))?,
            scope()?,
            s("session"),
            limit(),
        ),
        "update" => {
            let t = tags();
            store.update(
                s("id").ok_or_else(|| MemError::Invalid("id is required".into()))?,
                args.get("expectedRevision").and_then(Value::as_i64),
                s("text"),
                args.get("tags").map(|_| t.as_slice()),
                args.get("confidence").and_then(Value::as_f64),
                args.get("verified").and_then(Value::as_bool),
                actor,
            )
        }
        "delete" => store
            .delete(
                s("id").ok_or_else(|| MemError::Invalid("id is required".into()))?,
                args.get("expectedRevision").and_then(Value::as_i64),
            )
            .map(|()| json!({"deleted": true})),
        "export" => store.export(args.get("after").and_then(Value::as_i64)),
        "import" => store.import(
            args.get("document")
                .ok_or_else(|| MemError::Invalid("document is required".into()))?,
        ),
        "adopt" => store.adopt(Path::new(
            s("path").ok_or_else(|| MemError::Invalid("path is required".into()))?,
        )),
        "compact" => store.compact().map(|()| json!({"compacted": true})),
        "stats" => store.stats(),
        _ => Err(MemError::Invalid("unknown memory method".into())),
    }
}
