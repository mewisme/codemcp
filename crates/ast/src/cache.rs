//! A bounded cache of parsed documents shared by search, outline and rewrite.
//!
//! What is cached is an immutable parse (ast-grep's `AstGrep<StrDoc>`: the source text and its tree-sitter tree). Both are
//! `Send + Sync`, a parse is only ever read through `&` after it is stored, and nothing borrowed from it leaves the call
//! that used it, so no unsafe code and no lifetime tricks are involved.
//!
//! Rules:
//! - The key is language, grammar generation and the SHA-256 of the source. A hit is only accepted after the stored text is
//!   compared byte for byte with the request, so a hash collision can never return another file's parse.
//! - The text always comes from the caller (the editor's buffer exactly as passed); a path never substitutes disk content.
//! - The lock is never held while parsing or walking a tree. Two threads that miss on the same text both parse; the first
//!   to finish is kept.
//! - Entries and an estimate of retained memory are bounded; the least recently used entry goes first. The cache is an
//!   ordinary value owned by the caller (one per workspace activation), never a process-wide static.
//! - An optional path hint binds a path to its newest parse. The next parse of that path starts from the previous tree
//!   (an incremental reparse over the single changed byte range) and is used only when the result has no syntax error;
//!   otherwise the text is parsed from scratch. A hint with an older version never replaces a newer binding, so a slow,
//!   superseded request cannot make a stale tree the current one.
//! - A new grammar directory or an installed grammar changes the generation, which makes every older entry unreachable.

use crate::language::parse_doc;
use crate::{
    AstError, Limits, OutlineResult, RewriteResult, SearchResult, SupportLang, has_error,
    outline_with, rewrite_with, search_with,
};
use ast_grep_core::AstGrep;
use ast_grep_core::tree_sitter::StrDoc;
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock, PoisonError};
use tree_sitter::{InputEdit, Point, Tree};

static GRAMMAR_GENERATION: AtomicU64 = AtomicU64::new(0);

/// Makes every cached parse unreachable (a grammar was installed or the grammar directory changed).
pub fn invalidate_grammars() {
    GRAMMAR_GENERATION.fetch_add(1, Ordering::SeqCst);
}

/// Estimated retained bytes per source byte (text copy plus the tree); an estimate, not a measurement of the allocator.
const BYTES_PER_SOURCE_BYTE: usize = 16;
const ENTRY_OVERHEAD: usize = 2048;
/// Sources larger than this are parsed without caching.
const MAX_CACHED_SOURCE: usize = 4 * 1024 * 1024;
/// Most path bindings kept.
const MAX_PATHS: usize = 512;

/// One immutable parse and what is derived from it once.
pub struct Parsed {
    grep: AstGrep<StrDoc<SupportLang>>,
    has_error: OnceLock<bool>,
}

impl Parsed {
    /// Parses `source`; `old_tree` must already carry the edit that leads to `source`. The grammar must be loaded.
    pub(crate) fn parse(
        lang: SupportLang,
        source: &str,
        old_tree: Option<&Tree>,
    ) -> Result<Self, AstError> {
        let doc = parse_doc(source, lang, old_tree).map_err(|_| AstError::ParseFailed)?;
        Ok(Self {
            grep: AstGrep::doc(doc),
            has_error: OnceLock::new(),
        })
    }

    pub(crate) fn grep(&self) -> &AstGrep<StrDoc<SupportLang>> {
        &self.grep
    }

    /// The tree contains an error or missing node (computed once per parse).
    pub fn has_error(&self) -> bool {
        *self.has_error.get_or_init(|| has_error(&self.grep.root()))
    }

    fn source(&self) -> &str {
        self.grep.source()
    }
}

const fn assert_shareable<T: Send + Sync>() {}
const _: () = assert_shareable::<Parsed>();

/// Bounds of a [`ParseCache`].
#[derive(Debug, Clone, Copy)]
pub struct CacheLimits {
    /// Most parses kept.
    pub max_entries: usize,
    /// Most estimated retained bytes.
    pub max_bytes: usize,
}

impl Default for CacheLimits {
    fn default() -> Self {
        Self {
            max_entries: 64,
            max_bytes: 64 * 1024 * 1024,
        }
    }
}

/// Counters for tests and diagnostics. They never contain source text.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CacheStats {
    /// Requests answered from a stored parse.
    pub hits: u64,
    /// Requests that had to parse.
    pub misses: u64,
    /// Parses done (full and incremental).
    pub parses: u64,
    /// Of those, reparses that started from a previous tree.
    pub incremental: u64,
    /// Incremental reparses discarded for a full parse (syntax error or not a local edit).
    pub incremental_fallbacks: u64,
    /// Entries dropped to stay inside the limits.
    pub evictions: u64,
    /// Entries now.
    pub entries: usize,
    /// Estimated retained bytes now.
    pub retained_bytes: usize,
}

