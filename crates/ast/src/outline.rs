//! Forked from the `ast` crate of can1357/oh-my-pi at commit 9fb37e220c7933149cbd452816ec70d8acda9265 (MIT, see
//! `UPSTREAM-LICENSE`).
#![allow(missing_docs)]
//!
//! Symbol outlines: a file's top-level items (imports,
//! types, functions, variables) and each item's direct members, read off the
//! tree-sitter tree by node kind. Local change: preprocessor conditions and
//! similar wrappers are looked through, and namespaces and modules hold items.

use ast_grep_core::tree_sitter::LanguageExt;
use serde::Serialize;
use tree_sitter::Node;

use crate::SupportLang;

/// Outline symbol category (LSP `DocumentSymbol.kind` names).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum SymbolType {
    Module,
    Namespace,
    Package,
    Class,
    Struct,
    Enum,
    Interface,
    Function,
    Method,
    Constructor,
    Property,
    Field,
    EnumMember,
    Variable,
    Constant,
    TypeParameter,
}

impl SymbolType {
    /// Every category, in the order grouped views list them.
    pub const ORDER: &[Self] = &[
        Self::Module,
        Self::Namespace,
        Self::Package,
        Self::Class,
        Self::Struct,
        Self::Enum,
        Self::Interface,
        Self::Function,
        Self::Method,
        Self::Constructor,
        Self::Property,
        Self::Field,
        Self::EnumMember,
        Self::Variable,
        Self::Constant,
        Self::TypeParameter,
    ];

    /// The name `--type` takes and grouped views print.
    pub const fn name(self) -> &'static str {
        match self {
            Self::Module => "module",
            Self::Namespace => "namespace",
            Self::Package => "package",
            Self::Class => "class",
            Self::Struct => "struct",
            Self::Enum => "enum",
            Self::Interface => "interface",
            Self::Function => "function",
            Self::Method => "method",
            Self::Constructor => "constructor",
            Self::Property => "property",
            Self::Field => "field",
            Self::EnumMember => "enumMember",
            Self::Variable => "variable",
            Self::Constant => "constant",
            Self::TypeParameter => "typeParameter",
        }
    }

    /// A `--type` value, ignoring case, `-` and `_`.
    pub fn parse(raw: &str) -> Option<Self> {
        let normalized: String = raw
            .chars()
            .filter(|ch| *ch != '-' && *ch != '_')
            .flat_map(char::to_lowercase)
            .collect();
        Self::ORDER
            .iter()
            .copied()
            .find(|symbol| symbol.name().to_lowercase() == normalized)
    }
}

/// Whether an entry is a top-level item or a member of one.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum EntryRole {
    Item,
    Member,
}

/// Zero-based line and character column.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
pub struct Position {
    pub line: usize,
    pub column: usize,
}

/// Byte offsets and positions of an entry.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Range {
    pub byte_offset: std::ops::Range<usize>,
    pub start: Position,
    pub end: Position,
}

/// What an item and a member share.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Entry {
    pub role: EntryRole,
    pub symbol_type: SymbolType,
    pub name: String,
    pub range: Range,
    /// The entry's first source line, cut before its body.
    pub signature: String,
    pub ast_kind: String,
}

/// One top-level item.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Item {
    #[serde(flatten)]
    pub entry: Entry,
    pub is_import: bool,
    pub is_exported: bool,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub members: Vec<Member>,
    /// What a namespace or module declares, in place of members.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub items: Vec<Item>,
    /// The body was not read: it is nested deeper than [`MAX_DEPTH`].
    #[serde(skip)]
    pub items_cut: bool,
}

/// Deepest nesting of namespaces and modules that is read; bounds recursion on hostile sources.
const MAX_DEPTH: usize = 32;

/// One direct member of an item.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Member {
    #[serde(flatten)]
    pub entry: Entry,
    pub is_public: bool,
}

/// The top-level items of `source`, each with its direct members.
pub fn outline(source: &str, lang: SupportLang) -> Vec<Item> {
    outline_of(&lang.ast_grep(source), source, lang)
}

