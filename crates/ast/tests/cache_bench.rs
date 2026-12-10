//! Opt-in measurement (`cargo test --release -p codemcp-ast --test cache_bench -- --ignored --nocapture`): cold parse against
//! warm cache and incremental reparse against full reparse, on the same machine and build.
use codemcp_ast::{CacheLimits, Limits, ParseCache, PathHint, SupportLang, outline, search};
use std::time::Instant;

fn source(functions: usize) -> String {
    (0..functions)
        .map(|i| format!("export function f{i}(a: number, b: string) {{\n  const x = old({i}, a) + old(a, b.length);\n  return x > 0 ? helper(x) : fallback(b);\n}}\n"))
        .collect()
}

fn ms(t: Instant) -> f64 {
    t.elapsed().as_secs_f64() * 1000.0
}

#[test]
#[ignore = "benchmark: run explicitly in release mode"]
fn parse_cache_against_the_uncached_engine() {
    let l = Limits::default();
    let patterns = [
        "old($A, $B)",
        "helper($A)",
        "fallback($A)",
        "export function $F($$$P) { $$$B }",
    ];
    for functions in [100usize, 1000, 5000] {
        let src = source(functions);
        let t = Instant::now();
        for _ in 0..3 {
            for p in patterns {
                search(SupportLang::TypeScript, &src, p, &l).unwrap();
            }
            outline(SupportLang::TypeScript, &src, &l).unwrap();
        }
        let uncached = ms(t);
        let cache = ParseCache::new(CacheLimits::default());
        let t = Instant::now();
        for _ in 0..3 {
            for p in patterns {
                cache
                    .search(SupportLang::TypeScript, &src, p, &l, None)
                    .unwrap();
            }
            cache
                .outline(SupportLang::TypeScript, &src, &l, None)
                .unwrap();
        }
        let cached = ms(t);
        println!(
            "bench repeated-queries bytes={} uncached_ms={uncached:.1} cached_ms={cached:.1} stats={:?}",
            src.len(),
            cache.stats()
        );

        // one-character edits to one file: full reparse by the cache (no hint) against incremental (hint)
        let edits = 30usize;
        for hinted in [false, true] {
            let cache = ParseCache::new(CacheLimits::default());
            let mut text = src.clone();
            cache
                .outline(
                    SupportLang::TypeScript,
                    &text,
                    &l,
                    hinted.then_some(PathHint {
                        path: "a.ts",
                        version: 0,
                    }),
                )
                .unwrap();
            let t = Instant::now();
            for i in 0..edits {
                let at = text.find(&format!("f{}(", i % functions)).unwrap();
                text.insert(at, 'x');
                cache
                    .outline(
                        SupportLang::TypeScript,
                        &text,
                        &l,
                        hinted.then_some(PathHint {
                            path: "a.ts",
                            version: i as u64 + 1,
                        }),
                    )
                    .unwrap();
            }
            println!(
                "bench edit-loop bytes={} edits={edits} hinted={hinted} total_ms={:.1} stats={:?}",
                src.len(),
                ms(t),
                cache.stats()
            );
        }
    }
}
