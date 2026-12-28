//! Syntax-aware code queries: structural search with metavariables, document outline and parse-error reporting.
//!
//! Sources are passed in as text (the editor's current buffer), never read from disk here. Every operation is bounded by
//! the caller's [`Limits`]. Patterns are ordinary code of the target language where `$NAME` matches one node and `$$$NAME`
//! matches a list of nodes.

use ast_grep_core::Pattern;
use ast_grep_core::matcher::PatternNode;
use ast_grep_core::meta_var::MetaVariable;
use language::grammar::LanguageGrammar;
use serde::Serialize;
use std::collections::BTreeMap;
use std::sync::Arc;

pub mod cache;
pub mod install;
pub mod language;
pub mod outline;

pub use cache::{CacheLimits, CacheStats, ParseCache, Parsed, PathHint};
pub use language::SupportLang;
pub use language::grammar::{GrammarError, GrammarSource, set_grammar_dir};

/// Failure of an AST operation. Messages never contain source text.
#[derive(Debug, thiserror::Error, PartialEq, Eq)]
pub enum AstError {
    /// The pattern is not valid code of the language (or has no single root node).
    #[error("the pattern is not valid {0} code")]
    BadPattern(&'static str),
    /// The language's grammar is a WebAssembly module that is not in the grammar directory.
    #[error("the {0} grammar is not installed")]
    GrammarNotInstalled(&'static str),
    /// The grammar module could not be loaded.
    #[error("the {0} grammar cannot be loaded: {1}")]
    GrammarInvalid(&'static str, String),
    /// The parser produced no tree.
    #[error("the source could not be parsed")]
    ParseFailed,
    /// The replacement names a metavariable the pattern does not define.
    #[error("the replacement uses `${0}`, which the pattern does not define")]
    UnknownVariable(String),
    /// The replacement uses a metavariable in the other form (one node or a list) than the pattern captures it in.
    #[error(
        "the replacement uses `{used}`, but the pattern captures it as `{captured}`; write `{captured}`"
    )]
    WrongVariableForm {
        /// The metavariable as the replacement writes it.
        used: String,
        /// The metavariable as the pattern writes it.
        captured: String,
    },
    /// The source is larger than the limit.
    #[error("source is larger than {0} bytes")]
    TooLarge(usize),
}

/// Bounds on one operation.
#[derive(Debug, Clone, Copy)]
pub struct Limits {
    /// Most matches (or outline nodes) returned.
    pub max_results: usize,
    /// Largest source accepted.
    pub max_source_bytes: usize,
    /// Longest text snippet returned per match or capture.
    pub max_snippet_chars: usize,
}

impl Default for Limits {
    fn default() -> Self {
        Self {
            max_results: 200,
            max_source_bytes: 4 * 1024 * 1024,
            max_snippet_chars: 300,
        }
    }
}

/// A location in the source: byte offsets plus 1-based line and UTF-16 column (what the editor uses).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Span {
    /// Start byte offset.
    pub start_byte: usize,
    /// End byte offset (exclusive).
    pub end_byte: usize,
    /// 1-based start line.
    pub start_line: usize,
    /// 1-based start column in UTF-16 code units.
    pub start_column: usize,
    /// 1-based end line.
    pub end_line: usize,
    /// 1-based end column in UTF-16 code units.
    pub end_column: usize,
}

/// One captured metavariable.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Capture {
    /// Where it matched (for `$$$X`, from the first to the last node).
    #[serde(flatten)]
    pub span: Span,
    /// Matched text, clipped.
    pub text: String,
}

/// One structural match.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Match {
    /// Where the pattern matched.
    #[serde(flatten)]
    pub span: Span,
    /// Matched text, clipped.
    pub text: String,
    /// Syntax node kind of the match.
    pub kind: String,
    /// Metavariable captures by name.
    pub captures: BTreeMap<String, Capture>,
}

/// Result of a structural search.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchResult {
    /// Matches in source order.
    pub matches: Vec<Match>,
    /// More matches exist than `max_results`.
    pub truncated: bool,
    /// The source contains syntax errors; matches may be incomplete.
    pub has_parse_errors: bool,
}

/// One declaration in a file outline.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OutlineNode {
    /// Declared name.
    pub name: String,
    /// LSP-style symbol kind: `function`, `method`, `class`, `struct`, `enum`, `interface`, `module`, `constant`, ...
    pub kind: String,
    /// The first source line of the declaration, cut before its body.
    pub detail: String,
    /// 1-based first line.
    pub start_line: usize,
    /// 1-based last line.
    pub end_line: usize,
    /// Nested declarations.
    pub children: Vec<OutlineNode>,
}

