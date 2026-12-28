#![allow(missing_docs)]
use codemcp_path_policy::*;
use std::time::{Duration, Instant};

fn v(a: &[&str]) -> Option<Vec<String>> {
    Some(a.iter().map(|s| (*s).to_owned()).collect())
}
fn spec(read: Option<Vec<String>>, write: Option<Vec<String>>, deny: &[&str]) -> PolicySpec {
    PolicySpec {
        read,
        write,
        deny: deny.iter().map(|s| (*s).to_owned()).collect(),
        roots: None,
    }
}
fn comp(s: &PolicySpec) -> Compiled {
    s.compile(&Options::default()).unwrap()
}

#[test]
fn write_outside_glob_denied_read_allowed() {
    let c = comp(&spec(v(&["src/**"]), v(&["src/**/*.ts"]), &[]));
    assert!(c.check(Op::Read, "src/a.ts").is_allow());
    assert!(c.check(Op::Write, "src/a/b.ts").is_allow());
    assert!(!c.check(Op::Write, "src/a.md").is_allow());
    assert!(!c.check(Op::Write, "other/a.ts").is_allow());
    assert!(!c.check(Op::Read, "other/a.ts").is_allow());
}

#[test]
fn deny_beats_allow() {
    let c = comp(&spec(None, None, &["*.env", "secrets/"]));
    assert!(c.check(Op::Read, "a/b.txt").is_allow());
    assert_eq!(
        c.check(Op::Read, "x/prod.env"),
        Verdict::Deny(Reason::Denied("*.env".into()))
    );
    assert!(!c.check(Op::Write, "secrets/k").is_allow());
    assert!(!c.check(Op::Read, "a/secrets/k").is_allow());
    assert!(c.check(Op::Read, "secrets").is_allow()); // a file named secrets
    assert!(!c.check(Op::Read, "secrets/").is_allow());
    let c = comp(&spec(v(&["**"]), v(&["**"]), &["src/private/**"]));
    assert!(!c.check(Op::Read, "src/private/a").is_allow());
    assert!(c.check(Op::Read, "src/pub/a").is_allow());
}

#[test]
fn none_vs_empty() {
    let c = comp(&spec(None, Some(vec![]), &[]));
    assert!(c.check(Op::Read, "a").is_allow());
    assert!(!c.check(Op::Write, "a").is_allow());
    let c = comp(&spec(Some(vec![]), None, &[]));
    assert!(!c.check(Op::Read, "a").is_allow());
    assert!(!c.check(Op::List, "a").is_allow());
    assert!(c.check(Op::Write, "a").is_allow());
}

#[test]
fn both_spellings_of_an_accent_are_one_name_only_on_macos() {
    let (one, two) = ("caf\u{e9}", "cafe\u{301}");
    let refuses = |deny: &str, path: &str, case_insensitive, windows_paths| {
        let options = Options {
            case_insensitive,
            windows_paths,
        };
        let c = spec(None, None, &[deny]).compile(&options).unwrap();
        !c.check(Op::Read, path).is_allow()
    };
    for (pattern, name) in [(one, two), (two, one)] {
        let (deny, path) = (format!("{pattern}/"), format!("{name}/x"));
        assert!(refuses(&deny, &path, true, false));
        assert!(refuses(
            &deny,
            &path.to_uppercase().replace("/X", "/x"),
            true,
            false
        ));
        assert!(!refuses(&deny, &path, false, false));
        assert!(!refuses(&deny, &path, true, true));
        assert!(refuses(&deny, &format!("{pattern}/x"), false, false));
    }
}

#[test]
fn bad_paths_refused() {
    let c = comp(&PolicySpec::default());
    let long = "a".repeat(5000);
    let seg = "a".repeat(300);
    for p in [
        "",
        "/etc/passwd",
        "../x",
        "a/../b",
        "C:/x",
        "c:x",
        "a\0b",
        &long,
        &seg,
    ] {
        assert!(
            matches!(c.check(Op::Read, p), Verdict::Deny(Reason::InvalidPath(_))),
            "{p:?}"
        );
    }
    assert!(c.check(Op::Read, "a\\..\\b").is_allow()); // posix: literal name
    let w = PolicySpec::default()
        .compile(&Options {
            windows_paths: true,
            ..Options::default()
        })
        .unwrap();
    assert!(!w.check(Op::Read, "a\\..\\b").is_allow());
    assert!(!w.check(Op::Read, "\\\\srv\\x").is_allow());
    assert!(!w.check(Op::Read, "a\\b:stream").is_allow());
    assert!(w.check(Op::Read, "a\\b.txt").is_allow());
}

#[test]
fn windows_separator_matches_patterns() {
    let o = Options {
        windows_paths: true,
        ..Options::default()
    };
    let c = spec(v(&["src/**/*.ts"]), None, &[]).compile(&o).unwrap();
    assert!(c.check(Op::Read, "src\\a\\b.ts").is_allow());
}

