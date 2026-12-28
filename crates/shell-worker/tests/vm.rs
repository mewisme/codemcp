//! Expansion, pattern matching and functions of the embedded engine, with the results GNU bash 5.3 gives.
#![allow(missing_docs)]

mod common;

use std::fmt::Write as _;
use std::time::{Duration, Instant};

use codemcp_shell_worker::frame::{Kind, read_frame, write_frame};
use common::{Dir, run};
use serde_json::json;

/// `script` prints exactly `text`, says nothing on stderr and succeeds.
fn prints(script: &str, text: &str) {
    let out = Dir::new().sh(script);
    assert_eq!(out.stdout, text, "{script}: {out:?}");
    assert_eq!(out.stderr, "", "{script}: {out:?}");
    assert_eq!(out.code, Some(0), "{script}: {out:?}");
}

/// The bytes `script` writes to the file `o`.
fn bytes(script: &str) -> Vec<u8> {
    let dir = Dir::new();
    let out = dir.sh(script);
    assert_eq!(out.code, Some(0), "{script}: {out:?}");
    dir.read("o")
}

#[test]
fn reading_a_file_named_by_a_substitution() {
    for form in [
        "$(< $(echo file))",
        "$(< \"$(echo file)\")",
        "$(< `echo file`)",
        "$(< <(cat file))",
        "$(< \"dir$(echo /)in\")",
        "$(< $name)",
        "$(< file)",
    ] {
        let dir = Dir::new();
        dir.write("file", "data\n");
        dir.write("dir/in", "data\n");
        // The alias makes the body run from its text rather than as compiled.
        for before in ["", "shopt -s expand_aliases; alias zz=true\n"] {
            let script =
                format!("{before}name=file; echo {form}; echo \"[{form}]\"; x={form}\necho \"$x\"");
            let out = dir.sh(&script);
            assert_eq!(
                (out.stdout.as_str(), out.stderr.as_str()),
                ("data\n[data]\ndata\n", ""),
                "{script}"
            );
        }
    }
    // Only a lone redirection reads the file.
    let dir = Dir::new();
    dir.write("file", "data\n");
    for body in [
        "true; < $(echo file)",
        "! < $(echo file)",
        "a=1 < $(echo file)",
        "< $(echo file) &",
    ] {
        let out = dir.sh(&format!("echo \"[$({body})]\""));
        assert_eq!(out.stdout, "[]\n", "{body}: {out:?}");
    }
}

#[test]
fn a_prompt_expansion_runs_the_commands_in_the_value() {
    let value = "x='$(echo hi)-`echo there`'; ";
    for (script, text) in [
        ("echo ${x@P}; echo after", "hi-there\nafter\n"),
        ("echo \"<${x@P}>\"", "<hi-there>\n"),
        ("y=${x@P}; echo \"$y\"", "hi-there\n"),
        ("y=\"${x@P}\" z=1; echo \"$y$z\"", "hi-there1\n"),
        ("a=(\"${x@P}\"); echo \"${a[0]}\"", "hi-there\n"),
        (
            "for i in 1 2; do printf '%s\\n' \"$i ${x@P}\"; done",
            "1 hi-there\n2 hi-there\n",
        ),
        ("[[ ${x@P} == hi-there ]] && echo same", "same\n"),
    ] {
        prints(&format!("{value}{script}"), text);
    }
}

#[test]
fn a_subscript_met_at_run_time_can_run_a_command() {
    let a = "a=(5 6); ";
    prints(&format!("{a}declare -n r='a[$(echo 1)]'; echo $r"), "6\n");
    prints(
        &format!("{a}declare -n r='a[$(echo 1)]'; y=$r; echo $y"),
        "6\n",
    );
    prints(&format!("{a}n='a[$(echo 1)]'; echo ${{!n}}"), "6\n");
    // What ran before the command does not run again.
    prints(
        &format!("{a}declare -n r='a[$(echo 1)]'; i=0; x=$((++i)) y=$r; echo $x $y $i"),
        "1 6 1\n",
    );
}

#[test]
fn an_extglob_repeat_can_be_as_long_as_the_value() {
    let digits = "printf -v x '%0100000d' 0; ";
    prints(
        &format!("{digits}[[ $x == +([0-9]) ]]; echo $?; [[ $x == +([0-9])a ]]; echo $?"),
        "0\n1\n",
    );
    prints(
        "shopt -s extglob; printf -v x '%100000s' ''; y=\"${x}end \"; \
         echo \"[${y##+([[:space:]])}]\"; y=\"a$x\"; echo \"[${y%%+([[:space:]])}]\"; \
         y=\"${x}b\"; echo \"[${y/+([[:space:]])/-}]\"",
        "[end ]\n[a]\n[-b]\n",
    );
    prints(
        &format!(
            "shopt -s extglob\n{digits}case $x in *([a-z])) echo no;; +(0|1)) echo yes;; esac"
        ),
        "yes\n",
    );
    // One that the state machine leaves to the port of bash's matcher.
    prints(
        "printf -v x '%01000d' 0; [[ $x == +(0)!(1) ]]; echo $?; [[ $x == +(0)!(1)2 ]]; echo $?",
        "0\n1\n",
    );
}

