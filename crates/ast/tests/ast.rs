//! Structural search and outline on real source in each bundled language.
use codemcp_ast::{AstError, Limits, SupportLang, outline, rewrite, search};

const RUST: &str = r#"// call old_api(1) in a comment must not match
fn caller() {
    let s = "old_api(2)";
    old_api(3);
    old_api(4 + 5, "x");
}
struct S;
impl S {
    fn method(&self) {}
}
"#;

#[test]
fn matches_code_not_comments_or_strings_and_captures_metavariables() {
    let r = search(SupportLang::Rust, RUST, "old_api($A)", &Limits::default()).unwrap();
    assert_eq!(r.matches.len(), 1, "{r:?}");
    let m = &r.matches[0];
    assert_eq!((m.span.start_line, m.span.start_column), (4, 5));
    assert_eq!(m.text, "old_api(3)");
    assert_eq!(m.captures["A"].text, "3");
    assert!(!r.has_parse_errors && !r.truncated);
}

#[test]
fn a_list_metavariable_captures_all_arguments() {
    let r = search(
        SupportLang::Rust,
        RUST,
        "old_api($$$ARGS)",
        &Limits::default(),
    )
    .unwrap();
    assert_eq!(r.matches.len(), 2);
    assert_eq!(r.matches[1].captures["ARGS"].text, "4 + 5, \"x\"");
}

#[test]
fn columns_count_utf16_units_and_bytes_are_exact() {
    // '𝄞' is one char, two UTF-16 units, four bytes
    let src = "const s = '𝄞'; target(1);\n";
    let r = search(
        SupportLang::JavaScript,
        src,
        "target($A)",
        &Limits::default(),
    )
    .unwrap();
    let m = &r.matches[0];
    assert_eq!(m.span.start_column, 17);
    assert_eq!(&src[m.span.start_byte..m.span.end_byte], "target(1)");
}

#[test]
fn syntax_errors_are_reported_not_hidden() {
    let r = search(
        SupportLang::Rust,
        "fn broken( { old_api(1);",
        "old_api($A)",
        &Limits::default(),
    )
    .unwrap();
    assert!(r.has_parse_errors);
}

#[test]
fn bad_patterns_oversized_sources_and_result_caps_are_enforced() {
    assert_eq!(
        search(SupportLang::Rust, RUST, "fn (", &Limits::default()).unwrap_err(),
        AstError::BadPattern("rust")
    );
    let small = Limits {
        max_source_bytes: 10,
        ..Limits::default()
    };
    assert_eq!(
        search(SupportLang::Rust, RUST, "old_api($A)", &small).unwrap_err(),
        AstError::TooLarge(10)
    );
    let capped = Limits {
        max_results: 1,
        ..Limits::default()
    };
    let r = search(SupportLang::Rust, RUST, "old_api($$$A)", &capped).unwrap();
    assert!((r.matches.len(), r.truncated) == (1, true));
    let tiny = Limits {
        max_snippet_chars: 4,
        ..Limits::default()
    };
    assert_eq!(
        search(SupportLang::Rust, RUST, "old_api($A)", &tiny)
            .unwrap()
            .matches[0]
            .text,
        "old_…"
    );
}

#[test]
fn outlines_nest_methods_under_their_container_in_every_language() {
    let rust = outline(SupportLang::Rust, RUST, &Limits::default()).unwrap();
    let names: Vec<_> = rust
        .symbols
        .iter()
        .map(|s| (s.kind.as_str(), s.name.as_str()))
        .collect();
    assert_eq!(
        names,
        [("function", "caller"), ("struct", "S"), ("class", "S")]
    );
    assert_eq!(rust.symbols[2].children[0].name, "method");

    let ts = "export class A {\n  m() {}\n}\nexport interface I {}\nfunction f() {}\n";
    let o = outline(SupportLang::TypeScript, ts, &Limits::default()).unwrap();
    assert_eq!(
        o.symbols
            .iter()
            .map(|s| s.name.as_str())
            .collect::<Vec<_>>(),
        ["A", "I", "f"]
    );
    assert_eq!(
        (
            o.symbols[0].kind.as_str(),
            o.symbols[0].children[0].name.as_str()
        ),
        ("class", "m")
    );
    assert_eq!((o.symbols[0].start_line, o.symbols[0].end_line), (1, 3));

    let py = "class C:\n    def m(self):\n        pass\n\ndef g():\n    pass\n";
    let o = outline(SupportLang::Python, py, &Limits::default()).unwrap();
    assert_eq!(
        o.symbols
            .iter()
            .map(|s| s.name.as_str())
            .collect::<Vec<_>>(),
        ["C", "g"]
    );
    assert_eq!(o.symbols[0].children[0].name, "m");

    let go = "package p\nfunc F() {}\ntype T struct{}\nfunc (t T) M() {}\n";
    let o = outline(SupportLang::Go, go, &Limits::default()).unwrap();
    assert_eq!(
        o.symbols
            .iter()
            .map(|s| s.name.as_str())
            .collect::<Vec<_>>(),
        ["p", "F", "T", "M"]
    );
}

