//! `grep`, `rg` and `find` against what GNU grep, ripgrep and GNU find do with the same files.
#![allow(missing_docs)]

mod common;

use std::fs::{File, FileTimes};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use common::{Dir, Out, run};
use serde_json::json;

/// The output lines of `script`, which must end with `code` and no message.
#[track_caller]
fn lines(dir: &Dir, script: &str, code: i64) -> Vec<String> {
    let out = dir.sh(script);
    assert_eq!(
        (out.code, out.stderr.as_str()),
        (Some(code), ""),
        "{script}"
    );
    out.stdout.lines().map(str::to_owned).collect()
}

/// `lines` in one string, in order of name.
#[track_caller]
fn sorted(dir: &Dir, script: &str, code: i64) -> String {
    let mut found = lines(dir, script, code);
    found.sort();
    found.join(" ")
}

fn set_modified(dir: &Dir, name: &str, time: SystemTime) {
    let file = File::options()
        .write(true)
        .open(dir.path().join(name))
        .unwrap();
    file.set_times(FileTimes::new().set_modified(time)).unwrap();
}

#[test]
fn grep_names_can_be_piped_to_other_commands() {
    let dir = Dir::new();
    dir.write("src/a/one.txt", "needle 1\n");
    dir.write("src/two.txt", "needle 2\n");
    dir.write("src/a/other.txt", "nothing\n");
    assert_eq!(
        lines(&dir, "grep -rl needle src", 0),
        ["src/a/one.txt", "src/two.txt"]
    );
    assert_eq!(
        lines(&dir, "grep -rl needle src | xargs cat", 0),
        ["needle 1", "needle 2"]
    );
    assert_eq!(
        lines(
            &dir,
            "grep -rl needle src/ | while read f; do cat \"$f\"; done",
            0
        ),
        ["needle 1", "needle 2"]
    );
    assert_eq!(
        lines(&dir, "grep -r 'needle 1' ./src", 0),
        ["./src/a/one.txt:needle 1"]
    );
}

#[test]
fn grep_runs_back_references() {
    let dir = Dir::new();
    dir.write(
        "f",
        "aa\nab\na1\nxyxy\nabab cc\n(a)\\1\nAa\naab\naa1\nfoo foo\nfoo food\n",
    );
    // Every output is that of GNU grep 3.0.
    for (args, expected) in [
        (r"'\(a\)\1'", "aa|aab|aa1"),
        (r"-x '\(a\)\1'", "aa"),
        (r"-w '\(a\)\1'", "aa"),
        (r"-ix '\(a\)\1'", "aa|Aa"),
        (r"'\(a\)\11'", "aa1"),
        (r"'\(..\)\1'", "xyxy|abab cc"),
        (r"-e '\(x\)y\1' -e '\(b\)a\1'", "xyxy|abab cc"),
        (r"'\<\(foo\) \1\>'", "foo foo"),
        (r"-o '\(o\)\1 f'", "oo f|oo f"),
        (r"-E '^(a|x)(b|y)\1\2'", "xyxy|abab cc"),
        (r"-E '([[:alpha:]])\1$'", "aa|abab cc|foo foo"),
        (r"-F '(a)\1'", r"(a)\1"),
    ] {
        let found = lines(&dir, &format!("grep {args} f"), 0);
        assert_eq!(found.join("|"), expected, "grep {args}");
    }
    assert!(lines(&dir, r"grep '\(z\)\1' f", 1).is_empty());
    let out = dir.sh(r"grep '\(a\)\2' f");
    assert_eq!(
        (out.code, out.stderr.as_str()),
        (Some(2), "grep: Invalid back reference\n")
    );
}