#[test]
fn a_pattern_with_too_many_groups_is_an_error() {
    let groups = "!(a)".repeat(2000);
    let out = Dir::new().sh(&format!("[[ b == {groups} ]]\necho \"status $?\""));
    assert_eq!(out.stdout, "status 1\n", "{out:?}");
    assert!(out.stderr.contains("too many nested groups"), "{out:?}");
    // The number a pattern may have.
    let groups = "!(a)".repeat(200);
    prints(&format!("[[ b == {groups} ]]; echo $?"), "0\n");
}

#[test]
fn a_zsh_group_repeated_too_often_is_an_error() {
    let script = |n: usize| {
        format!("zsh -c 'setopt extendedglob; x=${{(l:{n}::0:)}}; [[ $x == (0|1)# ]]; echo $?'")
    };
    prints(&script(100), "0\n");
    let out = Dir::new().sh(&format!("{}; echo after", script(20_000)));
    assert!(out.stdout.ends_with("after\n"), "{out:?}");
    assert!(out.stderr.contains("too many nested groups"), "{out:?}");
}

#[test]
fn replacing_a_class_takes_time_linear_in_the_value() {
    let start = Instant::now();
    prints(
        "printf -v x '%0200000d' 0; y=${x//[^a-z]/_}; echo ${#y} ${y:0:3}; \
         y=${x//[[:digit:]]/}; echo ${#y}; y=${x//?/ab}; echo ${#y}",
        "200000 ___\n0\n400000\n",
    );
    assert!(
        start.elapsed() < Duration::from_secs(10),
        "{:?}",
        start.elapsed()
    );
    prints(
        "x=abcabc; echo ${x//[bc]/-} ${x/[bc]/-} ${x/#?/-} ${x/%[!a]/-}; LC_ALL=C.UTF-8; x=aéb; echo ${x//[é]/-} ${x//?/-}",
        "a--a-- a-cabc -bcabc abcab-\na-b ---\n",
    );
}

#[test]
fn a_timeout_ends_a_pattern_match() {
    // The groups inside each other are tried at every pair of places, so each level multiplies the time by thousands;
    // `!( )` leaves the pattern to the port of bash's matcher.
    let value = "printf -v x '%0400d' 0; p='+(+(+(+(+(0)))))!(0)b'; shopt -s extglob\n";
    for command in [
        "[[ $x == $p ]]",
        "case $x in $p) ;; esac",
        "y=${x//$p/-}",
        "echo ${x##$p}",
        "echo \"${x%%$p}\" | cat",
        "y=$(echo ${x#$p})",
    ] {
        let start = Instant::now();
        let out = run(
            Dir::new().path(),
            &format!("{value}{command}; echo ended"),
            json!({}),
            700,
        );
        assert!(out.timed_out, "{command}: {out:?}");
        assert_eq!(out.stdout, "", "{command}");
        assert!(
            start.elapsed() < Duration::from_secs(4),
            "{command}: {:?}",
            start.elapsed()
        );
    }
}

#[test]
fn a_session_goes_on_after_a_match_was_ended() {
    let dir = Dir::new();
    let (in_r, mut to_worker) = std::io::pipe().unwrap();
    let (mut from_worker, out_w) = std::io::pipe().unwrap();
    let worker = std::thread::spawn(move || codemcp_shell_worker::serve(in_r, out_w));
    let mut seq = 0;
    let mut send = |kind, v: serde_json::Value| {
        write_frame(
            &mut to_worker,
            kind,
            seq,
            &[5; 16],
            v.to_string().as_bytes(),
        )
        .unwrap();
        seq += 1;
    };
    send(
        Kind::Hello,
        json!({"v": 1, "requestId": "s", "persistent": true}),
    );
    assert_eq!(read_frame(&mut from_worker).unwrap().kind, Kind::Ready);
    let mut sh = |command: &str, timeout_ms: u32| {
        send(
            Kind::Execute,
            json!({"requestId": "r", "command": command, "env": {}, "timeoutMs": timeout_ms, "cwd": dir.path().to_str()}),
        );
        let mut out = Vec::new();
        loop {
            let f = read_frame(&mut from_worker).unwrap();
            if f.kind != Kind::Stdout {
                let done: serde_json::Value = serde_json::from_slice(&f.payload).unwrap();
                return (String::from_utf8(out).unwrap(), done["timedOut"] == true);
            }
            out.extend_from_slice(&f.payload);
        }
    };
    let slow = "kept=1; printf -v x '%0400d' 0; [[ $x == +(+(+(+(+(0)))))!(0)b ]]; echo ended";
    assert_eq!(sh(slow, 700), (String::new(), true));
    let next = "[[ $x == +(0)!(1) ]] && echo $kept ${#x} ${x//[0]/}.";
    assert_eq!(sh(next, 20_000), ("1 400 .\n".to_owned(), false));
    drop(to_worker);
    worker.join().unwrap();
}

