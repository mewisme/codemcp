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