/// Result of an outline.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OutlineResult {
    /// Top-level declarations.
    pub symbols: Vec<OutlineNode>,
    /// More nodes exist than `max_results`.
    pub truncated: bool,
    /// The source contains syntax errors; the outline may be incomplete.
    pub has_parse_errors: bool,
}

/// Maps byte offsets to editor positions.
struct Positions<'a> {
    src: &'a str,
    line_starts: Vec<usize>,
}

impl<'a> Positions<'a> {
    fn new(src: &'a str) -> Self {
        let mut line_starts = vec![0];
        line_starts.extend(src.match_indices('\n').map(|(i, _)| i + 1));
        Self { src, line_starts }
    }

    /// 1-based line and UTF-16 column of a byte offset (clamped to the source, rounded down to a character boundary).
    fn at(&self, byte: usize) -> (usize, usize) {
        let mut byte = byte.min(self.src.len());
        while !self.src.is_char_boundary(byte) {
            byte -= 1;
        }
        let line = self.line_starts.partition_point(|&s| s <= byte) - 1;
        let col: usize = self.src[self.line_starts[line]..byte]
            .chars()
            .map(char::len_utf16)
            .sum();
        (line + 1, col + 1)
    }

    fn span(&self, start: usize, end: usize) -> Span {
        let (start_line, start_column) = self.at(start);
        let (end_line, end_column) = self.at(end);
        Span {
            start_byte: start,
            end_byte: end,
            start_line,
            start_column,
            end_line,
            end_column,
        }
    }
}

fn clip(s: &str, max: usize) -> String {
    if s.chars().count() <= max {
        s.to_owned()
    } else {
        let mut out: String = s.chars().take(max).collect();
        out.push('…');
        out
    }
}

/// The grammar of `lang` is loaded (a WebAssembly one may still be missing); parsing a missing grammar would panic.
pub(crate) fn ensure_grammar(lang: SupportLang) -> Result<(), AstError> {
    lang.grammar().load().map(|_| ()).map_err(|e| match e {
        GrammarError::NotInstalled { language } => AstError::GrammarNotInstalled(language),
        GrammarError::Invalid { language, reason } => AstError::GrammarInvalid(language, reason),
    })
}

fn check_size(src: &str, limits: &Limits) -> Result<(), AstError> {
    if src.len() > limits.max_source_bytes {
        return Err(AstError::TooLarge(limits.max_source_bytes));
    }
    Ok(())
}

/// Finds every match of `pattern` in `source`.
pub fn search(
    lang: SupportLang,
    source: &str,
    pattern: &str,
    limits: &Limits,
) -> Result<SearchResult, AstError> {
    search_with(lang, source, pattern, limits, || {
        Parsed::parse(lang, source, None).map(Arc::new)
    })
}

/// [`search`] over a parse obtained by `parse` (called once, after the pattern was checked).
pub(crate) fn search_with(
    lang: SupportLang,
    source: &str,
    pattern: &str,
    limits: &Limits,
    parse: impl FnOnce() -> Result<Arc<Parsed>, AstError>,
) -> Result<SearchResult, AstError> {
    check_size(source, limits)?;
    ensure_grammar(lang)?;
    let pat =
        Pattern::try_new(pattern, lang).map_err(|_| AstError::BadPattern(lang.canonical_name()))?;
    // A pattern with syntax errors would silently match nothing (or the wrong thing).
    if pat.has_error() {
        return Err(AstError::BadPattern(lang.canonical_name()));
    }
    let parsed = parse()?;
    let root = parsed.grep().root();
    let pos = Positions::new(source);
    let mut matches = Vec::new();
    let mut truncated = false;
    for m in root.find_all(&pat) {
        if matches.len() >= limits.max_results {
            truncated = true;
            break;
        }
        let range = m.range();
        let env = m.get_env();
        let mut captures = BTreeMap::new();
        for var in env.get_matched_variables() {
            let (name, nodes) = match var {
                MetaVariable::Capture(name, _) => {
                    let one: Vec<_> = env.get_match(&name).into_iter().cloned().collect();
                    (name, one)
                }
                MetaVariable::MultiCapture(name) => {
                    let all = env.get_multiple_matches(&name);
                    (name, all)
                }
                _ => continue,
            };
            let (Some(first), Some(last)) = (nodes.first(), nodes.last()) else {
                continue;
            };
            let (s, e) = (first.range().start, last.range().end);
            captures.insert(
                name,
                Capture {
                    span: pos.span(s, e),
                    text: clip(&source[s..e], limits.max_snippet_chars),
                },
            );
        }
        matches.push(Match {
            span: pos.span(range.start, range.end),
            text: clip(&source[range.start..range.end], limits.max_snippet_chars),
            kind: m.kind().into_owned(),
            captures,
        });
    }
    Ok(SearchResult {
        matches,
        truncated,
        has_parse_errors: parsed.has_error(),
    })
}