#[test]
fn arithmetic_on_an_unset_array_makes_no_element_0() {
    for (script, text) in [
        ("((a[2]=7)); declare -p a", "declare -a a=([2]=\"7\")\n"),
        (
            "for i in 1 2 2; do ((h[i]++)); done; declare -p h; echo ${#h[@]} \"${!h[@]}\"",
            "declare -a h=([1]=\"1\" [2]=\"2\")\n2 1 2\n",
        ),
        ("let 'a[3]=1'; declare -p a", "declare -a a=([3]=\"1\")\n"),
        (": $((a[3]=1)); declare -p a", "declare -a a=([3]=\"1\")\n"),
        (
            "f() { local a; ((a[2]=1)); declare -p a; }; f; declare -p a 2>/dev/null || echo unset",
            "declare -a a=([2]=\"1\")\nunset\n",
        ),
        (
            "declare a; ((a[2]+=4)); declare -p a",
            "declare -a a=([2]=\"4\")\n",
        ),
        (
            "declare -i n; ((n[2]=4)); declare -p n",
            "declare -ai n=([2]=\"4\")\n",
        ),
        // A value the variable has stays, an empty one too.
        (
            "a=x; ((a[2]=1)); declare -p a",
            "declare -a a=([0]=\"x\" [2]=\"1\")\n",
        ),
        (
            "a=; ((a[2]=1)); declare -p a",
            "declare -a a=([0]=\"\" [2]=\"1\")\n",
        ),
        ("((a[0]=1)); declare -p a", "declare -a a=([0]=\"1\")\n"),
        (
            "declare -A m; ((m[k]=1)); declare -p m",
            "declare -A m=([k]=\"1\" )\n",
        ),
    ] {
        prints(script, text);
    }
}

#[test]
fn globstar_lists_what_the_directory_tells() {
    let dir = Dir::new();
    for name in ["a/b/c", "a/b/d.x", "a/e.x", "f.x", "g/h/i/j.x", ".k/l"] {
        dir.write(name, "");
    }
    for (pattern, text) in [
        ("**", "a a/b a/b/c a/b/d.x a/e.x f.x g g/h g/h/i g/h/i/j.x"),
        ("**/", "a/ a/b/ g/ g/h/ g/h/i/"),
        ("**/*.x", "a/b/d.x a/e.x f.x g/h/i/j.x"),
        ("*/", "a/ g/"),
        ("a/*/", "a/b/"),
        ("./*/*/", "./a/b/ ./g/h/"),
        ("a/**", "a/ a/b a/b/c a/b/d.x a/e.x"),
        ("*/*", "a/b a/e.x g/h"),
        ("\"$PWD\"/g/*/", "$PWD/g/h/"),
    ] {
        let out = dir.sh(&format!(
            "shopt -s globstar; set -- {pattern}; [[ \"$*\" == \"{text}\" ]] || echo \"$*\""
        ));
        assert_eq!(out.stdout, "", "{pattern}: {out:?}");
        assert_eq!(out.code, Some(0), "{pattern}: {out:?}");
    }
}

/// How long `count` functions take to define and call, defined within `open` and `close`.
fn functions(open: &str, close: &str, count: usize) -> Duration {
    let mut script = format!("{open}\n");
    for i in 0..count {
        writeln!(
            script,
            "f{i}() {{\n  local a=$1\n  if [ \"$a\" = {i} ]; then\n    n=$((n + 1))\n  fi\n}}"
        )
        .unwrap();
    }
    writeln!(script, "{close}").unwrap();
    for i in 0..count {
        writeln!(script, "f{i} {i}").unwrap();
    }
    script.push_str("echo $n\n");
    let dir = Dir::new();
    dir.write("lib.sh", &script);
    let start = Instant::now();
    let out = run(dir.path(), ". ./lib.sh", json!({}), 300_000);
    assert_eq!(out.stdout, format!("{count}\n"), "{out:?}");
    start.elapsed()
}

#[test]
fn functions_in_a_block_cost_what_they_do_outside() {
    functions("", "", 50);
    let plain = functions("", "", 1000);
    for (open, close) in [("{", "}"), ("if [ -z \"$LOADED\" ]; then", "fi")] {
        let block = functions(open, close, 1000);
        assert!(
            block < plain * 4 + Duration::from_secs(1),
            "{open}: {block:?} against {plain:?}"
        );
    }
}

