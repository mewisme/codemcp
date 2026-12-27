//! The parse cache over a grammar that really is a WebAssembly module: tree-sitter runs those only on a parser with a wasm
//! store, so the natively compiled stand-ins of the other tests cannot show that every parse goes through one.
//!
//! The fixture is the C parser of the `tree-sitter-elisp` 1.7.2 crate (a dev-dependency; MIT, see its `LICENSE` there),
//! compiled with clang 21 and without a libc:
//! `clang --target=wasm32-unknown-unknown -shared -fPIC -Os -nostdlib -fvisibility=hidden -I src
//! -Wl,--export=tree_sitter_elisp,--allow-undefined,--no-entry,--strip-all,--experimental-pic src/parser.c`.
//! It is loaded by the crate's own loader, then registered as the Emacs Lisp grammar because the published module has
//! another digest.
#![cfg(feature = "wasm")]
use codemcp_ast::language::grammar::{LanguageGrammar, WasmGrammar};
use codemcp_ast::{
    CacheLimits, GrammarSource, Limits, ParseCache, PathHint, SupportLang, outline, rewrite,
    search, set_grammar_dir,
};
use std::path::Path;
use std::sync::Once;

static FIXTURE: WasmGrammar = WasmGrammar::new(
    "emacs-lisp",
    "elisp",
    "tree-sitter-elisp-1.7.2.wasm",
    "4d11706c286d05ef74f25abb3d67cfa29574e31a426e76ef92f9789acdf07120",
    60761,
);
const LANG: SupportLang = SupportLang::EmacsLisp;

fn install() {
    static ONCE: Once = Once::new();
    ONCE.call_once(|| {
        set_grammar_dir(Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/elisp"));
        let GrammarSource::Wasm(slot) = LANG.grammar() else {
            unreachable!("Emacs Lisp is a downloaded grammar")
        };
        let language = FIXTURE.load().unwrap();
        assert!(language.is_wasm());
        assert!(slot.register(language));
    });
}

fn el(n: usize) -> String {
    (0..n)
        .map(|i| format!("(defun f{i} (a)\r\n  \"é😀\"\r\n  (old {i}))\r\n"))
        .collect()
}

/// Every operation gives the uncached answer for `src`.
fn assert_same(cache: &ParseCache, src: &str, hint: Option<PathHint<'_>>, what: &str) {
    let l = Limits::default();
    assert_eq!(
        cache.search(LANG, src, "(old $A)", &l, hint),
        search(LANG, src, "(old $A)", &l),
        "search {what}"
    );
    assert_eq!(
        cache.outline(LANG, src, &l, hint),
        outline(LANG, src, &l),
        "outline {what}"
    );
    assert_eq!(
        cache.rewrite(LANG, src, "(old $A)", "(new $A $A)", &l, hint),
        rewrite(LANG, src, "(old $A)", "(new $A $A)", &l),
        "rewrite {what}"
    );
}

#[test]
fn search_outline_and_rewrite_answer_as_without_the_cache() {
    install();
    let cache = ParseCache::new(CacheLimits::default());
    let l = Limits::default();
    let src = el(3);
    for round in 0..3 {
        assert_same(&cache, &src, None, &format!("round {round}"));
    }
    let s = cache.stats();
    assert_eq!((s.parses, s.hits), (1, 8), "{s:?}");

    let found = cache.search(LANG, &src, "(old $A)", &l, None).unwrap();
    let args: Vec<_> = found
        .matches
        .iter()
        .map(|m| m.captures["A"].text.as_str())
        .collect();
    assert_eq!(args, ["0", "1", "2"]);
    assert!(!found.has_parse_errors);
    let changed = cache
        .rewrite(LANG, &src, "(old $A)", "(new $A)", &l, None)
        .unwrap();
    assert_eq!(changed.new_text, src.replace("(old", "(new"));
    assert!(!changed.introduces_parse_errors);
}

#[test]
fn an_edited_file_is_reparsed_from_its_previous_tree() {
    install();
    let cache = ParseCache::new(CacheLimits::default());
    let mut src = el(40);
    let mut broken = 0;
    for step in 0..20u64 {
        let at = src.find(&format!("(old {step})")).unwrap();
        match step % 4 {
            0 => src.insert_str(at, "(old \"é😀\")\r\n  "),
            1 => src.replace_range(at..at + 4, "(older"),
            2 => src.replace_range(at..at + format!("(old {step})").len(), ""),
            // an unclosed form, closed again by the next text
            _ => {
                let cut = format!("{src}(defun g (");
                let hint = PathHint {
                    path: "a.el",
                    version: 2 * step,
                };
                assert_same(&cache, &cut, Some(hint), &format!("broken step {step}"));
                broken += 1;
            }
        }
        let hint = PathHint {
            path: "a.el",
            version: 2 * step + 1,
        };
        assert_same(&cache, &src, Some(hint), &format!("step {step}"));
    }
    let s = cache.stats();
    assert!(s.incremental >= 10, "edits must reuse the tree: {s:?}");
    assert!(
        s.incremental_fallbacks >= broken,
        "a text with syntax errors is parsed from scratch: {s:?}"
    );
}

#[test]
fn threads_share_parses_although_each_has_its_own_wasm_store() {
    install();
    let cache = ParseCache::new(CacheLimits::default());
    std::thread::scope(|s| {
        for t in 0..4u64 {
            let cache = &cache;
            s.spawn(move || {
                for i in 0..10u64 {
                    let src = format!("{}(old {})\n", el(5), i % 3);
                    let hint = PathHint {
                        path: "shared.el",
                        version: t * 10 + i,
                    };
                    assert_same(cache, &src, Some(hint), &format!("thread {t} text {i}"));
                }
            });
        }
    });
    assert_eq!(cache.stats().entries, 3);
}
