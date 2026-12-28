//! `sed` address ranges and `cat` reading its own output, against what the GNU tools do.
#![allow(missing_docs)]

mod common;

use common::{Dir, Out};

/// Runs `sed` with `args` over `files` (named `f1`, `f2`, …) and returns its output.
#[track_caller]
fn sed(args: &str, files: &[&str]) -> String {
    let dir = Dir::new();
    let mut script = format!("sed {args}");
    for (i, text) in files.iter().enumerate() {
        let name = format!("f{}", i + 1);
        dir.write(&name, text);
        script.push(' ');
        script.push_str(&name);
    }
    let out = dir.sh(&script);
    assert_eq!((out.code, out.stderr.as_str()), (Some(0), ""), "{script}");
    out.stdout
}

/// The lines `1` to `n`.
fn lines(n: usize) -> String {
    (1..=n).map(|i| format!("{i}\n")).collect()
}

/// `(arguments, output)` over the lines `1` to `n`, both written with blanks for newlines. Every output is that of GNU
/// sed 4.9.
#[track_caller]
fn check(n: usize, cases: &[(&str, &str)]) {
    for (args, expected) in cases {
        let out = sed(args, &[&lines(n)]);
        let words: Vec<_> = out.lines().collect();
        assert_eq!(words.join(" "), *expected, "sed {args}");
    }
}

#[test]
fn sed_change_writes_its_text_at_the_end_of_every_kind_of_range() {
    check(
        5,
        &[
            ("'2,3c X'", "1 X 4 5"),
            ("'2,5c X'", "1 X"),
            ("'2,+1c X'", "1 X 4 5"),
            ("'/2/,+1c X'", "1 X 4 5"),
            ("'2,~4c X'", "1 X 5"),
            ("'2,/3/c X'", "1 X 4 5"),
            ("'0,/1/c X'", "X 2 3 4 5"),
            ("'2,$c X'", "1 X"),
            ("'$,$c X'", "1 2 3 4 X"),
            ("'$,2c X'", "1 2 3 4 X"),
            // One line: the end is not after the start.
            ("'4,2c X'", "1 2 3 X 5"),
            ("'4,4c X'", "1 2 3 X 5"),
            ("'4,+0c X'", "1 2 3 X 5"),
            ("'4,~0c X'", "1 2 3 X 5"),
            ("'2~2c X'", "1 X 3 X 5"),
            ("'2,3!c X'", "X 2 3 X X"),
            ("'2,+1!c X'", "X 2 3 X X"),
            ("'3,$!c X'", "X X 3 4 5"),
            ("-n '2,3c X'", "X"),
        ],
    );
    check(
        9,
        &[
            ("'3,~4c X'", "1 2 X 5 6 7 8 9"),
            ("'/4/,~4c X'", "1 2 3 X 9"),
        ],
    );
}

#[test]
fn sed_change_in_a_block_looks_at_its_own_range() {
    check(
        5,
        &[
            ("'1!{2,3c X\n}'", "1 X 4 5"),
            ("'2,4{3,4c X\n}'", "1 2 X 5"),
            ("'1,4{2,4{2,3c X\n}}'", "1 X 4 5"),
            ("'2,3{c X\n}'", "1 X X 4 5"),
            ("'2,3{3!c X\n}'", "1 X 3 4 5"),
            ("'1,2c X\n4,5c Y'", "X 3 Y"),
            // A range that ended before is no end of this one.
            ("'2,/3/d;4,5c X'", "1 X"),
            ("'1,1p;2,4c X'", "1 1 X 5"),
        ],
    );
}

