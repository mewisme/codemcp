//! What `sed`, `grep -o`, `sort`, `awk` and `jq` match, order, parse and compute. Unless a test says otherwise, every
//! expected output is that of GNU sed 4.9, grep, coreutils sort, gawk 5.4 or jq 1.8.2.
#![allow(missing_docs)]

mod common;

use common::{Dir, run};
use serde_json::json;

/// `(script, stdout)`: each script succeeds and writes nothing to stderr.
#[track_caller]
fn check(cases: &[(&str, &str)]) {
    let dir = Dir::new();
    for (script, stdout) in cases {
        let out = dir.sh(script);
        assert_eq!(
            (out.code, out.stdout.as_str(), out.stderr.as_str()),
            (Some(0), *stdout, ""),
            "{script}"
        );
    }
}

#[test]
fn sed_word_edges_are_no_angle_brackets() {
    check(&[
        (
            r"echo 'a old <old> bold' | sed 's/\<old\>/new/'",
            "a new <old> bold\n",
        ),
        (
            r"echo 'a old <old> bold' | sed 's/\<old\>/new/g'",
            "a new <new> bold\n",
        ),
        (r"echo 'old bold olden' | sed 's/\<old/X/g'", "X bold Xen\n"),
        (r"echo 'old> bold' | sed 's/old\>/X/g'", "X> bX\n"),
        (r"echo 'ab <c>' | sed 's/\</[/g'", "[ab <[c>\n"),
        (r"echo 'ab <c>' | sed 's/\>/]/g'", "ab] <c]>\n"),
        (r"echo 'a old' | sed -E 's/\<old\>/new/'", "a new\n"),
        (r"echo 'a OLD' | sed 's/\<old\>/new/I'", "a new\n"),
        (
            r"printf 'x\nold\n<old\nolder\n' | sed '/\<old\>/d'",
            "x\nolder\n",
        ),
        (
            r"printf 'x\nold\nolder\n' | sed -n '/\<old\>/,$p'",
            "old\nolder\n",
        ),
        // Without the backslash they are ordinary, as other escaped punctuation is.
        (r"echo 'old <old>' | sed 's/<old>/X/'", "old X\n"),
        (
            r"echo 'a-b/c;d' | sed 's/\-/1/;s/\//2/;s/\;/3/'",
            "a1b2c3d\n",
        ),
        // In text that is not UTF-8 too.
        (
            r"printf '\377 <old> old\n' | sed 's/\<old\>/new/g' | tail -c 10",
            "<new> new\n",
        ),
        (
            r"printf '\377 bold <old>\n' | sed 's/\<o.d\>/new/' | tail -c 12",
            " bold <new>\n",
        ),
    ]);
}

#[test]
fn sed_and_grep_take_the_longest_match() {
    check(&[
        ("echo foobar | sed -E 's/foo|foobar/X/'", "X\n"),
        (r"echo foobar | sed 's/foo\|foobar/X/'", "X\n"),
        ("echo foobar | awk '{sub(/foo|foobar/, \"X\")} 1'", "X\n"),
        (
            "echo 'foobar foo foob' | sed -E 's/foo|foobar/X/g'",
            "X X Xb\n",
        ),
        (
            "echo 'foobar foo foobar' | sed -E 's/foo|foobar/X/2'",
            "foobar X foobar\n",
        ),
        ("echo 'foobar!' | sed -E 's/foo|foobar/[&]/'", "[foobar]!\n"),
        (
            "echo 'foobar!' | sed -E 's/(foo|foo(bar))/[\\1,\\2]/'",
            "[foobar,bar]!\n",
        ),
        (
            "echo 'ab-abc!' | sed -E 's/(a|ab)(c|bcd)?/[\\0]/g'",
            "[ab]-[abc]!\n",
        ),
        // The first alternative is empty.
        ("echo xaby | sed -E 's/x(|ab)/_/'", "_y\n"),
        ("echo abab | sed -E 's/(|ab)/X/g'", "XX\n"),
        ("echo baaac | sed -E 's/a*|b/x/g'", "xxcx\n"),
        ("echo 'é-éa' | sed -E 's/é|éa|q*/x/g'", "x-x\n"),
        // Optional items that keep a longer match away.
        ("echo ab. | sed -E 's/(a?)(ab)?/X/'", "X.\n"),
        // With a back-reference, and in text that is not UTF-8.
        (
            "echo 'xxfoobar!' | sed -E 's/(x)\\1(foo|foobar)/[\\2]/'",
            "[foobar]!\n",
        ),
        (
            "printf '\\377foobar!\\n' | sed -E 's/foo|foobar/X/' | tail -c 3",
            "X!\n",
        ),
        (
            "printf '\\377foobar!\\n' | sed -E 's/(foo|foobar)/[\\1]/g' | tail -c 10",
            "[foobar]!\n",
        ),
        ("echo abcd | grep -oE 'ab|abcd'", "abcd\n"),
        ("echo abcd. | grep -oE 'ab|abcd'", "abcd\n"),
        ("echo 'abcd. ab.' | grep -oE '|ab|abcd'", "abcd\nab\n"),
        ("echo abcd. | grep -o -e ab -e abcd", "abcd\n"),
        ("echo abcd. | grep -oF -e ab -e abcd", "abcd\n"),
        ("echo ABCD. | grep -oiE 'ab|abcd'", "ABCD\n"),
        (
            r"echo 'é foo-bar foo.' | grep -owE 'foo|foo-bar'",
            "foo-bar\nfoo\n",
        ),
        ("echo 'foobar foo.' | grep -owE 'fo|foob|foo'", "foo\n"),
        ("echo abcd. | grep -obE 'b|bc|abc' ", "0:abc\n"),
        (
            r"echo 'é foobar.' | grep -oE '\<(foo|foobar)\>'",
            "foobar\n",
        ),
        // With a back-reference.
        (
            r"echo 'é xxfoobar!' | grep -oE '(x)\1(foo|foobar)'",
            "xxfoobar\n",
        ),
        (
            r"echo 'xxfoobar!' | grep -o '\(x\)\1\(foo\|foobar\)'",
            "xxfoobar\n",
        ),
        (
            r"echo 'xxfoobar aab abcd.' | grep -oE '(a)\1|ab|abcd'",
            "aa\nabcd\n",
        ),
        (
            r"echo 'xxfoobar abcd.' | grep -oE -e 'ab|abcd|(q)\1' -e '(x)\1f(o)\2(|bar)'",
            "xxfoobar\nabcd\n",
        ),
        (
            r"echo 'foo-bar foo.' | grep -owE '(o)\1|foo|foo-bar'",
            "foo-bar\nfoo\n",
        ),
        (
            r"echo 'XXFOObar!' | grep -oiE '(x)\1(foo|foobar)'",
            "XXFOObar\n",
        ),
        (
            r"printf '\377xxfoobar!\n' | grep -aoE '(x)\1(foo|foobar)'",
            "xxfoobar\n",
        ),
    ]);
}

