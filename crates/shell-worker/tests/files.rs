//! Utilities that replace, move, copy, remove and date files, and the command lines built from
//! many file names.
#![allow(missing_docs)]

mod common;

use std::path::Path;

use common::{Dir, Out, run};
use serde_json::json;

/// Whether this process may create symbolic links (Windows needs Developer Mode or a privilege).
fn can_link(dir: &Dir) -> bool {
    #[cfg(windows)]
    {
        let probe = dir.path().join("link-probe");
        let made = std::os::windows::fs::symlink_file("nowhere", &probe).is_ok();
        let _ = std::fs::remove_file(probe);
        if !made {
            eprintln!("skipped: symbolic links cannot be created here");
        }
        made
    }
    #[cfg(not(windows))]
    {
        let _ = dir;
        true
    }
}

/// The names in `dir`, sorted, in the case they are stored in.
fn names(dir: &Path) -> Vec<String> {
    let mut names: Vec<_> = std::fs::read_dir(dir)
        .unwrap()
        .map(|entry| entry.unwrap().file_name().into_string().unwrap())
        .collect();
    names.sort();
    names
}

#[track_caller]
fn ok(out: &Out) {
    assert_eq!((out.code, out.stderr.as_str()), (Some(0), ""), "{out:?}");
}

#[track_caller]
fn failed(out: &Out) {
    assert!(
        out.code.is_some_and(|c| c != 0) && !out.stderr.is_empty(),
        "{out:?}"
    );
}

#[test]
fn a_failed_forced_link_keeps_the_destination() {
    // A file name longer than any file system takes fails after every check of the operands.
    let long = "n".repeat(300);
    for script in [
        "ln -f missing kept",
        "ln -f sub kept",
        "ln -f -b sub kept",
        "ln -T -f sub kept",
        "yes | ln -i sub kept",
    ] {
        let dir = Dir::new();
        dir.write("kept", "content");
        std::fs::create_dir(dir.path().join("sub")).unwrap();
        failed(&dir.sh(script));
        assert_eq!(dir.read("kept"), b"content", "{script}");
        assert_eq!(names(dir.path()), ["kept", "sub"], "{script}");
    }
    let dir = Dir::new();
    dir.write("a", "content");
    failed(&dir.sh(&format!("ln -f a {long}")));
    assert_eq!(names(dir.path()), ["a"]);
}

#[test]
fn a_failed_forced_symbolic_link_keeps_the_destination() {
    let dir = Dir::new();
    if !can_link(&dir) {
        // Without the right to create links, this is the failure itself.
        dir.write("kept", "content");
        failed(&dir.sh("ln -sf target kept"));
        assert_eq!(dir.read("kept"), b"content");
        assert_eq!(names(dir.path()), ["kept"]);
        return;
    }
    // Neither system stores a link text this long.
    let text = "t".repeat(40_000);
    dir.write("kept", "content");
    dir.write("dir/file", "inside");
    ok(&dir.sh("ln -s dir current"));
    failed(&dir.sh(&format!("ln -sf {text} kept")));
    failed(&dir.sh(&format!("ln -sfn {text} current")));
    assert_eq!(dir.read("kept"), b"content");
    assert_eq!(dir.read("current/file"), b"inside");
    assert_eq!(names(dir.path()), ["current", "dir", "kept"]);
}

#[test]
fn a_forced_link_replaces_files_and_links() {
    let dir = Dir::new();
    dir.write("a", "new");
    dir.write("b", "old");
    ok(&dir.sh("ln -f a b"));
    assert_eq!(dir.read("b"), b"new");
    // Again, now that both are the same file already.
    ok(&dir.sh("ln -f a b"));
    assert_eq!(names(dir.path()), ["a", "b"]);
    failed(&dir.sh("ln -f a a"));
    failed(&dir.sh("yes | ln -i a a"));
    failed(&dir.sh("ln -f --backup=numbered a a"));
    assert_eq!(names(dir.path()), ["a", "b"]);
    assert_eq!(dir.read("a"), b"new");
    // An answer other than yes changes nothing, a backup included.
    let out = dir.sh("echo n | ln -i -b a b");
    assert_ne!(out.code, Some(0), "{out:?}");
    assert_eq!(names(dir.path()), ["a", "b"]);

    if !can_link(&dir) {
        return;
    }
    dir.write("one/file", "1");
    dir.write("two/file", "2");
    ok(&dir.sh("ln -s one current && ln -sfn two current"));
    assert_eq!(dir.read("current/file"), b"2");
    ok(&dir.sh("yes | ln -sin one current 2>/dev/null"));
    assert_eq!(dir.read("current/file"), b"1");
    ok(&dir.sh("ln -sfT a current"));
    assert_eq!(dir.read("current"), b"new");
    ok(&dir.sh("ln -sfT one b"));
    assert_eq!(dir.read("b/file"), b"1");
    ok(&dir.sh("ln -sfT gone b && ln -sf a b"));
    assert_eq!(dir.read("b"), b"new");
    assert_eq!(names(dir.path()), ["a", "b", "current", "one", "two"]);
    // A directory is never replaced, not even an empty one.
    ok(&dir.sh("mkdir empty"));
    failed(&dir.sh("ln -sfT a empty"));
    failed(&dir.sh("ln -fT a empty"));
    assert!(dir.path().join("empty").is_dir());
    assert_eq!(
        names(dir.path()),
        ["a", "b", "current", "empty", "one", "two"]
    );
}

#[test]
fn a_relative_link_to_a_directory_works_from_another_directory() {
    let dir = Dir::new();
    if !can_link(&dir) {
        return;
    }
    dir.write("packages/lib/file", "payload");
    dir.write("sub/deep/x", "");
    ok(&dir.sh("ln -s ../packages/lib sub/link"));
    assert_eq!(dir.read("sub/link/file"), b"payload");
    // The link still reads as it was written.
    let out = dir.sh("ls -l sub/link");
    assert!(
        out.stdout.trim_end().ends_with(" -> ../packages/lib"),
        "{out:?}"
    );
    ok(&dir.sh("cd sub && ln -s ../../packages/lib deep/link"));
    assert_eq!(dir.read("sub/deep/link/file"), b"payload");
    ok(&dir.sh("ln -s ../packages/lib sub/deep/.. 2>/dev/null; ln -sr packages/lib sub/relative"));
    assert_eq!(dir.read("sub/relative/file"), b"payload");
    ok(&dir.sh("ln -s \"$PWD/packages/lib\" sub/absolute"));
    assert_eq!(dir.read("sub/absolute/file"), b"payload");
    // The same text names a file from there, though a directory from here.
    dir.write("sub/thing", "a file");
    std::fs::create_dir(dir.path().join("thing")).unwrap();
    ok(&dir.sh("ln -s thing sub/to-file"));
    assert_eq!(dir.read("sub/to-file"), b"a file");
}

