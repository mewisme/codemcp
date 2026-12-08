//! Syntax-aware code queries: structural search with metavariables, document outline and parse-error reporting.
//!
//! Sources are passed in as text (the editor's current buffer), never read from disk here. Every operation is bounded by
//! the caller's [`Limits`]. Patterns are ordinary code of the target language where `$NAME` matches one node and `$$$NAME`
//! matches a list of nodes.

use ast_grep_core::{AstGrep, Pattern};
use ast_grep_language::SupportLang;
use serde::Serialize;
use std::collections::BTreeMap;
use std::path::Path;

/// Languages with a bundled grammar.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Lang {
    /// Rust.
    Rust,
    /// TypeScript.
    TypeScript,
    /// TypeScript with JSX.
    Tsx,
    /// JavaScript and JSX.
    JavaScript,
    /// Python.
    Python,
    /// Go.
    Go,
    /// JSON.
    Json,
}

impl Lang {
    /// Looks a language up by its short name (`rust`, `typescript`, `tsx`, `javascript`, `python`, `go`, `json`).
    pub fn from_name(name: &str) -> Option<Self> {
        Some(match name {
            "rust" => Self::Rust,
            "typescript" | "ts" => Self::TypeScript,
            "tsx" => Self::Tsx,
            "javascript" | "js" | "jsx" => Self::JavaScript,
            "python" | "py" => Self::Python,
            "go" => Self::Go,
            "json" => Self::Json,
            _ => return None,
        })
    }

    /// Looks a language up by file extension.
    pub fn from_path(path: &str) -> Option<Self> {
        let ext = Path::new(path).extension()?.to_str()?.to_ascii_lowercase();
        Some(match ext.as_str() {
            "rs" => Self::Rust,
            "ts" | "mts" | "cts" => Self::TypeScript,
            "tsx" => Self::Tsx,
            "js" | "mjs" | "cjs" | "jsx" => Self::JavaScript,
            "py" | "pyi" => Self::Python,
            "go" => Self::Go,
            "json" => Self::Json,
            _ => return None,
        })
    }

    /// Stable lowercase name.
    pub fn name(self) -> &'static str {
        match self {
            Self::Rust => "rust",
            Self::TypeScript => "typescript",
            Self::Tsx => "tsx",
            Self::JavaScript => "javascript",
            Self::Python => "python",
            Self::Go => "go",
            Self::Json => "json",
        }
    }

    fn support(self) -> SupportLang {
        match self {
            Self::Rust => SupportLang::Rust,
            Self::TypeScript => SupportLang::TypeScript,
            Self::Tsx => SupportLang::Tsx,
            Self::JavaScript => SupportLang::JavaScript,
            Self::Python => SupportLang::Python,
            Self::Go => SupportLang::Go,
            Self::Json => SupportLang::Json,
        }
    }
}