#[test]
fn sed_ranges_select_the_same_lines_for_other_commands() {
    check(
        5,
        &[
            ("'2,3d'", "1 4 5"),
            ("'2,+1d'", "1 4 5"),
            ("'2,~4d'", "1 5"),
            ("'3,$d'", "1 2"),
            ("'4,2d'", "1 2 3 5"),
            ("-n '2,3p'", "2 3"),
            ("-n '2,+1!p'", "1 4 5"),
            ("-n '2,1!p'", "1 3 4 5"),
            ("-n '1!{2,~4{p}}'", "2 3 4"),
            ("'2,+1i X'", "1 X 2 X 3 4 5"),
            ("'2,3a X'", "1 2 X 3 X 4 5"),
            ("'2,3!a X'", "1 X 2 3 4 X 5 X"),
        ],
    );
    check(
        14,
        &[
            ("-n '4,~4p'", "4 5 6 7 8"),
            ("-n '/4/,~4p'", "4 5 6 7 8 14"),
            ("-n '4,~1p'", "4 5"),
        ],
    );
}

#[test]
fn sed_range_can_start_again_on_the_line_after_its_end() {
    let text = "a\nb\na\nb\na\nc\nd\n";
    assert_eq!(sed("-n '/a/,+1p'", &[text]), "a\nb\na\nb\na\nc\n");
    assert_eq!(sed("'/a/,+1c X'", &["a\na\na\na\nb\n"]), "X\nX\nb\n");
    assert_eq!(sed("'/a/,2c X'", &["a\nb\na\nc\n"]), "X\nX\nc\n");
    assert_eq!(sed("-n '/a/,~2p'", &["a\nb\na\nb\nc\n"]), "a\nb\na\nb\n");
}

#[test]
fn sed_range_whose_end_was_read_past_is_over() {
    check(
        12,
        &[
            // `N` reads the lines 2 to 4: the first check after the end is on line 5.
            ("-n '1,+1{=;/^1$/{N;N;N}}'", "1 5"),
            ("-n '1,~2{=;/^1$/{N;N;N}}'", "1 5"),
            ("-n '1,2{=;/^1$/{N;N;N}}'", "1"),
            ("-n '/^[1578]/,+1{=;/^1$/{N;N;N}}'", "1 5 7 8 10 11 12"),
            ("-n '/^[156789]/,2{=;/^1$/{N;N;N}}'", "1 6 7 8 9 10 11 12"),
        ],
    );
    check(
        9,
        &[
            ("'4b;/2/,+2c X'", "1 4 X 6 7 8 9"),
            ("'4b;2,4c X'", "1 4 5 6 7 8 9"),
        ],
    );
    // `D` runs the script again on the last line of the range.
    check(5, &[("-n '2,3=;3{/x/!{s/^/x\\nx/;D}}'", "2 3")]);
    check(4, &[("'n;2,3c X'", "1 3 4")]);
}

/// A line number starts its range on the first line checked at or after it, once.
#[test]
fn sed_range_starts_after_a_line_another_command_took() {
    check(
        9,
        &[
            ("-n -e 2d -e '2,4p'", "3 4"),
            ("-n -e 2d -e '2,3p'", "3"),
            ("-n -e '2,5d' -e '2,5p'", ""),
            ("-n -e '2,5d' -e '2,7p'", "6 7"),
            ("-n -e 2d -e '2,2p'", ""),
            ("-n -e 3d -e '3,2p'", ""),
            ("-n -e 2d -e '2,+2p'", "3 4 5"),
            ("-n -e 2d -e '2,+0p'", "3"),
            ("-n -e '2,5d' -e '2,~4p'", "6 7 8"),
            ("-n -e 2d -e '2,/5/p'", "3 4 5"),
            ("-n -e 2d -e '2,/3/p'", "3 4 5 6 7 8 9"),
            ("-n -e 8d -e '8,$p'", "9"),
            ("-n -e 2d -e '2,4!p'", "1 5 6 7 8 9"),
            ("-e 2d -e '2,4c X'", "1 X 5 6 7 8 9"),
            ("-n -e 2d -e 2p", ""),
            ("-n -e 1n -e '1,3p'", "2 3"),
            // A step is no range: the lines before it do not matter.
            ("-n -e 2d -e '2~3p'", "5 8"),
            ("-e 2d -e '2~3c X'", "1 3 4 X 6 7 X 9"),
            // `D` runs the script again on the line that was the whole range.
            ("-n '2,+0{=;/x/!{s/^/x\\nx/;D}}'", "2"),
            ("-n '/2/,+0{=;/x/!{s/^/x\\nx/;D}}'", "2 2"),
        ],
    );
    let files = ["1\n2\n3\n", "4\n5\n6\n"];
    assert_eq!(sed("-s -n -e 2d -e '2,3p'", &files), "3\n6\n");
    assert_eq!(sed("-n -e 2d -e '2,/6/p'", &files), "3\n4\n5\n6\n");
    // Adjacent blocks: each start opens a range of its own.
    let blocks = "#a\n1\n#b\n2\nend\n";
    assert_eq!(sed("'/^#/,+1d'", &[blocks]), "end\n");
    assert_eq!(sed("-e '/^#/d' -e '1,3d'", &["#\nx\ny\nz\n"]), "z\n");
}