/// Names the path a source belongs to and which version of it this is (an editor document version or any counter that only
/// grows). It is used for nothing but choosing a base for an incremental reparse.
#[derive(Debug, Clone, Copy)]
pub struct PathHint<'a> {
    /// Workspace-relative path; identifies the file within one cache.
    pub path: &'a str,
    /// Larger is newer.
    pub version: u64,
}

#[derive(PartialEq, Eq, Hash, Clone)]
struct Key {
    lang: SupportLang,
    generation: u64,
    digest: [u8; 32],
}

struct Slot {
    parsed: Arc<Parsed>,
    bytes: usize,
    used: u64,
}

#[derive(Default)]
struct Inner {
    entries: HashMap<Key, Slot>,
    /// path -> (version, key of the newest parse)
    paths: HashMap<String, (u64, Key)>,
    bytes: usize,
    tick: u64,
    stats: CacheStats,
}

/// See the module documentation.
pub struct ParseCache {
    limits: CacheLimits,
    inner: Mutex<Inner>,
}

fn digest(source: &str) -> [u8; 32] {
    Sha256::digest(source.as_bytes()).into()
}

fn cost(source: &str) -> usize {
    source.len() * BYTES_PER_SOURCE_BYTE + ENTRY_OVERHEAD
}

/// The one byte range in which `old` and `new` differ, snapped to character boundaries: (start, old end, new end).
fn changed_range(old: &str, new: &str) -> (usize, usize, usize) {
    let (a, b) = (old.as_bytes(), new.as_bytes());
    let mut start = a.iter().zip(b).take_while(|(x, y)| x == y).count();
    while !old.is_char_boundary(start) || !new.is_char_boundary(start) {
        start -= 1;
    }
    let max_tail = a.len().min(b.len()) - start;
    let mut tail = a
        .iter()
        .rev()
        .zip(b.iter().rev())
        .take(max_tail)
        .take_while(|(x, y)| x == y)
        .count();
    while !old.is_char_boundary(a.len() - tail) || !new.is_char_boundary(b.len() - tail) {
        tail -= 1;
    }
    (start, a.len() - tail, b.len() - tail)
}

/// Row and byte column of a byte offset, as tree-sitter counts them.
fn point_at(text: &str, byte: usize) -> Point {
    let before = &text.as_bytes()[..byte];
    let line_start = before
        .iter()
        .rposition(|&b| b == b'\n')
        .map_or(0, |i| i + 1);
    let row = before[..line_start].iter().filter(|&&b| b == b'\n').count();
    Point::new(row, byte - line_start)
}