#[test]
fn grep_reads_utf8_where_no_variable_names_a_locale() {
    let dir = Dir::new();
    // The shell inherits the variables of the process that runs the tests.
    let unnamed = |script: &str| format!("unset LC_ALL LC_CTYPE LANG; {script}");
    dir.write("f", "Tiếng VIỆT\nđường\nệ\n");
    assert_eq!(
        lines(&dir, &unnamed("grep -i 'tiếng việt' f"), 0),
        ["Tiếng VIỆT"]
    );
    assert_eq!(lines(&dir, &unnamed("grep -i 'ĐƯỜNG' f"), 0), ["đường"]);
    assert_eq!(lines(&dir, &unnamed("grep -x . f"), 0), ["ệ"]);
    assert_eq!(lines(&dir, &unnamed("grep -x '[aệ]' f"), 0), ["ệ"]);
    // `ng` ends a word that starts with letters outside ASCII.
    assert!(lines(&dir, &unnamed("grep -w 'ng' f"), 1).is_empty());
    // The C locale, asked for, still reads bytes.
    assert_eq!(lines(&dir, &unnamed("LC_ALL=C grep -x ... f"), 0), ["ệ"]);
    assert!(lines(&dir, &unnamed("LC_ALL=C grep -x . f"), 1).is_empty());
}

#[test]
fn grep_leaves_out_a_directory_named_with_a_slash() {
    let dir = Dir::new();
    dir.write("node_modules/x.js", "hit\n");
    dir.write("src/node_modules/y.js", "hit\n");
    dir.write("src/[a/z.js", "hit\n");
    dir.write("src/a.js", "hit\n");
    let all = "src/[a/z.js src/a.js";
    for name in ["node_modules", "node_modules/", "node_modules//"] {
        assert_eq!(
            sorted(&dir, &format!("grep -rl hit --exclude-dir={name}"), 0),
            all
        );
    }
    // A malformed glob is plain text.
    let script = "grep -rl hit --exclude-dir=node_modules/ --exclude-dir='[a'";
    assert_eq!(sorted(&dir, script, 0), "src/a.js");
}

#[test]
fn grep_searches_the_working_directory_without_an_operand() {
    let dir = Dir::new();
    dir.write(".hidden/a", "hit\n");
    dir.write("sub/b", "hit\n");
    dir.write("c", "hit\n");
    assert_eq!(sorted(&dir, "grep -rl hit", 0), ".hidden/a c sub/b");
    assert_eq!(
        sorted(&dir, "grep -r hit --exclude-dir='.*'", 0),
        "c:hit sub/b:hit"
    );
    // The operand `.` keeps its prefix, and the rules read it.
    assert_eq!(sorted(&dir, "grep -rl hit .", 0), "./.hidden/a ./c ./sub/b");
    assert!(lines(&dir, "grep -rl hit --exclude-dir='.*' .", 1).is_empty());
}

