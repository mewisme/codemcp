//! The isolated working copy primitives that experiments use: a copy of the LIVE workspace (committed,
//! modified and untracked files, no ignored ones) that can be changed freely without touching the user's repository.
#![allow(missing_docs)]

use codemcp_isolation as isolation;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::{Duration, Instant};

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

fn limits() -> isolation::Limits {
    isolation::Limits::new(Duration::from_secs(120))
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

    let c = isolation::create(&root, &scratch, "exp-1", &limits()).unwrap();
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
    isolation::reset(&c.path, &scratch, &c.baseline_tree, &limits()).unwrap();
    assert_eq!(
        std::fs::read_to_string(c.path.join("a.txt")).unwrap(),
        "one\nuser edit\n"
    );
    assert_eq!(
        isolation::apply_patch(&c.path, &scratch, patch.as_bytes(), &limits()).unwrap(),
        ["a.txt"]
    );
    assert_eq!(
        std::fs::read_to_string(c.path.join("a.txt")).unwrap(),
        "one\ncopy edit\n"
    );
    isolation::remove(&root, &c.path, &scratch, &limits()).unwrap();
    assert!(!c.path.exists());
    assert!(
        !git(&root, &["worktree", "list"]).contains("worktrees"),
        "the registration is gone too"
    );
    for d in [root, scratch] {
        let _ = std::fs::remove_dir_all(d);
    }
}

#[test]
fn copying_the_workspace_runs_no_program_a_submodule_configures_and_ignores_diff_prefix_settings() {
    let sub = repo("submodule-source");
    std::fs::write(sub.join(".gitattributes"), "a.txt filter=x\n").unwrap();
    git(&sub, &["add", "-A"]);
    git(&sub, &["commit", "-q", "-m", "attributes"]);
    let root = repo("submodule");
    git(
        &root,
        &[
            "-c",
            "protocol.file.allow=always",
            "submodule",
            "--quiet",
            "add",
            &sub.to_string_lossy().replace('\\', "/"),
            "sub",
        ],
    );
    git(&root, &["commit", "-q", "-m", "submodule"]);
    let marker = tmp("submodule-marker").join("ran");
    git(
        &root.join("sub"),
        &[
            "config",
            "filter.x.clean",
            &format!(
                "touch '{}'; cat",
                marker.to_string_lossy().replace('\\', "/")
            ),
        ],
    );
    // the same size as before, so only its content can tell whether the file changed
    std::fs::write(root.join("sub/a.txt"), "two\n").unwrap();
    git(&root, &["config", "diff.noprefix", "true"]);
    std::fs::write(root.join("a.txt"), "one\nuser edit\n").unwrap();

    let c = isolation::create(&root, &tmp("submodule-scratch"), "exp-1", &limits()).unwrap();
    assert!(!marker.exists(), "the submodule's filter ran");
    assert_eq!(
        std::fs::read_to_string(c.path.join("a.txt")).unwrap(),
        "one\nuser edit\n"
    );
}

#[test]
fn reset_removes_ignored_files_and_nested_repositories_and_survives_a_stopped_git() {
    let root = repo("reset");
    let scratch = tmp("reset-scratch");
    let c = isolation::create(&root, &scratch, "exp-1", &limits()).unwrap();
    std::fs::write(c.path.join("build.log"), "output of the first label\n").unwrap();
    std::fs::create_dir(c.path.join("dep")).unwrap();
    git(&c.path.join("dep"), &["init", "-q"]);
    // what a git process that was killed leaves behind
    let git_dir = git(&c.path, &["rev-parse", "--absolute-git-dir"]);
    std::fs::write(Path::new(git_dir.trim()).join("index.lock"), "").unwrap();

    isolation::reset(&c.path, &scratch, &c.baseline_tree, &limits()).unwrap();
    assert!(!c.path.join("build.log").exists() && !c.path.join("dep").exists());

    isolation::remove(&root, &c.path, &scratch, &limits()).unwrap();
    for d in [root, scratch] {
        let _ = std::fs::remove_dir_all(d);
    }
}

#[test]
fn a_broken_copy_is_refused_instead_of_resetting_the_repository_around_it() {
    let root = repo("broken");
    let scratch = root.join("scratch");
    let c = isolation::create(&root, &scratch, "exp-1", &limits()).unwrap();
    std::fs::remove_file(c.path.join(".git")).unwrap();
    std::fs::write(root.join("a.txt"), "user edit\n").unwrap();
    assert!(isolation::reset(&c.path, &scratch, &c.baseline_tree, &limits()).is_err());
    assert_eq!(
        std::fs::read_to_string(root.join("a.txt")).unwrap(),
        "user edit\n"
    );
    let _ = std::fs::remove_dir_all(root);
}

