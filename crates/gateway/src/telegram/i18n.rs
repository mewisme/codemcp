//! Everything the bot says lives in `locales/en.toml` and `locales/vi.toml`, not in the code. A sentence has one key
//! (`screen.approvals_title`) and the same key in both files; the code asks for it with [`get`] (or `L::m`).
//!
//! * English is the source: a key missing in Vietnamese falls back to the English text, and a key missing in both shows
//!   a visible marker. A test keeps both files in step with each other and with the code, so neither happens.
//! * A sentence may hold `{name}` markers that [`fill`] replaces. Values passed in are escaped by the caller (the
//!   files hold only our own Telegram HTML).
//! * The files are compiled in and parsed once. They are never read at run time, so a gateway is one file.

use std::collections::BTreeMap;
use std::sync::LazyLock;

const EN_SOURCE: &str = include_str!("../../locales/en.toml");
const VI_SOURCE: &str = include_str!("../../locales/vi.toml");

/// What a person sees for a key that no file defines. A test makes sure it never reaches anyone.
const MISSING: &str = "…";

type Texts = BTreeMap<String, String>;

struct Catalog {
    en: Texts,
    vi: Texts,
}

static CATALOG: LazyLock<Catalog> = LazyLock::new(|| Catalog {
    en: parse(EN_SOURCE).unwrap_or_default(),
    vi: parse(VI_SOURCE).unwrap_or_default(),
});

fn flatten(prefix: &str, value: &toml::Value, out: &mut Texts) -> Result<(), String> {
    match value {
        toml::Value::String(s) => {
            out.insert(prefix.to_owned(), s.clone());
            Ok(())
        }
        toml::Value::Table(t) => {
            for (k, v) in t {
                let key = if prefix.is_empty() {
                    k.clone()
                } else {
                    format!("{prefix}.{k}")
                };
                flatten(&key, v, out)?;
            }
            Ok(())
        }
        _ => Err(format!("{prefix}: only text and tables are allowed")),
    }
}

fn parse(source: &str) -> Result<Texts, String> {
    let table: toml::Table = source.parse().map_err(|e: toml::de::Error| e.to_string())?;
    let mut out = Texts::new();
    flatten("", &toml::Value::Table(table), &mut out)?;
    Ok(out)
}

/// The text of `key` in Vietnamese (`vi`) or English.
pub(crate) fn get(vi: bool, key: &str) -> &'static str {
    // The catalogue is a `static`, so what it holds can be borrowed for as long as the program runs.
    let c: &'static Catalog = &CATALOG;
    let own = if vi { &c.vi } else { &c.en };
    own.get(key)
        .or_else(|| c.en.get(key))
        .map_or(MISSING, String::as_str)
}

/// Whether `key` has text in the language.
pub(crate) fn has(vi: bool, key: &str) -> bool {
    let c: &'static Catalog = &CATALOG;
    (if vi { &c.vi } else { &c.en }).contains_key(key)
}

/// Every key of the English catalogue (for tests of key families built at run time).
#[cfg(test)]
pub(crate) fn keys() -> impl Iterator<Item = String> {
    CATALOG.en.keys().cloned()
}

