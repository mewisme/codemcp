//! Diff reading and hunk selection against real `git diff` output, and the commit message and plan rules.
use codemcp_vcs::{
    FileDiff, Status, VcsError, apply_hunks, forbidden_path, order_groups, parse_diff,
    validate_message,
};
use std::path::{Path, PathBuf};
use std::process::Command;

fn tmp(name: &str) -> PathBuf {
    let d = std::env::temp_dir().join(format!("codemcp-vcs-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&d);
    std::fs::create_dir_all(&d).unwrap();
    d
}

fn git(dir: &Path, args: &[&str]) -> String {
    String::from_utf8_lossy(&git_bytes(dir, args)).into_owned()
}

fn git_bytes(dir: &Path, args: &[&str]) -> Vec<u8> {
    let out = Command::new("git")
        .args(args)
        .current_dir(dir)
        .output()
        .unwrap();
    assert!(
        out.status.success(),
        "git {args:?}: {}",
        String::from_utf8_lossy(&out.stderr)
    );
    out.stdout
}

/// The changes of the working tree against the index.
fn changes(dir: &Path) -> Vec<FileDiff> {
    parse_diff(&git_bytes(dir, &["diff", "--no-color", "--no-ext-diff"])).unwrap()
}

/// `file` with only the hunks at `picked` (positions in the diff) applied to `base`.
fn with_hunks(file: &FileDiff, picked: &[usize], base: &[u8]) -> Vec<u8> {
    let ids: Vec<String> = picked.iter().map(|i| file.hunks[*i].id.clone()).collect();
    apply_hunks(file, &ids, base).unwrap()
}

/// Commits `base` as `f.txt`, writes `edited` over it and returns the change.
fn change(d: &Path, base: &[u8], edited: &[u8]) -> FileDiff {
    std::fs::write(d.join("f.txt"), base).unwrap();
    git(d, &["add", "."]);
    git(d, &["commit", "-q", "--allow-empty", "-m", "base"]);
    std::fs::write(d.join("f.txt"), edited).unwrap();
    changes(d).remove(0)
}

fn repo(name: &str) -> PathBuf {
    let d = tmp(name);
    git(&d, &["init", "-q", "-b", "main"]);
    git(&d, &["config", "user.email", "t@example.com"]);
    git(&d, &["config", "user.name", "Tester"]);
    git(&d, &["config", "core.autocrlf", "false"]);
    // Modes come from the index only: a Unix checkout would otherwise reset them from the file system on `git add`.
    git(&d, &["config", "core.fileMode", "false"]);
    d
}

fn lines(n: u32) -> String {
    (1..=n).map(|i| format!("line {i}\n")).collect()
}

#[test]
fn reads_modified_added_deleted_renamed_binary_and_mode_changes() {
    let d = repo("kinds");
    std::fs::write(d.join("mod.txt"), lines(30)).unwrap();
    std::fs::write(d.join("gone.txt"), "bye\n").unwrap();
    std::fs::write(d.join("old name.txt"), lines(20)).unwrap();
    std::fs::write(d.join("run.sh"), "#!/bin/sh\n").unwrap();
    std::fs::write(d.join("bin.dat"), [0u8, 1, 2, 3]).unwrap();
    git(&d, &["add", "."]);
    git(&d, &["commit", "-q", "-m", "base"]);

    std::fs::write(
        d.join("mod.txt"),
        lines(30)
            .replace("line 3\n", "THREE\n")
            .replace("line 28\n", "TWENTY-EIGHT\n"),
    )
    .unwrap();
    std::fs::remove_file(d.join("gone.txt")).unwrap();
    std::fs::write(d.join("added.txt"), "new\n").unwrap();
    std::fs::rename(d.join("old name.txt"), d.join("ünï.txt")).unwrap();
    std::fs::write(d.join("bin.dat"), [9u8, 9, 9, 9]).unwrap();
    git(&d, &["update-index", "--chmod=+x", "run.sh"]);
    git(&d, &["add", "-A"]);
    let text = git_bytes(
        &d,
        &[
            "-c",
            "core.quotepath=true",
            "diff",
            "--cached",
            "-M",
            "--no-color",
            "--no-ext-diff",
        ],
    );
    let files = parse_diff(&text).unwrap();
    let by = |p: &str| {
        files.iter().find(|f| f.path == p).unwrap_or_else(|| {
            panic!(
                "{p} in {:?}",
                files.iter().map(|f| &f.path).collect::<Vec<_>>()
            )
        })
    };
    assert_eq!(by("mod.txt").status, Status::Modified);
    assert_eq!(by("mod.txt").hunks.len(), 2);
    assert_eq!(
        (by("mod.txt").hunks[0].added, by("mod.txt").hunks[0].removed),
        (1, 1)
    );
    assert_eq!(by("gone.txt").status, Status::Deleted);
    assert_eq!(by("added.txt").status, Status::Added);
    let r = by("ünï.txt");
    assert_eq!(
        (r.status, r.old_path.as_deref()),
        (Status::Renamed, Some("old name.txt"))
    );
    assert!(by("bin.dat").binary && by("bin.dat").hunks.is_empty());
    assert_eq!(by("run.sh").status, Status::ModeOnly);
    assert_eq!(
        by("run.sh").mode_change,
        Some(("100644".into(), "100755".into()))
    );
    assert!(apply_hunks(by("bin.dat"), &[], b"").is_err());
}

#[test]
fn applies_exactly_the_selected_hunks() {
    let d = repo("select");
    let edited = lines(40)
        .replace("line 3\n", "THREE\n")
        .replace("line 20\n", "TWENTY\n")
        .replace("line 38\n", "THIRTY-EIGHT\n");
    let base = lines(40);
    let f = change(&d, base.as_bytes(), edited.as_bytes());
    assert_eq!(f.hunks.len(), 3);
    assert_eq!(
        String::from_utf8(with_hunks(&f, &[0, 2], base.as_bytes())).unwrap(),
        lines(40)
            .replace("line 3\n", "THREE\n")
            .replace("line 38\n", "THIRTY-EIGHT\n")
    );
    assert_eq!(
        with_hunks(&f, &[0, 1, 2], base.as_bytes()),
        edited.as_bytes()
    );
    assert_eq!(with_hunks(&f, &[], base.as_bytes()), base.as_bytes());
    // an unknown id is refused rather than ignored, and so is content the diff was not made from
    assert_eq!(
        apply_hunks(&f, &["deadbeef".into()], base.as_bytes()),
        Err(VcsError::UnknownHunk("deadbeef".into()))
    );
    assert_eq!(
        apply_hunks(&f, &[f.hunks[1].id.clone()], lines(12).as_bytes()),
        Err(VcsError::BaseMismatch("f.txt".into()))
    );
    assert_eq!(
        apply_hunks(
            &f,
            &[f.hunks[1].id.clone()],
            format!("shift\n{base}").as_bytes()
        ),
        Err(VcsError::BaseMismatch("f.txt".into()))
    );
}

#[test]
fn a_hunk_in_repeated_text_stays_at_its_line_when_an_earlier_hunk_is_left_out() {
    let d = repo("repeat");
    let block: String = (1..=10).map(|i| format!("row {i}\n")).collect();
    let base = block.repeat(8);
    let mut changed: Vec<&str> = base.split_inclusive('\n').collect();
    changed[24] = "CHANGED\n";
    let expected = changed.concat();
    let edited = format!("{}{expected}", "added\n".repeat(10));
    let f = change(&d, base.as_bytes(), edited.as_bytes());
    assert_eq!(f.hunks.len(), 2);
    assert_eq!(
        String::from_utf8(with_hunks(&f, &[1], base.as_bytes())).unwrap(),
        expected
    );
}

#[test]
fn line_endings_and_foreign_bytes_survive_selection() {
    let d = repo("bytes");
    let crlf = lines(30).replace('\n', "\r\n");
    let cases: [(&str, Vec<u8>, Vec<u8>); 4] = [
        (
            "CRLF file",
            crlf.clone().into_bytes(),
            crlf.replace("line 3\r\n", "THREE\r\n")
                .replace("line 28\r\n", "TWENTY-EIGHT\r\n")
                .into_bytes(),
        ),
        (
            "LF file that gains CRLF lines",
            lines(30).into_bytes(),
            lines(30)
                .replace("line 3\n", "line 3\nnew\r\n")
                .replace("line 28\n", "28\r\n")
                .into_bytes(),
        ),
        (
            "only the line ending changes",
            lines(30).into_bytes(),
            lines(30)
                .replace("line 3\n", "line 3\r\n")
                .replace("line 28\n", "line 28\r\n")
                .into_bytes(),
        ),
        ("Latin-1 text", lines(30).into_bytes(), {
            let mut v = lines(30)
                .replace("line 28\n", "TWENTY-EIGHT\n")
                .into_bytes();
            v.splice(0..0, *b"caf\xe9\n");
            v
        }),
    ];
    for (name, base, edited) in cases {
        let f = change(&d, &base, &edited);
        assert_eq!(f.hunks.len(), 2, "{name}");
        assert_eq!(with_hunks(&f, &[0, 1], &base), edited, "{name}");
        // the first hunk alone: the edited start of the file with the committed rest
        let one = with_hunks(&f, &[0], &base);
        let half = |v: &[u8]| v.iter().take(60).copied().collect::<Vec<u8>>();
        assert_eq!(half(&one), half(&edited), "{name}");
        assert!(one.ends_with(&base[base.len() - 60..]), "{name}");
    }
}

#[test]
fn a_changed_file_with_a_space_in_its_name_keeps_its_name() {
    let d = repo("space");
    std::fs::write(d.join("old name.txt"), "a\n").unwrap();
    std::fs::write(d.join("gone name.txt"), "a\n").unwrap();
    git(&d, &["add", "."]);
    git(&d, &["commit", "-q", "-m", "base"]);
    std::fs::write(d.join("old name.txt"), "b\n").unwrap();
    std::fs::remove_file(d.join("gone name.txt")).unwrap();
    let found = changes(&d);
    let names: Vec<&str> = found.iter().map(|f| f.path.as_str()).collect();
    assert_eq!(names, ["gone name.txt", "old name.txt"]);
}

#[test]
fn hunk_ids_follow_content_not_position_and_repeats_stay_distinct() {
    let d = repo("ids");
    std::fs::write(d.join("f.txt"), lines(40)).unwrap();
    git(&d, &["add", "."]);
    git(&d, &["commit", "-q", "-m", "base"]);
    // two identical edits far apart (same changed text, same context)
    let twice = "a\nb\n";
    std::fs::write(d.join("g.txt"), twice.repeat(15)).unwrap();
    git(&d, &["add", "."]);
    git(&d, &["commit", "-q", "-m", "second"]);
    let edited = lines(40)
        .replace("line 3\n", "THREE\n")
        .replace("line 30\n", "THIRTY\n");
    std::fs::write(d.join("f.txt"), &edited).unwrap();
    let before = changes(&d);
    let ids_before: Vec<_> = before[0].hunks.iter().map(|h| h.id.clone()).collect();
    assert_ne!(ids_before[0], ids_before[1]);
    // a new change between them shifts the second hunk's line numbers but not its content
    std::fs::write(
        d.join("f.txt"),
        edited.replace("line 15\n", "line 15\nmid1\nmid2\n"),
    )
    .unwrap();
    let after = changes(&d);
    let ids_after: Vec<_> = after[0].hunks.iter().map(|h| h.id.clone()).collect();
    assert!(
        ids_after.contains(&ids_before[0]) && ids_after.contains(&ids_before[1]),
        "{ids_before:?} vs {ids_after:?}"
    );
    // identical hunks get the occurrence suffix
    let mut g = twice.repeat(15);
    g = g.replacen("a\n", "A\n", 1);
    let end = g.rfind("a\n").unwrap();
    g.replace_range(end..end + 2, "A\n");
    std::fs::write(d.join("g.txt"), g).unwrap();
    let found = changes(&d);
    let gd = found.iter().find(|f| f.path == "g.txt").unwrap();
    let ids: Vec<_> = gd.hunks.iter().map(|h| h.id.clone()).collect();
    assert_eq!(ids.len(), 2);
    assert_ne!(ids[0], ids[1]);
}

#[test]
fn a_missing_final_newline_survives_selection() {
    let d = repo("eof");
    for (base, edited) in [("a\nb", "a\nb\nc"), ("a\nb\n", "a\nb"), ("a\nb", "a\nb\n")] {
        let f = change(&d, base.as_bytes(), edited.as_bytes());
        assert_eq!(with_hunks(&f, &[0], base.as_bytes()), edited.as_bytes());
    }
}

fn paths(p: &[&str]) -> Vec<String> {
    p.iter().map(|s| (*s).to_owned()).collect()
}

fn codes(msg: &str, changed: &[&str]) -> Vec<&'static str> {
    validate_message(msg, &paths(changed))
        .iter()
        .map(|v| v.code)
        .collect()
}

#[test]
fn accepts_descriptive_conventional_messages_that_match_the_change() {
    assert!(codes("feat(gateway): refuse reused idempotency keys\n\n- Record the key in the operation journal.", &["crates/gateway/src/hub.rs", "crates/gateway/tests/governance.rs"]).is_empty());
    assert!(
        codes(
            "test(workspace): cover dirty buffers",
            &["extensions/workspace/test/a.test.ts"]
        )
        .is_empty()
    );
    assert!(codes("docs(audit): record decisions", &["docs/audit/x.md"]).is_empty());
    assert!(
        codes(
            "fix(ast): reject patterns with syntax errors",
            &["crates/ast/src/lib.rs"]
        )
        .is_empty()
    );
    assert!(codes("refactor: move the helper", &["a.rs"]).is_empty());
}

#[test]
fn tells_documentation_from_build_files_and_sources_with_such_names() {
    for code in [
        "requirements.txt",
        "tools/requirements-dev.txt",
        "requirements/base.txt",
        "constraints.txt",
        "src/CMakeLists.txt",
        "src/license_check.rs",
        "licenses/verify.py",
        "scripts/changelog.mjs",
    ] {
        assert_eq!(codes("fix: correct a value", &[code]), [""; 0], "{code}");
        assert_eq!(codes("docs: x", &[code]), ["type-mismatch"], "{code}");
    }
    for text in [
        "LICENSE",
        "crates/x/LICENSE-MIT",
        "LICENSE.APACHE2",
        "CHANGELOG",
        "CHANGELOG.md",
        "notes.txt",
        "docs/conf.py",
    ] {
        assert_eq!(codes("docs: correct a value", &[text]), [""; 0], "{text}");
        assert_eq!(codes("fix: x", &[text]), ["type-mismatch"], "{text}");
    }
}

#[test]
fn rejects_malformed_mismatched_and_label_messages() {
    assert_eq!(codes("added stuff", &["a.rs"]), ["header"]);
    assert!(codes("feature(x): y", &["x.rs"]).contains(&"type"));
    assert!(codes("feat(Gate Way): y", &["gate/x.rs"]).contains(&"scope"));
    assert!(codes("feat(gateway): add it.", &["crates/gateway/a.rs"]).contains(&"subject"));
    assert!(
        codes(
            "feat(gateway): x\nbody without a blank line",
            &["crates/gateway/a.rs"]
        )
        .contains(&"body")
    );
    assert!(codes("test(x): t", &["src/main.rs"]).contains(&"type-mismatch"));
    assert!(codes("docs: d", &["src/main.rs", "README.md"]).contains(&"type-mismatch"));
    assert!(codes("feat: only docs", &["README.md"]).contains(&"type-mismatch"));
    assert!(codes("feat(billing): x", &["crates/gateway/a.rs"]).contains(&"scope-mismatch"));
    assert!(codes("feat: finish phase 3", &["a.rs"]).contains(&"label"));
    assert!(codes("feat: part of the roadmap", &["a.rs"]).contains(&"label"));
    assert!(codes("feat: step 2 of the work", &["a.rs"]).contains(&"label"));
    assert!(codes("feat: x\n\nMilestone: M4", &["a.rs"]).contains(&"label"));
    assert!(codes("chore: wip", &["a.rs"]).contains(&"vague"));
    assert!(codes("chore: progress on things", &["a.rs"]).contains(&"vague"));
    assert!(
        codes("fix(a): change src/other.rs handling", &["src/main.rs"]).contains(&"unchanged-path")
    );
    // words that merely contain a label are fine
    assert!(
        codes(
            "fix(a): handle a planned outage in the biphasic parser",
            &["a/x.rs"]
        )
        .is_empty()
    );
    assert!(codes("fix(a): report a stepwise rollback", &["a/x.rs"]).is_empty());
}

#[test]
fn flags_credentials_and_generated_files() {
    for p in [
        ".env",
        "app/.env.local",
        "id_rsa",
        "keys/server.pem",
        ".ssh/config",
        "node_modules/x/index.js",
        "target/debug/a",
        "dist/extension.js",
        "dist-vsix/a.vsix",
        "pkg/a.node",
        ".local/plan.md",
        "logs/run.log",
    ] {
        assert!(forbidden_path(p).is_some(), "{p}");
    }
    for p in [
        ".env.example",
        "src/main.rs",
        "docs/a.md",
        "crates/ast/src/lib.rs",
        "build.rs",
    ] {
        assert!(forbidden_path(p).is_none(), "{p}");
    }
}

#[test]
fn orders_groups_by_dependency_and_rejects_cycles_and_bad_references() {
    assert_eq!(
        order_groups(&[vec![], vec![0], vec![0, 1]]).unwrap(),
        [0, 1, 2]
    );
    assert_eq!(order_groups(&[vec![1], vec![]]).unwrap(), [1, 0]);
    assert_eq!(order_groups(&[vec![], vec![]]).unwrap(), [0, 1]);
    assert_eq!(order_groups(&[vec![], vec![0, 0]]).unwrap(), [0, 1]);
    assert_eq!(order_groups(&[vec![1], vec![0]]).unwrap_err().code, "cycle");
    assert_eq!(order_groups(&[vec![0]]).unwrap_err().code, "dependency");
    assert_eq!(order_groups(&[vec![5]]).unwrap_err().code, "dependency");
}
