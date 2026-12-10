//! Grammar generations are process-wide, so this lives in its own test binary: bumping it would invalidate the entries of
//! tests that run concurrently in the same process.
use codemcp_ast::{CacheLimits, Limits, ParseCache, SupportLang};

#[test]
fn a_new_grammar_generation_makes_every_entry_unreachable() {
    let cache = ParseCache::new(CacheLimits::default());
    let l = Limits::default();
    let src = "fn a() { old(1); }\n";
    cache
        .search(SupportLang::Rust, src, "old($A)", &l, None)
        .unwrap();
    codemcp_ast::cache::invalidate_grammars();
    cache
        .search(SupportLang::Rust, src, "old($A)", &l, None)
        .unwrap();
    let s = cache.stats();
    assert_eq!((s.parses, s.hits), (2, 0), "{s:?}");
}