#[test]
fn rg_reads_ignore_files_where_ripgrep_does() {
    let plain = Dir::new();
    plain.write(".gitignore", "a.txt\n");
    plain.write(".ignore", "i.txt\n");
    plain.write(".rgignore", "r.txt\n");
    let nested = Dir::new();
    nested.write(".git/HEAD", "");
    nested.write(".git/info/exclude", "e.txt\n");
    nested.write(".gitignore", "a.txt\n");
    nested.write(".ignore", "i.txt\n");
    nested.write("sub/.git/HEAD", "");
    for dir in [&plain, &nested] {
        for name in ["a", "b", "e", "i", "r"] {
            dir.write(&format!("{name}.txt"), "x\n");
            dir.write(&format!("sub/{name}.txt"), "x\n");
        }
    }
    nested.write("own", "b.txt\n");
    // Every list is that of ripgrep 15.2.0. `N` stands for `N.txt`. The globs outrank every file, the files
    // outrank `--ignore-file`.
    for (dir, args, expected) in [
        (&plain, "", "a b e sub/a sub/b sub/e"),
        (&plain, "--no-require-git", "b e sub/b sub/e"),
        (
            &plain,
            "--no-require-git --require-git",
            "a b e sub/a sub/b sub/e",
        ),
        (
            &plain,
            "--no-ignore-dot",
            "a b e i r sub/a sub/b sub/e sub/i sub/r",
        ),
        (
            &plain,
            "--no-ignore",
            "a b e i r sub/a sub/b sub/e sub/i sub/r",
        ),
        (&plain, "sub", "sub/a sub/b sub/e"),
        (
            &plain,
            "--no-ignore-parent sub",
            "sub/a sub/b sub/e sub/i sub/r",
        ),
        (&nested, "", "b r sub/a sub/b sub/e sub/r"),
        (
            &nested,
            "--no-ignore-vcs",
            "a b e r sub/a sub/b sub/e sub/r",
        ),
        (
            &nested,
            "--no-ignore-exclude",
            "b e r sub/a sub/b sub/e sub/r",
        ),
        (&nested, "--no-require-git", "b r sub/b sub/r"),
        (
            &nested,
            "--no-ignore --ignore-vcs",
            "b e i r sub/a sub/b sub/e sub/i sub/r",
        ),
        (
            &nested,
            "--no-ignore-vcs --ignore",
            "b r sub/a sub/b sub/e sub/r",
        ),
        (&nested, "sub", "sub/a sub/b sub/e sub/r"),
        (
            &nested,
            "--no-ignore-parent sub",
            "sub/a sub/b sub/e sub/i sub/r",
        ),
        (&nested, "--ignore-file own", "r sub/a sub/e sub/r"),
        (
            &nested,
            "--ignore-file own --no-ignore-files",
            "b r sub/a sub/b sub/e sub/r",
        ),
        (
            &nested,
            "-g '*.txt'",
            "a b e i r sub/a sub/b sub/e sub/i sub/r",
        ),
        (&nested, "-g '!b.txt' -g a.txt", "a sub/a"),
        (&nested, "-g '!b.txt'", "r sub/a sub/e sub/r"),
        (&nested, "-ttxt", "b r sub/a sub/b sub/e sub/r"),
    ] {
        let found = sorted(dir, &format!("rg --files {args} | grep txt"), 0);
        assert_eq!(found.replace(".txt", ""), expected, "rg --files {args}");
    }
}

#[test]
fn rg_shows_the_hidden_files_ripgrep_shows() {
    let dir = Dir::new();
    for name in [".shown.txt", ".e.txt", ".env", ".git/x.txt", "k.txt"] {
        dir.write(name, "x\n");
    }
    dir.write(".ignore", "!.shown.txt\n!k.txt\n");
    dir.write("own", "k.txt\n");
    // Every list is that of ripgrep 15.2.0.
    for (args, expected) in [
        ("", ".shown.txt k.txt own"),
        ("--ignore-file own", ".shown.txt k.txt own"),
        ("-g .env", ".env"),
        ("-ttxt", ".e.txt .shown.txt k.txt"),
        (
            "--hidden",
            ".e.txt .env .git/x.txt .ignore .shown.txt k.txt own",
        ),
        ("-uu -g '!.git'", ".e.txt .env .ignore .shown.txt k.txt own"),
    ] {
        let found = sorted(&dir, &format!("rg --files {args}"), 0);
        assert_eq!(found, expected, "rg --files {args}");
    }
    assert!(lines(&dir, "rg --files -g '.git/**'", 1).is_empty());
}