#[test]
fn sed_ranges_over_several_files() {
    let files = ["1\n2\n3\n", "4\n5\n6\n"];
    for (args, expected) in [
        ("'2,3c X'", "1\nX\n4\n5\n6\n"),
        ("'2,5c X'", "1\nX\n6\n"),
        ("'3,+1c X'", "1\n2\nX\n5\n6\n"),
        ("'2,~4c X'", "1\nX\n5\n6\n"),
        ("'2,$c X'", "1\nX\n"),
        ("'1,/6/c X'", "X\n"),
        ("-s '2,3c X'", "1\nX\n4\nX\n"),
        ("-s '2,+1c X'", "1\nX\n4\nX\n"),
        ("-s '2,$c X'", "1\nX\n4\nX\n"),
        ("-s '1,2c X'", "X\n3\nX\n6\n"),
        ("-s -n '2,3p'", "2\n3\n5\n6\n"),
    ] {
        assert_eq!(sed(args, &files), expected, "sed {args}");
    }
}

#[test]
fn sed_ranges_keep_line_endings() {
    let crlf = "a\r\nb\r\nc\r\nd";
    assert_eq!(sed("'2,3c X'", &[crlf]), "a\r\nX\nd");
    assert_eq!(sed("'2,+1d'", &[crlf]), "a\r\nd");
    assert_eq!(sed("-n '3,4p'", &[crlf]), "c\r\nd");
    assert_eq!(sed("'3,4c X'", &[crlf]), "a\r\nb\r\nX\n");
    assert_eq!(sed("'2,3i X'", &["1\n2\n3"]), "1\nX\n2\nX\n3");
    assert_eq!(sed("'1,2c X'", &["1\n2\n3"]), "X\n3");
}

#[test]
fn sed_in_place_change_keeps_the_new_text() {
    let dir = Dir::new();
    for (script, first, second) in [
        ("2,3c new", "1\nnew\n4\n", "a\r\nnew\nd"),
        ("/[2b]/,+1c new", "1\nnew\n4\n", "a\r\nnew\nd"),
        ("2,~4c new", "1\nnew\n", "a\r\nnew\n"),
    ] {
        dir.write("f1", lines(4));
        dir.write("f2", "a\r\nb\r\nc\r\nd");
        let out = dir.sh(&format!("sed -i '{script}' f1 f2"));
        assert_eq!(
            (out.code, out.stdout.as_str(), out.stderr.as_str()),
            (Some(0), "", ""),
            "{script}"
        );
        assert_eq!(dir.read("f1"), first.as_bytes(), "{script}");
        assert_eq!(dir.read("f2"), second.as_bytes(), "{script}");
    }
}

/// Runs each `(script, stdout)` in a directory of its own; every output is that of GNU sed 4.9.
#[track_caller]
fn check_scripts(cases: &[(&str, &str)]) {
    for (script, stdout) in cases {
        let out = Dir::new().sh(script);
        assert_eq!(
            (out.code, out.stdout.as_str(), out.stderr.as_str()),
            (Some(0), *stdout, ""),
            "{script}"
        );
    }
}