/// Failure of an AST operation. Messages never contain source text.
#[derive(Debug, thiserror::Error, PartialEq, Eq)]
pub enum AstError {
    /// The pattern is not valid code of the language (or has no single root node).
    #[error("the pattern is not valid {0} code")]
    BadPattern(&'static str),
    /// The replacement names a metavariable the pattern does not define.
    #[error("the replacement uses `${0}`, which the pattern does not define")]
    UnknownVariable(String),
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
    /// `function`, `method`, `class`, `struct`, `enum`, `interface`, `trait`, `module`, `type`, `constant`, `impl`.
    pub kind: String,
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

fn check_size(src: &str, limits: &Limits) -> Result<(), AstError> {
    if src.len() > limits.max_source_bytes {
        return Err(AstError::TooLarge(limits.max_source_bytes));
    }
    Ok(())
}

/// Finds every match of `pattern` in `source`.
pub fn search(
    lang: Lang,
    source: &str,
    pattern: &str,
    limits: &Limits,
) -> Result<SearchResult, AstError> {
    check_size(source, limits)?;
    let pat =
        Pattern::try_new(pattern, lang.support()).map_err(|_| AstError::BadPattern(lang.name()))?;
    // A pattern with syntax errors would silently match nothing (or the wrong thing).
    if pat.has_error() {
        return Err(AstError::BadPattern(lang.name()));
    }
    let grep = AstGrep::new(source, lang.support());
    let root = grep.root();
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
            use ast_grep_core::meta_var::MetaVariable as V;
            let (name, nodes) = match var {
                V::Capture(name, _) => {
                    let one: Vec<_> = env.get_match(&name).into_iter().cloned().collect();
                    (name, one)
                }
                V::MultiCapture(name) => {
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
        has_parse_errors: has_error(&root),
    })
}

fn has_error<D: ast_grep_core::Doc>(root: &ast_grep_core::Node<'_, D>) -> bool {
    root.dfs().any(|n| n.is_error() || n.is_missing())
}

/// Declaration kinds per language: `(syntax kind, outline kind)`.
fn declaration_kinds(lang: Lang) -> &'static [(&'static str, &'static str)] {
    match lang {
        Lang::Rust => &[
            ("function_item", "function"),
            ("struct_item", "struct"),
            ("enum_item", "enum"),
            ("trait_item", "trait"),
            ("impl_item", "impl"),
            ("mod_item", "module"),
            ("type_item", "type"),
            ("const_item", "constant"),
            ("static_item", "constant"),
        ],
        Lang::TypeScript | Lang::Tsx | Lang::JavaScript => &[
            ("function_declaration", "function"),
            ("generator_function_declaration", "function"),
            ("class_declaration", "class"),
            ("method_definition", "method"),
            ("interface_declaration", "interface"),
            ("type_alias_declaration", "type"),
            ("enum_declaration", "enum"),
            ("abstract_class_declaration", "class"),
            ("internal_module", "module"),
        ],
        Lang::Python => &[
            ("function_definition", "function"),
            ("class_definition", "class"),
        ],
        Lang::Go => &[
            ("function_declaration", "function"),
            ("method_declaration", "method"),
            ("type_spec", "type"),
        ],
        Lang::Json => &[],
    }
}

fn declared_name<D: ast_grep_core::Doc>(node: &ast_grep_core::Node<'_, D>) -> Option<String> {
    // Rust `impl` blocks are named by the type they implement; everything else by `name`.
    let field = node.field("name").or_else(|| node.field("type"))?;
    Some(field.text().into_owned())
}

/// Lists the declarations of `source` as a tree.
pub fn outline(lang: Lang, source: &str, limits: &Limits) -> Result<OutlineResult, AstError> {
    check_size(source, limits)?;
    let grep = AstGrep::new(source, lang.support());
    let root = grep.root();
    let pos = Positions::new(source);
    let kinds = declaration_kinds(lang);
    let mut budget = limits.max_results;
    let mut truncated = false;
    let symbols = collect(&root, kinds, &pos, &mut budget, &mut truncated);
    Ok(OutlineResult {
        symbols,
        truncated,
        has_parse_errors: has_error(&root),
    })
}

fn collect<D: ast_grep_core::Doc>(
    node: &ast_grep_core::Node<'_, D>,
    kinds: &[(&str, &str)],
    pos: &Positions<'_>,
    budget: &mut usize,
    truncated: &mut bool,
) -> Vec<OutlineNode> {
    let mut out = Vec::new();
    for child in node.children() {
        let kind = child.kind();
        match kinds.iter().find(|(k, _)| *k == kind.as_ref()) {
            Some((_, label)) => {
                if *budget == 0 {
                    *truncated = true;
                    return out;
                }
                *budget -= 1;
                let r = child.range();
                let span = pos.span(r.start, r.end);
                out.push(OutlineNode {
                    name: declared_name(&child).unwrap_or_else(|| "(anonymous)".into()),
                    kind: (*label).to_owned(),
                    start_line: span.start_line,
                    end_line: span.end_line,
                    children: collect(&child, kinds, pos, budget, truncated),
                });
            }
            // Containers without a declaration of their own (export statements, blocks, bodies): look inside.
            None => out.extend(collect(&child, kinds, pos, budget, truncated)),
        }
    }
    out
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

/// Names of the metavariables a replacement template uses (`$A` and `$$$A`).
fn template_variables(template: &str) -> Vec<String> {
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
                && (bytes[j].is_ascii_uppercase()
                    || bytes[j] == b'_'
                    || (j > start && bytes[j].is_ascii_digit()))
            {
                j += 1;
            }
            if j > start {
                out.push(template[start..j].to_owned());
            }
            i = j.max(i + 1);
        } else {
            i += 1;
        }
    }
    out
}

/// Computes the edits that replace every match of `pattern` with `replacement` (a template using the pattern's
/// metavariables). Nothing is written anywhere: the caller previews and applies the edits.
pub fn rewrite(
    lang: Lang,
    source: &str,
    pattern: &str,
    replacement: &str,
    limits: &Limits,
) -> Result<RewriteResult, AstError> {
    check_size(source, limits)?;
    let pat =
        Pattern::try_new(pattern, lang.support()).map_err(|_| AstError::BadPattern(lang.name()))?;
    if pat.has_error() {
        return Err(AstError::BadPattern(lang.name()));
    }
    let defined = pat.defined_vars();
    if let Some(unknown) = template_variables(replacement)
        .into_iter()
        .find(|v| !defined.contains(v.as_str()))
    {
        return Err(AstError::UnknownVariable(unknown));
    }
    let grep = AstGrep::new(source, lang.support());
    let root = grep.root();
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
    let had_errors = has_error(&root);
    let introduces = !edits.is_empty()
        && !had_errors
        && has_error(&AstGrep::new(new_text.as_str(), lang.support()).root());
    Ok(RewriteResult {
        edits,
        new_text,
        skipped_nested,
        truncated,
        has_parse_errors: had_errors,
        introduces_parse_errors: introduces,
    })
}