#[test]
fn rg_sorts_by_file_times() {
    let dir = Dir::new();
    let base = UNIX_EPOCH + Duration::from_secs(1_700_000_000);
    for (name, age) in [("d/a", 3), ("d/b", 1), ("d/e", 4), ("c", 2)] {
        dir.write(name, "hit\n");
        set_modified(&dir, name, base - Duration::from_secs(age));
    }
    let order = |args: &str| lines(&dir, &format!("rg {args}"), 0).join(" ");
    assert_eq!(order("--files --sort modified"), "d/e d/a c d/b");
    assert_eq!(order("--files --sortr modified"), "d/b c d/a d/e");
    assert_eq!(order("-l hit --sort modified"), "d/e d/a c d/b");
    // One order over all operands.
    assert_eq!(order("-l hit --sortr modified d c"), "d/b c d/a d/e");
    assert_eq!(order("--files --sort path"), "c d/a d/b d/e");
    assert_eq!(order("--files --sortr path"), "d/e d/b d/a c");
    assert_eq!(
        order("--files --sortr modified --sort path"),
        "c d/a d/b d/e"
    );
    assert_eq!(order("--files --sort none"), "c d/a d/b d/e");
    for key in ["accessed", "created"] {
        assert_eq!(
            sorted(&dir, &format!("rg --files --sort {key}"), 0),
            "c d/a d/b d/e"
        );
    }
    for script in ["rg --files --sort size", "rg hit --sortr modifed"] {
        let out = dir.sh(script);
        assert_eq!((out.code, out.stdout.as_str()), (Some(2), ""), "{script}");
        assert!(out.stderr.contains("modified"), "{}", out.stderr);
    }
}

#[test]
fn find_measures_days_from_midnight_under_daystart() {
    const HOUR: i64 = 3600;
    const DAY: i64 = 24 * HOUR;
    let dir = Dir::new();
    // A zone where it is past noon now, so that no midnight passes during the test.
    let now = SystemTime::now().duration_since(UNIX_EPOCH).unwrap();
    let now = i64::try_from(now.as_secs()).unwrap();
    let ahead = 12 - now % DAY / HOUR;
    let midnight = (now + ahead * HOUR) / DAY * DAY - ahead * HOUR;
    let zone = format!("Etc/GMT{:+}", -ahead);
    for (name, seconds) in [
        ("tomorrow", DAY + HOUR),
        ("evening", DAY - 90),
        ("morning", 1),
        ("midnight", 0),
        ("yesterday-late", -1),
        ("yesterday-early", 1 - DAY),
        ("before", -DAY - 2),
    ] {
        dir.write(name, "");
        let time = u64::try_from(midnight + seconds).unwrap();
        set_modified(&dir, name, UNIX_EPOCH + Duration::from_secs(time));
    }
    // Every list is that of GNU find 4.11.0.
    for (test, expected) in [
        ("-mtime 0", "evening morning"),
        ("-mtime 1", "midnight yesterday-early yesterday-late"),
        ("-mtime -1", "evening midnight morning tomorrow"),
        ("-mtime +0", "before yesterday-early yesterday-late"),
        ("-mtime +1", "before"),
        ("-mmin 2", "evening"),
        ("-mmin -2", "evening tomorrow"),
        ("-mmin 1440", "morning"),
        ("-mmin +1440", "before yesterday-early yesterday-late"),
    ] {
        let script = format!("find * -type f -daystart {test}");
        let Out {
            stdout,
            stderr,
            code,
            ..
        } = run(dir.path(), &script, json!({ "TZ": zone }), 20_000);
        assert_eq!((code, stderr.as_str()), (Some(0), ""), "{script}");
        let mut found: Vec<_> = stdout.lines().collect();
        found.sort_unstable();
        assert_eq!(found.join(" "), expected, "{script}");
    }
}

#[test]
fn find_counts_a_begun_minute_as_a_whole_one() {
    let dir = Dir::new();
    let now = SystemTime::now();
    for (name, seconds) in [("s30", 30), ("s90", 90), ("s150", 150)] {
        dir.write(name, "");
        set_modified(&dir, name, now - Duration::from_secs(seconds));
    }
    // Every list is that of GNU find 4.11.0.
    for (test, expected) in [
        ("-mmin 1", "s30"),
        ("-mmin 2", "s90"),
        ("-mmin -2", "s30 s90"),
        ("-mmin +1", "s150 s90"),
        ("-mmin +2", "s150"),
    ] {
        let script = format!("find * -type f {test}");
        assert_eq!(sorted(&dir, &script, 0), expected, "{script}");
    }
}