impl ParseCache {
    /// An empty cache.
    pub fn new(limits: CacheLimits) -> Self {
        Self {
            limits,
            inner: Mutex::new(Inner::default()),
        }
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, Inner> {
        self.inner.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Current counters.
    pub fn stats(&self) -> CacheStats {
        let g = self.lock();
        CacheStats {
            entries: g.entries.len(),
            retained_bytes: g.bytes,
            ..g.stats
        }
    }

    /// Drops every parse and every path binding (workspace handoff, native restart, explicit reset). Counters stay.
    pub fn reset(&self) {
        let mut g = self.lock();
        g.entries.clear();
        g.paths.clear();
        g.bytes = 0;
    }

    /// The parse of `source`, from the cache or by parsing. The grammar must already be loaded.
    fn get(
        &self,
        lang: SupportLang,
        source: &str,
        hint: Option<PathHint<'_>>,
    ) -> Result<Arc<Parsed>, AstError> {
        let key = Key {
            lang,
            generation: GRAMMAR_GENERATION.load(Ordering::SeqCst),
            digest: digest(source),
        };
        let mut base: Option<Arc<Parsed>> = None;
        {
            let mut g = self.lock();
            g.tick += 1;
            let tick = g.tick;
            if let Some(slot) = g.entries.get_mut(&key)
                && slot.parsed.source() == source
            {
                slot.used = tick;
                let parsed = Arc::clone(&slot.parsed);
                g.stats.hits += 1;
                Self::bind(&mut g, hint, &key);
                return Ok(parsed);
            }
            g.stats.misses += 1;
            if let Some(h) = hint
                && let Some((_, prev)) = g.paths.get(h.path)
                && prev.lang == lang
                && prev.generation == key.generation
                && let Some(slot) = g.entries.get(prev)
            {
                base = Some(Arc::clone(&slot.parsed));
            }
        }
        // No lock below: parsing and tree walking never block other requests.
        let (parsed, incremental, fell_back) = match base {
            Some(prev) => match Self::reparse(&prev, lang, source) {
                Some(p) => (p, true, false),
                None => (Parsed::parse(lang, source, None)?, false, true),
            },
            None => (Parsed::parse(lang, source, None)?, false, false),
        };
        let parsed = Arc::new(parsed);
        let mut g = self.lock();
        g.stats.parses += 1;
        g.stats.incremental += u64::from(incremental);
        g.stats.incremental_fallbacks += u64::from(fell_back);
        if source.len() > MAX_CACHED_SOURCE {
            return Ok(parsed);
        }
        g.tick += 1;
        let tick = g.tick;
        if let Some(slot) = g.entries.get_mut(&key)
            && slot.parsed.source() == source
        {
            // another request finished first: keep its parse
            slot.used = tick;
            let kept = Arc::clone(&slot.parsed);
            Self::bind(&mut g, hint, &key);
            return Ok(kept);
        }
        let bytes = cost(source);
        if bytes > self.limits.max_bytes {
            return Ok(parsed); // one parse bigger than the whole budget is never retained
        }
        if let Some(old) = g.entries.insert(
            key.clone(),
            Slot {
                parsed: Arc::clone(&parsed),
                bytes,
                used: tick,
            },
        ) {
            g.bytes -= old.bytes; // a different text with the same digest: the newer text wins
        }
        g.bytes += bytes;
        Self::bind(&mut g, hint, &key);
        self.evict(&mut g, &key);
        Ok(parsed)
    }

    /// Starts from the previous tree and re-parses only around the one changed range. `None` (use a full parse) unless the
    /// result is error-free: tree-sitter may recover from errors differently when it reuses a tree.
    fn reparse(prev: &Parsed, lang: SupportLang, source: &str) -> Option<Parsed> {
        let old = prev.source();
        if old.len().abs_diff(source.len()) > source.len() / 2 + 64 {
            return None; // not a local edit
        }
        let (start, old_end, new_end) = changed_range(old, source);
        let mut tree = prev.grep.root().get_doc().tree.clone();
        tree.edit(&InputEdit {
            start_byte: start,
            old_end_byte: old_end,
            new_end_byte: new_end,
            start_position: point_at(old, start),
            old_end_position: point_at(old, old_end),
            new_end_position: point_at(source, new_end),
        });
        let p = Parsed::parse(lang, source, Some(&tree)).ok()?;
        (!p.has_error()).then_some(p)
    }

    fn bind(g: &mut Inner, hint: Option<PathHint<'_>>, key: &Key) {
        let Some(h) = hint else { return };
        match g.paths.get(h.path) {
            Some((v, _)) if *v > h.version => {} // a newer parse is already bound
            _ => {
                if g.paths.len() >= MAX_PATHS && !g.paths.contains_key(h.path) {
                    let victim = g.paths.keys().next().cloned();
                    if let Some(v) = victim {
                        g.paths.remove(&v);
                    }
                }
                g.paths.insert(h.path.to_owned(), (h.version, key.clone()));
            }
        }
    }

    fn evict(&self, g: &mut Inner, keep: &Key) {
        while g.entries.len() > self.limits.max_entries || g.bytes > self.limits.max_bytes {
            let victim = g
                .entries
                .iter()
                .filter(|(k, _)| *k != keep)
                .min_by_key(|(_, s)| s.used)
                .map(|(k, _)| k.clone());
            let Some(k) = victim else { break };
            if let Some(slot) = g.entries.remove(&k) {
                g.bytes -= slot.bytes;
                g.stats.evictions += 1;
            }
        }
    }

    /// [`crate::search`] over a cached parse.
    pub fn search(
        &self,
        lang: SupportLang,
        source: &str,
        pattern: &str,
        limits: &Limits,
        hint: Option<PathHint<'_>>,
    ) -> Result<SearchResult, AstError> {
        search_with(lang, source, pattern, limits, || {
            self.get(lang, source, hint)
        })
    }

    /// [`crate::outline`] over a cached parse.
    pub fn outline(
        &self,
        lang: SupportLang,
        source: &str,
        limits: &Limits,
        hint: Option<PathHint<'_>>,
    ) -> Result<OutlineResult, AstError> {
        outline_with(lang, source, limits, || self.get(lang, source, hint))
    }

    /// [`crate::rewrite`] over a cached parse.
    pub fn rewrite(
        &self,
        lang: SupportLang,
        source: &str,
        pattern: &str,
        replacement: &str,
        limits: &Limits,
        hint: Option<PathHint<'_>>,
    ) -> Result<RewriteResult, AstError> {
        rewrite_with(lang, source, pattern, replacement, limits, || {
            self.get(lang, source, hint)
        })
    }
}