/// Replaces each `{name}` in `text` with its value.
pub(crate) fn fill(text: &str, args: &[(&str, &str)]) -> String {
    let mut out = text.to_owned();
    for (name, value) in args {
        out = out.replace(&format!("{{{name}}}"), value);
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::BTreeSet;
    use std::path::{Path, PathBuf};

    fn sources() -> Vec<(PathBuf, String)> {
        fn walk(dir: &Path, out: &mut Vec<(PathBuf, String)>) {
            for e in std::fs::read_dir(dir).unwrap().flatten() {
                let p = e.path();
                if p.is_dir() {
                    walk(&p, out);
                } else if p.extension().is_some_and(|x| x == "rs")
                    && p.file_name().is_some_and(|n| n != "i18n.rs")
                {
                    let text = std::fs::read_to_string(&p).unwrap();
                    out.push((p, text));
                }
            }
        }
        let mut out = Vec::new();
        walk(
            &Path::new(env!("CARGO_MANIFEST_DIR")).join("src/telegram"),
            &mut out,
        );
        out
    }

    /// Tables whose texts are sent without HTML (so `<code>` there is the word, not a tag).
    const PLAIN_TABLES: &[&str] = &["pairing.", "profile."];

    /// Markup and markers a translation must keep: `<b>`, `</b>`, `{n}` ...
    fn marks(text: &str, html: bool) -> Vec<String> {
        let mut v = Vec::new();
        let mut rest = text;
        while let Some(i) = rest.find(if html { ['<', '{'] } else { ['{', '{'] }) {
            let close = if rest.as_bytes()[i] == b'<' { '>' } else { '}' };
            let Some(j) = rest[i..].find(close) else {
                break;
            };
            let m = &rest[i..=i + j];
            // `<` as a comparison or a stray brace is not markup.
            if !m.contains(' ') || m.starts_with("<a ") || m.starts_with("<tg-time ") {
                v.push(
                    m.split(' ')
                        .next()
                        .unwrap_or(m)
                        .trim_end_matches('>')
                        .to_owned(),
                );
            }
            rest = &rest[i + j + 1..];
        }
        v.sort();
        v
    }

    #[test]
    fn both_files_parse_and_are_not_empty() {
        assert!(parse(EN_SOURCE).unwrap().len() > 100);
        assert!(parse(VI_SOURCE).unwrap().len() > 100);
    }

    #[test]
    fn english_and_vietnamese_define_the_same_keys() {
        let en = parse(EN_SOURCE).unwrap();
        let vi = parse(VI_SOURCE).unwrap();
        let only_en: Vec<_> = en.keys().filter(|k| !vi.contains_key(*k)).collect();
        let only_vi: Vec<_> = vi.keys().filter(|k| !en.contains_key(*k)).collect();
        assert!(only_en.is_empty(), "missing in vi.toml: {only_en:?}");
        assert!(only_vi.is_empty(), "missing in en.toml: {only_vi:?}");
    }

    #[test]
    fn translations_keep_the_markup_and_markers_of_the_source() {
        let en = parse(EN_SOURCE).unwrap();
        let vi = parse(VI_SOURCE).unwrap();
        for (k, e) in &en {
            if let Some(v) = vi.get(k) {
                // Telegram HTML everywhere except the few texts that are sent as plain text.
                let html = !PLAIN_TABLES.iter().any(|t| k.starts_with(t));
                assert_eq!(
                    marks(e, html),
                    marks(v, html),
                    "{k}: markup or {{marker}} differs"
                );
                assert!(!v.trim().is_empty() && !e.trim().is_empty(), "{k} is empty");
            }
        }
    }

    /// Quoted words in the code that look like a key of the catalogue.
    fn literals(src: &str) -> BTreeSet<String> {
        let mut out = BTreeSet::new();
        let mut rest = src;
        while let Some(i) = rest.find('"') {
            let tail = &rest[i + 1..];
            let Some(j) = tail.find('"') else { break };
            let lit = &tail[..j];
            if !lit.is_empty()
                && lit.len() <= 60
                && lit.contains('.')
                && lit
                    .bytes()
                    .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_' || b == b'.')
            {
                out.insert(lit.to_owned());
            }
            rest = &tail[j + 1..];
        }
        out
    }

    /// Key families the code builds at run time from a table (checked where the table is, see the tests there).
    pub(crate) const DYNAMIC: &[&str] = &["cmd.", "cap."];

    #[test]
    fn every_key_the_code_names_exists_and_every_key_is_used() {
        let en = parse(EN_SOURCE).unwrap();
        let tables: BTreeSet<&str> = en.keys().filter_map(|k| k.split('.').next()).collect();
        let mut named = BTreeSet::new();
        let mut all_source = String::new();
        for (_, text) in sources() {
            // Tests may name keys on purpose; the code proper is what is checked.
            let code = text.split("#[cfg(test)]").next().unwrap_or("");
            named.extend(literals(code));
            all_source.push_str(code);
        }
        for lit in &named {
            let first = lit.split('.').next().unwrap_or("");
            if tables.contains(first) && !DYNAMIC.iter().any(|d| lit.starts_with(d)) {
                let group = format!("{lit}.");
                assert!(
                    en.contains_key(lit) || en.keys().any(|k| k.starts_with(&group)),
                    "the code names `{lit}` but en.toml has no such key"
                );
            }
        }
        let unused: Vec<_> = en
            .keys()
            .filter(|k| !DYNAMIC.iter().any(|d| k.starts_with(d)))
            .filter(|k| {
                // A notification has one wording per detail level under one key.
                let own = k
                    .rsplit_once('.')
                    .filter(|(_, last)| matches!(*last, "minimal" | "standard" | "detailed"));
                let named = |n: &str| all_source.contains(&format!("\"{n}\""));
                !(named(k) || own.is_some_and(|(parent, _)| named(parent)))
            })
            .collect();
        assert!(unused.is_empty(), "keys nothing uses: {unused:?}");
    }

    /// Whatever is passed to `.m(`, `.f(`, `keyed(` or `security_notice(` as a string literal must be a key.
    #[test]
    fn every_literal_handed_to_the_lookup_functions_is_a_key() {
        let en = parse(EN_SOURCE).unwrap();
        for (path, text) in sources() {
            let code = text.split("#[cfg(test)]").next().unwrap_or("");
            for call in [".m(\"", ".f(\"", "keyed(\"", "security_notice(\""] {
                for part in code.split(call).skip(1) {
                    let key = part.split('"').next().unwrap_or("");
                    let group = format!("{key}.");
                    assert!(
                        en.contains_key(key) || en.keys().any(|k| k.starts_with(&group)),
                        "{}: `{key}` is not in en.toml",
                        path.display()
                    );
                }
            }
        }
    }

    #[test]
    fn fill_replaces_every_marker() {
        assert_eq!(
            fill("{a} and {b}, {a}", &[("a", "x"), ("b", "y")]),
            "x and y, x"
        );
        assert_eq!(get(false, "no.such.key"), MISSING);
    }
}