/// `(arguments, exit status, stdout)`, as ripgrep 15.2 gives them.
#[test]
fn rg_lays_out_its_output_as_ripgrep_does() {
    let dir = Dir::new();
    dir.write("a.txt", "l1\nx foo a\nl2 bar\nl4 foo foo\nl5\nl6\nl7 foo\n");
    dir.write("b.txt", "k1\nk2 foo\nk3\nk4\n");
    dir.write("none.txt", "none\n");
    dir.write(
        "long.txt",
        "aaaaaaaaaafoobbbbbbbbbbbbbbbbbfoocc\nshort foo\n",
    );
    dir.write("wide.txt", "éééé foo\n");
    let mut failed = Vec::new();
    for (args, code, stdout) in [
        (r#"-nU 'foo a\nl2' a.txt"#, 0, "2:x foo a\n3:l2 bar\n"),
        (
            r#"-U 'foo a\nl2' a.txt b.txt"#,
            0,
            "a.txt:x foo a\na.txt:l2 bar\n",
        ),
        (
            r#"-nU --column -b 'foo a\nl2' a.txt"#,
            0,
            "2:3:3:x foo a\n3:3:11:l2 bar\n",
        ),
        (
            r#"-nUo --column -b 'foo a\nl2' a.txt b.txt"#,
            0,
            "a.txt:2:3:5:foo a\na.txt:3:3:5:l2\n",
        ),
        (
            r#"-nU -C1 'foo a\nl2' a.txt"#,
            0,
            "1-l1\n2:x foo a\n3:l2 bar\n4-l4 foo foo\n",
        ),
        (r#"-cU 'foo a\nl2' a.txt"#, 0, "1\n"),
        (
            r#"-nUv 'foo a\nl2' a.txt"#,
            0,
            "1:l1\n4:l4 foo foo\n5:l5\n6:l6\n7:l7 foo\n",
        ),
        (
            r#"-nU --vimgrep '(?s)a.l2 bar.l4 f' a.txt"#,
            0,
            "a.txt:2:7:x foo a\n",
        ),
        (
            r#"-U --vimgrep '(?s)foo.*?l' a.txt"#,
            0,
            "a.txt:2:3:x foo a\na.txt:4:4:l4 foo foo\n",
        ),
        (r#"-nU -r X 'foo a\nl2' a.txt"#, 0, "2:x X bar\n"),
        (
            r#"-nUo -r 'X${0}Y' 'foo a\nl2' a.txt"#,
            0,
            "2:Xfoo a\n3:l2Y\n",
        ),
        (r#"-nUo '\n+l' a.txt"#, 0, "3:l\n4:l\n5:l\n6:l\n7:l\n"),
        (r#"-nU 'foo\n' a.txt"#, 0, "4:l4 foo foo\n7:l7 foo\n"),
        (
            r#"-nU -M 5 'foo a\nl2' a.txt"#,
            0,
            "2:[Omitted long matching line]\n3:[Omitted long matching line]\n",
        ),
        (
            r#"-nU -M 5 --max-columns-preview --column 'foo a\nl2' a.txt"#,
            0,
            "2:3:x foo [... 0 more matches]\n3:3:l2 ba [... 0 more matches]\n",
        ),
        (
            r#"--column -C1 foo a.txt"#,
            0,
            "1-l1\n2:3:x foo a\n3-l2 bar\n4:4:l4 foo foo\n5-l5\n6-l6\n7:4:l7 foo\n",
        ),
        (
            r#"--column -v foo a.txt"#,
            0,
            "1:l1\n3:l2 bar\n5:l5\n6:l6\n",
        ),
        (
            r#"--column -v -C1 foo a.txt"#,
            0,
            "1:l1\n2-3-x foo a\n3:l2 bar\n4-4-l4 foo foo\n5:l5\n6:l6\n7-4-l7 foo\n",
        ),
        (
            r#"--column -nv -A1 -r Z foo a.txt"#,
            0,
            "1:l1\n2-3-x Z a\n3:l2 bar\n4-4-l4 Z Z\n5:l5\n6:l6\n7-4-l7 Z\n",
        ),
        (
            r#"--column --passthru foo a.txt"#,
            0,
            "1-l1\n2:3:x foo a\n3-l2 bar\n4:4:l4 foo foo\n5-l5\n6-l6\n7:4:l7 foo\n",
        ),
        (
            r#"--column 'x*' b.txt"#,
            0,
            "1:1:k1\n2:1:k2 foo\n3:1:k3\n4:1:k4\n",
        ),
        (
            r#"-no 'k*' b.txt"#,
            0,
            "1:k\n1:\n2:k\n2:\n2:\n2:\n2:\n2:\n3:k\n3:\n4:k\n4:\n",
        ),
        (
            r#"-no -r '<$0>' 'k*' b.txt"#,
            0,
            "1:<k>\n1:<>\n2:<k>\n2:<>\n2:<>\n2:<>\n2:<>\n2:<>\n3:<k>\n3:<>\n4:<k>\n4:<>\n",
        ),
        (
            r#"-A1 foo a.txt b.txt none.txt"#,
            0,
            "a.txt:x foo a\na.txt-l2 bar\na.txt:l4 foo foo\na.txt-l5\n--\na.txt:l7 foo\n--\nb.txt:k2 foo\nb.txt-k3\n",
        ),
        (
            r#"-A0 foo a.txt b.txt"#,
            0,
            "a.txt:x foo a\na.txt:l4 foo foo\na.txt:l7 foo\nb.txt:k2 foo\n",
        ),
        (r#"-c -A1 foo a.txt b.txt"#, 0, "a.txt:3\nb.txt:1\n"),
        (r#"-l -A1 foo a.txt b.txt"#, 0, "a.txt\nb.txt\n"),
        (
            r#"--passthru foo b.txt none.txt"#,
            0,
            "b.txt-k1\nb.txt:k2 foo\nb.txt-k3\nb.txt-k4\nnone.txt-none\n",
        ),
        (
            r#"--null-data -A1 foo a.txt b.txt"#,
            0,
            "a.txt:l1\nx foo a\nl2 bar\nl4 foo foo\nl5\nl6\nl7 foo\n\0--\0b.txt:k1\nk2 foo\nk3\nk4\n\0",
        ),
        (
            r#"-o -A1 foo a.txt b.txt"#,
            0,
            "a.txt:foo\na.txt-l2 bar\na.txt:foo\na.txt:foo\na.txt-l5\n--\na.txt:foo\n--\nb.txt:foo\nb.txt-k3\n",
        ),
        (
            r#"-on -C1 foo a.txt b.txt"#,
            0,
            "a.txt-1-l1\na.txt:2:foo\na.txt-3-l2 bar\na.txt:4:foo\na.txt:4:foo\na.txt-5-l5\na.txt-6-l6\na.txt:7:foo\n--\nb.txt-1-k1\nb.txt:2:foo\nb.txt-3-k3\n",
        ),
        (r#"-vo foo a.txt"#, 0, "l1\nl2 bar\nl5\nl6\n"),
        (
            r#"-vo -n -A1 foo a.txt"#,
            0,
            "1:l1\n2-foo\n3:l2 bar\n4-foo\n4-foo\n5:l5\n6:l6\n7-foo\n",
        ),
        (
            r#"--vimgrep foo a.txt"#,
            0,
            "a.txt:2:3:x foo a\na.txt:4:4:l4 foo foo\na.txt:4:8:l4 foo foo\na.txt:7:4:l7 foo\n",
        ),
        (
            r#"--vimgrep -I foo a.txt"#,
            0,
            "2:3:x foo a\n4:4:l4 foo foo\n4:8:l4 foo foo\n7:4:l7 foo\n",
        ),
        (
            r#"--vimgrep -C1 foo a.txt b.txt"#,
            0,
            "a.txt-1-l1\na.txt:2:3:x foo a\na.txt-3-l2 bar\na.txt:4:4:l4 foo foo\na.txt:4:8:l4 foo foo\na.txt-5-l5\na.txt-6-l6\na.txt:7:4:l7 foo\n--\nb.txt-1-k1\nb.txt:2:4:k2 foo\nb.txt-3-k3\n",
        ),
        (
            r#"--vimgrep -v foo a.txt"#,
            0,
            "a.txt:1:l1\na.txt:3:l2 bar\na.txt:5:l5\na.txt:6:l6\n",
        ),
        (
            r#"--vimgrep -o foo a.txt"#,
            0,
            "a.txt:2:3:foo\na.txt:4:4:foo\na.txt:4:8:foo\na.txt:7:4:foo\n",
        ),
        (
            r#"--vimgrep -r ZZZZ foo a.txt"#,
            0,
            "a.txt:2:3:x ZZZZ a\na.txt:4:4:l4 ZZZZ ZZZZ\na.txt:4:9:l4 ZZZZ ZZZZ\na.txt:7:4:l7 ZZZZ\n",
        ),
        (
            r#"--column -o -r Z foo a.txt"#,
            0,
            "2:3:Z\n4:4:Z\n4:6:Z\n7:4:Z\n",
        ),
        (r#"--count-matches foo a.txt"#, 0, "4\n"),
        (r#"-v --count-matches foo a.txt"#, 0, "4\n"),
        (r#"-co foo a.txt"#, 0, "4\n"),
        (
            r#"-M 7 foo a.txt"#,
            0,
            "[Omitted long matching line]\n[Omitted long matching line]\nl7 foo\n",
        ),
        (
            r#"-M 7 --column foo a.txt"#,
            0,
            "2:3:[Omitted long line with 1 matches]\n4:4:[Omitted long line with 2 matches]\n7:4:l7 foo\n",
        ),
        (
            r#"-M 12 --column foo long.txt"#,
            0,
            "1:11:[Omitted long line with 2 matches]\n2:7:short foo\n",
        ),
        (
            r#"-M 7 --max-columns-preview foo a.txt"#,
            0,
            "x foo a [... omitted end of long line]\nl4 foo  [... omitted end of long line]\nl7 foo\n",
        ),
        (
            r#"-M 6 --max-columns-preview --column foo a.txt"#,
            0,
            "2:3:x foo  [... 0 more matches]\n4:4:l4 foo [... 1 more match]\n7:4:l7 foo [... 0 more matches]\n",
        ),
        (
            r#"-M 3 --max-columns-preview foo wide.txt"#,
            0,
            "ééé [... omitted end of long line]\n",
        ),
        (
            r#"-M 1 -A1 foo a.txt"#,
            0,
            "[Omitted long matching line]\n[Omitted long context line]\n[Omitted long matching line]\n[Omitted long context line]\n--\n[Omitted long matching line]\n",
        ),
        (
            r#"-M 5 --max-columns-preview -r ZZ foo long.txt"#,
            0,
            "aaaaa [... 2 more matches]\nshort [... 1 more match]\n",
        ),
        (
            r#"-M 2 -o foo a.txt"#,
            0,
            "[Omitted long matching line]\n[Omitted long matching line]\n[Omitted long matching line]\n[Omitted long matching line]\n",
        ),
        (r#"-M 3 -o foo a.txt"#, 0, "foo\nfoo\nfoo\nfoo\n"),
        (
            r#"-M 8 --vimgrep foo long.txt"#,
            0,
            "long.txt:1:11:[Omitted long line with 2 matches]\nlong.txt:1:31:[Omitted long line with 2 matches]\nlong.txt:2:7:[Omitted long line with 1 matches]\n",
        ),
        (
            r#"-M 8 --max-columns-preview --vimgrep foo long.txt"#,
            0,
            "long.txt:1:11:aaaaaaaa [... 2 more matches]\nlong.txt:1:31:aaaaaaaa [... 2 more matches]\nlong.txt:2:7:short fo [... 0 more matches]\n",
        ),
        (
            r#"--trim -M 4 --max-columns-preview foo a.txt"#,
            0,
            "x fo [... omitted end of long line]\nl4 f [... omitted end of long line]\nl7 f [... omitted end of long line]\n",
        ),
        (r#"-lI foo a.txt b.txt"#, 0, "a.txt\nb.txt\n"),
        (r#"-cI foo a.txt b.txt"#, 0, "3\n1\n"),
        (r#"--files-without-match foo none.txt"#, 0, "none.txt\n"),
        (r#"--files-without-match foo a.txt"#, 1, ""),
        (
            r#"--files-without-match foo a.txt none.txt"#,
            0,
            "none.txt\n",
        ),
        (r#"--files-without-match -q foo none.txt"#, 0, ""),
        (r#"--files-without-match -q foo a.txt"#, 1, ""),
        (r#"-q --files a.txt"#, 0, ""),
        (r#"-l -q foo a.txt"#, 0, ""),
    ] {
        let out = dir.sh(&format!("rg --sort path {args}"));
        if (out.code, out.stdout.as_str(), out.stderr.as_str()) != (Some(code), stdout, "") {
            failed.push(format!(
                "rg {args}\nexpected {code} {stdout:?}\ngot {:?} {:?} {}",
                out.code, out.stdout, out.stderr
            ));
        }
    }
    assert!(failed.is_empty(), "{}", failed.join("\n\n"));
}

/// GNU grep takes a repetition with nothing before it, which sed refuses.
#[test]
fn grep_e_ignores_a_repetition_of_nothing() {
    let dir = Dir::new();
    dir.write("f", "ab\n*ab\nb\nc\n");
    for (pattern, stdout) in [
        ("*b", "ab\n*ab\nb\n"),
        ("^*ab", "ab\n*ab\n"),
        ("c|*b", "ab\n*ab\nb\nc\n"),
        ("(^+ab)", "ab\n"),
        ("ab$*", "ab\n*ab\n"),
        ("{1}c", "c\n"),
        ("**a?b", "ab\n*ab\nb\n"),
    ] {
        let out = dir.sh(&format!("grep -E '{pattern}' f"));
        assert_eq!(
            (out.code, out.stdout.as_str()),
            (Some(0), stdout),
            "{pattern}"
        );
        if pattern.starts_with('*') {
            let out = dir.sh(&format!("sed -E 's/{pattern}/X/' f"));
            assert_eq!((out.code, out.stdout.as_str()), (Some(1), ""), "{pattern}");
        }
    }
}

/// A pattern whose bytes are no UTF-8 matches those bytes only.
#[test]
fn grep_matches_the_raw_bytes_of_a_pattern() {
    let dir = Dir::new();
    dir.write("f", b"a\xffb\na\xfeb\na\xef\xbf\xbdb\n");
    dir.write("raw", b"a\xff\n");
    dir.write("dot", b"\xfe.\n");
    dir.write("set", b"[\xff]\n");
    let mut cases = vec![
        ("grep -anF -f raw f | cut -d: -f1", "1\n"),
        ("grep -an -f raw f | cut -d: -f1", "1\n"),
        ("grep -anE -f dot f | cut -d: -f1", "2\n"),
        ("grep -acv -f raw f", "2\n"),
    ];
    // The arguments of a command on Windows are Unicode.
    if cfg!(unix) {
        cases.push((r"grep -anF $'a\xff' f | cut -d: -f1", "1\n"));
        cases.push((r"grep -an -e $'\xfeb' f | cut -d: -f1", "2\n"));
    }
    for (script, stdout) in cases {
        let out = dir.sh(script);
        assert_eq!(
            (out.stdout.as_str(), out.stderr.as_str()),
            (stdout, ""),
            "{script}"
        );
    }
    let out = dir.sh("grep -a -f set f");
    assert_eq!((out.code, out.stdout.as_str()), (Some(2), ""), "{out:?}");
    assert!(out.stderr.starts_with("grep: "), "{out:?}");
}
