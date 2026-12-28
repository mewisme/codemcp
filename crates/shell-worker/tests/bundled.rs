//! The utilities built into the shell: that each platform has the ones the documentation lists, and
//! that `codemcp-shell-utils` holds the sources of what it declares and nothing else.
#![allow(missing_docs)]

mod common;

use std::collections::BTreeSet;
use std::path::{Path, PathBuf};

use codemcp_shell_utils::extras::extras;
use common::{Dir, run};
use serde_json::json;

fn repository() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../..")
}

fn read(path: impl AsRef<Path>) -> String {
    let path = repository().join(path);
    std::fs::read_to_string(&path)
        .unwrap_or_else(|error| panic!("{}: {error}", path.display()))
        .replace("\r\n", "\n")
}

/// The names listed in `text` between `start` and `end`, less those marked as missing here.
fn listed(text: &str, start: &str, end: &str, unix_only: &str) -> BTreeSet<String> {
    let (_, list) = text
        .split_once(start)
        .unwrap_or_else(|| panic!("no {start:?}"));
    let (list, _) = list.split_once(end).unwrap_or_else(|| panic!("no {end:?}"));
    list.split(',')
        .map(|name| name.split_whitespace().collect::<Vec<_>>().join(" "))
        .filter_map(|name| match name.strip_suffix(unix_only) {
            Some(name) => cfg!(unix).then(|| name.trim().to_owned()),
            None => Some(name),
        })
        .map(|name| name.trim_matches('`').to_owned())
        .collect()
}

#[test]
fn the_documentation_lists_the_bundled_utilities() {
    let built: BTreeSet<String> = extras().map(|(name, _)| name.to_owned()).collect();
    let english = read("docs/development/shell-engine.md");
    let vietnamese = read("docs/vi/development/shell-engine.md");
    let guide = read("prompts/guides/processes/commands.md");
    for (page, names) in [
        (
            "docs/development/shell-engine.md",
            listed(
                &english,
                "`crates/shell-engine/Cargo.toml`): ",
                ". Everything else",
                "(Linux and macOS only)",
            ),
        ),
        (
            "docs/vi/development/shell-engine.md",
            listed(
                &vietnamese,
                "**Utility tích hợp:** ",
                ". Xem feature",
                "(chỉ Linux và macOS)",
            ),
        ),
        (
            "prompts/guides/processes/commands.md",
            listed(
                &guide,
                "with built-in utilities: ",
                "; every other program",
                "(Linux and macOS only)",
            ),
        ),
    ] {
        assert_eq!(names, built, "{page}");
    }
}

/// Without any program on `PATH`, as in a usual Windows shell.
#[test]
fn small_utilities_run_without_a_path() {
    let dir = Dir::new();
    dir.write("d/f", "x");
    std::fs::create_dir_all(dir.path().join("empty/deep")).unwrap();
    let sh = |script: &str| run(dir.path(), script, json!({"PATH": "/nonexistent"}), 20_000);
    for (script, expected) in [
        ("seq 3", "1\n2\n3\n"),
        ("seq -s, 2 2 6", "2,4,6\n"),
        ("rmdir -p empty/deep; ls", "d\n"),
        (
            "cd d && r=$(realpath ../d/f) && echo \"${r##*/}\" && cat \"$r\"",
            "f\nx",
        ),
        ("r=$(readlink -f d/f) && cd \"${r%/*}\" && ls", "f\n"),
        // Windows keeps the `uname` of the machine: Git's answers `MINGW*`, which scripts test for.
        (
            if cfg!(windows) {
                "uname >/dev/null 2>&1; echo $?"
            } else {
                "[ \"$(uname)\" ] && [ \"$(uname -m)\" ] && echo 127"
            },
            "127\n",
        ),
    ] {
        let out = sh(script);
        assert_eq!(
            (out.stdout.as_str(), out.stderr.as_str(), out.code),
            (expected, "", Some(0)),
            "{script}"
        );
    }
    let out = sh("rmdir d; echo $?");
    assert_eq!(out.stdout, "1\n", "{out:?}");
    assert!(dir.exists("d/f"));
}

const UTILS: &str = "crates/shell-utils";

/// The `util.*` names between quotes in `text`.
fn features(text: &str) -> BTreeSet<String> {
    text.split('"')
        .filter(|word| word.starts_with("util."))
        .map(str::to_owned)
        .collect()
}

#[test]
fn every_utility_feature_is_declared_and_has_a_module() {
    let manifest = read(format!("{UTILS}/Cargo.toml"));
    let declared: BTreeSet<String> = manifest
        .lines()
        .filter_map(|line| Some(line.strip_prefix('"')?.split_once("\" = [")?.0.to_owned()))
        .collect();
    assert!(declared.len() > 50, "{declared:?}");
    let (_, all) = manifest.split_once("\nutils = [").unwrap();
    assert_eq!(features(all), declared, "the feature `utils`");
    // Each guards a module there; whether the module has a source is checked below.
    let library = read(format!("{UTILS}/src/lib.rs"));
    assert_eq!(features(&library), declared, "src/lib.rs");
    let table = features(&read(format!("{UTILS}/src/extras.rs")));
    assert!(table.is_subset(&declared), "src/extras.rs");
}

/// Adds `file` and the sources and data it declares; a module without a source fails.
fn reach(file: &Path, reached: &mut BTreeSet<PathBuf>) {
    assert!(file.is_file(), "missing: {}", file.display());
    if !reached.insert(file.to_owned()) || file.extension().is_none_or(|ext| ext != "rs") {
        return;
    }
    let parent = file.parent().unwrap();
    let stem = file.file_stem().unwrap();
    let children = if stem == "lib" || stem == "mod" {
        parent.to_owned()
    } else {
        parent.join(stem)
    };
    let text = std::fs::read_to_string(file).unwrap();
    for line in text.lines().map(str::trim) {
        let item = line
            .strip_prefix("pub ")
            .or_else(|| line.strip_prefix("pub(crate) "));
        if let Some(name) = item
            .unwrap_or(line)
            .strip_prefix("mod ")
            .and_then(|rest| rest.strip_suffix(';'))
        {
            let nested = children.join(name).join("mod.rs");
            let plain = children.join(format!("{name}.rs"));
            reach(if nested.is_file() { &nested } else { &plain }, reached);
        }
        for call in ["include_str!(\"", "include_bytes!(\""] {
            for rest in line.split(call).skip(1) {
                reach(&parent.join(rest.split('"').next().unwrap()), reached);
            }
        }
    }
}

fn files_below(dir: &Path, out: &mut BTreeSet<PathBuf>) {
    for entry in std::fs::read_dir(dir).unwrap() {
        let path = entry.unwrap().path();
        if path.is_dir() {
            files_below(&path, out);
        } else {
            out.insert(path);
        }
    }
}

#[test]
fn every_source_of_the_utilities_belongs_to_a_module() {
    let sources = repository().join(UTILS).join("src");
    let mut reached = BTreeSet::new();
    reach(&sources.join("lib.rs"), &mut reached);
    let mut present = BTreeSet::new();
    files_below(&sources, &mut present);
    let unused: Vec<_> = present.difference(&reached).collect();
    assert!(unused.is_empty(), "no module or include uses {unused:?}");
}