#[test]
fn outline_is_capped_and_languages_resolve_from_paths() {
    let src = (0..10)
        .map(|i| format!("fn f{i}() {{}}\n"))
        .collect::<String>();
    let o = outline(
        SupportLang::Rust,
        &src,
        &Limits {
            max_results: 3,
            ..Limits::default()
        },
    )
    .unwrap();
    assert!(o.symbols.len() == 3 && o.truncated);
    assert_eq!(
        SupportLang::from_path(std::path::Path::new("a/b/c.tsx")),
        Some(SupportLang::Tsx)
    );
    assert_eq!(
        SupportLang::from_path(std::path::Path::new("x.PY")),
        Some(SupportLang::Python)
    );
    assert_eq!(SupportLang::from_path(std::path::Path::new("README")), None);
    assert_eq!(SupportLang::from_alias("ts"), Some(SupportLang::TypeScript));
    assert!(
        outline(SupportLang::Json, "{}", &Limits::default())
            .unwrap()
            .symbols
            .is_empty()
    );
}

#[test]
fn rewrite_replaces_code_with_captures_and_leaves_comments_and_strings_alone() {
    let r = rewrite(
        SupportLang::Rust,
        RUST,
        "old_api($A)",
        "new_api($A, true)",
        &Limits::default(),
    )
    .unwrap();
    assert_eq!(r.edits.len(), 1);
    assert!(r.new_text.contains("new_api(3, true);"));
    assert!(r.new_text.contains("// call old_api(1) in a comment"));
    assert!(r.new_text.contains("\"old_api(2)\""));
    assert!(!r.introduces_parse_errors && !r.has_parse_errors);
    // the edits reproduce new_text
    let mut out = RUST.to_owned();
    for e in r.edits.iter().rev() {
        out.replace_range(e.span.start_byte..e.span.end_byte, &e.new_text);
    }
    assert_eq!(out, r.new_text);
}

#[test]
fn rewrite_handles_nested_matches_unknown_variables_and_broken_results() {
    let nested = rewrite(
        SupportLang::JavaScript,
        "f(f(1));\n",
        "f($A)",
        "g($A)",
        &Limits::default(),
    )
    .unwrap();
    assert_eq!(nested.edits.len(), 1);
    assert_eq!(nested.skipped_nested, 1);
    assert_eq!(
        nested.new_text, "g(f(1));\n",
        "the outer match wins; a second run rewrites the inner one"
    );

    assert_eq!(
        rewrite(
            SupportLang::Rust,
            RUST,
            "old_api($A)",
            "new($B)",
            &Limits::default()
        )
        .unwrap_err(),
        AstError::UnknownVariable("B".into())
    );
    let broken = rewrite(
        SupportLang::Rust,
        RUST,
        "old_api($A)",
        "new_api(",
        &Limits::default(),
    )
    .unwrap();
    assert!(
        broken.introduces_parse_errors,
        "a replacement that breaks the syntax is flagged"
    );
    let none = rewrite(
        SupportLang::Rust,
        RUST,
        "nothing_like_this($A)",
        "x",
        &Limits::default(),
    )
    .unwrap();
    assert!(none.edits.is_empty() && none.new_text == RUST);
}