/// The search for a longer match gives up on a pattern that has too many ways to match.
#[test]
fn sed_ends_on_a_pattern_with_many_ways_to_match() {
    let dir = Dir::new();
    dir.write("f", format!("{}b\n", "a".repeat(200)));
    let out = dir.sh(r"sed -E 's/(a|aa)*(a*)*(a)\3/X/' f");
    assert_eq!(
        (out.code, out.stdout.as_str()),
        (Some(0), "Xb\n"),
        "{out:?}"
    );
}

/// Every order of three lines out of a small alphabet sorts to one result, so the comparison is transitive.
#[test]
fn sort_n_orders_lines_with_a_plus_sign_consistently() {
    let lines = [
        "5", "+7", "x", "", "-3", "+", "0", "10", " 6", "1.5", "-0", "+-2",
    ];
    let dir = Dir::new();
    let mut files = 0;
    for (i, a) in lines.iter().enumerate() {
        for (j, b) in lines.iter().enumerate().skip(i + 1) {
            for c in &lines[j + 1..] {
                for (n, order) in [
                    [a, b, c],
                    [a, c, b],
                    [b, a, c],
                    [b, c, a],
                    [c, a, b],
                    [c, b, a],
                ]
                .iter()
                .enumerate()
                {
                    let text = order.map(|line| format!("{line}\n")).concat();
                    dir.write(&format!("{files}.{n}"), text);
                }
                files += 1;
            }
        }
    }
    let out = dir.sh(&format!(
        "for ((i = 0; i < {files}; i++)); do\n\
         \tfirst=$(sort -n $i.0)\n\
         \tfor n in 1 2 3 4 5; do [[ $(sort -n $i.$n) == \"$first\" ]] || echo $i.$n; done\n\
         done"
    ));
    assert_eq!(
        (out.code, out.stdout.as_str(), out.stderr.as_str()),
        (Some(0), "", "")
    );

    // A comparison that contradicts itself made a sort of this many lines panic.
    let many: String = (0..200)
        .map(|i| match i % 4 {
            0 => format!("{}\n", i % 13),
            1 => format!("+{}\n", i % 11),
            2 => format!("-{}\n", i % 7),
            _ => format!("x{i}\n"),
        })
        .collect();
    dir.write("many", many);
    let out = dir.sh("sort -ns many | sort -nsc && sort -ns many | wc -l | tr -d ' '");
    assert_eq!(
        (out.code, out.stdout.as_str(), out.stderr.as_str()),
        (Some(0), "200\n", "")
    );
    check(&[
        (r"printf '5\n+7\nx\n1\n' | sort -n", "+7\nx\n1\n5\n"),
        (
            r"printf '10\n9\n-1\n1.50\n1.5\n' | sort -n",
            "-1\n1.5\n1.50\n9\n10\n",
        ),
        (r"printf '10\n9\n-1\n' | sort -nr", "10\n9\n-1\n"),
    ]);
}