#[test]
fn mv_does_not_replace_a_file_with_a_directory() {
    for script in [
        "mv dir target/",
        "mv -f dir target",
        "mv -t target dir",
        "mv -T dir target/dir",
        "mkdir more; mv more dir target/",
    ] {
        let dir = Dir::new();
        dir.write("target/dir", "content");
        dir.write("dir/inner", "x");
        let out = dir.sh(script);
        assert_eq!(out.code, Some(1), "{script}: {out:?}");
        assert!(!out.stderr.is_empty(), "{script}");
        assert_eq!(dir.read("target/dir"), b"content", "{script}");
        assert_eq!(dir.read("dir/inner"), b"x", "{script}");
    }
    // Nor a directory with a file, even an empty one.
    let dir = Dir::new();
    dir.write("file", "content");
    std::fs::create_dir_all(dir.path().join("target/file")).unwrap();
    let out = dir.sh("mv file target/");
    assert_eq!(out.code, Some(1), "{out:?}");
    assert!(dir.path().join("target/file").is_dir());
    assert_eq!(dir.read("file"), b"content");
    // A backup makes room for it, and an empty directory gives way to another.
    let dir = Dir::new();
    dir.write("target/dir", "content");
    dir.write("dir/inner", "x");
    ok(&dir.sh("mv -b dir target/"));
    assert_eq!(dir.read("target/dir~"), b"content");
    assert_eq!(dir.read("target/dir/inner"), b"x");
    ok(&dir.sh("mkdir empty other && mv -T other empty"));
    assert!(!dir.exists("other"));
    // `tool.exe` is another name, although Windows lookups of `tool` find it.
    dir.write("target/tool.exe", "program");
    dir.write("tool/inner", "x");
    ok(&dir.sh("mv tool target/"));
    assert_eq!(dir.read("target/tool.exe"), b"program");
    assert_eq!(dir.read("target/tool/inner"), b"x");

    let dir = Dir::new();
    if can_link(&dir) {
        dir.write("dir/inner", "x");
        dir.write("target/x", "");
        ok(&dir.sh("ln -s nowhere target/dir"));
        failed(&dir.sh("mv dir target/"));
        assert_eq!(dir.read("dir/inner"), b"x");
    }
}

#[test]
fn mv_changes_only_the_case_of_a_name() {
    let dir = Dir::new();
    dir.write("Foo.txt", "content");
    dir.write("Src/inner", "x");
    ok(&dir.sh("mv Foo.txt foo.txt && mv Src src"));
    assert_eq!(names(dir.path()), ["foo.txt", "src"]);
    assert_eq!(dir.read("foo.txt"), b"content");
    assert_eq!(dir.read("src/inner"), b"x");
    let out = dir.sh("mv -v ./foo.txt \"$PWD/FOO.txt\" && mv -b src SRC && mv -T SRC Src");
    ok(&out);
    assert!(out.stdout.starts_with("renamed './foo.txt' -> "), "{out:?}");
    assert_eq!(names(dir.path()), ["FOO.txt", "Src"]);
    dir.write("sub/Name", "n");
    ok(&dir.sh("mv sub/Name sub/name"));
    assert_eq!(names(&dir.path().join("sub")), ["name"]);
    // The very same name is still refused.
    failed(&dir.sh("mv FOO.txt FOO.txt"));
    failed(&dir.sh("mv Src Src"));
    assert_eq!(dir.read("Src/inner"), b"x");
    assert_eq!(names(dir.path()), ["FOO.txt", "Src", "sub"]);
}

#[test]
fn cp_archive_reports_links_it_cannot_copy() {
    let dir = Dir::new();
    if !can_link(&dir) {
        return;
    }
    dir.write("tree/file", "content");
    dir.write("tree/z-dir/inner", "x");
    // `a` is copied before what it points at, `dangling` points at nothing.
    ok(&dir.sh(
        "cd tree && ln -s file a && ln -s z-dir b && ln -s nowhere dangling && ln -s \"$PWD/file\" c",
    ));
    ok(&dir.sh("cp -a tree copy && cp -dr tree second && cp -a tree/. copy"));
    assert_eq!(dir.read("copy/a"), b"content");
    assert_eq!(dir.read("copy/b/inner"), b"x");
    assert!(dir.exists("copy/dangling") && dir.exists("second/dangling"));
    // Links to files and to directories are unlinked alike, and only they.
    ok(&dir.sh("rm copy/a && rm -r copy/b"));
    assert_eq!(dir.read("tree/z-dir/inner"), b"x");

    for options in ["-a", "-dr", "-r"] {
        let out = dir.sh(&format!(
            "rm -rf copy; mkdir -p copy/a/full; cp {options} -T tree copy"
        ));
        assert_eq!(out.code, Some(1), "{options}: {out:?}");
        assert!(
            out.stderr.replace('\\', "/").contains("'copy/a'"),
            "{options}: {out:?}"
        );
        // The rest is still copied.
        assert_eq!(dir.read("copy/file"), b"content", "{options}");
    }
}

#[test]
fn rm_one_file_system_removes_a_tree_on_one_file_system() {
    let dir = Dir::new();
    dir.write("tree/a/b/file", "x");
    dir.write("tree/file", "x");
    dir.write("file", "x");
    ok(&dir.sh("rm -rf --one-file-system tree file"));
    assert_eq!(names(dir.path()), [""; 0]);
}

/// Runs in a mount namespace of its own, started by the test below.
#[cfg(target_os = "linux")]
#[test]
#[ignore = "needs a private mount namespace"]
fn rm_one_file_system_inside_a_mount_namespace() {
    let dir = Dir::new();
    dir.write("tree/own/file", "x");
    std::fs::create_dir_all(dir.path().join("tree/sub/mounted")).unwrap();
    let mounted = dir.path().join("tree/sub/mounted");
    let mount = std::process::Command::new("mount")
        .args(["-t", "tmpfs", "tmpfs"])
        .arg(&mounted)
        .status()
        .unwrap();
    assert!(mount.success());
    std::fs::create_dir(mounted.join("deep")).unwrap();
    dir.write("tree/sub/mounted/deep/kept", "content");

    let out = dir.sh("rm -rf --one-file-system tree");
    assert_eq!(out.code, Some(1), "{out:?}");
    assert!(
        out.stderr.contains("tree/sub/mounted") && out.stderr.contains("different device"),
        "{out:?}"
    );
    assert_eq!(dir.read("tree/sub/mounted/deep/kept"), b"content");
    assert!(!dir.exists("tree/own"));
    // An operand on another file system is removed as asked.
    ok(&dir.sh("rm -r --one-file-system tree/sub/mounted/deep"));
    let _ = std::process::Command::new("umount").arg(&mounted).status();
}