#[test]
fn case_insensitive() {
    let s = spec(v(&["src/**/*.ts"]), None, &["Secret.TXT"]);
    let ci = s
        .compile(&Options {
            case_insensitive: true,
            ..Options::default()
        })
        .unwrap();
    assert!(ci.check(Op::Read, "SRC/A.TS").is_allow());
    assert!(!ci.check(Op::Read, "src/secret.txt").is_allow());
    let cs = comp(&s);
    assert!(!cs.check(Op::Read, "SRC/A.TS").is_allow());
    assert!(cs.check(Op::Read, "src/a.ts").is_allow());
}

#[test]
fn directory_patterns_and_anchoring() {
    let c = comp(&spec(v(&["docs/", "/README.md", "*.rs"]), None, &[]));
    assert!(c.check(Op::Read, "docs/a/b.txt").is_allow());
    assert!(c.check(Op::Read, "docs/").is_allow());
    assert!(!c.check(Op::Read, "docs").is_allow());
    assert!(c.check(Op::Read, "README.md").is_allow());
    assert!(!c.check(Op::Read, "sub/README.md").is_allow());
    assert!(c.check(Op::Read, "a/b/c.rs").is_allow());
    assert!(!c.check(Op::Read, "a/b/c.rss").is_allow());
    let c = comp(&spec(v(&["a/*.md"]), None, &[]));
    assert!(c.check(Op::Read, "a/x.md").is_allow());
    assert!(!c.check(Op::Read, "b/a/x.md").is_allow());
}

#[test]
fn list_and_descend() {
    let c = comp(&spec(v(&["src/**/*.ts"]), None, &["src/gen/"]));
    assert!(c.check(Op::List, ".").is_allow());
    assert!(c.check(Op::List, "src/a").is_allow());
    assert!(!c.check(Op::List, "docs").is_allow());
    assert!(!c.check(Op::List, "src/gen").is_allow());
    assert!(c.may_descend(Op::Read, "src"));
    assert!(!c.may_descend(Op::Read, "lib"));
    assert!(!c.may_descend(Op::Read, "../x"));
}

#[test]
fn pattern_rejections_and_caps() {
    let o = Options::default();
    for bad in ["", "!x", "a/../b", "[ab]", "a\\b", "/", "\0"] {
        assert!(spec(v(&[bad]), None, &[]).compile(&o).is_err(), "{bad:?}");
    }
    let many: Vec<String> = (0..65).map(|i| format!("a{i}")).collect();
    let s = PolicySpec {
        read: Some(many),
        ..PolicySpec::default()
    };
    assert!(matches!(
        s.compile(&o),
        Err(PolicyError::TooManyPatterns { .. })
    ));
    let long = "a".repeat(257);
    assert!(spec(v(&[&long]), None, &[]).compile(&o).is_err());
    let big: Vec<String> = (0..64).map(|_| "a".repeat(256)).collect();
    let s = PolicySpec {
        read: Some(big.clone()),
        write: Some(big.clone()),
        deny: big[..8].to_vec(),
        roots: None,
    };
    assert_eq!(s.compile(&o).unwrap_err(), PolicyError::SpecTooLarge);
    assert!(
        spec(v(&["**/**/**/**/**/**/**/x/**/a"]), None, &[])
            .compile(&o)
            .is_ok()
    );
    let nine = format!("{}/a", ["**", "b"].repeat(9).join("/"));
    assert!(spec(v(&[&nine]), None, &[]).compile(&o).is_err());
}

#[test]
fn pathological_pattern_is_fast() {
    let c = comp(&spec(v(&["**/**/**/*a*a*a*a*b"]), None, &[]));
    let seg = "a".repeat(250);
    let path = vec![seg.as_str(); 16].join("/");
    let t = Instant::now();
    assert!(!c.check(Op::Read, &path).is_allow());
    assert!(c.check(Op::Read, &format!("{path}/aaaab")).is_allow());
    assert!(t.elapsed() < Duration::from_secs(2), "{:?}", t.elapsed());
}

#[test]
fn json_roundtrip() {
    let s = spec(v(&["a"]), None, &["b"]);
    assert_eq!(PolicySpec::from_json(&s.to_json()).unwrap(), s);
    assert_eq!(s.to_json(), r#"{"read":["a"],"deny":["b"]}"#);
    assert!(PolicySpec::from_json(r#"{"reed":[]}"#).is_err());
    assert_eq!(PolicySpec::from_json("{}").unwrap(), PolicySpec::default());
}

#[test]
fn summary_deterministic_and_capped() {
    let s = spec(v(&["src/**"]), Some(vec![]), &["x"]);
    let a = comp(&s).to_summary();
    assert_eq!(a, comp(&s).to_summary());
    assert!(a.contains("read: src/**") && a.contains("write: nothing") && a.contains("deny: x"));
    let big: Vec<String> = (0..30).map(|i| format!("{i:0>200}")).collect();
    let s = PolicySpec {
        read: Some(big),
        ..PolicySpec::default()
    };
    let t = comp(&s).to_summary();
    assert!(t.len() <= MAX_SUMMARY_BYTES && t.ends_with("[truncated]"));
}

struct Rng(u64);
impl Rng {
    fn next(&mut self) -> u64 {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        self.0
    }
    fn pick<'a>(&mut self, xs: &[&'a str]) -> &'a str {
        xs[(self.next() % xs.len() as u64) as usize]
    }
}