pub(crate) fn has_error<D: ast_grep_core::Doc>(root: &ast_grep_core::Node<'_, D>) -> bool {
    root.dfs().any(|n| n.is_error() || n.is_missing())
}

/// Lists the declarations of `source` as a tree, imports left out: top-level items (also those inside preprocessor
/// conditions) with their direct members, and what namespaces and modules declare with its own members.
pub fn outline(
    lang: SupportLang,
    source: &str,
    limits: &Limits,
) -> Result<OutlineResult, AstError> {
    outline_with(lang, source, limits, || {
        Parsed::parse(lang, source, None).map(Arc::new)
    })
}

/// [`outline`] over a parse obtained by `parse`.
pub(crate) fn outline_with(
    lang: SupportLang,
    source: &str,
    limits: &Limits,
    parse: impl FnOnce() -> Result<Arc<Parsed>, AstError>,
) -> Result<OutlineResult, AstError> {
    check_size(source, limits)?;
    ensure_grammar(lang)?;
    let parsed = parse()?;
    let pos = Positions::new(source);
    let mut budget = limits.max_results;
    let mut truncated = false;
    let symbols = nodes_of(
        &pos,
        outline::outline_of(parsed.grep(), source, lang),
        limits.max_snippet_chars,
        &mut budget,
        &mut truncated,
    );
    Ok(OutlineResult {
        symbols,
        truncated,
        has_parse_errors: parsed.has_error(),
    })
}

/// Outline nodes of `items` and everything below them, as long as `budget` (nodes) lasts; texts are cut to `max_chars`.
fn nodes_of(
    pos: &Positions<'_>,
    items: Vec<outline::Item>,
    max_chars: usize,
    budget: &mut usize,
    truncated: &mut bool,
) -> Vec<OutlineNode> {
    let mut out = Vec::new();
    for item in items.into_iter().filter(|i| !i.is_import) {
        if *budget == 0 {
            *truncated = true;
            break;
        }
        *budget -= 1;
        *truncated |= item.items_cut;
        let mut children = nodes_of(pos, item.items, max_chars, budget, truncated);
        for m in item.members {
            if *budget == 0 {
                *truncated = true;
                break;
            }
            *budget -= 1;
            children.push(node_of(pos, m.entry, max_chars, Vec::new()));
        }
        out.push(node_of(pos, item.entry, max_chars, children));
    }
    out
}

fn node_of(
    pos: &Positions<'_>,
    e: outline::Entry,
    max_chars: usize,
    children: Vec<OutlineNode>,
) -> OutlineNode {
    let span = pos.span(e.range.byte_offset.start, e.range.byte_offset.end);
    OutlineNode {
        name: clip(&e.name, max_chars),
        kind: e.symbol_type.name().to_owned(),
        detail: clip(&e.signature, max_chars),
        start_line: span.start_line,
        end_line: span.end_line,
        children,
    }
}

/// One text replacement computed by a rewrite.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RewriteEdit {
    /// The code that is replaced.
    #[serde(flatten)]
    pub span: Span,
    /// The code it is replaced with.
    pub new_text: String,
}

/// Result of a rewrite: the edits against the original text and the text after applying them.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RewriteResult {
    /// Non-overlapping edits in source order.
    pub edits: Vec<RewriteEdit>,
    /// The source with every edit applied.
    pub new_text: String,
    /// Matches left out because they sit inside an earlier match.
    pub skipped_nested: usize,
    /// More matches exist than `max_results`; none beyond the limit are included.
    pub truncated: bool,
    /// The original source had syntax errors, so matches may be incomplete.
    pub has_parse_errors: bool,
    /// The rewritten text has syntax errors the original did not: the rewrite is probably wrong.
    pub introduces_parse_errors: bool,
}