#[cfg(target_os = "linux")]
#[test]
#[ignore = "needs a private mount namespace"]
fn mv_to_a_full_file_system_inside_a_mount_namespace() {
    let dir = Dir::new();
    dir.write("big", vec![b'x'; 1 << 20]);
    let full = dir.path().join("full");
    std::fs::create_dir(&full).unwrap();
    let mount = std::process::Command::new("mount")
        .args(["-t", "tmpfs", "-o", "size=64k", "tmpfs"])
        .arg(&full)
        .status()
        .unwrap();
    assert!(mount.success());
    let out = dir.sh("mv big full/");
    let _ = std::process::Command::new("umount").arg(&full).status();
    assert_eq!(out.code, Some(1), "{out:?}");
    assert!(out.stderr.contains("No space left on device"), "{out:?}");
    assert_eq!(dir.read("big").len(), 1 << 20);
}

#[cfg(target_os = "linux")]
#[test]
fn rm_one_file_system_keeps_what_is_mounted_below() {
    in_a_mount_namespace("rm_one_file_system_inside_a_mount_namespace");
}

#[cfg(target_os = "linux")]
#[test]
fn mv_says_why_a_copy_to_another_file_system_failed() {
    in_a_mount_namespace("mv_to_a_full_file_system_inside_a_mount_namespace");
}

/// Runs the ignored `test` of this file where it may mount file systems.
#[cfg(target_os = "linux")]
fn in_a_mount_namespace(test: &str) {
    let unshare = |program: &std::ffi::OsStr, args: &[&str]| {
        std::process::Command::new("unshare")
            .args(["--user", "--map-root-user", "--mount"])
            .arg(program)
            .args(args)
            .output()
    };
    if !unshare("true".as_ref(), &[]).is_ok_and(|out| out.status.success()) {
        eprintln!("skipped: no user namespaces here");
        return;
    }
    let out = unshare(
        std::env::current_exe().unwrap().as_os_str(),
        &["--ignored", "--exact", test],
    )
    .unwrap();
    let text = String::from_utf8_lossy(&out.stdout);
    assert!(
        out.status.success() && text.contains("1 passed"),
        "{text}{}",
        String::from_utf8_lossy(&out.stderr)
    );
}

#[test]
fn touch_reads_a_date_as_date_does() {
    for zone in ["America/New_York", "Asia/Kolkata", "UTC"] {
        for date in [
            "2020-01-02 03:04:05",
            "2020-01-02 03:04",
            "2020-07-02 03:04",
            "2020-01-02 03:04:05.250000000",
            "2020-01-02 03:04 -0500",
            "2020-01-02 03:04:05 -0500",
            "2020-01-02 03:04 +0530",
            "Thu Jan  2 03:04:05 2020",
            "2020-01-02",
            "2020-01-02T03:04:05Z",
            "2020-01-02 03:04 EST",
            "@1577934245",
            "@-5",
        ] {
            let dir = Dir::new();
            let script = format!("date -d '{date}' +%s && touch -d '{date}' f && date -r f +%s");
            let out = run(dir.path(), &script, json!({"TZ": zone}), 20_000);
            ok(&out);
            let times: Vec<_> = out.stdout.lines().collect();
            assert_eq!(times.len(), 2, "{zone} {date}: {out:?}");
            assert_eq!(times[0], times[1], "{zone} {date}");
        }
    }
    let dir = Dir::new();
    let script = "touch -d '2020-01-02 03:04:05' f && date -r f +%s; touch -d '2020-01-02 03:04 -0800' f && date -r f +%s";
    let out = run(
        dir.path(),
        script,
        json!({"TZ": "America/New_York"}),
        20_000,
    );
    ok(&out);
    assert_eq!(out.stdout, "1577952245\n1577963040\n");
    // A relative date still counts from the reference.
    let out = dir
        .sh("touch -d @1000 r && touch -r r -d '1 hour' f && date -r f +%s; touch -d nonsense g");
    assert_eq!(
        (out.code, out.stdout.as_str()),
        (Some(1), "4600\n"),
        "{out:?}"
    );
}

/// The expected values are those of GNU date 8.32.
#[test]
fn date_prints_the_first_digits_of_the_nanoseconds() {
    let dir = Dir::new();
    for (format, leading_zero, all_digits, none) in [
        ("%3N", "012", "123", "000"),
        ("%6N", "012000", "123456", "000000"),
        ("%1N", "0", "1", "0"),
        ("%N", "012000000", "123456789", "000000000"),
        ("%12N", "012000000000", "123456789000", "000000000000"),
        ("%03N", "012", "123", "000"),
        ("%-3N", "012", "123", "0"),
        ("%-N", "012", "123456789", "0"),
        ("%_3N", "012", "123", "0  "),
        ("%_N", "012      ", "123456789", "0        "),
        ("%s%3N", "1012", "1123", "1000"),
    ] {
        for (time, expected) in [
            ("1.012", leading_zero),
            ("1.123456789", all_digits),
            ("1", none),
        ] {
            let out = dir.sh(&format!("date -u -d @{time} '+{format}'"));
            ok(&out);
            assert_eq!(out.stdout, format!("{expected}\n"), "{format} of {time}");
        }
    }
}

#[test]
fn ls_hides_names_that_start_with_a_dot() {
    let dir = Dir::new();
    dir.write(".env", "");
    dir.write(".git/config", "");
    dir.write("seen", "");
    dir.write("attribute", "");
    #[cfg(windows)]
    assert!(
        std::process::Command::new("attrib")
            .arg("+h")
            .arg(dir.path().join("attribute"))
            .status()
            .unwrap()
            .success()
    );
    for (script, expected) in [
        ("ls", "attribute\nseen\n"),
        ("ls -A", ".env\n.git\nattribute\nseen\n"),
        ("ls -a", ".\n..\n.env\n.git\nattribute\nseen\n"),
        ("ls -d .env", ".env\n"),
        ("ls .git", "config\n"),
        ("ls -R", ".:\nattribute\nseen\n"),
    ] {
        let out = dir.sh(script);
        ok(&out);
        assert_eq!(out.stdout, expected, "{script}");
    }
}

/// Prints its arguments when it is run as a program by the tests below.
#[test]
fn argument_printer() {
    if std::env::var_os("PRINT_ARGUMENTS").is_some() {
        for arg in std::env::args() {
            println!("arg:{arg}");
        }
    }
}

/// How often each name is printed by `script`, in which `$PRINTER` is a program that prints the
/// arguments it gets.
#[cfg(any(unix, windows))]
fn printed(dir: &Dir, script: &str, name: impl Fn(&str) -> bool) -> (Out, Vec<String>) {
    let printer = std::env::current_exe().unwrap();
    let env = json!({
        "PRINTER": printer.to_str(),
        "PRINT_ARGUMENTS": "1",
        "SystemRoot": std::env::var("SystemRoot").unwrap_or_default(),
        "PATHEXT": ".COM;.EXE;.BAT;.CMD",
        "PATH": dir.path().join("bin").to_str(),
    });
    let out = run(dir.path(), script, env, 120_000);
    let mut seen: Vec<_> = out
        .stdout
        .lines()
        .filter_map(|line| line.trim_end_matches('\r').strip_prefix("arg:"))
        .filter(|arg| name(arg))
        .map(str::to_owned)
        .collect();
    seen.sort();
    (out, seen)
}