/// The outline of an already parsed `source` (the parse must be of exactly this text).
pub fn outline_of(
    parsed: &ast_grep_core::AstGrep<ast_grep_core::tree_sitter::StrDoc<SupportLang>>,
    source: &str,
    lang: SupportLang,
) -> Vec<Item> {
    let root = parsed.root();
    let root = root.get_inner_node();
    let bytes = source.as_bytes();
    items_in(root, bytes, lang, 0)
}

/// The items declared directly in `parent`: the file, or the body of a namespace or module.
fn items_in(parent: Node<'_>, source: &[u8], lang: SupportLang, depth: usize) -> Vec<Item> {
    let mut items = Vec::new();
    for node in declared_in(parent) {
        collect_items(node, source, lang, depth, &mut items);
    }
    items
}

/// Nodes that only group declarations: what they hold belongs to the scope around them.
fn is_wrapper(kind: &str) -> bool {
    matches!(
        kind,
        "preproc_if"
            | "preproc_ifdef"
            | "preproc_elif"
            | "preproc_elifdef"
            | "preproc_else"
            | "linkage_specification"
            | "ambient_declaration"
    )
}

/// The named children of `parent` in source order, with wrappers replaced by what they hold. A loop, not a recursion:
/// every `#elif` nests one level deeper.
fn declared_in(parent: Node<'_>) -> Vec<Node<'_>> {
    fn open<'t>(node: Node<'t>, wrapper: bool, todo: &mut Vec<(Node<'t>, bool)>) {
        let from = todo.len();
        let mut cursor = node.walk();
        todo.extend(
            node.named_children(&mut cursor)
                .map(|child| (child, wrapper)),
        );
        todo[from..].reverse();
    }
    let mut out = Vec::new();
    let mut todo = Vec::new();
    open(parent, false, &mut todo);
    while let Some((node, in_wrapper)) = todo.pop() {
        if is_wrapper(node.kind()) {
            open(node, true, &mut todo);
        } else if in_wrapper && matches!(node.kind(), "declaration_list" | "statement_block") {
            // `extern "C" { ... }` and `declare global { ... }` keep their declarations in a block.
            open(node, false, &mut todo);
        } else {
            out.push(node);
        }
    }
    out
}

/// Items `node` (a direct child of the file, or of a wrapper like
/// `export`, a decorator or a template) declares.
fn collect_items(
    node: Node<'_>,
    source: &[u8],
    lang: SupportLang,
    depth: usize,
    items: &mut Vec<Item>,
) {
    let kind = node.kind();
    if kind.contains("comment") {
        return;
    }
    if kind.starts_with("export") {
        let declarations = declarations_of(node, source);
        if declarations.is_empty() {
            // `export { a, b }`, `export * from "./x"`, `export default value`.
            let mut item = item(node, source, lang, depth, SymbolType::Module, false);
            item.entry.name = node
                .child_by_field_name("source")
                .map_or_else(|| "exports".to_owned(), |from| text(from, source));
            item.is_exported = true;
            items.push(item);
            return;
        }
        for declaration in declarations {
            let start = items.len();
            collect_items(declaration, source, lang, depth, items);
            for item in &mut items[start..] {
                item.is_exported = true;
                item.entry.signature = signature(node, declaration, source);
                item.entry.range = range(node);
            }
        }
        return;
    }
    if matches!(
        kind,
        "decorated_definition" | "template_declaration" | "attributed_declaration"
    ) && let Some(definition) = node
        .child_by_field_name("definition")
        .or_else(|| last_named_child(node))
    {
        let start = items.len();
        collect_items(definition, source, lang, depth, items);
        for item in &mut items[start..] {
            item.entry.range = range(node);
        }
        return;
    }
    if kind == "expression_statement"
        && let Some(inner) = node.named_child(0)
    {
        // Python's module-level `NAME = value`, TypeScript's `namespace N { ... }`.
        if matches!(inner.kind(), "assignment" | "internal_module") {
            collect_items(inner, source, lang, depth, items);
        }
        return;
    }
    if is_wrapper(kind) {
        for declaration in declared_in(node) {
            collect_items(declaration, source, lang, depth, items);
        }
        return;
    }
    let Some(symbol) = item_symbol(kind, node, source).or_else(|| c_declaration(node, lang)) else {
        return;
    };
    items.push(item(
        node,
        source,
        lang,
        depth,
        symbol,
        is_import_kind(kind),
    ));
}

/// What a C or C++ `declaration` declares: a header mostly holds function prototypes and variables.
fn c_declaration(node: Node<'_>, lang: SupportLang) -> Option<SymbolType> {
    if !matches!(lang, SupportLang::C | SupportLang::Cpp) || node.kind() != "declaration" {
        return None;
    }
    let mut declarator = node.child_by_field_name("declarator")?;
    loop {
        if declarator.kind() == "function_declarator" {
            return Some(SymbolType::Function);
        }
        match declarator.child_by_field_name("declarator") {
            Some(inner) => declarator = inner,
            None => return Some(SymbolType::Variable),
        }
    }
}

/// The declarations an `export` statement wraps.
fn declarations_of<'t>(export: Node<'t>, source: &[u8]) -> Vec<Node<'t>> {
    if let Some(declaration) = export.child_by_field_name("declaration") {
        return vec![declaration];
    }
    let mut cursor = export.walk();
    export
        .named_children(&mut cursor)
        .filter(|child| {
            is_wrapper(child.kind())
                || !child.kind().contains("clause")
                    && item_symbol(child.kind(), *child, source).is_some()
        })
        .collect()
}

