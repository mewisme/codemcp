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

    // a generated one-line declaration does not fill the answer
    let long = format!("export const data = \"{}\";\n", "x".repeat(100_000));
    let o = outline(SupportLang::TypeScript, &long, &Limits::default()).unwrap();
    assert_eq!(o.symbols[0].name, "data");
    assert!(
        o.symbols[0].detail.chars().count() <= Limits::default().max_snippet_chars + 1,
        "{} characters",
        o.symbols[0].detail.chars().count()
    );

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

/// The outline as `kind name[children]`, in order.
fn shape(lang: SupportLang, src: &str) -> String {
    fn list(nodes: &[codemcp_ast::OutlineNode]) -> String {
        let all: Vec<_> = nodes
            .iter()
            .map(|n| {
                let below = if n.children.is_empty() {
                    String::new()
                } else {
                    format!("[{}]", list(&n.children))
                };
                format!("{} {}{below}", n.kind, n.name)
            })
            .collect();
        all.join(", ")
    }
    list(&outline(lang, src, &Limits::default()).unwrap().symbols)
}

#[test]
fn outline_reads_declarations_inside_include_guards_and_other_conditions() {
    let header = r#"#ifndef SHAPES_H
#define SHAPES_H
#include <stddef.h>
#ifdef __cplusplus
extern "C" {
#endif

struct point {
    int x;
#if WIDE
    long y;
#endif
};
typedef struct { int w; } size;
extern int count;
int area(const struct point *p);
char *name(void);
#if defined(_WIN32)
void on_windows(void);
#elif defined(__APPLE__)
void on_mac(void);
#else
static inline int elsewhere(void) { return 1; }
#endif

#ifdef __cplusplus
}
#endif
#endif
"#;
    for lang in [SupportLang::C, SupportLang::Cpp] {
        assert_eq!(
            shape(lang, header),
            "struct point[field x, field y], typeParameter size, variable count, function area, function name, \
             function on_windows, function on_mac, function elsewhere",
            "{lang:?}"
        );
    }
}

#[test]
fn outline_nests_what_namespaces_and_modules_declare() {
    let cpp = shape(
        SupportLang::Cpp,
        "namespace a {\nclass B { public: void m(); int f; };\nvoid d();\nnamespace b { struct C { int x; }; }\n}\nnamespace x::y { enum E { One }; }\nnamespace {\nint hidden;\n}\nextern \"C\" int g(int);\nextern \"C\" { int h(void); }\ntemplate <typename T> class V {};\n",
    );
    assert_eq!(
        cpp,
        "namespace a[class B[field m, field f], function d, namespace b[struct C[field x]]], \
         namespace x::y[enum E[enumMember One]], namespace namespace {[variable hidden], function g, function h, class V"
    );
    let rust = shape(
        SupportLang::Rust,
        "mod m {\n    use std::fmt;\n    pub struct S { a: i32 }\n    impl S { fn new() -> S { S { a: 1 } } }\n    fn f() {}\n    mod inner { pub enum E { One } }\n}\nmod elsewhere;\n",
    );
    assert_eq!(
        rust,
        "module m[struct S[field a], class S[constructor new], function f, module inner[enum E[enumMember One]]], module elsewhere"
    );
    let ts = shape(
        SupportLang::TypeScript,
        "namespace N { class C { m() {} } function f() {} }\nexport namespace P { export interface I { a: number } }\ndeclare module \"x\" { export function g(): void; }\ndeclare function h(): void;\ndeclare global { interface Window { a: 1 } }\n",
    );
    assert_eq!(
        ts,
        "namespace N[class C[method m], function f], namespace P[interface I[property a]], module \"x\"[function g], \
         function h, interface Window[property a]"
    );
}

#[test]
fn outline_of_deep_nesting_is_bounded_and_says_so() {
    let nested = format!(
        "{}fn f() {{}}{}",
        "mod m { ".repeat(2000),
        " }".repeat(2000)
    );
    let o = outline(SupportLang::Rust, &nested, &Limits::default()).unwrap();
    assert!(o.truncated && o.symbols.len() == 1);

    // every `#elif` nests one level deeper in the tree, yet all of them belong to the file
    let mut chain = String::from("#if A\nint f(void);\n");
    for i in 0..150 {
        chain.push_str(&format!("#elif B{i}\nint f{i}(void);\n"));
    }
    chain.push_str("#endif\n");
    let o = outline(SupportLang::C, &chain, &Limits::default()).unwrap();
    assert!(!o.truncated);
    assert_eq!(o.symbols.len(), 151);
    assert_eq!(o.symbols[150].name, "f149");
}

#[test]
fn a_template_must_use_a_metavariable_in_the_form_the_pattern_captures_it() {
    let run = |pattern: &str, template: &str| {
        rewrite(
            SupportLang::TypeScript,
            "foo(1, 2);\nfoo(3);\n",
            pattern,
            template,
            &Limits::default(),
        )
        .map(|r| r.new_text)
    };
    let wrong = |used: &str, captured: &str| {
        Err(AstError::WrongVariableForm {
            used: used.into(),
            captured: captured.into(),
        })
    };
    assert_eq!(run("foo($$$ARGS)", "bar($ARGS)"), wrong("$ARGS", "$$$ARGS"));
    assert_eq!(run("foo($A)", "bar($$$A)"), wrong("$$$A", "$A"));
    assert_eq!(
        run("foo($$$ARGS)", "bar($ARGS)").unwrap_err().to_string(),
        "the replacement uses `$ARGS`, but the pattern captures it as `$$$ARGS`; write `$$$ARGS`"
    );
    assert_eq!(
        run("foo($$$ARGS)", "bar($$$ARGS)").unwrap(),
        "bar(1, 2);\nbar(3);\n"
    );
    assert_eq!(run("foo($A)", "bar($A)").unwrap(), "foo(1, 2);\nbar(3);\n");
    // ast-grep reads `$1` as a metavariable too and would insert nothing for it
    assert_eq!(
        run("foo($A)", "bar($1)"),
        Err(AstError::UnknownVariable("1".into()))
    );
}