#[test]
fn many_names_with_blanks_all_reach_the_program() {
    let dir = Dir::new();
    // Blanks, quotes and trailing backslashes all take more room once quoted.
    for (kind, tail) in [
        ("blank", " b c"),
        ("quote", "\"\"\"\""),
        ("slash", " \\\\\\"),
    ] {
        let mut names: Vec<_> = (0..4000).map(|n| format!("name {n:04}{tail}")).collect();
        dir.write(kind, names.join("\n"));
        let (out, seen) = printed(
            &dir,
            &format!("xargs -d '\\n' \"$PRINTER\" --exact argument_printer --nocapture < {kind}"),
            |arg| arg.starts_with("name "),
        );
        names.sort();
        assert_eq!(
            (out.code, out.stderr.as_str()),
            (Some(0), ""),
            "{kind}: {}",
            out.stderr
        );
        assert!(seen == names, "{kind}: {} of {}", seen.len(), names.len());
    }
}

#[test]
fn find_and_fd_pass_many_names_with_blanks() {
    let dir = Dir::new();
    let mut names = Vec::new();
    for n in 0..700 {
        let name = format!("{n:03} {}", "long name ".repeat(5));
        let name = format!("{name}end");
        dir.write(&format!("many/{name}"), "");
        names.push(name);
    }
    for script in [
        "find many -type f -exec \"$PRINTER\" --exact argument_printer --nocapture {} +",
        "find many -type f -execdir \"$PRINTER\" --exact argument_printer --nocapture {} +",
        "fd . many -t f -X \"$PRINTER\" --exact argument_printer --nocapture",
    ] {
        let (out, seen) = printed(&dir, script, |arg| arg.ends_with("name end"));
        assert_eq!(
            (out.code, out.stderr.as_str()),
            (Some(0), ""),
            "{script}: {}",
            out.stderr
        );
        assert_eq!(seen.len(), names.len(), "{script}");
    }
}

/// `cmd.exe`, which runs batch files, takes a much shorter line than `CreateProcess`.
#[cfg(windows)]
#[test]
fn many_names_all_reach_a_batch_file() {
    let dir = Dir::new();
    dir.write(
        "bin/show.cmd",
        // An argument with `&` is echoed in the quotes it comes with: bare, it would be a command.
        "@echo off\r\n:next\r\nif \"%~1\"==\"\" exit /b 0\r\necho arg:%1\r\nshift\r\ngoto next\r\n",
    );
    let names: Vec<_> = (0..600).map(|n| format!("name {n:04} & 100% b")).collect();
    dir.write("names", names.join("\n"));
    let quoted: Vec<_> = names.iter().map(|name| format!("\"{name}\"")).collect();
    for script in [
        "xargs -d '\\n' show.cmd < names",
        "xargs -d '\\n' bin/show.cmd < names",
    ] {
        let (out, seen) = printed(&dir, script, |arg| arg.starts_with("\"name "));
        assert_eq!(
            (out.code, out.stderr.as_str()),
            (Some(0), ""),
            "{script}: {}",
            out.stderr
        );
        assert!(seen == quoted, "{script}: {} names", seen.len());
    }
}

/// What `script` changed below `dir`, whose content was `before`: `-` for what is gone and `+` for
/// what is new, a directory with a final `/`, a file with its content.
fn changes(before: &[String], dir: &Path) -> String {
    let after = listing(dir);
    let gone = before.iter().filter(|e| !after.contains(e));
    let new = after.iter().filter(|e| !before.contains(e));
    let gone = gone.map(|e| format!("-{e}"));
    let new = new.map(|e| format!("+{e}"));
    gone.chain(new).collect::<Vec<_>>().join(" ")
}

fn listing(dir: &Path) -> Vec<String> {
    fn add(dir: &Path, prefix: &str, out: &mut Vec<String>) {
        for name in names(dir) {
            let path = dir.join(&name);
            if path.is_dir() {
                out.push(format!("{prefix}{name}/"));
                add(&path, &format!("{prefix}{name}/"), out);
            } else {
                let content = std::fs::read_to_string(path).unwrap();
                let content = content.trim().replace('\n', "+");
                out.push(format!("{prefix}{name}={content}"));
            }
        }
    }
    let mut out = Vec::new();
    add(dir, "", &mut out);
    out.sort();
    out
}