fn last_named_child(node: Node<'_>) -> Option<Node<'_>> {
    node.named_child_count()
        .checked_sub(1)
        .and_then(|index| node.named_child(index as u32))
}

fn is_import_kind(kind: &str) -> bool {
    kind.contains("import")
        || matches!(
            kind,
            "use_declaration" | "using_directive" | "preproc_include" | "extern_crate_declaration"
        )
}

/// The category of a top-level node, or `None` for statements an outline skips.
fn item_symbol(kind: &str, node: Node<'_>, source: &[u8]) -> Option<SymbolType> {
    if is_import_kind(kind) {
        return Some(SymbolType::Module);
    }
    Some(match kind {
        k if k.contains("namespace") || k == "internal_module" => SymbolType::Namespace,
        k if k.contains("package") => SymbolType::Package,
        "mod_item" | "module" | "module_definition" => SymbolType::Module,
        k if k.contains("interface") || k.contains("trait") || k.contains("protocol") => {
            SymbolType::Interface
        }
        k if k.contains("enum") => SymbolType::Enum,
        k if k.contains("struct") || k == "union_item" || k == "union_specifier" => {
            SymbolType::Struct
        }
        k if k.contains("class") || k == "impl_item" || k == "object_declaration" => {
            SymbolType::Class
        }
        k if k.contains("type_alias")
            || k == "type_item"
            || k == "type_declaration"
            || k == "type_definition" =>
        {
            SymbolType::TypeParameter
        }
        k if k.contains("function") || k.contains("method") || k == "macro_definition" => {
            SymbolType::Function
        }
        "const_item" | "const_declaration" | "static_item" => SymbolType::Constant,
        "lexical_declaration"
        | "variable_declaration"
        | "var_declaration"
        | "let_declaration"
        | "short_var_declaration"
        | "property_declaration"
        | "assignment" => {
            let text = node.utf8_text(source).unwrap_or_default();
            if text.trim_start().starts_with("const ") {
                SymbolType::Constant
            } else {
                SymbolType::Variable
            }
        }
        _ => return None,
    })
}

fn item(
    node: Node<'_>,
    source: &[u8],
    lang: SupportLang,
    depth: usize,
    symbol: SymbolType,
    is_import: bool,
) -> Item {
    let name = if is_import {
        import_name(node, source)
    } else {
        entry_name(node, source).unwrap_or_else(|| first_line(node, source))
    };
    let is_exported = !is_import && exported_by_convention(node, &name, source, lang);
    let scope = if !is_import && matches!(symbol, SymbolType::Namespace | SymbolType::Module) {
        body_of(node)
    } else {
        None
    };
    let items = scope
        .filter(|_| depth < MAX_DEPTH)
        .map_or_else(Vec::new, |body| items_in(body, source, lang, depth + 1));
    let members = if is_import || scope.is_some() {
        Vec::new()
    } else {
        members(node, source, lang)
    };
    Item {
        entry: Entry {
            role: EntryRole::Item,
            symbol_type: symbol,
            name,
            range: range(node),
            signature: signature(node, node, source),
            ast_kind: node.kind().to_owned(),
        },
        is_import,
        is_exported,
        members,
        items,
        items_cut: scope.is_some() && depth >= MAX_DEPTH,
    }
}

/// Export markers outside an `export` statement: Rust `pub`, Go's capital
/// initial, Java/C#/Kotlin `public`, Python's missing leading underscore.
fn exported_by_convention(node: Node<'_>, name: &str, source: &[u8], lang: SupportLang) -> bool {
    let text = node.utf8_text(source).unwrap_or_default().trim_start();
    match lang {
        SupportLang::Rust => text.starts_with("pub"),
        SupportLang::Go => name.chars().next().is_some_and(char::is_uppercase),
        SupportLang::Java | SupportLang::CSharp | SupportLang::Kotlin | SupportLang::Swift => text
            .split_whitespace()
            .take_while(|word| !word.contains('('))
            .any(|word| word == "public"),
        SupportLang::Python | SupportLang::Ruby => !name.starts_with('_'),
        _ => false,
    }
}

/// What an import imports from: its source/path field, else its text.
fn import_name(node: Node<'_>, source: &[u8]) -> String {
    for field in ["source", "path", "argument", "module_name", "name"] {
        if let Some(child) = node.child_by_field_name(field) {
            return text(child, source);
        }
    }
    first_line(node, source)
}

/// A declaration's name: its `name` field, or a declarator's, or an impl's
/// type.
fn entry_name(node: Node<'_>, source: &[u8]) -> Option<String> {
    for field in ["name", "declarator", "left", "pattern", "type"] {
        let Some(mut child) = node.child_by_field_name(field) else {
            continue;
        };
        // `int *f(void)`: the name sits inside nested declarators.
        while let Some(inner) = child
            .child_by_field_name("declarator")
            .or_else(|| child.child_by_field_name("name"))
        {
            child = inner;
        }
        return Some(text(child, source));
    }
    // Grammars without a `name` field (Kotlin, Swift, ...) put the name in the first identifier child.
    let mut ident_cursor = node.walk();
    if let Some(ident) = node
        .named_children(&mut ident_cursor)
        .find(|child| child.kind().ends_with("identifier"))
    {
        return Some(text(ident, source));
    }
    let mut cursor = node.walk();
    let declarator = node
        .named_children(&mut cursor)
        .find(|child| child.kind().contains("declarator") || child.kind().contains("spec"))?;
    entry_name(declarator, source).or_else(|| Some(text(declarator, source)))
}

/// The node that holds what `node` declares inside itself.
fn body_of(node: Node<'_>) -> Option<Node<'_>> {
    node.child_by_field_name("body").or_else(|| {
        let mut cursor = node.walk();
        node.named_children(&mut cursor).find(|child| {
            let kind = child.kind();
            kind.ends_with("body")
                || kind.ends_with("_list")
                || kind == "block"
                || kind == "declaration_list"
        })
    })
}

/// The direct members of a type-like item: methods, fields, properties,
/// variants.
fn members(node: Node<'_>, source: &[u8], lang: SupportLang) -> Vec<Member> {
    let Some(body) = body_of(node) else {
        return Vec::new();
    };
    let mut members = Vec::new();
    for child in declared_in(body) {
        let child = match child.kind() {
            "decorated_definition" => child.child_by_field_name("definition").unwrap_or(child),
            _ => child,
        };
        let Some(symbol) = member_symbol(child.kind()) else {
            continue;
        };
        let Some(name) = entry_name(child, source) else {
            continue;
        };
        let symbol = if symbol == SymbolType::Method
            && matches!(name.as_str(), "constructor" | "__init__" | "new" | "init")
        {
            SymbolType::Constructor
        } else {
            symbol
        };
        members.push(Member {
            is_public: member_is_public(child, &name, source, lang),
            entry: Entry {
                role: EntryRole::Member,
                symbol_type: symbol,
                name,
                range: range(child),
                signature: signature(child, child, source),
                ast_kind: child.kind().to_owned(),
            },
        });
    }
    members
}

fn member_symbol(kind: &str) -> Option<SymbolType> {
    Some(match kind {
        k if k.contains("enum_variant")
            || k == "enumerator"
            || k == "enum_assignment"
            || k == "enum_member_declaration" =>
        {
            SymbolType::EnumMember
        }
        k if k.contains("constructor") => SymbolType::Constructor,
        k if k.contains("method") || k.contains("function") => SymbolType::Method,
        k if k.contains("property") || k == "public_field_definition" => SymbolType::Property,
        k if k.contains("field") => SymbolType::Field,
        _ => return None,
    })
}

fn member_is_public(node: Node<'_>, name: &str, source: &[u8], lang: SupportLang) -> bool {
    let text = node.utf8_text(source).unwrap_or_default().trim_start();
    match lang {
        SupportLang::Rust => text.starts_with("pub") || node.kind() == "enum_variant",
        SupportLang::Go => name.chars().next().is_some_and(char::is_uppercase),
        SupportLang::Python | SupportLang::Ruby => {
            !name.starts_with('_') || (name.starts_with("__") && name.ends_with("__"))
        }
        _ => {
            !(name.starts_with('#') || text.starts_with("private") || text.starts_with("protected"))
        }
    }
}

/// The first line of `span`'s text, cut before the body of `node`.
fn signature(span: Node<'_>, node: Node<'_>, source: &[u8]) -> String {
    let end = node
        .child_by_field_name("body")
        .map_or_else(|| span.end_byte(), |body| body.start_byte())
        .max(span.start_byte());
    let text = std::str::from_utf8(&source[span.start_byte()..end]).unwrap_or_default();
    let line = text
        .lines()
        .find(|line| !line.trim().is_empty())
        .unwrap_or_default();
    line.trim()
        .trim_end_matches(['{', ':'])
        .trim_end()
        .to_owned()
}

fn first_line(node: Node<'_>, source: &[u8]) -> String {
    text(node, source)
        .lines()
        .next()
        .unwrap_or_default()
        .trim()
        .to_owned()
}

fn text(node: Node<'_>, source: &[u8]) -> String {
    node.utf8_text(source).unwrap_or_default().to_owned()
}

fn range(node: Node<'_>) -> Range {
    let (start, end) = (node.start_position(), node.end_position());
    Range {
        byte_offset: node.start_byte()..node.end_byte(),
        start: Position {
            line: start.row,
            column: start.column,
        },
        end: Position {
            line: end.row,
            column: end.column,
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn names(items: &[Item]) -> Vec<(SymbolType, &str, bool)> {
        items
            .iter()
            .map(|item| {
                (
                    item.entry.symbol_type,
                    item.entry.name.as_str(),
                    item.is_exported,
                )
            })
            .collect()
    }

    #[test]
    fn typescript_items_members_and_exports() {
        let source = "import { a } from \"./a\";\nexport class Parser {\n  parse(input: string) { \
		              return 1; }\n  private recover() {}\n}\nfunction helper() {}\nconst LIMIT = \
		              3;\n";
        let items = outline(source, SupportLang::TypeScript);
        assert_eq!(
            names(&items),
            [
                (SymbolType::Module, "\"./a\"", false),
                (SymbolType::Class, "Parser", true),
                (SymbolType::Function, "helper", false),
                (SymbolType::Constant, "LIMIT", false),
            ]
        );
        assert_eq!(items[1].entry.signature, "export class Parser");
        assert_eq!(items[1].entry.range.start.line, 1);
        let members: Vec<(&str, bool)> = items[1]
            .members
            .iter()
            .map(|member| (member.entry.name.as_str(), member.is_public))
            .collect();
        assert_eq!(members, [("parse", true), ("recover", false)]);
    }

    #[test]
    fn rust_items_use_pub_for_exports() {
        let source = "use std::fmt;\npub struct Point { pub x: i32, y: i32 }\nfn private() {}\nimpl \
		              Point {\n    pub fn new() -> Self { todo!() }\n}\n";
        let items = outline(source, SupportLang::Rust);
        assert_eq!(
            names(&items),
            [
                (SymbolType::Module, "std::fmt", false),
                (SymbolType::Struct, "Point", true),
                (SymbolType::Function, "private", false),
                (SymbolType::Class, "Point", false),
            ]
        );
        assert_eq!(items[1].members.len(), 2);
        assert_eq!(
            items[3].members[0].entry.symbol_type,
            SymbolType::Constructor
        );
    }
}
