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
fn rm_one_file_system_keeps_what_is_mounted_below() {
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
        &[
            "--ignored",
            "--exact",
            "rm_one_file_system_inside_a_mount_namespace",
        ],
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
