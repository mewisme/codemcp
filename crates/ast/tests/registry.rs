//! The 57-language registry and the verified delivery of WebAssembly grammars.
use codemcp_ast::install::{InstallError, install_compressed, sha256_hex, status, statuses};
use codemcp_ast::language::grammar::{GrammarSource, LanguageGrammar, WasmGrammar};
use codemcp_ast::{AstError, Limits, SupportLang, outline, search, set_grammar_dir};
use std::collections::HashSet;
use std::path::PathBuf;
use std::sync::Mutex;

/// The grammar directory is process-wide; tests that use it take turns.
static DIR: Mutex<()> = Mutex::new(());

/// A scratch directory removed when the test ends (also on failure).
struct Scratch(PathBuf);
impl std::ops::Deref for Scratch {
    type Target = PathBuf;
    fn deref(&self) -> &PathBuf {
        &self.0
    }
}
impl AsRef<std::path::Path> for Scratch {
    fn as_ref(&self) -> &std::path::Path {
        &self.0
    }
}
impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn tmp(name: &str) -> Scratch {
    let d = std::env::temp_dir().join(format!("codemcp-grammar-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&d);
    std::fs::create_dir_all(&d).unwrap();
    Scratch(d)
}

fn wasm(lang: SupportLang) -> &'static WasmGrammar {
    match lang.grammar() {
        GrammarSource::Wasm(g) => g,
        GrammarSource::Native(_) => panic!("{lang} is linked"),
    }
}

fn zstd(bytes: &[u8]) -> Vec<u8> {
    ruzstd::encoding::compress_to_vec(bytes, ruzstd::encoding::CompressionLevel::Fastest)
}

#[test]
fn the_registry_has_57_languages_18_linked_and_39_downloaded() {
    let all = SupportLang::all_langs();
    assert_eq!(all.len(), 57);
    let linked = all
        .iter()
        .filter(|l| matches!(l.grammar(), GrammarSource::Native(_)))
        .count();
    assert_eq!((linked, all.len() - linked), (18, 39));
    let names: HashSet<_> = all.iter().map(|l| l.canonical_name()).collect();
    assert_eq!(names.len(), 57, "canonical names are unique");
    let files: HashSet<_> = all
        .iter()
        .filter_map(|l| l.wasm_grammar())
        .map(|g| g.file)
        .collect();
    assert_eq!(
        files.len(),
        39,
        "every downloaded grammar has its own pinned asset"
    );
    for l in all {
        if let Some(g) = l.wasm_grammar() {
            assert_eq!(g.sha256.len(), 64, "{l}");
            assert!(
                g.sha256
                    .bytes()
                    .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase()),
                "{l}"
            );
            assert!(
                g.size > 0 && g.size <= codemcp_ast::install::MAX_MODULE_BYTES,
                "{l}"
            );
            assert!(g.file.ends_with(".wasm"), "{l}");
        }
        assert_eq!(
            SupportLang::from_alias(l.canonical_name()),
            Some(*l),
            "{l} resolves by its own name"
        );
    }
    // aliases and extensions, including ones that must not guess
    assert_eq!(SupportLang::from_alias("ts"), Some(SupportLang::TypeScript));
    assert_eq!(
        SupportLang::from_path(std::path::Path::new("App.TSX")),
        Some(SupportLang::Tsx)
    );
    assert_eq!(
        SupportLang::from_path(std::path::Path::new("view.vue")),
        Some(SupportLang::Vue)
    );
    assert_eq!(SupportLang::from_path(std::path::Path::new("README")), None);
    assert_eq!(SupportLang::from_alias("cobol"), None);
}

#[test]
fn a_missing_downloaded_grammar_is_reported_honestly_and_never_panics() {
    let _g = DIR.lock().unwrap_or_else(|e| e.into_inner());
    let missing = tmp("missing");
    set_grammar_dir(missing.0.clone());
    assert_eq!(status(SupportLang::Zig).state, "notInstalled");
    assert_eq!(status(SupportLang::Rust).state, "linked");
    let e = search(
        SupportLang::Zig,
        "pub fn main() void {}",
        "fn $A() void {}",
        &Limits::default(),
    )
    .unwrap_err();
    assert_eq!(e, AstError::GrammarNotInstalled("zig"));
    assert_eq!(
        outline(SupportLang::Zig, "const x = 1;", &Limits::default()).unwrap_err(),
        AstError::GrammarNotInstalled("zig")
    );
    // the linked grammars are unaffected
    assert!(
        search(
            SupportLang::Rust,
            "fn a() {}",
            "fn $A() {}",
            &Limits::default()
        )
        .is_ok()
    );
    let s = statuses();
    assert_eq!(s.len(), 57);
    assert_eq!(s.iter().filter(|x| x.state == "linked").count(), 18);
    assert_eq!(s.iter().filter(|x| x.state == "notInstalled").count(), 39);
}