/// The metavariables a replacement template uses: name, and whether it is the list form (`$$$A`) or the single one (`$A`).
/// Reads the template as ast-grep does when it fills it in, digits first in a name included.
fn template_variables(template: &str) -> Vec<(&str, bool)> {
    let bytes = template.as_bytes();
    let mut out = Vec::new();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'$' {
            let mut j = i;
            while j < bytes.len() && bytes[j] == b'$' {
                j += 1;
            }
            let start = j;
            while j < bytes.len()
                && (bytes[j].is_ascii_uppercase() || bytes[j] == b'_' || bytes[j].is_ascii_digit())
            {
                j += 1;
            }
            if j > start {
                out.push((&template[start..j], start - i >= 3));
            }
            i = j.max(i + 1);
        } else {
            i += 1;
        }
    }
    out
}

/// The named metavariables of a pattern with their form, as [`template_variables`] gives them.
fn pattern_variables<'p>(node: &'p PatternNode, out: &mut Vec<(&'p str, bool)>) {
    match node {
        PatternNode::MetaVar { meta_var } => match meta_var {
            MetaVariable::Capture(name, _) => out.push((name, false)),
            MetaVariable::MultiCapture(name) => out.push((name, true)),
            MetaVariable::Dropped(_) | MetaVariable::Multiple => {}
        },
        PatternNode::Terminal { .. } => {}
        PatternNode::Internal { children, .. } => {
            for child in children {
                pattern_variables(child, out);
            }
        }
    }
}

/// Refuses a template variable the pattern does not capture in that very form: filling it in would insert nothing and so
/// drop the captured code.
fn check_template(pattern: &Pattern, template: &str) -> Result<(), AstError> {
    let mut captured = Vec::new();
    pattern_variables(&pattern.node, &mut captured);
    let spell = |name: &str, list: bool| format!("{}{name}", if list { "$$$" } else { "$" });
    for (name, list) in template_variables(template) {
        if captured.contains(&(name, list)) {
            continue;
        }
        return Err(if captured.contains(&(name, !list)) {
            AstError::WrongVariableForm {
                used: spell(name, list),
                captured: spell(name, !list),
            }
        } else {
            AstError::UnknownVariable(name.to_owned())
        });
    }
    Ok(())
}

/// Computes the edits that replace every match of `pattern` with `replacement` (a template using the pattern's
/// metavariables). Nothing is written anywhere: the caller previews and applies the edits.
pub fn rewrite(
    lang: SupportLang,
    source: &str,
    pattern: &str,
    replacement: &str,
    limits: &Limits,
) -> Result<RewriteResult, AstError> {
    rewrite_with(lang, source, pattern, replacement, limits, || {
        Parsed::parse(lang, source, None).map(Arc::new)
    })
}

/// [`rewrite`] over a parse obtained by `parse`.
pub(crate) fn rewrite_with(
    lang: SupportLang,
    source: &str,
    pattern: &str,
    replacement: &str,
    limits: &Limits,
    parse: impl FnOnce() -> Result<Arc<Parsed>, AstError>,
) -> Result<RewriteResult, AstError> {
    check_size(source, limits)?;
    ensure_grammar(lang)?;
    let pat =
        Pattern::try_new(pattern, lang).map_err(|_| AstError::BadPattern(lang.canonical_name()))?;
    if pat.has_error() {
        return Err(AstError::BadPattern(lang.canonical_name()));
    }
    check_template(&pat, replacement)?;
    let parsed = parse()?;
    let root = parsed.grep().root();
    let pos = Positions::new(source);
    let mut edits: Vec<RewriteEdit> = Vec::new();
    let (mut skipped_nested, mut truncated) = (0, false);
    let mut last_end = 0;
    for m in root.find_all(&pat) {
        let range = m.range();
        if !edits.is_empty() && range.start < last_end {
            skipped_nested += 1;
            continue;
        }
        if edits.len() >= limits.max_results {
            truncated = true;
            break;
        }
        let edit = m.replace_by(replacement);
        let end = edit.position + edit.deleted_length;
        let new_text = String::from_utf8_lossy(&edit.inserted_text).into_owned();
        last_end = end;
        edits.push(RewriteEdit {
            span: pos.span(edit.position, end),
            new_text,
        });
    }
    let mut new_text = String::with_capacity(source.len());
    let mut cursor = 0;
    for e in &edits {
        new_text.push_str(&source[cursor..e.span.start_byte]);
        new_text.push_str(&e.new_text);
        cursor = e.span.end_byte;
    }
    new_text.push_str(&source[cursor..]);
    let had_errors = parsed.has_error();
    let introduces =
        !edits.is_empty() && !had_errors && Parsed::parse(lang, &new_text, None)?.has_error();
    Ok(RewriteResult {
        edits,
        new_text,
        skipped_nested,
        truncated,
        has_parse_errors: had_errors,
        introduces_parse_errors: introduces,
    })
}