/// The statuses and changes are those of GNU coreutils and findutils (Git for Windows).
#[test]
fn file_utilities_change_the_tree_as_the_gnu_ones_do() {
    let mut problems = Vec::new();
    for (script, code, expected) in [
        ("rm a", 0, "-a=A"),
        ("rm a b", 0, "-a=A -b=B"),
        ("rm d", 1, ""),
        ("rm -d empty", 0, "-empty/"),
        ("rm -d d", 1, ""),
        ("rm -r d empty", 0, "-d/ -d/e/ -d/e/y=Y -d/x=X -empty/"),
        ("rm -rf d none", 0, "-d/ -d/e/ -d/e/y=Y -d/x=X"),
        ("rm none", 1, ""),
        ("rm -f none", 0, ""),
        ("rm -f *.none", 0, ""),
        ("rm *.none", 1, ""),
        ("rm a none b", 1, "-a=A -b=B"),
        ("cp a c", 0, "+c=A"),
        ("cp a b", 0, "-b=B +b=A"),
        ("cp -b a b", 0, "-b=B +b=A +b~=B"),
        ("cp a a", 1, ""),
        ("cp a b d", 0, "+d/a=A +d/b=B"),
        ("cp a d/e", 0, "+d/e/a=A"),
        ("cp a none/", 1, ""),
        ("cp a none/c", 1, ""),
        ("cp d c", 1, ""),
        ("cp -r d c", 0, "+c/ +c/e/ +c/e/y=Y +c/x=X"),
        (
            "cp -r d empty",
            0,
            "+empty/d/ +empty/d/e/ +empty/d/e/y=Y +empty/d/x=X",
        ),
        ("cp -rT d empty", 0, "+empty/e/ +empty/e/y=Y +empty/x=X"),
        ("cp -r d/. empty", 0, "+empty/e/ +empty/e/y=Y +empty/x=X"),
        (
            "cp --parents d/e/y empty",
            0,
            "+empty/d/ +empty/d/e/ +empty/d/e/y=Y",
        ),
        ("mv a c", 0, "-a=A +c=A"),
        ("mv a b", 0, "-a=A -b=B +b=A"),
        ("mv -b a b", 0, "-a=A -b=B +b=A +b~=B"),
        ("mv a a", 1, ""),
        ("mv a b d", 0, "-a=A -b=B +d/a=A +d/b=B"),
        ("mv -t empty a b", 0, "-a=A -b=B +empty/a=A +empty/b=B"),
        ("mv none c", 1, ""),
        (
            "mv d empty",
            0,
            "-d/ -d/e/ -d/e/y=Y -d/x=X +empty/d/ +empty/d/e/ +empty/d/e/y=Y +empty/d/x=X",
        ),
        (
            "mv -T d empty",
            0,
            "-d/ -d/e/ -d/e/y=Y -d/x=X +empty/e/ +empty/e/y=Y +empty/x=X",
        ),
        ("mv empty d", 0, "-empty/ +d/empty/"),
        ("mv d d/e", 1, ""),
        ("mv d a", 1, ""),
        ("ln a c && echo more >>a", 0, "-a=A +a=A+more +c=A+more"),
        ("ln a b", 1, ""),
        ("ln -f a b", 0, "-b=B +b=A"),
        ("ln -b a b", 0, "-b=B +b=A +b~=B"),
        ("ln a b empty", 0, "+empty/a=A +empty/b=B"),
        ("ln d c", 1, ""),
        ("ln none c", 1, ""),
        ("find d -delete", 0, "-d/ -d/e/ -d/e/y=Y -d/x=X"),
        ("find . -name y -delete", 0, "-d/e/y=Y"),
        ("find . -type d -empty -delete", 0, "-empty/"),
        (
            "find . ! -name a -type f -delete",
            0,
            "-b=B -d/e/y=Y -d/x=X",
        ),
        ("find d -mindepth 1 -delete", 0, "-d/e/ -d/e/y=Y -d/x=X"),
        ("find none -delete", 1, ""),
        ("find d -type f -exec rm {} +", 0, "-d/e/y=Y -d/x=X"),
        (
            "find d -type f -exec mv {} {}.bak ';'",
            0,
            "-d/e/y=Y -d/x=X +d/e/y.bak=Y +d/x.bak=X",
        ),
        ("echo a b | xargs rm", 0, "-a=A -b=B"),
        (r#"printf 'a\0b\0' | xargs -0 rm"#, 0, "-a=A -b=B"),
        (
            r#"printf 'a\nb\n' | xargs -I{} mv {} {}.bak"#,
            0,
            "-a=A -b=B +a.bak=A +b.bak=B",
        ),
        (r#"printf 'a\nnone\nb\n' | xargs -n1 rm"#, 123, "-a=A -b=B"),
        (": | xargs -r rm", 0, ""),
        ("find d -type f -print0 | xargs -0 rm", 0, "-d/e/y=Y -d/x=X"),
        ("touch a c d/f", 0, "+c= +d/f="),
        ("touch -c c", 0, ""),
        ("touch none/c", 1, ""),
        ("touch -r a c", 0, "+c="),
    ] {
        let dir = Dir::new();
        for (name, text) in [("a", "A\n"), ("b", "B\n"), ("d/x", "X\n"), ("d/e/y", "Y\n")] {
            dir.write(name, text);
        }
        std::fs::create_dir(dir.path().join("empty")).unwrap();
        let before = listing(dir.path());
        let out = dir.sh(script);
        let changes = changes(&before, dir.path());
        if out.code != Some(code) || changes != expected || (code == 0) != out.stderr.is_empty() {
            problems.push(format!("{script}: {changes}: {out:?}"));
        }
    }
    assert!(problems.is_empty(), "\n{}", problems.join("\n"));
}

#[test]
fn find_delete_keeps_the_directory_it_starts_in() {
    for script in [
        "find . -delete",
        "find -delete",
        "find . -depth -delete",
        "rm sub/file; find . -type d -empty -delete",
    ] {
        let dir = Dir::new();
        dir.write("work/sub/file", "x");
        let out = dir.sh(&format!("cd work && {script}"));
        ok(&out);
        assert_eq!(names(&dir.path().join("work")), [""; 0], "{script}");
    }
    // `rmdir(2)` refuses the other spellings, which GNU find reports.
    for (script, reason) in [
        ("cd work && find ./ -delete", "Invalid argument"),
        ("find work/. -delete", "Invalid argument"),
        ("cd work/sub && find .. -delete", "Directory not empty"),
    ] {
        let dir = Dir::new();
        dir.write("work/sub/file", "x");
        let out = dir.sh(script);
        assert_eq!(out.code, Some(1), "{script}: {out:?}");
        assert!(out.stderr.contains(reason), "{script}: {out:?}");
        assert!(dir.path().join("work").is_dir(), "{script}");
        assert!(!dir.exists("work/sub/file"), "{script}");
    }
    let dir = Dir::new();
    dir.write("work/sub/file", "x");
    ok(&dir.sh("find \"$PWD/work\" -delete"));
    assert!(!dir.exists("work"));
}

/// Runs each script and checks that it fails with a message and that the next command still runs:
/// a panic ends the worker of a release build.
#[track_caller]
fn fail_and_go_on(dir: &Dir, scripts: &[&str]) {
    let mut problems = Vec::new();
    for script in scripts {
        let out = dir.sh(&format!("{script}; echo \"status $?\""));
        let status = out.stdout.rsplit("status ").next().unwrap_or("").trim();
        let failed = matches!(status, "1" | "2") && !out.stderr.is_empty();
        if !failed || out.stderr.contains("internal error") || out.stderr.contains("panicked") {
            problems.push(format!("{script}: {out:?}"));
        }
    }
    assert!(problems.is_empty(), "\n{}", problems.join("\n"));
}

#[test]
fn impossible_dates_are_ordinary_errors() {
    let dir = Dir::new();
    dir.write("old", "x");
    let mut scripts = vec![
        "touch -d @9223372036854775807 f",
        "touch -d @-9223372036854775808 f",
        "touch -t 'あ123456789' f",
        "touch -t 'あ1234567890.1' f",
        "fd --changed-within @18446744073709551615",
        "fd --changed-before @18446744073709551615",
        "fd --changed-within 2020-13-01",
        "TIME_STYLE= ls -l",
        "TIME_STYLE=posix- ls -l",
        "find . -newermt 'Jan 01, ２０２０'",
    ];
    if cfg!(windows) {
        // File times start in 1601 there.
        scripts.extend([
            "touch -d 1500-01-01 f",
            "touch -t 150001010000 f",
            "fd --changed-within 1500-01-01",
        ]);
    }
    fail_and_go_on(&dir, &scripts);
    assert_eq!(names(dir.path()), ["old"]);
}

#[test]
fn odd_formats_and_patterns_are_ordinary_errors() {
    let dir = Dir::new();
    dir.write("f", "x");
    dir.write(&format!("deep/{}", "a".repeat(40)), "x");
    fail_and_go_on(
        &dir,
        &[
            "find f -printf '%99999999999999999999p'",
            "find f -printf '%70000p'",
            "stat -c '%99999999999999999999n' f",
            "stat -c '%70000n' f",
            "stat -c '%.70000s' f",
            "stat -c 'é%5.' f",
            "stat -c 'é%5' f",
        ],
    );
    let out = dir.sh(r"find deep -type f -regex '.*/\(a\|a\)*b'; echo next");
    assert_eq!(out.stdout, "next\n", "{out:?}");
    let out = dir.sh(r"find deep -type f -regex '.*/\(a\|a\)*b'");
    assert_eq!(out.code, Some(1), "{out:?}");
    assert!(
        out.stderr.contains("Error matching deep/aaa") || out.stderr.contains("aaa: "),
        "{out:?}"
    );

    dir.write("éaé", "x");
    for (script, expected) in [
        (
            r"find f -printf '%é|\é|%5p|%-5p|\n'",
            "%é|\\é|    f|f    |\n",
        ),
        ("find éaé -printf '%5p|%-5p|\\n'", "  éaé|éaé  |\n"),
        ("stat -c '%.4n|' éaé", "éa|\n"),
        ("stat -c '%.1n|' éaé", "|\n"),
        ("stat -c '%5n|%-5n|' éaé", "  éaé|éaé  |\n"),
        ("stat -c '%5s|%.3s' f", "    1|001\n"),
    ] {
        let out = dir.sh(script);
        assert_eq!(
            (out.stdout.as_str(), out.code),
            (expected, Some(0)),
            "{script}: {out:?}"
        );
    }
}

/// Links `link` to the directory `target` in every way the system has.
fn directory_links(dir: &Dir, target: &str, link: &str) -> Vec<Box<dyn Fn()>> {
    let target = dir.path().join(target);
    let link = dir.path().join(link);
    let mut ways: Vec<Box<dyn Fn()>> = Vec::new();
    #[cfg(windows)]
    {
        // `mklink` reads `/` as the start of an option.
        let native = |path: &Path| path.to_str().unwrap().replace('/', "\\");
        let (to, at) = (native(&target), native(&link));
        ways.push(Box::new(move || {
            let made = std::process::Command::new("cmd")
                .args(["/d", "/c", "mklink", "/J", &at, &to])
                .output()
                .unwrap();
            assert!(made.status.success(), "{made:?}");
        }));
        if can_link(dir) {
            ways.push(Box::new(move || {
                std::os::windows::fs::symlink_dir(&target, &link).unwrap();
            }));
        }
    }
    #[cfg(unix)]
    ways.push(Box::new(move || {
        std::os::unix::fs::symlink(&target, &link).unwrap()
    }));
    ways
}

#[test]
fn a_link_to_a_directory_is_removed_like_a_file() {
    let dir = Dir::new();
    dir.write("target/file", "content");
    std::fs::create_dir(dir.path().join("tree")).unwrap();
    let mut scripts = vec![
        "rm tree/link",
        "rm -f tree/link",
        "rm -r tree/link",
        "find tree/link -delete",
    ];
    if can_link(&dir) {
        scripts.push("ln -sfT gone tree/link && rm tree/link");
    }
    for make in directory_links(&dir, "target", "tree/link") {
        for script in &scripts {
            make();
            assert!(dir.exists("tree/link"));
            ok(&dir.sh(script));
            assert!(!dir.exists("tree/link"), "{script}");
            assert_eq!(dir.read("target/file"), b"content", "{script}");
        }
        make();
        let out = dir.sh("yes n | rm -i tree/link");
        assert!(dir.exists("tree/link"), "{out:?}");
        ok(&dir.sh("rm -v tree/link >said && grep -q \"^removed 'tree\" said && rm said"));
        make();
        ok(&dir.sh("find tree -delete && mkdir tree"));
        assert_eq!(dir.read("target/file"), b"content");
    }
}

#[cfg(unix)]
fn set_mode(dir: &Dir, name: &str, mode: u32) {
    use std::os::unix::fs::PermissionsExt as _;
    let path = dir.path().join(name);
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(mode)).unwrap();
}

#[cfg(unix)]
#[test]
fn what_cannot_be_looked_at_is_an_error() {
    let dir = Dir::new();
    dir.write("ref", "x");
    dir.write("locked/secret", "x");
    set_mode(&dir, "locked", 0o000);
    if std::fs::read_dir(dir.path().join("locked")).is_ok() {
        set_mode(&dir, "locked", 0o755);
        eprintln!("skipped: this user reads everything");
        return;
    }
    // `-f` is silent about what is not there, not about what it cannot see.
    let forced = dir.sh("rm -f locked/secret");
    let plain = dir.sh("rm locked/secret");
    // The names can be read, the files cannot be examined.
    set_mode(&dir, "locked", 0o444);
    let found: Vec<_> = [
        "-size 1",
        "-newer ref",
        "-mtime 0",
        "-empty",
        "-perm 644",
        "-printf %s",
    ]
    .map(|test| (test, dir.sh(&format!("find locked/ -mindepth 1 {test}"))))
    .into();
    set_mode(&dir, "locked", 0o755);
    for out in [forced, plain] {
        assert_eq!(out.code, Some(1), "{out:?}");
        assert!(out.stderr.contains("Permission denied"), "{out:?}");
    }
    assert!(dir.exists("locked/secret"));
    for (test, out) in found {
        assert_eq!(out.code, Some(1), "{test}: {out:?}");
        assert!(!out.stderr.is_empty(), "{test}");
    }
}

/// Windows keeps no time of the last status change.
#[cfg(windows)]
#[test]
fn find_fails_when_it_cannot_test_a_file() {
    let dir = Dir::new();
    dir.write("f", "x");
    for test in ["-cmin -5", "-ctime 0", "-newercm f"] {
        let out = dir.sh(&format!("find f {test}"));
        assert_eq!(out.code, Some(1), "{test}: {out:?}");
        assert!(out.stderr.contains("time for"), "{test}: {out:?}");
    }
}

#[test]
fn mv_treats_a_link_to_nothing_as_a_file_that_is_there() {
    let dir = Dir::new();
    if !can_link(&dir) {
        return;
    }
    dir.write("f", "content");
    ok(&dir.sh("ln -s nowhere link"));
    dir.sh("mv -n f link");
    dir.sh("mv --update=none f link");
    dir.sh("touch -d @0 f && mv -u f link");
    assert_eq!(names(dir.path()), ["f", "link"]);
    assert_eq!(
        std::fs::read_link(dir.path().join("link")).unwrap(),
        Path::new("nowhere")
    );
    ok(&dir.sh("mv -b f link"));
    assert_eq!(dir.read("link"), b"content");
    assert_eq!(
        std::fs::read_link(dir.path().join("link~")).unwrap(),
        Path::new("nowhere")
    );
    ok(&dir.sh("mv -f link link~"));
    assert_eq!(names(dir.path()), ["link~"]);
    assert_eq!(dir.read("link~"), b"content");
}

#[test]
fn fd_reads_dates_in_the_time_zone_of_the_shell() {
    let dir = Dir::new();
    dir.write("f", "x");
    // Noon in Tokyo, 3 o'clock in UTC.
    ok(&dir.sh("touch -d @1577934000 f"));
    for (options, found) in [
        ("--changed-within '2020-01-02 11:00:00'", true),
        ("--changed-within '2020-01-02 13:00:00'", false),
        ("--changed-before '2020-01-02 11:00:00'", false),
        ("--changed-before '2020-01-02 13:00:00'", true),
        ("--changed-within 2020-01-02", true),
        ("--changed-before 2020-01-02", false),
        ("--changed-within 2020-01-02T02:00:00Z", true),
        ("--changed-within 2020-01-02T11:00:00+09:00", true),
        ("--changed-within 2020-01-02T04:00:00Z", false),
        ("--changed-within @1577934001", false),
    ] {
        let out = run(
            dir.path(),
            &format!("fd {options}"),
            json!({"TZ": "Asia/Tokyo"}),
            20_000,
        );
        let expected = if found { "f\n" } else { "" };
        assert_eq!(
            (out.stdout.as_str(), out.stderr.as_str()),
            (expected, ""),
            "{options}"
        );
    }
}

#[test]
fn backups_follow_the_variables_of_the_shell() {
    for command in ["cp -b", "mv -b", "ln -bf"] {
        for (variables, kept) in [
            ("SIMPLE_BACKUP_SUFFIX=.bak", "b.bak"),
            ("VERSION_CONTROL=numbered", "b.~1~"),
            ("VERSION_CONTROL=simple", "b~"),
        ] {
            let dir = Dir::new();
            dir.write("a", "new");
            dir.write("b", "old");
            ok(&dir.sh(&format!("export {variables}; {command} a b")));
            assert_eq!(dir.read(kept), b"old", "{variables} {command}");
            assert_eq!(dir.read("b"), b"new", "{variables} {command}");
        }
        let dir = Dir::new();
        dir.write("a", "new");
        dir.write("b", "old");
        failed(&dir.sh(&format!("export VERSION_CONTROL=nonsense; {command} a b")));
        assert_eq!(names(dir.path()), ["a", "b"], "{command}");
        assert_eq!(dir.read("b"), b"old", "{command}");
    }
}

/// Windows allows no `?` in a name; the rename and the copy tried after it both say so.
#[cfg(windows)]
#[test]
fn mv_names_the_cause_when_the_copy_fails() {
    let dir = Dir::new();
    dir.write("f", "content");
    let out = dir.sh("mv f 'a?b'");
    failed(&out);
    assert!(!out.stderr.contains("Permission denied"), "{out:?}");
    assert_eq!(dir.read("f"), b"content");
}

#[test]
fn cp_parents_takes_an_absolute_source() {
    use std::path::Component;

    let dir = Dir::new();
    dir.write("s/a/f", "content");
    std::fs::create_dir(dir.path().join("out")).unwrap();
    std::fs::create_dir(dir.path().join("all")).unwrap();
    ok(&dir.sh("cp --parents \"$PWD/s/a/f\" out && cp -r --parents \"$PWD/s\" all"));
    let below: std::path::PathBuf = dir
        .path()
        .components()
        .filter(|part| !matches!(part, Component::Prefix(_) | Component::RootDir))
        .collect();
    for root in ["out", "all"] {
        let copy = dir.path().join(root).join(&below).join("s/a/f");
        assert_eq!(
            std::fs::read(&copy).unwrap(),
            b"content",
            "{}",
            copy.display()
        );
    }
    let out = dir.sh("cp --parents -v s/a/f out");
    ok(&out);
    assert_eq!(dir.read("out/s/a/f"), b"content");
}

/// Names that are not UTF-8, which macOS refuses to store.
#[cfg(target_os = "linux")]
#[test]
fn names_that_are_not_text_reach_the_command_unchanged() {
    use std::os::unix::ffi::OsStrExt as _;

    let latin = std::ffi::OsStr::from_bytes(b"caf\xe9");
    for script in [
        "find w -type f -print0 | xargs -0 rm",
        "find w -type f | xargs rm",
        "find w -type f | xargs -I{} rm {}",
        "find w -type f -printf '%p\\0' | xargs -0 rm",
        "find w -type f -printf '%h/%f\\0' | xargs -0 rm",
        "find w -type f -print0 | find -files0-from - -delete",
        "find w/$'caf\\351' -delete",
        "find w -type f -exec rm {} +",
    ] {
        let dir = Dir::new();
        std::fs::create_dir(dir.path().join("w")).unwrap();
        std::fs::write(dir.path().join("w").join(latin), "x").unwrap();
        ok(&dir.sh(script));
        assert_eq!(names(&dir.path().join("w")), [""; 0], "{script}");
    }
    // The file a changed name would hit stays.
    let dir = Dir::new();
    std::fs::write(dir.path().join(latin), "x").unwrap();
    dir.write("caf\u{fffd}", "keep");
    ok(&dir.sh("printf 'caf\\351\\0' | xargs -0 rm"));
    assert_eq!(names(dir.path()), ["caf\u{fffd}"]);
    assert_eq!(dir.read("caf\u{fffd}"), b"keep");
    // An expression is text: a changed one could match or write something else.
    failed(&dir.sh("find . -name $'caf\\351'"));
}

#[cfg(windows)]
#[test]
fn names_that_are_not_text_are_reported() {
    let dir = Dir::new();
    dir.write("caf\u{fffd}", "keep");
    for script in [
        "printf 'caf\\351\\0' | xargs -0 rm",
        "printf 'caf\\351\\n' | xargs rm",
        "printf 'caf\\351\\n' | xargs -I{} rm {}",
        "printf 'caf\\351\\0' | find -files0-from - -delete",
    ] {
        let out = dir.sh(script);
        assert_eq!(out.code, Some(1), "{script}: {out:?}");
        assert!(out.stderr.contains("not valid UTF-8"), "{script}: {out:?}");
        assert_eq!(names(dir.path()), ["caf\u{fffd}"], "{script}");
    }
}

#[test]
fn xargs_replaces_every_place_marked() {
    let dir = Dir::new();
    let out = dir.sh("printf 'é x\\n' | xargs -I{} echo '{}-{}' '{' 'a{}b' '}{'");
    ok(&out);
    assert_eq!(out.stdout, "é x-é x { aé xb }{\n");
}

#[test]
fn ls_stat_and_find_agree_about_a_file() {
    let dir = Dir::new();
    dir.write("f", "abc");
    dir.write("big", vec![b'x'; 100_000]);
    dir.write("sub/x", "");
    for (one, other) in [
        ("ls -i f", "stat -c '%i %n' f"),
        ("ls -di sub", "stat -c '%i %n' sub"),
        ("ls -s --block-size=512 f", "stat -c '%b %n' f"),
        ("ls -s --block-size=512 big", "stat -c '%b %n' big"),
        ("ls -l f | cut -c1-10", "stat -c %A f"),
        ("ls -ld sub | cut -c1-10", "stat -c %A sub"),
        ("find f -printf '%M %m\\n'", "stat -c '%A %a' f"),
        (
            "find sub -maxdepth 0 -printf '%M %m\\n'",
            "stat -c '%A %a' sub",
        ),
        ("ls -l f | awk '{ print $3 }'", "stat -c %U f"),
    ] {
        let (one_out, other_out) = (dir.sh(one), dir.sh(other));
        ok(&one_out);
        ok(&other_out);
        assert_eq!(one_out.stdout, other_out.stdout, "{one} and {other}");
    }
    // `total` counts the blocks the entries take, not their bytes.
    let out = dir.sh("ls -s big | cut -d' ' -f1; ls -l big sub | grep total");
    ok(&out);
    let lines: Vec<_> = out.stdout.lines().collect();
    assert!(lines[0].parse::<u64>().unwrap() < 1000, "{out:?}");
    assert!(lines[1].starts_with("total "), "{out:?}");
}

/// `?` stands for what Windows does not have; the rest of the line is still printed.
#[cfg(windows)]
#[test]
fn find_printf_goes_on_after_a_value_windows_does_not_have() {
    let dir = Dir::new();
    dir.write("f", "abc");
    let out = dir.sh("find f -printf '%u %g %U %G %c %p %s\\n'");
    ok(&out);
    assert_eq!(out.stdout, "? ? ? ? ? f 3\n");
}

#[test]
fn stat_labels_its_values_as_gnu_stat_does() {
    let dir = Dir::new();
    dir.write("f", "abc");
    let out = dir.sh("stat f");
    ok(&out);
    let mut rest = out.stdout.as_str();
    for label in [
        "  File: f\n  Size: 3 ",
        "\tBlocks: ",
        " IO Block: ",
        " regular file\nDevice: ",
        "\tInode: ",
        "  Links: ",
        "\nAccess: (0",
        "Uid: (",
        "Gid: (",
        "\nAccess: ",
        "\nModify: ",
        "\nChange: ",
        "\n Birth: ",
    ] {
        let at = rest.find(label);
        assert!(at.is_some(), "{label:?} in {:?}", out.stdout);
        rest = &rest[at.unwrap() + label.len()..];
    }
}

#[test]
fn ls_lays_out_many_names_in_bounded_time() {
    let dir = Dir::new();
    dir.write("f", "");
    for option in ["-C", "-x"] {
        let script = format!("ls -d {option} -w 80 $(yes f | head -n 60000) | sort -u");
        let out = dir.sh(&script);
        ok(&out);
        // 27 names of one character and 26 separators of two fill 79 columns.
        let widest = out.stdout.lines().map(str::len).max();
        assert_eq!(widest, Some(79), "{option}");
    }
}

#[test]
fn ls_lists_a_directory_below_each_link_to_it() {
    let dir = Dir::new();
    if !can_link(&dir) {
        return;
    }
    dir.write("top/r/f", "");
    ok(&dir.sh("cd top && ln -s r one && ln -s r two"));
    let out = dir.sh("cd top && ls -LR");
    ok(&out);
    assert_eq!(
        out.stdout.replace('\\', "/"),
        ".:\none\nr\ntwo\n\n./one:\nf\n\n./r:\nf\n\n./two:\nf\n"
    );
    // A loop is still refused, everywhere it is met.
    ok(&dir.sh("cd top && ln -s .. r/up"));
    let out = dir.sh("cd top && ls -LR");
    assert_eq!(out.code, Some(2), "{out:?}");
    assert_eq!(
        out.stdout.replace('\\', "/"),
        ".:\none\nr\ntwo\n\n./one:\nf\nup\n\n./r:\nf\nup\n\n./two:\nf\nup\n"
    );
    let refusals = out
        .stderr
        .matches("not listing already-listed directory")
        .count();
    assert_eq!(refusals, 3, "{out:?}");
}

#[test]
fn fd_options_with_an_optional_value_leave_the_pattern_alone() {
    let dir = Dir::new();
    dir.write("f.txt", "");
    dir.write("other", "");
    for (script, expected) in [
        ("fd --strip-cwd-prefix f.txt", "f.txt\n"),
        ("fd --hyperlink f.txt", "f.txt\n"),
        ("fd --strip-cwd-prefix=always f.txt", "f.txt\n"),
        ("fd --strip-cwd-prefix=never f.txt", "./f.txt\n"),
        ("fd --hyperlink=never f.txt", "f.txt\n"),
    ] {
        let out = dir.sh(script);
        ok(&out);
        assert_eq!(out.stdout, expected, "{script}");
    }
}

#[test]
fn stat_terse_takes_a_name_with_a_percent_sign() {
    let dir = Dir::new();
    dir.write("x%y.txt", "abc");
    dir.write("f", "abc");
    ok(&dir.sh("touch -d '2021-03-05 01:02:03' f"));
    let out = dir.sh("stat -t 'x%y.txt'");
    ok(&out);
    assert!(out.stdout.starts_with("x%y.txt 3 "), "{out:?}");
    let out = dir.sh("stat -t 'x%y.txt' f");
    ok(&out);
    let names: Vec<_> = out
        .stdout
        .lines()
        .map(|line| line.split(' ').next().unwrap())
        .collect();
    assert_eq!(names, ["x%y.txt", "f"], "{out:?}");
    // The BSD forms are still read as such.
    let out = dir.sh("stat -t '%Y' -f '%Sm|%N' f");
    ok(&out);
    assert_eq!(out.stdout, "2021|f\n");
    let out = dir.sh("stat -t '<%Y>' f");
    ok(&out);
    assert!(out.stdout.contains("\"<2021>\""), "{out:?}");
}

#[test]
fn find_knows_the_names_of_the_extended_syntax() {
    let dir = Dir::new();
    dir.write("aab", "");
    dir.write("c", "");
    for kind in [
        "posix-extended",
        "posix-egrep",
        "egrep",
        "posix-awk",
        "gnu-awk",
        "awk",
    ] {
        let out = dir.sh(&format!("find . -regextype {kind} -regex '.*/(a+b|z)'"));
        ok(&out);
        assert_eq!(out.stdout, "./aab\n", "{kind}");
    }
    failed(&dir.sh("find . -regextype nonsense -regex a"));
}

#[test]
fn find_printf_pads_the_day_and_shows_every_permission_bit() {
    let dir = Dir::new();
    dir.write("f", "");
    let script = "touch -d '2021-03-05 01:02:03' f && find f -printf '%t|%Td\\n'";
    let out = run(dir.path(), script, json!({"TZ": "UTC"}), 20_000);
    ok(&out);
    assert_eq!(out.stdout, "Fri Mar  5 01:02:03.0000000000 2021|05\n");
    #[cfg(unix)]
    for mode in ["4755", "1700", "644", "0"] {
        let out = dir.sh(&format!("chmod {mode} f && find f -printf '%m'"));
        ok(&out);
        assert_eq!(out.stdout, mode);
    }
}