#[test]
fn functions_in_a_block_keep_their_lines_text_and_documents() {
    let script = r#"{
f() {
  echo "$1 $LINENO ${FUNCNAME[0]}"
  g() { echo "inner $LINENO"; cat <<<"$1"; }
  g "x $1"
}
h() { cat <<E; echo "after $LINENO"; }
body $1
E
k() { cat; } <<K
k's own
K
f one; h two; k
}
f two
declare -f g h k
shopt -s extdebug; declare -F f g h
"#;
    let text = "one 3 f\ninner 4\nx one\nbody two\nafter 7\nk's own\ntwo 3 f\ninner 4\nx two\n\
                g () \n{ \n    echo \"inner $LINENO\";\n    cat <<< \"$1\"\n}\n\
                h () \n{ \n    cat <<E\nbody $1\nE\n\n    echo \"after $LINENO\"\n}\n\
                k () \n{ \n    cat\n} <<K\nk's own\nK\n\n\
                f 2 bash\ng 4 bash\nh 7 bash\n";
    let out = Dir::new().sh(script);
    assert_eq!(out.stdout, text, "{out:?}");
    // Aliases are part of what was parsed.
    prints(
        "shopt -s expand_aliases\nalias say='echo said'\n{\nf() { say \"$1\"; }\ng() { echo plain; }\n}\nunalias say\nf x; g",
        "said x\nplain\n",
    );
    prints(
        "(f() { echo sub; }; f); x=$(g() { echo comsub $LINENO; }; g); echo $x",
        "sub\ncomsub 1\n",
    );
}

#[test]
fn cutting_and_changing_case_keep_invalid_bytes() {
    for locale in ["", "LC_ALL=C.UTF-8; "] {
        for (script, want) in [
            (r"x=$'\xff\xfeab'; printf %s ${x:0:3}", &b"\xff\xfea"[..]),
            (r"x=$'\xff\xfeab'; printf %s ${x:1}", b"\xfeab"),
            (r"x=$'a\xe9b\xc3\xa9c'; printf %s ${x: -2}", b"\xc3\xa9c"),
            (
                r"x=$'a\xe9b\xc3\xa9c'; printf %s ${x:1:3}",
                b"\xe9b\xc3\xa9",
            ),
            (r"x=$'\xe2\x82a'; printf %s ${x:1}${#x}", b"\x82a3"),
            (r"x=$'\xe9ab'; printf %s ${x^}", b"\xe9ab"),
            (r"x=$'\xe9ab'; printf %s ${x^^}", b"\xe9AB"),
            (r"x=$'\xe9AB'; printf %s ${x,,}", b"\xe9ab"),
            (r"x=$'\xff\xc3\xa9b'; printf %s ${x^^}", b"\xff\xc3\x89B"),
            (r"x=$'\xe9aB'; printf %s ${x~~}", b"\xe9Ab"),
            (r"x=$'\xe9ab'; printf %s ${x^^[a]}", b"\xe9Ab"),
        ] {
            let script = format!("{locale}{script} >o");
            assert_eq!(
                bytes(&script).escape_ascii().to_string(),
                want.escape_ascii().to_string(),
                "{script}"
            );
        }
    }
}

#[test]
fn a_locale_without_utf_8_counts_bytes() {
    prints("x=aé; echo ${#x} ${x:1}", "2 é\n");
    prints("LC_ALL=C.UTF-8; x=aé; echo ${#x} ${x:1}", "2 é\n");
    prints(
        "LC_ALL=C; x=aé; echo ${#x}; LANG=en_US.UTF-8; echo ${#x}; LC_ALL=; echo ${#x}",
        "3\n3\n2\n",
    );
    prints(
        "LC_ALL=C.UTF-8; n() { local LC_ALL=C; echo ${#1}; }; n é; x=é; echo ${#x}",
        "2\n1\n",
    );
    prints(
        "a=(é ab); LC_ALL=C; echo ${#a[0]} ${#a[1]} ${#a}; set -- éé; echo ${#1}",
        "2 2 2\n4\n",
    );
    for (script, want) in [
        ("LC_ALL=C; x=é; printf %s ${x:0:1}", &b"\xc3"[..]),
        ("LC_ALL=C; x=aéb; printf %s ${x:2:2}", b"\xa9b"),
        ("LC_ALL=C; x=aéb; printf %s ${x: -2}", b"\xa9b"),
        ("LC_ALL=C; x=éa; printf %s ${x^^}", b"\xc3\xa9A"),
        ("f() { local LC_ALL=C; printf %s ${1:0:1}; }; f é", b"\xc3"),
    ] {
        assert_eq!(bytes(&format!("{script} >o")), want, "{script}");
    }
}