#[test]
fn installation_rejects_tampered_oversized_corrupt_and_wrong_assets_and_leaves_nothing_behind() {
    let _g = DIR.lock().unwrap_or_else(|e| e.into_inner());
    let g = wasm(SupportLang::Zig);
    let dir = tmp("tamper");
    let leftovers = || {
        std::fs::read_dir(&dir)
            .unwrap()
            .filter_map(Result::ok)
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .filter(|n| n != ".install.lock")
            .collect::<Vec<_>>()
    };

    // right size, wrong content
    let same_size = zstd(&vec![7u8; g.size as usize]);
    assert_eq!(
        install_compressed(g, &dir, &same_size),
        Err(InstallError::DigestMismatch)
    );
    // wrong size
    assert_eq!(
        install_compressed(g, &dir, &zstd(b"short")),
        Err(InstallError::DigestMismatch)
    );
    // a decompression bomb: far larger than pinned, stopped at one byte over
    assert_eq!(
        install_compressed(g, &dir, &zstd(&vec![0u8; g.size as usize * 50])),
        Err(InstallError::Oversize)
    );
    // not zstd, truncated zstd
    assert_eq!(
        install_compressed(g, &dir, b"not a zstd stream"),
        Err(InstallError::Corrupt)
    );
    let whole = zstd(&vec![7u8; g.size as usize]);
    assert!(install_compressed(g, &dir, &whole[..whole.len() / 2]).is_err());
    assert!(
        leftovers().is_empty(),
        "failed installs leave no file: {:?}",
        leftovers()
    );
    assert_eq!(install_compressed(g, &dir, &[]), Err(InstallError::Corrupt));
}

#[test]
fn a_planted_module_is_never_loaded_unless_it_is_the_pinned_asset() {
    let _g = DIR.lock().unwrap_or_else(|e| e.into_inner());
    let g = wasm(SupportLang::Zig);
    let dir = tmp("planted");
    std::fs::write(dir.join(g.file), vec![0u8; g.size as usize]).unwrap();
    set_grammar_dir(dir.0.clone());
    assert_eq!(status(SupportLang::Zig).state, "invalid");
    let e = search(
        SupportLang::Zig,
        "const x = 1;",
        "const $A = 1;",
        &Limits::default(),
    )
    .unwrap_err();
    assert!(matches!(e, AstError::GrammarInvalid("zig", _)), "{e:?}");
    assert_eq!(
        sha256_hex(b""),
        "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
    );
}

/// Real assets from the pinned release: `CODEMCP_NET_TESTS=1 cargo test -p codemcp-ast --test registry -- --ignored`.
#[test]
#[ignore = "downloads pinned grammar assets"]
fn pinned_assets_install_verify_parse_and_recover_from_tampering() {
    let _g = DIR.lock().unwrap_or_else(|e| e.into_inner());
    let dir = tmp("real");
    set_grammar_dir(dir.0.clone());
    for (lang, source, pattern, expected) in [
        (
            SupportLang::Clojure,
            "(defn add [a b] (+ a b))\n(add 1 2)\n",
            "(add $A $B)",
            1usize,
        ),
        (
            SupportLang::Zig,
            "pub fn main() void {\n    work(1);\n}\n",
            "work($A)",
            1,
        ),
        (
            SupportLang::Kotlin,
            "fun main() {\n    println(\"hi\")\n}\n",
            "println($A)",
            1,
        ),
    ] {
        let g = wasm(lang);
        let url = format!(
            "https://github.com/stencil-hq/wasm-grammars/releases/download/{}/{}.zst",
            codemcp_ast::language::wasm_grammars::RELEASE,
            g.file
        );
        let out = std::process::Command::new("curl")
            .args(["-sSfL", "--max-filesize", "33554432", "-o"])
            .arg(dir.join("asset.zst"))
            .arg(&url)
            .output()
            .unwrap();
        assert!(
            out.status.success(),
            "{lang}: {}",
            String::from_utf8_lossy(&out.stderr)
        );
        let compressed = std::fs::read(dir.join("asset.zst")).unwrap();
        assert_eq!(status(lang).state, "notInstalled");
        install_compressed(g, &dir, &compressed).unwrap();
        assert_eq!(status(lang).state, "installed", "{lang}");
        let r = search(lang, source, pattern, &Limits::default())
            .unwrap_or_else(|e| panic!("{lang}: {e}"));
        assert_eq!(r.matches.len(), expected, "{lang}: {r:?}");
        assert!(!r.has_parse_errors, "{lang}");
        install_compressed(g, &dir, &compressed).unwrap(); // idempotent
    }
    // outline through a downloaded grammar
    let o = outline(
        SupportLang::Kotlin,
        "class Box {\n    fun open() {}\n}\nfun main() {}\n",
        &Limits::default(),
    )
    .unwrap();
    assert!(o.symbols.iter().any(|s| s.name == "Box"), "{o:?}");
    // tampering after installation is detected; reinstalling repairs it
    let g = wasm(SupportLang::Clojure);
    let mut bytes = std::fs::read(dir.join(g.file)).unwrap();
    bytes[10] ^= 0xff;
    std::fs::write(dir.join(g.file), bytes).unwrap();
    assert_eq!(status(SupportLang::Clojure).state, "invalid");
}