#[test]
fn sort_n_compares_by_the_key_of_lines_that_are_numbers() {
    check(&[
        (r"printf '3.10\n3.9\n' | sort -n -t. -k2", "3.9\n3.10\n"),
        (
            r"printf '3.10\n2.11\n3.9\n' | sort -n -t. -k1,1 -k2,2",
            "2.11\n3.9\n3.10\n",
        ),
        (r"printf '19\n21\n30\n' | sort -n -k1.2", "30\n21\n19\n"),
        (r"printf '3.10\n3.9\n' | sort -nr -t. -k2,2", "3.10\n3.9\n"),
        // A key with options of its own takes none of the global ones.
        (r"printf '9\n10\n' | sort -n -k1,1r", "9\n10\n"),
        (r"printf '10\n9\n' | sort -nr -k1n", "9\n10\n"),
    ]);
    let dir = Dir::new();
    for (script, code) in [
        (r"printf '3.10\n3.9\n' | sort -c -n -t. -k2", 1),
        (r"printf '3.9\n3.10\n' | sort -c -n -t. -k2", 0),
    ] {
        assert_eq!(dir.sh(script).code, Some(code), "{script}");
    }
}

#[test]
fn awk_redirects_a_conditional_print() {
    let dir = Dir::new();
    for (statement, text) in [
        (r#"print 1 ? "a" : "b" > "f""#, "a\n"),
        (r#"print 0 ? "a" : "b" > "f""#, "b\n"),
        (r#"print 0 ? "a" : 0 ? "b" : "c" > "f""#, "c\n"),
        (r#"print 0 ? "a" : "b", "c" > "f""#, "b c\n"),
        (r#"print 0 ? "a" : x = 5 > "f""#, "5\n"),
        (r#"print(0 ? "a" : "b") > "f""#, "b\n"),
        (r#"print 1 ? (3 > 2) : "b" > "f""#, "1\n"),
        (r#"print((1 ? 2 : 3) > 1) > "f""#, "1\n"),
        (r#"printf 0 ? "a" : "%s\n", "b" > "f""#, "b\n"),
        (r#"print 0 ? "a" : "b" >> "f""#, "b\n"),
        (r#"print 0 ? "a" : "b" | "cat > f""#, "b\n"),
    ] {
        let _ = std::fs::remove_file(dir.path().join("f"));
        let out = dir.sh(&format!("awk 'BEGIN {{ {statement} }}'"));
        assert_eq!(
            (out.code, out.stdout.as_str(), out.stderr.as_str()),
            (Some(0), "", ""),
            "{statement}"
        );
        assert!(dir.exists("f"), "{statement}");
        assert_eq!(
            String::from_utf8(dir.read("f")).unwrap(),
            text,
            "{statement}"
        );
    }
    check(&[
        ("awk 'BEGIN { x = 1 ? 3 > 2 : 0; print x }'", "1\n"),
        ("awk 'BEGIN { print 0 ? \"a\" : \"b\" }'", "b\n"),
    ]);
}

#[test]
fn awk_reads_a_command_on_the_right_of_an_operator() {
    check(&[
        (
            r#"awk 'BEGIN { while (n++ < 3 && "seq 5" | getline l) print l }'"#,
            "1\n2\n3\n",
        ),
        (
            r#"awk 'BEGIN { y = 0 || "echo 5" | getline x; print x, y }'"#,
            "5 1\n",
        ),
        (
            r#"awk 'BEGIN { y = 1 == "echo 5" | getline x; print x, y }'"#,
            "5 1\n",
        ),
        (
            r#"awk 'BEGIN { y = "echo 5" | getline x > 0; print x, y }'"#,
            "5 1\n",
        ),
        (
            r#"awk 'BEGIN { y = "a1" ~ "echo a" | getline x; print x, y }'"#,
            "a 1\n",
        ),
        (
            r#"awk 'BEGIN { a[1]; y = "echo 5" | getline x in a; print x, y }'"#,
            "5 1\n",
        ),
        (
            r#"awk 'BEGIN { y = "echo 5" | getline x ? "p" : "q"; print x, y }'"#,
            "5 p\n",
        ),
        (
            r#"awk 'BEGIN { y = "echo 5" | getline x + 1; print x, y }'"#,
            "5 2\n",
        ),
        (
            r#"awk 'BEGIN { y = "echo 5" | getline; print $0, y }'"#,
            "5 1\n",
        ),
        (r#"awk 'BEGIN { "echo " "x" | getline; print }'"#, "x\n"),
        (
            r#"awk 'BEGIN { if (!("echo 1" | getline x)) print "end"; print x }'"#,
            "1\n",
        ),
        // gawk runs the command `0` here; mawk negates the status, too.
        (
            r#"awk 'BEGIN { if (! "echo 1" | getline x) print "end"; print x }'"#,
            "1\n",
        ),
        (
            r#"awk 'BEGIN { if (! "true" | getline x) print "end" }'"#,
            "end\n",
        ),
    ]);
}

#[test]
fn jq_folds_keep_one_accumulator() {
    let cases = [
        (
            "reduce (1,2,3) as $x (0; if $x == 2 then empty else . + $x end)",
            "3",
        ),
        (
            "reduce (1,2,3) as $x (0; . + ($x | select(. != 3)))",
            "null",
        ),
        ("reduce (1,2) as $x (0; ., . + $x)", "3"),
        ("[reduce (1,2) as $x ((0,100); . + $x)]", "[3,103]"),
        ("[reduce (1,2) as $x ((0,100); empty)]", "[null,null]"),
        ("[reduce empty as $x ((0,100); empty)]", "[0,100]"),
        ("[foreach (1,2) as $x (0; ., . + $x)]", "[0,1,1,3]"),
        (
            "[foreach (1,2,3) as $x (0; if $x == 2 then empty else . + $x end)]",
            "[1,3]",
        ),
        (
            "[foreach (1,2,3) as $x (0; if $x == 2 then empty else . + $x end; [$x, .])]",
            "[[1,1],[3,3]]",
        ),
        (
            "[foreach (1,2) as $x (0; (. + $x, . + $x + 10); (., -.))]",
            "[1,-1,11,-11,13,-13,23,-23]",
        ),
        (
            "first(foreach 1 as $x (0; (. + $x, error(\"late\")); .))",
            "1",
        ),
        (
            "[limit(3; foreach range(10) as $i (0; . + $i, 7))]",
            "[0,7,8]",
        ),
        (
            "[try (foreach (1,2,3) as $x (0; (1, error(\"x\"), 3))) catch .]",
            "[1,\"x\"]",
        ),
        (
            "[label $f | foreach (1,2,3) as $x (0; . + $x; if . > 2 then ., break $f else . end)]",
            "[1,3]",
        ),
        (
            "[\"abc\" | sub(\"(?<x>b)\"; \"1\", \"2\")]",
            "[\"a1c\",\"a2c\"]",
        ),
        (
            "{a: 1, b: 2} | (foreach (1,2) as $x (.; .; .a, .b)) = 5",
            "{\"a\":5,\"b\":5}",
        ),
    ];
    let dir = Dir::new();
    for (filter, expected) in cases {
        let out = dir.sh(&format!("jq -nc '{filter}'"));
        assert_eq!(
            (out.code, out.stdout.trim_end(), out.stderr.as_str()),
            (Some(0), expected, ""),
            "{filter}"
        );
    }
    // The null of an update without output is at no path.
    let out = dir.sh("jq -nc '{a: 1} | (reduce 1 as $x (.; empty)) = 5'");
    assert!(
        out.code == Some(5) && out.stderr.contains("Invalid path expression"),
        "{out:?}"
    );
}

/// The time an input with an offset names. jq itself ignores the offset on Windows and Linux.
#[test]
fn jq_strptime_reads_an_offset_as_utc_in_every_time_zone() {
    let dir = Dir::new();
    for zone in ["UTC", "Asia/Ho_Chi_Minh", "America/New_York"] {
        for (time, format, expected) in [
            (
                "2024-01-02 03:04:05 +0200",
                "%Y-%m-%d %H:%M:%S %z",
                "[2024,0,2,1,4,5,2,1] 1704157445",
            ),
            (
                "2024-01-02 23:30:00 -0130",
                "%Y-%m-%d %H:%M:%S %z",
                "[2024,0,3,1,0,0,3,2] 1704243600",
            ),
            (
                "2024-01-02 03:04:05 GMT",
                "%Y-%m-%d %H:%M:%S %Z",
                "[2024,0,2,3,4,5,2,1] 1704164645",
            ),
            (
                "2024-01-02 03:04:05 UTC",
                "%Y-%m-%d %H:%M:%S %Z",
                "[2024,0,2,3,4,5,2,1] 1704164645",
            ),
            ("1700000000", "%s", "[2023,10,14,22,13,20,2,317] 1700000000"),
        ] {
            let filter = format!(r#""{time}" | strptime("{format}") | "\(.) \(mktime)""#);
            let out = dir.sh(&format!("TZ={zone} jq -nr '{filter}'"));
            assert_eq!(
                (out.stdout.trim_end(), out.stderr.as_str()),
                (expected, ""),
                "{zone} {time}"
            );
        }
    }
}

#[test]
fn jq_uses_the_time_zone_and_home_of_the_shell() {
    let dir = Dir::new();
    dir.write("home/.jq", "def mine: \"home\";\n");
    dir.write("other/.jq", "def mine: \"other\";\n");
    dir.write("home/lib/m.jq", "def deep: \"lib\";\n");
    let filter =
        r#"0 | "\(localtime | .[3]) \(strflocaltime("%H %Z")) \(localtime | strflocaltime("%s"))""#;
    let home = dir.path().join("home");
    let env = json!({"TZ": "Asia/Tokyo", "HOME": home.to_str()});
    for (script, expected) in [
        (format!("jq -nr '{filter}'"), "9 09 JST 0"),
        (format!("TZ=UTC jq -nr '{filter}'"), "0 00 UTC 0"),
        (
            format!("export TZ=Asia/Kolkata; jq -nr '{filter}'"),
            "5 05 IST 0",
        ),
        ("jq -nr mine".into(), "home"),
        ("HOME=$PWD/other jq -nr mine".into(), "other"),
        ("cd other; HOME=. jq -nr mine".into(), "other"),
        (
            r#"jq -nr 'import "m" as m {search: "~/lib"}; m::deep'"#.into(),
            "lib",
        ),
    ] {
        let out = run(dir.path(), &script, env.clone(), 20_000);
        assert_eq!(
            (out.stdout.trim_end(), out.stderr.as_str()),
            (expected, ""),
            "{script}"
        );
    }
    let env = json!({ "USERPROFILE": home.to_str() });
    let out = run(dir.path(), "unset HOME; jq -nr mine", env, 20_000);
    assert_eq!(out.stdout == "home\n", cfg!(windows), "{out:?}");
}

#[test]
fn short_options_keep_an_equals_sign_their_value_starts_with() {
    check(&[
        (r#"echo a=b=c | cut -d= -f2"#, "b\n"),
        (r#"echo a=b=c | cut -sd= -f2,3"#, "b=c\n"),
        (r#"echo a=b | cut -sd= -f1 -"#, "a\n"),
        (r#"printf 'a\nb\nc\n' | paste -sd="#, "a=b=c\n"),
        (r#"printf 'a\nb\nc\nd\n' | paste -s -d=,"#, "a=b,c=d\n"),
        (r#"printf 'a\nb\n' | paste -d= - -"#, "a=b\n"),
        (r#"printf 'a\nb\n' | nl -s="#, "     1=a\n     2=b\n"),
        (r#"printf 'a\nb\n' | nl -w1 -bas="#, "1\ta\n2\tb\n"),
        (r#"printf 'a=b=c' | tac -s="#, "cb=a="),
        (r#"printf 'a=b=c' | tac -bs="#, "=c=ba"),
        (r#"printf 'a b\n' | xargs -I= echo '[=]'"#, "[a b]\n"),
        (r#"printf 'a=b=c' | xargs -d= -n1 echo"#, "a\nb\nc\n"),
        (
            r#"printf 'b=2\na=3\nc=1\n' | sort -t= -k2"#,
            "c=1\nb=2\na=3\n",
        ),
        (
            r#"printf 'b=2\na=3\nc=1\n' | sort -nrt= -k2"#,
            "a=3\nb=2\nc=1\n",
        ),
        (r#"printf 'x=y\nz\n' | grep -e="#, "x=y\n"),
        (r#"printf 'x=y\nz\n' | grep -ce="#, "1\n"),
        (r#"echo a=b | sed -e="#, "1\na=b\n"),
        // The value of an option as a word of its own, and what follows `--` or a command to run, stay as they are.
        (r#"echo a=b | cut -f1 -d ="#, "a\n"),
        (r#"printf 'x\n' > -d=; cat -- -d="#, "x\n"),
        (r#"echo a | xargs echo -I="#, "-I= a\n"),
        (r#"env echo -u=x"#, "-u=x\n"),
        (r#"echo x | xargs -I{} echo -d={}"#, "-d=x\n"),
    ]);
}

#[test]
fn paste_restarts_its_delimiters_for_each_file() {
    check(&[
        (
            r#"printf '1\n2\n3\n' > a; printf 'x\ny\nz\n' > b; paste -s -d ':,' a b"#,
            "1:2,3\nx:y,z\n",
        ),
        (
            r#"printf '1\n2\n3\n' > a; printf 'x\ny\nz\n' > b; paste -s -d ':,;' b a b"#,
            "x:y,z\n1:2,3\nx:y,z\n",
        ),
        (
            r#"printf '1\n2\n' > a; : > e; paste -s -d ':,' a e a"#,
            "1:2\n\n1:2\n",
        ),
        (
            r#"printf '1\n2\n3\n4\n' | paste -d ':,' - - -"#,
            "1:2,3\n4:,\n",
        ),
    ]);
}

#[test]
fn uniq_reads_a_count_attached_to_the_last_option_of_a_word() {
    check(&[
        (
            r#"printf 'a 1\nb 1\nc 2\n' | uniq -cf1"#,
            "      2 a 1\n      1 c 2\n",
        ),
        (
            r#"printf 'abcd1\nabcd2\nabxx\n' | uniq -cw3"#,
            "      2 abcd1\n      1 abxx\n",
        ),
        (r#"printf '1a\n2a\n3b\n' | uniq -ds1"#, "1a\n"),
        (r#"printf '12a\n34a\n56b\n' | uniq -ds2"#, "12a\n"),
        (r#"printf 'a 1\nb 1\nc 2\n' | uniq -df1"#, "a 1\n"),
        (
            r#"printf 'a 1\nb 1\nc 2\n' | uniq -D1w1"#,
            "a 1\nb 1\nc 2\n",
        ),
        (
            r#"printf 'a 1x\nb 1y\nc 2z\n' | uniq -D1w2"#,
            "a 1x\nb 1y\n",
        ),
        (r#"printf 'a 1\nb 1\nc 2\n' | uniq -u1"#, "c 2\n"),
        (
            r#"printf 'a b 1\nb b 1\nc c 2\n' | uniq -c2"#,
            "      2 a b 1\n      1 c c 2\n",
        ),
        (r#"printf 'abc\nabd\n' | uniq -iw2"#, "abc\n"),
        (r#"printf 'a 1\nb 1\n' | uniq -5 -cf1"#, "      2 a 1\n"),
    ]);
}

#[test]
fn comm_reports_disorder_only_after_a_line_without_a_pair() {
    check(&[
        (
            r#"printf 'b\na\nc\n' > x; printf 'b\na\nd\n' > y; comm x y; echo $?"#,
            "\t\tb\n\t\ta\nc\n\td\n0\n",
        ),
        (
            r#"printf 'b\na\n' > x; comm x - < x; echo $?"#,
            "\t\tb\n\t\ta\n0\n",
        ),
        (
            r#"printf 'b\na\n' > x; comm <(cat x) <(cat x)"#,
            "\t\tb\n\t\ta\n",
        ),
        (
            r#"printf 'b\na\n' > x; comm --nocheck-order x <(printf 'c\n'); echo $?"#,
            "b\na\n\tc\n0\n",
        ),
        (
            r#"printf 'a\nb\n' > x; printf 'b\nc\n' > y; comm --check-order --total x y"#,
            "a\n\t\tb\n\tc\n1\t1\t1\ttotal\n",
        ),
        (
            r#"printf 'b\na\nx\n' > x; printf 'b\na\n' > y; comm x y; echo $?"#,
            "\t\tb\n\t\ta\nx\n0\n",
        ),
    ]);
    let dir = Dir::new();
    let first = "comm: file 1 is not in sorted order\n";
    let second = "comm: file 2 is not in sorted order\n";
    let input = "comm: input is not in sorted order\n";
    for (one, two, options, stdout, stderr) in [
        (
            "c\nb\na\n",
            "b\na\n",
            "",
            "\tb\n\ta\nc\nb\na\n",
            format!("{second}{first}{input}"),
        ),
        (
            "a\nc\nb\n",
            "a\nb\n",
            "",
            "\t\ta\n\tb\nc\nb\n",
            format!("{first}{input}"),
        ),
        (
            "b\na\n",
            "b\na\nc\nb\n",
            "",
            "\t\tb\n\t\ta\n\tc\n\tb\n",
            format!("{second}{input}"),
        ),
        (
            "b\na\n",
            "b\na\n",
            "--check-order",
            "\t\tb\n",
            first.to_owned(),
        ),
    ] {
        dir.write("one", one);
        dir.write("two", two);
        let out = dir.sh(&format!("comm {options} one two"));
        assert_eq!(
            (out.code, out.stdout.as_str(), out.stderr.as_str()),
            (Some(1), stdout, stderr.as_str()),
            "{one:?} {two:?} {options}"
        );
    }
}

#[test]
fn sed_reads_one_digit_of_a_back_reference() {
    check(&[
        (r#"echo aa0 | sed -E 's/(a)\10/X/'"#, "X\n"),
        (r#"echo aa01 | sed -E 's/(a)(0)?\11/X/' 2>&1"#, "aa01\n"),
        (r#"echo abab0 | sed -E 's/(a)(b)\1\20/[\2\1]/'"#, "[ba]\n"),
        (r#"echo aa0 | grep -oE '(a)\10'"#, "aa0\n"),
    ]);
}

#[test]
fn awk_reads_a_slash_in_brackets_and_words_that_are_no_numbers() {
    check(&[
        (
            r#"echo a/b/c | awk '{ gsub(/[/]/, "_"); print }'"#,
            "a_b_c\n",
        ),
        (
            r#"echo 'a/b]c' | awk '{ gsub(/[]/]/, "_"); print }'"#,
            "a_b_c\n",
        ),
        (
            r#"echo 'a/b' | awk '{ gsub(/[^/]/, "_"); print }'"#,
            "_/_\n",
        ),
        (
            r#"echo 'a/b[c' | awk '{ gsub(/[[:alpha:]/]/, "_"); print }'"#,
            "___[_\n",
        ),
        (
            r#"echo 'a/b' | awk '/a[/]b/ { n = 6 / 2 / 3; print n }'"#,
            "1\n",
        ),
        (
            r#"echo 'a/b' | awk '{ gsub(/[\/]/, "_"); print; print 4/2 }'"#,
            "a_b\n2\n",
        ),
        (
            r#"awk 'BEGIN { print "-info"+0, "+nancy"+0, "+infx"+0, "-nano"+0, "-inf_"+0 }'"#,
            "0 0 0 0 0\n",
        ),
        (
            r#"awk 'BEGIN { print ("-inf"+0 < 0), ("+inf"+0 > 1e300) }'"#,
            "1 1\n",
        ),
        (
            r#"awk 'BEGIN { print 2^63, 2^64, -2^63, 2^53+1, 1e18, 1e19 }'"#,
            "9223372036854775808 18446744073709551616 -9223372036854775808 9007199254740992 1000000000000000000 10000000000000000000\n",
        ),
        (
            r#"awk 'BEGIN { x = 2^63 ""; print x; printf "%d %i\n", 2^64, -2^65 }'"#,
            "9223372036854775808\n18446744073709551616 -36893488147419103232\n",
        ),
        (
            r#"awk 'BEGIN { print 1e30, 0.1, 1e-5, 123456789.5 }'"#,
            "1000000000000000019884624838656 0.1 1e-05 1.23457e+08\n",
        ),
        // A string goes on after an escaped newline.
        ("awk 'BEGIN { print \"a\\\nb\" \"c\\\n\\\nd\" }'", "abcd\n"),
    ]);
}

#[test]
fn awk_runs_the_command_of_a_pipe_while_it_writes() {
    check(&[
        (
            r#"awk 'BEGIN { print "b" | "sort"; print "a" | "sort"; r = close("sort"); print "done", r }'"#,
            "a\nb\ndone 0\n",
        ),
        (
            r#"awk 'BEGIN { print "x" | "exit 3"; print close("exit 3") }'"#,
            "3\n",
        ),
        (
            r#"awk 'BEGIN { print "head"; print "b" | "sort"; print "a" | "sort" }'"#,
            "head\na\nb\n",
        ),
        (
            r#"awk 'BEGIN { print "a" | "cat > f"; close("cat > f"); while ((getline l < "f") > 0) print "f:" l }'"#,
            "f:a\n",
        ),
        (
            r#"awk 'BEGIN { print "a" | "cat"; fflush("cat"); close("cat"); print "b" | "cat" }'"#,
            "a\nb\n",
        ),
        (
            r#"printf '1\n2\n3\n' | awk '{ print | "sort -r" } END { close("sort -r"); print NR }'"#,
            "3\n2\n1\n3\n",
        ),
        (r#"awk 'BEGIN { printf "a" | "cat >&2" }' 2>&1"#, "a"),
        // The command reads one line and ends, which ends awk as SIGPIPE would.
        (
            r#"awk 'BEGIN { while (1) print "x" | "head -1" }'; echo $?"#,
            "x\n141\n",
        ),
        // The first line is read back before the second is written.
        (
            r#"awk 'BEGIN { c = "while read -r l; do echo $l > f; done"; print "a" | c; fflush(c);
            while ((getline l < "f") <= 0) close("f"); print l; close(c) }'"#,
            "a\n",
        ),
    ]);
}

/// Programs that nest far deeper than anyone writes them, as generators do.
#[test]
fn awk_runs_long_and_deep_programs() {
    let dir = Dir::new();
    let many = |n: usize, text: &str| text.repeat(n);
    for (program, stdout) in [
        (
            format!("print length({}\"a\")", many(4999, "\"a\" ")),
            "5000\n",
        ),
        (format!("print ({}1)", many(4999, "0 || ")), "1\n"),
        (format!("print ({}0)", many(4999, "1 && ")), "0\n"),
        (format!("print 1{}", many(4999, " + 1")), "5000\n"),
        (
            format!("print {}7{}", many(3000, "("), many(3000, ")")),
            "7\n",
        ),
        (format!("print {}1", many(3000, "!")), "1\n"),
        (
            format!(
                "x = 4999; if (x == -1) print x{}",
                (0..5000)
                    .map(|n| format!("; else if (x == {n}) print \"n\" {n}"))
                    .collect::<String>()
            ),
            "n4999\n",
        ),
        (
            format!("{}print 5{}", many(1000, "if (1) { "), many(1000, " }")),
            "5\n",
        ),
    ] {
        dir.write("p", format!("BEGIN {{ {program} }}\n"));
        let out = dir.sh("awk -f p");
        assert_eq!(
            (out.code, out.stdout.as_str(), out.stderr.as_str()),
            (Some(0), stdout, ""),
            "{}",
            &program[..60]
        );
    }
    for program in [
        format!("print {}7{}", many(30_000, "("), many(30_000, ")")),
        format!("print 1{}", many(30_000, " + 1")),
    ] {
        dir.write("p", format!("BEGIN {{ {program} }}\n"));
        let out = dir.sh("awk -f p; echo $?");
        assert_eq!(out.stdout, "2\n", "{}", &program[..60]);
        assert!(out.stderr.contains("program nested too deeply"));
    }
}

/// Each took time that grows with the square of the input, far more than the time limit of a run.
#[test]
fn long_inputs_take_time_in_proportion() {
    let dir = Dir::new();
    let ok = |script: &str, stdout: &str| {
        let out = dir.sh(script);
        assert!(!out.timed_out, "{script}");
        assert!(
            out.code == Some(0) && out.stdout == stdout,
            "{script}: {:?} {}",
            out.code,
            out.stderr
        );
    };
    dir.write("record", "a".repeat(12 << 20));
    ok(
        r#"awk 'BEGIN { RS = "[0-9]x" } { print length($0), NR }' record"#,
        "12582912 1\n",
    );

    let (a, b) = ("a".repeat(200_000), "b".repeat(200_000));
    dir.write("rare", format!("{a}X1{b}X2"));
    ok("tac -r -s 'X[0-9]' rare", &format!("{b}X2{a}X1"));
    let none = "a".repeat(1 << 20);
    dir.write("none", &none);
    ok("tac -r -s 'X[0-9]' none", &none);

    ok(
        "jq -nc '[range(40000) | {x: ., y: 1}] | del(.[].x) | length, .[39999]'",
        "40000\n{\"y\":1}\n",
    );
}

#[test]
fn sort_reads_names_and_sizes_as_gnu_sort_does() {
    check(&[
        (r#"printf '3\n1\n2\n' | sort -S 10%"#, "1\n2\n3\n"),
        (r#"printf '3\n1\n2\n' | sort -nS50%"#, "1\n2\n3\n"),
        (
            r#"printf '2\n1\n' > a; printf '3\n' > b; printf 'a\0b\0' | sort --files0-from=-"#,
            "1\n2\n3\n",
        ),
    ]);
    // A name that is not UTF-8 is a name of its own, here of no file.
    let out = Dir::new().sh(r"printf 'a\377\0b\0' | sort --files0-from=-; echo $?");
    assert_eq!(out.stdout, "2\n", "{out:?}");
    assert!(out.stderr.starts_with("sort: "), "{out:?}");
}

#[test]
fn tac_splits_on_a_regular_expression() {
    check(&[
        (r#"printf 'aX1bX2c' | tac -r -s 'X[0-9]'"#, "cbX2aX1"),
        (r#"printf 'aX1bX2c' | tac -b -r -s 'X[0-9]'"#, "X2cX1ba"),
        (r#"printf 'abc' | tac -r -s 'X[0-9]'"#, "abc"),
    ]);
}

#[test]
fn tail_ignores_follow_on_a_pipe() {
    check(&[
        (r#"printf a | tail -f"#, "a"),
        (r#"printf 'a\nb\n' | tail -n1 -f -"#, "b\n"),
        (r#"printf 'a\nb\n' > f; tail -n1 f | tail -f"#, "b\n"),
    ]);
}

#[test]
fn tail_follows_a_file_on_its_standard_input() {
    let dir = Dir::new();
    dir.write("log", "a\nb\n");
    let out = dir.sh("{ sleep 0.5; echo c >> log; } & timeout 3 tail -n1 -s 0.1 -f < log; echo $?");
    assert_eq!(
        (out.stdout.as_str(), out.stderr.as_str()),
        ("b\nc\n124\n", "")
    );
}

#[test]
fn tail_counts_more_bytes_than_a_file_has() {
    let dir = Dir::new();
    dir.write("f", "a".repeat(300_000));
    for (count, printed) in [
        ("18446744073709551615", "300000"),
        ("9223372036854775808", "300000"),
        ("300001", "300000"),
        ("299999", "299999"),
        ("+18446744073709551615", "0"),
        ("+299999", "2"),
    ] {
        let out = dir.sh(&format!("tail -c {count} f | wc -c | tr -d ' '"));
        assert_eq!(
            (out.code, out.stdout.trim_end(), out.stderr.as_str()),
            (Some(0), printed, ""),
            "{count}"
        );
    }
}

#[test]
fn tail_goes_on_after_an_operand_it_cannot_open() {
    let dir = Dir::new();
    dir.write("f", "1\n2\n3\n");
    // A name Windows refuses, and one below a file.
    let bad = if cfg!(windows) { "a|b" } else { "f/x" };
    let out = dir.sh(&format!("tail -n 2 '{bad}' f"));
    assert_eq!(
        (out.code, out.stdout.as_str()),
        (Some(1), "==> f <==\n2\n3\n")
    );
    assert!(
        out.stderr
            .starts_with(&format!("tail: cannot open '{bad}' for reading: "))
            && out.stderr.lines().count() == 1,
        "{out:?}"
    );
}

#[test]
fn jq_tries_the_next_pattern_after_an_error_in_a_tail_call() {
    check(&[
        (
            r#"jq -nc 'def f: . as [$a] ?// $a | if ($a|type) == "number" and $a < 3 then [$a+1] | f else error("z\($a)") end; [0] | try f catch .'"#,
            "\"z[0]\"\n",
        ),
        (
            r#"jq -nc '[1] | . as [$a] ?// $a | if ($a|type) == "number" then error("no") else $a end'"#,
            "[1]\n",
        ),
    ]);
}

#[test]
fn jq_deletes_below_several_children() {
    check(&[
        (
            r#"jq -nc '[{x:1,y:2},{x:3},{y:4}] | del(.[].x)'"#,
            "[{\"y\":2},{},{\"y\":4}]\n",
        ),
        (
            r#"jq -nc '[[1,2,3],[4,5,6]] | delpaths([[0,1],[1,0],[1,2]])'"#,
            "[[1,3],[5]]\n",
        ),
        (
            r#"jq -nc '{a:[1,{b:2,c:3}],d:4} | del(.a[1].b, .a[0], .d)'"#,
            "{\"a\":[{\"c\":3}]}\n",
        ),
        (
            r#"jq -nc '[{x:[1,2,3]},{x:[4,5,6]}] | del(.[0:1][].x[0])'"#,
            "[{\"x\":[2,3]},{\"x\":[4,5,6]}]\n",
        ),
        (
            r#"jq -nc '[1,[2,3]] as $a | $a | del(.[-1][0]), $a'"#,
            "[1,[3]]\n[1,[2,3]]\n",
        ),
    ]);
}
