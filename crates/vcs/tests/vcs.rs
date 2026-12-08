//! Diff reading and hunk selection against real `git diff` output, and the commit message and plan rules.
use codemcp_vcs::{
    Status, VcsError, forbidden_path, order_groups, parse_diff, select_patch, validate_message,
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
    String::from_utf8_lossy(&out.stdout).into_owned()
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
    let text = git(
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
    assert!(select_patch(by("bin.dat"), &[]).is_err());
}

#[test]
fn stages_exactly_the_selected_hunks_into_an_alternate_index() {
    let d = repo("select");
    std::fs::write(d.join("f.txt"), lines(40)).unwrap();
    git(&d, &["add", "."]);
    git(&d, &["commit", "-q", "-m", "base"]);
    let edited = lines(40)
        .replace("line 3\n", "THREE\n")
        .replace("line 20\n", "TWENTY\n")
        .replace("line 38\n", "THIRTY-EIGHT\n");
    std::fs::write(d.join("f.txt"), &edited).unwrap();
    let files = parse_diff(&git(&d, &["diff", "--no-color", "--no-ext-diff"])).unwrap();
    let f = &files[0];
    assert_eq!(f.hunks.len(), 3);
    // select the first and the third hunk
    let patch = select_patch(f, &[f.hunks[0].id.clone(), f.hunks[2].id.clone()]).unwrap();
    // an alternate index leaves the real one untouched
    let alt = d.join("alt-index");
    std::fs::copy(d.join(".git/index"), &alt).unwrap();
    std::fs::write(d.join("p.patch"), &patch).unwrap();
    let ok = Command::new("git")
        .args(["apply", "--cached", "--recount", "p.patch"])
        .env("GIT_INDEX_FILE", &alt)
        .current_dir(&d)
        .output()
        .unwrap();
    assert!(
        ok.status.success(),
        "{}",
        String::from_utf8_lossy(&ok.stderr)
    );
    let staged = Command::new("git")
        .args(["show", ":f.txt"])
        .env("GIT_INDEX_FILE", &alt)
        .current_dir(&d)
        .output()
        .unwrap();
    let staged = String::from_utf8_lossy(&staged.stdout).into_owned();
    assert_eq!(
        staged,
        lines(40)
            .replace("line 3\n", "THREE\n")
            .replace("line 38\n", "THIRTY-EIGHT\n")
    );
    assert_eq!(
        git(&d, &["diff", "--cached", "--name-only"]),
        "",
        "the real index is unchanged"
    );
    // an unknown id is refused rather than ignored
    assert_eq!(
        select_patch(f, &["deadbeef".into()]),
        Err(VcsError::UnknownHunk("deadbeef".into()))
    );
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
    let before = parse_diff(&git(&d, &["diff", "--no-color"])).unwrap();
    let ids_before: Vec<_> = before[0].hunks.iter().map(|h| h.id.clone()).collect();
    assert_ne!(ids_before[0], ids_before[1]);
    // a new change between them shifts the second hunk's line numbers but not its content
    std::fs::write(
        d.join("f.txt"),
        edited.replace("line 15\n", "line 15\nmid1\nmid2\n"),
    )
    .unwrap();
    let after = parse_diff(&git(&d, &["diff", "--no-color"])).unwrap();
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
    let gd = parse_diff(&git(&d, &["diff", "--no-color", "g.txt"])).unwrap();
    let ids: Vec<_> = gd[0].hunks.iter().map(|h| h.id.clone()).collect();
    assert_eq!(ids.len(), 2);
    assert_ne!(ids[0], ids[1]);
}

#[test]
fn a_missing_final_newline_survives_selection() {
    let d = repo("eof");
    std::fs::write(d.join("f.txt"), "a\nb").unwrap();
    git(&d, &["add", "."]);
    git(&d, &["commit", "-q", "-m", "base"]);
    std::fs::write(d.join("f.txt"), "a\nb\nc").unwrap();
    let files = parse_diff(&git(&d, &["diff", "--no-color"])).unwrap();
    let patch = select_patch(&files[0], &[files[0].hunks[0].id.clone()]).unwrap();
    assert!(patch.contains("\\ No newline at end of file"));
    let alt = d.join("alt");
    std::fs::copy(d.join(".git/index"), &alt).unwrap();
    std::fs::write(d.join("p.patch"), patch).unwrap();
    let ok = Command::new("git")
        .args(["apply", "--cached", "--recount", "p.patch"])
        .env("GIT_INDEX_FILE", &alt)
        .current_dir(&d)
        .output()
        .unwrap();
    assert!(
        ok.status.success(),
        "{}",
        String::from_utf8_lossy(&ok.stderr)
    );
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
    assert_eq!(order_groups(&[vec![1], vec![0]]).unwrap_err().code, "cycle");
    assert_eq!(order_groups(&[vec![0]]).unwrap_err().code, "dependency");
    assert_eq!(order_groups(&[vec![5]]).unwrap_err().code, "dependency");
}