#[test]
fn sed_step_is_one_address() {
    check_scripts(&[
        (r#"seq 9 | sed '0~4,+1d'"#, "1\n2\n3\n6\n7\n"),
        (r#"seq 9 | sed '1~2q'"#, "1\n"),
        (r#"seq 9 | sed -n '2~3,5p'"#, "2\n3\n4\n5\n8\n"),
        (r#"seq 9 | sed -n '/2/,0~4p'"#, "2\n3\n4\n"),
        (r#"seq 9 | sed '0~3,/7/d'"#, "1\n2\n8\n"),
        (r#"seq 9 | sed '2 ~ 3 d'"#, "1\n3\n4\n6\n7\n9\n"),
        (r#"seq 9 | sed '2~0d'"#, "1\n3\n4\n5\n6\n7\n8\n9\n"),
        (r#"seq 9 | sed '2~4!d'"#, "2\n6\n"),
        (r#"seq 9 | sed '2~3,4c X'"#, "1\nX\nX\n6\n7\nX\n9\n"),
        (r#"seq 2 | sed '2~2i A'"#, "1\nA\n2\n"),
        (r#"seq 3 | sed '2~2='"#, "1\n2\n2\n3\n"),
    ]);
    for script in ["sed '/2/~3d'", "sed '$~2d'", "sed '0,2~2d'"] {
        let out = Dir::new().sh(&format!("{script} < /dev/null"));
        assert_eq!((out.code, out.stdout.as_str()), (Some(1), ""), "{script}");
    }
}

#[test]
fn sed_change_drops_the_text_of_a_range_that_never_ends() {
    check_scripts(&[
        (r#"seq 5 | sed '2,9c X'"#, "1\n"),
        (r#"seq 5 | sed '2,/none/c X'"#, "1\n"),
        (r#"seq 5 | sed '/3/,/none/c X'"#, "1\n2\n"),
        // A range that starts on the last line is open too, unless it ends there.
        (r#"seq 5 | sed '/5/,$c X'"#, "1\n2\n3\n4\nX\n"),
        (r#"seq 5 | sed '5,$c X'"#, "1\n2\n3\n4\nX\n"),
        (r#"seq 5 | sed '/5/,/5/c X'"#, "1\n2\n3\n4\n"),
        (r#"seq 5 | sed '5,9c X'"#, "1\n2\n3\n4\n"),
        (r#"seq 5 | sed '$,+1c X'"#, "1\n2\n3\n4\n"),
        (
            r#"seq 3 > a; seq 4 6 > b; sed '3,$c X' a b; sed -s '3,$c X' a b"#,
            "1\n2\nX\n1\n2\nX\n4\n5\nX\n",
        ),
        (r#"seq 3 > a; seq 4 6 > b; sed '2,/none/c X' a b"#, "1\n"),
        (
            r#"seq 3 > a; seq 4 6 > b; sed -s '2,/none/c X' a b"#,
            "1\n4\n",
        ),
    ]);
}

#[test]
fn sed_reads_several_files_as_one_input_or_each_as_its_own() {
    check_scripts(&[
        (
            r#"seq 2 > a; seq 3 4 > b; printf 'x\ny\nz\n' > r; sed '0r r' a b"#,
            "x\ny\nz\n1\n2\n3\n4\n",
        ),
        (
            r#"seq 2 > a; seq 3 4 > b; printf 'x\ny\nz\n' > r; sed -s '0r r' a b"#,
            "x\ny\nz\n1\n2\nx\ny\nz\n3\n4\n",
        ),
        (
            r#": > e; seq 3 4 > b; echo x > r; sed '0r r' e b"#,
            "x\n3\n4\n",
        ),
        (
            r#"seq 2 > a; seq 3 4 > b; printf 'x\ny\nz\n' > r; sed 'R r' a b"#,
            "1\nx\n2\ny\n3\nz\n4\n",
        ),
        (
            r#"seq 2 > a; seq 3 4 > b; printf 'x\ny\nz\n' > r; sed -s 'R r' a b"#,
            "1\nx\n2\ny\n3\nx\n4\ny\n",
        ),
        (
            r#"seq 2 > a; seq 3 4 > b; printf 'x\ny\nz\n' > r; sed -i 'R r' a b; cat a b"#,
            "1\nx\n2\ny\n3\nx\n4\ny\n",
        ),
        (r#"seq 2 > a; : > e; sed '$d' a e"#, "1\n"),
        (
            r#"seq 2 > a; : > e; seq 3 4 > b; sed '$d' a e e b e"#,
            "1\n2\n3\n",
        ),
        (r#"seq 2 > a; sed '$d' a /dev/null"#, "1\n"),
        (r#"seq 2 > a; : > e; sed -n '$=' a e"#, "2\n"),
        (r#"seq 3 > a; : > e; sed 'N;N;s/\n/-/g' a e"#, "1-2-3\n"),
    ]);
}

#[test]
fn sed_reads_an_escape_of_no_character_as_text() {
    check_scripts(&[
        (r#"echo uD800 | sed 's/\uD800/x/'"#, "x\n"),
        (r#"echo UFFFFFFFF | sed 's/\UFFFFFFFF/x/'"#, "x\n"),
        (r#"echo 1 | sed 's/1/[\uDFFF]/'"#, "[DFFF]\n"),
    ]);
    // Nothing follows the `\c` that ends the script.
    for script in [r"s/a\c", r"y/a\c", r"s/a/b\c", r"s/[a\c", r"a foo\c"] {
        let out = Dir::new().sh(&format!("echo a | sed '{script}'"));
        assert_eq!((out.code, out.stdout.as_str()), (Some(1), ""), "{script}");
        assert!(
            out.stderr.starts_with("sed: -e expression #1, char "),
            "{out:?}"
        );
    }
}

/// A script that loops without reading a line ends with its command, and leaves the file it edits as it was.
#[test]
fn sed_loop_ends_when_it_is_cancelled() {
    let (done, ended) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        for script in [":a;ba", r":a;s/x/x/;ta", r"s/^/\n/;D"] {
            let dir = Dir::new();
            dir.write("f", "x\n");
            let printed = dir.sh(&format!("timeout 0.5 sed '{script}' f; echo $?"));
            let edited = dir.sh(&format!("timeout 0.5 sed -i '{script}' f; echo $?"));
            let _ = done.send((script, printed, edited, dir.read("f")));
        }
    });
    for _ in 0..3 {
        // Without a check in the loop the worker never ends.
        let (script, printed, edited, file) = ended
            .recv_timeout(std::time::Duration::from_secs(30))
            .expect("sed goes on after the cancellation");
        assert_eq!(printed.stdout, "124\n", "{script}");
        assert_eq!(
            (edited.stdout.as_str(), file),
            ("124\n", b"x\n".to_vec()),
            "{script}"
        );
    }
}

/// Asserts that `cat` refused `inputs`, in that order, and reported nothing else.
#[track_caller]
fn refused(out: &Out, inputs: &[&str]) {
    let expected: String = inputs
        .iter()
        .map(|i| format!("cat: {i}: input file is output file\n"))
        .collect();
    assert_eq!(
        (out.code, out.stderr.as_str()),
        (Some(1), expected.as_str()),
        "{out:?}"
    );
}

#[test]
fn cat_refuses_an_input_that_is_its_output() {
    let dir = Dir::new();
    std::fs::create_dir(dir.path().join("sub")).unwrap();
    let absolute = dir.path().join("f").to_str().unwrap().replace('\\', "/");
    // (script, refused inputs, `f` afterwards); `f` holds "F\n" before. While the files are this small a cat without the
    // check ends too, having copied its output once.
    for (script, inputs, after) in [
        ("cat f >> f", &["f"][..], "F\n"),
        ("cat a f > f", &["f"], "A\n"),
        ("cat a f b f > f", &["f", "f"], "A\nB\n"),
        ("cat f a >> f", &["f"], "F\nA\n"),
        ("cat a f 1<> f", &["f"], "A\n"),
        ("cat ./sub/../f >> f", &["./sub/../f"], "F\n"),
        ("cat a hard b >> f", &["hard"], "F\nA\nB\n"),
        ("cat f >> hard", &["f"], "F\n"),
        ("cat < f >> f", &["-"], "F\n"),
        ("cat a - b < f >> f", &["-"], "F\nA\nB\n"),
        ("cat a - < hard > f", &["-"], "A\n"),
        ("cat -n f a >> f", &["f"], "F\n     1\tA\n"),
        ("cat -A < f >> f", &["-"], "F\n"),
        ("{ cat f; } >> f", &["f"], "F\n"),
        ("exec 3>> f; cat f >&3", &["f"], "F\n"),
    ] {
        dir.write("f", "F\n");
        dir.write("a", "A\n");
        dir.write("b", "B\n");
        let _ = std::fs::remove_file(dir.path().join("hard"));
        std::fs::hard_link(dir.path().join("f"), dir.path().join("hard")).unwrap();
        refused(&dir.sh(script), inputs);
        assert_eq!(String::from_utf8(dir.read("f")).unwrap(), after, "{script}");
    }
    dir.write("f", "F\n");
    refused(&dir.sh(&format!("cat '{absolute}' >> f")), &[&absolute]);
    assert_eq!(dir.read("f"), b"F\n");

    // More than one buffer, which never ended. This is last: a cat without the check has failed above by now.
    let big = "x".repeat(200_000);
    dir.write("a.txt", &big);
    dir.write("all.txt", "old\n");
    refused(&dir.sh("cat *.txt > all.txt"), &["all.txt"]);
    assert_eq!(dir.read("all.txt"), big.as_bytes());
    refused(&dir.sh("cat a.txt >> a.txt"), &["a.txt"]);
    assert_eq!(dir.read("a.txt"), big.as_bytes());
    refused(&dir.sh("cat < a.txt >> a.txt"), &["-"]);
    assert_eq!(dir.read("a.txt"), big.as_bytes());
}

#[cfg(unix)]
#[test]
fn cat_refuses_its_output_through_a_symbolic_link() {
    let dir = Dir::new();
    dir.write("f", "F\n");
    std::os::unix::fs::symlink("f", dir.path().join("link")).unwrap();
    refused(&dir.sh("cat link >> f"), &["link"]);
    refused(&dir.sh("cat f >> link"), &["f"]);
    assert_eq!(dir.read("f"), b"F\n");
}

#[test]
fn cat_copies_inputs_that_cannot_read_its_output_back() {
    let dir = Dir::new();
    dir.write("a", "A\n");
    dir.write("same", "A\n");
    dir.write("empty", "");
    for (script, stdout) in [
        ("cat a > out; cat out", "A\n"),
        ("cat a same > out; cat out", "A\nA\n"),
        ("cat a >> same; cat same", "A\nA\n"),
        ("cat < a > out; cat out", "A\n"),
        // Nothing is left to read: the file is empty, was truncated, or was read to its end.
        ("cat empty >> empty; cat empty", ""),
        ("cat out > out; cat out", ""),
        (
            "cat a > out; { read -r line; cat; } < out >> out; cat out",
            "A\n",
        ),
        ("cat empty a > empty; cat empty", "A\n"),
        ("cat < /dev/null >> /dev/null", ""),
        ("cat a > /dev/null", ""),
        ("cat a | cat | cat - a", "A\nA\n"),
        ("cat a a", "A\nA\n"),
    ] {
        let out = dir.sh(script);
        assert_eq!(
            (out.code, out.stdout.as_str(), out.stderr.as_str()),
            (Some(0), stdout, ""),
            "{script}"
        );
    }
    // On Windows cat cannot stat the null device as an operand, which is no matter here.
    let out = dir.sh("cat /dev/null > /dev/null");
    assert!(!out.stderr.contains("output file"), "{out:?}");
}
