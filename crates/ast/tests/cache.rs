//! The parse cache must be invisible: every answer equals the uncached engine's, whatever was cached before.
use codemcp_ast::{
    CacheLimits, Limits, ParseCache, PathHint, SupportLang, outline, rewrite, search,
};
use std::sync::Arc;

fn ts(n: usize) -> String {
    (0..n)
        .map(|i| {
            format!(
                "export function f{i}(a: number) {{\r\n  return old({i}, a) + old(a, \"é😀\");\r\n}}\r\n"
            )
        })
        .collect()
}

const FIXTURES: &[(SupportLang, &str, &str, &str)] = &[
    (
        SupportLang::Rust,
        "fn a() { old(1); old(old(2)); }\nstruct S;\nimpl S { fn m(&self) {} }\n",
        "old($A)",
        "new($A)",
    ),
    (
        SupportLang::Python,
        "def a():\n    old(1)\n    old(old(2))\nclass C:\n    def m(self): pass\n",
        "old($A)",
        "new($A)",
    ),
    (
        SupportLang::JavaScript,
        "function a() { old(1); old(\"😀\"); }\nclass K { m() {} }\n",
        "old($A)",
        "new($A)",
    ),
    (
        SupportLang::TypeScript,
        "export function a(x: number) { return old(x); }\ninterface I { m(): void }\n",
        "old($A)",
        "new($A)",
    ),
    // a file with syntax errors, and CRLF with non-BMP text
    (
        SupportLang::Rust,
        "fn a( { old(1); \n",
        "old($A)",
        "new($A)",
    ),
];

#[test]
fn warm_cold_and_uncached_answers_are_identical() {
    let cache = ParseCache::new(CacheLimits::default());
    let l = Limits::default();
    for (lang, src, pat, rep) in FIXTURES {
        let want_s = format!("{:?}", search(*lang, src, pat, &l));
        let want_o = format!("{:?}", outline(*lang, src, &l));
        let want_r = format!("{:?}", rewrite(*lang, src, pat, rep, &l));
        for round in 0..3 {
            assert_eq!(
                format!("{:?}", cache.search(*lang, src, pat, &l, None)),
                want_s,
                "search {lang:?} round {round}"
            );
            assert_eq!(
                format!("{:?}", cache.outline(*lang, src, &l, None)),
                want_o,
                "outline {lang:?} round {round}"
            );
            assert_eq!(
                format!("{:?}", cache.rewrite(*lang, src, pat, rep, &l, None)),
                want_r,
                "rewrite {lang:?} round {round}"
            );
        }
    }
    let s = cache.stats();
    assert_eq!(
        s.parses as usize,
        FIXTURES.len(),
        "one parse per distinct text: {s:?}"
    );
    assert!(
        s.hits >= 3 * FIXTURES.len() as u64 * 3 - FIXTURES.len() as u64,
        "{s:?}"
    );
}

#[test]
fn crlf_and_non_bmp_positions_match_the_uncached_engine() {
    let cache = ParseCache::new(CacheLimits::default());
    let src = ts(40);
    let l = Limits::default();
    let want = format!(
        "{:?}",
        search(SupportLang::TypeScript, &src, "old($A, $B)", &l)
    );
    for _ in 0..2 {
        assert_eq!(
            format!(
                "{:?}",
                cache.search(SupportLang::TypeScript, &src, "old($A, $B)", &l, None)
            ),
            want
        );
    }
}

#[test]
fn incremental_reparse_gives_the_same_answers_as_a_full_parse_through_an_edit_sequence() {
    let cache = ParseCache::new(CacheLimits::default());
    let l = Limits::default();
    let mut src = ts(60);
    for step in 0..25u64 {
        let at = src.find(&format!("old({step}, a)")).unwrap();
        src.replace_range(at..at + 3, if step % 3 == 0 { "older" } else { "old" });
        if step % 7 == 6 {
            src.insert_str(at, "/* é😀 */ ");
        }
        if step == 12 {
            src.push_str("function broken( {\r\n");
        }
        let hint = Some(PathHint {
            path: "a.ts",
            version: step,
        });
        for pat in ["old($A, $B)", "older($A, $B)"] {
            assert_eq!(
                format!(
                    "{:?}",
                    cache.search(SupportLang::TypeScript, &src, pat, &l, hint)
                ),
                format!("{:?}", search(SupportLang::TypeScript, &src, pat, &l)),
                "step {step} {pat}"
            );
        }
        assert_eq!(
            format!(
                "{:?}",
                cache.outline(SupportLang::TypeScript, &src, &l, hint)
            ),
            format!("{:?}", outline(SupportLang::TypeScript, &src, &l)),
            "outline step {step}"
        );
    }
    let s = cache.stats();
    assert!(
        s.incremental > 0,
        "the edit sequence never reused a tree: {s:?}"
    );
    assert!(
        s.incremental_fallbacks > 0,
        "the syntax-error step must fall back to a full parse: {s:?}"
    );
}

#[test]
fn a_parse_bigger_than_the_whole_budget_is_not_retained() {
    let cache = ParseCache::new(CacheLimits {
        max_entries: 8,
        max_bytes: 1024,
    });
    let src = format!("fn f() {{ old(1); }}\n{}", "// padding\n".repeat(5000));
    cache
        .search(SupportLang::Rust, &src, "old($A)", &Limits::default(), None)
        .unwrap();
    let s = cache.stats();
    assert_eq!((s.entries, s.retained_bytes), (0, 0), "{s:?}");
}