fn rand_pattern(r: &mut Rng) -> String {
    let parts = ["a", "b", "*", "**", "a*", "*b", "?", "c.ts", "*.ts"];
    let n = 1 + r.next() % 3;
    let mut s = String::new();
    if r.next().is_multiple_of(4) {
        s.push('/');
    }
    for i in 0..n {
        if i > 0 {
            s.push('/');
        }
        s.push_str(r.pick(&parts));
    }
    if r.next().is_multiple_of(5) {
        s.push('/');
    }
    s
}

fn rand_path(r: &mut Rng) -> String {
    let parts = ["a", "b", "ab", "c.ts", "x", "bb"];
    let n = 1 + r.next() % 4;
    (0..n).map(|_| r.pick(&parts)).collect::<Vec<_>>().join("/")
}

fn rand_list(r: &mut Rng, max: u64) -> Vec<String> {
    (0..r.next() % (max + 1)).map(|_| rand_pattern(r)).collect()
}

#[test]
fn random_may_descend_conservative_and_layers_narrow() {
    let mut r = Rng(0x9E37_79B9_7F4A_7C15);
    let o = Options::default();
    for _ in 0..400 {
        let s1 = PolicySpec {
            read: Some(rand_list(&mut r, 3)),
            write: None,
            deny: rand_list(&mut r, 2),
            roots: None,
        };
        let s2 = PolicySpec {
            read: Some(rand_list(&mut r, 3)),
            write: None,
            deny: rand_list(&mut r, 2),
            roots: None,
        };
        let c1 = s1.compile(&o).unwrap();
        let c2 = s2.compile(&o).unwrap();
        let both = Compiled::layered(vec![s1.clone(), s2.clone()], &o).unwrap();
        let narrowed = s1.narrow(&s2).compile(&o).unwrap();
        for _ in 0..25 {
            let p = rand_path(&mut r);
            let allowed = c1.check(Op::Read, &p).is_allow();
            if allowed {
                let mut dir = String::new();
                for seg in p.split('/').collect::<Vec<_>>().iter().rev().skip(1).rev() {
                    dir.push_str(seg);
                    assert!(c1.may_descend(Op::Read, &dir), "{s1:?} {p} {dir}");
                    assert!(c1.check(Op::List, &dir).is_allow());
                    dir.push('/');
                }
            }
            let b = both.check(Op::Read, &p).is_allow();
            assert_eq!(b, allowed && c2.check(Op::Read, &p).is_allow());
            if narrowed.check(Op::Read, &p).is_allow() {
                assert!(
                    allowed && c2.check(Op::Read, &p).is_allow(),
                    "{s1:?} {s2:?} {p}"
                );
            }
        }
    }
}

#[test]
fn a_per_folder_spec_never_matches_unflattened_and_its_entries_are_validated() {
    let o = Options::default();
    let s =
        PolicySpec::from_json(r#"{"deny":["*.pem"],"roots":{"app":{"read":["src/**"]}}}"#).unwrap();
    assert!(matches!(s.compile(&o), Err(PolicyError::RootScoped)));
    let text = describe_layers(std::slice::from_ref(&s), &o).unwrap();
    assert!(
        text.contains("layer 1 in folder app: read: src/**"),
        "{text}"
    );
    assert!(text.contains("layer 1 in other folders: nothing"), "{text}");
    for bad in [
        r#"{"roots":{"app":{"read":["../x"]}}}"#,
        r#"{"roots":{"":{}}}"#,
    ] {
        let s = PolicySpec::from_json(bad).unwrap();
        assert!(describe_layers(&[s], &o).is_err(), "{bad}");
    }
    assert!(PolicySpec::from_json(r#"{"roots":{"app":{"roots":{}}}}"#).is_err());
}

#[test]
fn narrowing_keeps_only_folders_both_sides_list() {
    let spec = |j: &str| PolicySpec::from_json(j).unwrap();
    let a = spec(r#"{"roots":{"a":{},"b":{"read":["x"]}}}"#);
    let b = spec(r#"{"roots":{"b":{"deny":["y"]},"c":{}}}"#);
    let n = a.narrow(&b).roots.unwrap();
    assert_eq!(n.keys().collect::<Vec<_>>(), ["b"]);
    assert_eq!(n["b"].read.as_deref(), Some(&["x".to_string()][..]));
    assert_eq!(n["b"].deny, ["y"]);
    assert_eq!(a.narrow(&PolicySpec::default()).roots, a.roots);
}
