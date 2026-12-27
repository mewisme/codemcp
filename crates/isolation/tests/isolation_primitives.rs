//! The isolated working copy primitives that experiments use: a copy of the LIVE workspace (committed,
//! modified and untracked files, no ignored ones) that can be changed freely without touching the user's repository.
#![allow(missing_docs)]

use codemcp_isolation as isolation;
use std::path::{Path, PathBuf};
use std::process::Command;

fn tmp(name: &str) -> PathBuf {
    let d = std::env::temp_dir().join(format!(
        "cm-iso-{name}-{}-{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    std::fs::create_dir_all(&d).unwrap();
    d
}

fn git(dir: &Path, args: &[&str]) -> String {
    let o = Command::new("git")
        .args(args)
        .current_dir(dir)
        .output()
        .unwrap();
    assert!(
        o.status.success(),
        "git {args:?}: {}",
        String::from_utf8_lossy(&o.stderr)
    );
    String::from_utf8_lossy(&o.stdout).into_owned()
}

fn repo(name: &str) -> PathBuf {
    let root = tmp(name);
    for args in [
        vec!["init", "-q", "-b", "main"],
        vec!["config", "user.email", "t@example.com"],
        vec!["config", "user.name", "t"],
        vec!["config", "core.autocrlf", "false"],
        vec!["config", "core.fileMode", "false"],
    ] {
        git(&root, &args);
    }
    std::fs::write(root.join("a.txt"), "one\n").unwrap();
    std::fs::write(root.join(".gitignore"), "*.log\n").unwrap();
    git(&root, &["add", "-A"]);
    git(&root, &["commit", "-q", "-m", "init"]);
    root
}

#[test]
fn a_copy_starts_from_the_live_workspace_and_changes_in_it_never_reach_the_repository() {
    let root = repo("live");
    std::fs::write(root.join("a.txt"), "one\nuser edit\n").unwrap();
    std::fs::write(root.join("new.txt"), "untracked\n").unwrap();
    std::fs::write(root.join("ignored.log"), "secret\n").unwrap();
    let (status, index) = (
        git(&root, &["status", "--porcelain"]),
        git(&root, &["ls-files", "-s"]),
    );
    let scratch = tmp("live-scratch");

    let c = isolation::create(&root, &scratch, "exp-1").unwrap();
    assert_ne!(c.path, root);
    assert_eq!(
        std::fs::read_to_string(c.path.join("a.txt")).unwrap(),
        "one\nuser edit\n"
    );
    assert!(
        c.path.join("new.txt").is_file() && !c.path.join("ignored.log").exists(),
        "untracked files are copied, ignored ones are not"
    );

    std::fs::write(c.path.join("a.txt"), "one\ncopy edit\n").unwrap();
    assert_eq!(
        git(&c.path, &["diff", "--name-status", &c.baseline_tree]),
        "M\ta.txt\n"
    );

    // the user's repository: files, index and status are exactly as they were
    assert_eq!(
        std::fs::read_to_string(root.join("a.txt")).unwrap(),
        "one\nuser edit\n"
    );
    assert_eq!(git(&root, &["status", "--porcelain"]), status);
    assert_eq!(git(&root, &["ls-files", "-s"]), index);

    // reset restores the baseline, apply_patch puts the change back, remove deletes the copy and its registration
    let patch = git(&c.path, &["diff", &c.baseline_tree]);
    isolation::reset(&c.path, &scratch, &c.baseline_tree).unwrap();
    assert_eq!(
        std::fs::read_to_string(c.path.join("a.txt")).unwrap(),
        "one\nuser edit\n"
    );
    assert_eq!(
        isolation::apply_patch(&c.path, &scratch, patch.as_bytes()).unwrap(),
        ["a.txt"]
    );
    assert_eq!(
        std::fs::read_to_string(c.path.join("a.txt")).unwrap(),
        "one\ncopy edit\n"
    );
    isolation::remove(&root, &c.path, &scratch).unwrap();
    assert!(!c.path.exists());
    assert!(
        !git(&root, &["worktree", "list"]).contains("worktrees"),
        "the registration is gone too"
    );
    for d in [root, scratch] {
        let _ = std::fs::remove_dir_all(d);
    }
}