#[test]
fn a_step_stops_when_it_is_cancelled_or_out_of_time_and_leaves_no_half_made_copy() {
    let root = repo("stop");
    // `git worktree add` runs this for every file it checks out
    std::fs::write(root.join(".gitattributes"), "a.txt filter=slow\n").unwrap();
    git(&root, &["add", "-A"]);
    git(&root, &["commit", "-q", "-m", "attributes"]);
    git(&root, &["config", "filter.slow.smudge", "sleep 20; cat"]);
    git(&root, &["config", "filter.slow.clean", "cat"]);
    let scratch = tmp("stop-scratch");

    let started = Instant::now();
    let limit = isolation::Limits::new(Duration::from_secs(2));
    assert_eq!(
        isolation::create(&root, &scratch, "exp-1", &limit).unwrap_err(),
        isolation::Error::TimedOut
    );
    let limit = limits();
    let canceller = limit.clone();
    let cancel = std::thread::spawn(move || {
        std::thread::sleep(Duration::from_secs(2));
        canceller.cancel();
    });
    assert_eq!(
        isolation::create(&root, &scratch, "exp-2", &limit).unwrap_err(),
        isolation::Error::Cancelled
    );
    cancel.join().unwrap();
    assert!(started.elapsed() < Duration::from_secs(15));
    assert!(!git(&root, &["worktree", "list"]).contains("exp-"));
    assert!(!scratch.join("worktrees/exp-1").exists() && !scratch.join("worktrees/exp-2").exists());
    for d in [root, scratch] {
        let _ = std::fs::remove_dir_all(d);
    }
}

/// Runs in a child process: the system settings of Git come from the environment, which a test must not change for others.
#[test]
fn line_endings_set_for_the_whole_machine_hold_in_the_copy() {
    const CHILD: &str = "CODEMCP_ISOLATION_EOL_CHILD";
    if std::env::var_os(CHILD).is_none() {
        let dir = tmp("eol-config");
        let system = dir.join("gitconfig");
        std::fs::write(&system, "[core]\n\tautocrlf = true\n\tsafecrlf = true\n").unwrap();
        let out = Command::new(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "line_endings_set_for_the_whole_machine_hold_in_the_copy",
            ])
            .env(CHILD, "1")
            .env("GIT_CONFIG_SYSTEM", &system)
            .env("GIT_CONFIG_GLOBAL", dir.join("none"))
            .env_remove("GIT_CONFIG_NOSYSTEM")
            .output()
            .unwrap();
        let _ = std::fs::remove_dir_all(dir);
        assert!(
            out.status.success(),
            "{}",
            String::from_utf8_lossy(&out.stdout)
        );
        return;
    }
    let root = repo("eol");
    git(&root, &["config", "--unset", "core.autocrlf"]);
    std::fs::write(root.join("b.txt"), "x\r\ny\r\n").unwrap();
    git(&root, &["-c", "core.safecrlf=false", "add", "-A"]);
    git(&root, &["commit", "-q", "-m", "b"]);
    std::fs::write(root.join("new.txt"), "untracked\n").unwrap();
    std::fs::write(root.join("a.txt"), "one\r\nuser edit\r\n").unwrap();
    let scratch = tmp("eol-scratch");

    let c = isolation::create(&root, &scratch, "exp-1", &limits()).unwrap();
    let read = |f: &str| std::fs::read_to_string(c.path.join(f)).unwrap();
    assert_eq!(read("a.txt"), "one\r\nuser edit\r\n");
    assert_eq!(read("b.txt"), "x\r\ny\r\n");
    let patch = "diff --git a/a.txt b/a.txt\n--- a/a.txt\n+++ b/a.txt\n@@ -1,2 +1,2 @@\n one\n-user edit\n+candidate\n";
    isolation::apply_patch(&c.path, &scratch, patch.as_bytes(), &limits()).unwrap();
    assert_eq!(read("a.txt"), "one\r\ncandidate\r\n");
    isolation::remove(&root, &c.path, &scratch, &limits()).unwrap();
    for d in [root, scratch] {
        let _ = std::fs::remove_dir_all(d);
    }
}