#[test]
fn entry_count_and_memory_budgets_hold_under_churn() {
    let cache = ParseCache::new(CacheLimits {
        max_entries: 8,
        max_bytes: 3 * 1024 * 1024,
    });
    let l = Limits::default();
    for i in 0..300 {
        let src = format!(
            "fn f{i}() {{ old({i}); }}\n{}",
            "// padding\n".repeat(2000 + i)
        );
        cache
            .search(
                SupportLang::Rust,
                &src,
                "old($A)",
                &l,
                Some(PathHint {
                    path: &format!("p{}.rs", i % 40),
                    version: i as u64,
                }),
            )
            .unwrap();
        let s = cache.stats();
        assert!(
            s.entries <= 8 && s.retained_bytes <= 3 * 1024 * 1024,
            "{s:?}"
        );
    }
    let s = cache.stats();
    assert!(s.evictions >= 290, "{s:?}");
    cache.reset();
    let s = cache.stats();
    assert_eq!((s.entries, s.retained_bytes), (0, 0));
}

#[test]
fn a_superseded_version_never_replaces_the_newer_binding() {
    let cache = ParseCache::new(CacheLimits::default());
    let l = Limits::default();
    let v1 = "fn a() { old(1); }\n";
    let v2 = "fn a() { old(2); }\n";
    let v3 = "fn a() { old(3); }\n";
    cache
        .search(
            SupportLang::Rust,
            v1,
            "old($A)",
            &l,
            Some(PathHint {
                path: "x.rs",
                version: 1,
            }),
        )
        .unwrap();
    cache
        .search(
            SupportLang::Rust,
            v3,
            "old($A)",
            &l,
            Some(PathHint {
                path: "x.rs",
                version: 3,
            }),
        )
        .unwrap();
    // a late answer for version 2 is still computed for its own text...
    let r = cache
        .search(
            SupportLang::Rust,
            v2,
            "old($A)",
            &l,
            Some(PathHint {
                path: "x.rs",
                version: 2,
            }),
        )
        .unwrap();
    assert_eq!(r.matches[0].captures["A"].text, "2");
    // ...and the incremental base for the next request is still version 3: the result must be right either way
    let v4 = "fn a() { old(4); }\n";
    let r = cache
        .search(
            SupportLang::Rust,
            v4,
            "old($A)",
            &l,
            Some(PathHint {
                path: "x.rs",
                version: 4,
            }),
        )
        .unwrap();
    assert_eq!(r.matches[0].captures["A"].text, "4");
}

#[test]
fn identical_text_in_two_paths_shares_one_parse() {
    let cache = ParseCache::new(CacheLimits::default());
    let l = Limits::default();
    let src = "fn a() { old(1); }\n";
    cache
        .search(
            SupportLang::Rust,
            src,
            "old($A)",
            &l,
            Some(PathHint {
                path: "a.rs",
                version: 1,
            }),
        )
        .unwrap();
    cache
        .search(
            SupportLang::Rust,
            src,
            "old($A)",
            &l,
            Some(PathHint {
                path: "b.rs",
                version: 1,
            }),
        )
        .unwrap();
    let s = cache.stats();
    assert_eq!((s.parses, s.hits, s.entries), (1, 1, 1), "{s:?}");
}

#[test]
fn concurrent_requests_agree_with_the_uncached_engine() {
    let cache = Arc::new(ParseCache::new(CacheLimits {
        max_entries: 4,
        max_bytes: 8 * 1024 * 1024,
    }));
    let handles: Vec<_> = (0..8)
        .map(|t| {
            let cache = Arc::clone(&cache);
            std::thread::spawn(move || {
                let l = Limits::default();
                for i in 0..40 {
                    let src = format!("fn f() {{ old({}); old({t}); }}\n", i % 6);
                    let hint = Some(PathHint {
                        path: "shared.rs",
                        version: (t * 100 + i) as u64,
                    });
                    let got = format!(
                        "{:?}",
                        cache.search(SupportLang::Rust, &src, "old($A)", &l, hint)
                    );
                    assert_eq!(
                        got,
                        format!("{:?}", search(SupportLang::Rust, &src, "old($A)", &l))
                    );
                }
            })
        })
        .collect();
    for h in handles {
        h.join().unwrap();
    }
    assert!(cache.stats().entries <= 4);
}

#[test]
fn errors_are_the_same_with_and_without_the_cache() {
    let cache = ParseCache::new(CacheLimits::default());
    let l = Limits {
        max_source_bytes: 10,
        ..Limits::default()
    };
    assert_eq!(
        format!(
            "{:?}",
            cache.search(SupportLang::Rust, "fn a() { old(1); }", "old($A)", &l, None)
        ),
        format!(
            "{:?}",
            search(SupportLang::Rust, "fn a() { old(1); }", "old($A)", &l)
        )
    );
    assert_eq!(
        format!(
            "{:?}",
            cache.search(SupportLang::Rust, "x", "fn (", &Limits::default(), None)
        ),
        format!(
            "{:?}",
            search(SupportLang::Rust, "x", "fn (", &Limits::default())
        )
    );
}
