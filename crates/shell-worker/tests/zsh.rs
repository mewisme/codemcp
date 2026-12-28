//! Builtins of both dialects and the zsh parameters, patterns and modules. Bash results are those of GNU bash 5.3,
//! zsh ones follow the zsh 5.9 sources.
#![allow(missing_docs)]

mod common;

use std::net::TcpListener;
use std::time::{Duration, Instant};

use common::{Dir, Out, run};
use serde_json::json;

/// Runs `script` as a zsh script file in `dir`.
fn zsh_in(dir: &Dir, script: &str) -> Out {
    dir.write("s.zsh", script);
    dir.sh("zsh -f ./s.zsh")
}

/// The zsh code `script` prints exactly `text`, says nothing on stderr and succeeds.
fn zsh(script: &str, text: &str) {
    let out = zsh_in(&Dir::new(), script);
    assert_eq!(
        (out.stdout.as_str(), out.stderr.as_str(), out.code),
        (text, "", Some(0)),
        "{script}: {out:?}"
    );
}

/// The bash code `script` prints exactly `text`; what it says on stderr.
fn bash(script: &str, text: &str) -> String {
    let out = Dir::new().sh(script);
    assert_eq!(out.stdout, text, "{script}: {out:?}");
    out.stderr
}

/// `script` fails with `message` in a shell of its own, and the shell that started it goes on.
fn zsh_fails(script: &str, message: &str) {
    let dir = Dir::new();
    dir.write("s.zsh", script);
    let out = dir.sh("zsh -f ./s.zsh; echo after");
    assert!(out.stderr.contains(message), "{out:?}");
    assert!(out.stdout.ends_with("after\n"), "{out:?}");
}

/// `large` took no more than linear time against `small`, a quarter of its size (with room for a busy machine).
fn linear(what: &str, small: Duration, large: Duration) {
    assert!(
        large < small * 8 + Duration::from_millis(400),
        "{what}: {small:?}, then {large:?} for four times as much"
    );
}

#[test]
fn printf_takes_any_precision() {
    let script = "printf %.70000f 1.5 >f; printf %.70000e 1.5 >e; printf %.70000g 1.5 >g\n\
                  printf %#.70000g 1.5 >G2; printf %.70000f 1e300 >big; echo done\n";
    for shell in ["", "zsh -f "] {
        let dir = Dir::new();
        dir.write("s", script);
        let out = dir.sh(&if shell.is_empty() {
            script.to_owned()
        } else {
            format!("{shell}./s")
        });
        assert_eq!(out.stdout, "done\n", "{out:?}");
        let read = |name| String::from_utf8(dir.read(name)).unwrap();
        assert_eq!(read("f"), format!("1.5{}", "0".repeat(69_999)));
        assert_eq!(read("e"), format!("1.5{}e+00", "0".repeat(69_999)));
        assert_eq!(read("g"), "1.5");
        assert_eq!(read("G2"), format!("1.5{}", "0".repeat(69_998)));
        assert_eq!(read("big").len(), 301 + 1 + 70_000);
    }
}

#[test]
fn a_number_past_64_bits_is_no_integer_operand() {
    let err = bash(
        "for n in 9223372036854775808 18446744073709551617; do\n\
         shift $n; echo $?; read -n $n x <<<abc; echo $?; [ $n -gt 5 ]; echo $?; [ $n -eq 1 ]; echo $?\n\
         done\n\
         [ -9223372036854775808 -lt 0 ]; echo $?; [ -9223372036854775809 -lt 0 ]; echo $?\n",
        "2\n1\n2\n2\n2\n1\n2\n2\n0\n2\n",
    );
    for (message, times) in [
        ("numeric argument required", 2),
        ("invalid number", 2),
        ("integer expected", 5),
    ] {
        assert_eq!(err.matches(message).count(), times, "{message}: {err}");
    }
}

#[test]
fn a_program_shell_keeps_no_history_file_editor_or_socket() {
    let dir = Dir::new();
    let out = dir.sh("HISTFILE=$PWD/h; set -o history; echo a; history -w; echo $?");
    assert_eq!(out.stdout, "a\n1\n", "{out:?}");
    assert!(!dir.exists("h"));
    let out = zsh_in(
        &dir,
        "HISTFILE=$PWD/h SAVEHIST=10\nprint -s a\nfc -W h2\nprint $?\n",
    );
    // A script has no history to write.
    assert_eq!(out.stdout, "0\n", "{out:?}");
    // An interactive shell is the program on `PATH` where there is one (macOS has /bin/zsh).
    let out = dir.sh("PATH=/nonexistent zsh -f -i ./s.zsh");
    assert!(
        out.stderr
            .contains("history files are not available in this shell"),
        "{out:?}"
    );
    assert!(!dir.exists("h") && !dir.exists("h2"));
    let out = zsh_in(&dir, "zmodload zsh/zle\nprint $?\n");
    assert_eq!(out.stdout, "1\n", "{out:?}");

    let server = TcpListener::bind("127.0.0.1:0").unwrap();
    server.set_nonblocking(true).unwrap();
    let port = server.local_addr().unwrap().port();
    let out = zsh_in(
        &dir,
        &format!("zmodload zsh/net/tcp\nztcp 127.0.0.1 {port} && print connected\nprint end\n"),
    );
    assert_eq!(out.stdout, "end\n", "{out:?}");
    assert!(!out.stderr.is_empty(), "{out:?}");
    assert!(server.accept().is_err(), "a connection was made");

    zsh(
        "zparseopts -D -E a=x b:=y\nmkdir -p d/e && [[ -d d/e ]] && print ok\n",
        "ok\n",
    );
}

#[test]
fn a_recursive_zsh_file_command_takes_linear_time() {
    let time = |files: u32| {
        let dir = Dir::new();
        for i in 0..files {
            dir.write(&format!("t/{}/{i}", i % 50), "");
        }
        dir.write(
            "s.zsh",
            "zmodload zsh/files\nzf_chmod -R 755 t && zf_rm -rf t && print ok\n",
        );
        let start = Instant::now();
        let out = run(dir.path(), "zsh -f ./s.zsh", json!({}), 120_000);
        let took = start.elapsed();
        assert_eq!(out.stdout, "ok\n", "{out:?}");
        assert!(!dir.exists("t"));
        took
    };
    linear("zf_chmod -R and zf_rm -rf", time(1000), time(4000));
}

#[test]
fn a_recursive_zsh_rm_asks_and_reports() {
    // Every file and then its directory, in one walk.
    let dir = Dir::new();
    dir.write("d/a", "");
    dir.write("e/a", "");
    let out = zsh_in(
        &dir,
        "zmodload zsh/files\n{ sleep 0.2; print 'y\\ny' } | zf_rm -ri d\nprint $?\nprint 'n\\nn' | zf_rm -ri e\nprint $?\n",
    );
    assert_eq!(out.stdout, "0\n0\n", "{out:?}");
    assert!(!dir.exists("d") && dir.exists("e/a"));
    for prompt in [
        "zf_rm: remove `d/a'? ",
        "zf_rm: remove `d'? ",
        "zf_rm: remove `e/a'? ",
        "zf_rm: remove `e'? ",
    ] {
        assert_eq!(
            out.stderr.matches(prompt).count(),
            1,
            "{prompt}: {}",
            out.stderr
        );
    }
    // A kept file keeps its directory, which is an error without `-f`.
    let out = zsh_in(
        &dir,
        "zmodload zsh/files\nprint 'n\\ny' | zf_rm -ri e\nprint $?\nzf_rm nothing\nprint $?\nzf_rm -f nothing\n\
         print $?\nzf_rm e\nprint $?\nzf_rm -r e\nprint $?\n",
    );
    assert_eq!(out.stdout, "1\n1\n0\n1\n0\n", "{out:?}");
    assert!(out.stderr.contains("nothing: no such file"), "{out:?}");
    assert!(!dir.exists("e"));
}

#[test]
fn a_recursive_zsh_rm_removes_directory_links_and_not_their_targets() {
    let dir = Dir::new();
    dir.write("target/keep", "kept");
    dir.write("t/sub/file", "");
    let (target, links) = (dir.path().join("target"), dir.path().join("t"));
    #[cfg(windows)]
    {
        let made = std::process::Command::new("cmd")
            .args(["/d", "/c", "mklink", "/J"])
            .arg(links.join("junction"))
            .arg(&target)
            .output()
            .unwrap();
        assert!(made.status.success(), "{made:?}");
        // Only with the right to create one.
        let _ = std::os::windows::fs::symlink_dir(&target, links.join("sub/link"));
    }
    #[cfg(unix)]
    std::os::unix::fs::symlink(&target, links.join("sub/link")).unwrap();
    let out = zsh_in(&dir, "zmodload zsh/files\nzf_rm -rf t\nprint $?\n");
    assert_eq!(out.stdout, "0\n", "{out:?}");
    assert!(!dir.exists("t"), "{out:?}");
    assert_eq!(dir.read("target/keep"), b"kept");
}

#[test]
fn a_width_of_any_size_is_an_error_or_ignored() {
    for format in ["'%99999999999d'", "'%.99999999999f'", "'%*d' 99999999999"] {
        let out = zsh_in(&Dir::new(), &format!("printf {format} 1\nprint \"[$?]\"\n"));
        assert_eq!(out.stdout, "[1]\n", "{format}: {out:?}");
        assert!(out.stderr.contains("out of range"), "{format}: {out:?}");
    }
    zsh(
        "printf '%5d|%-4s|%.2f\\n' 7 ab 1.255\n",
        "    7|ab  |1.25\n",
    );
    zsh(
        "x='%99999999999Ga%99999999999{b%}'\nprint -r -- \"${(%)x}\"\n\
         x='%D{%99999999999Y}'\nprint -r -- \"[${(%)x}]\"\n",
        "ab\n[]\n",
    );
    // As bash: a time longer than its buffer is dropped.
    bash(
        "printf '[%(%99999999999Y)T]\\n' 0; printf '[%(%100Y)T]\\n' 0 | wc -c",
        "[]\n103\n",
    );
    let dir = Dir::new();
    dir.write("big", "x".repeat(300_000));
    let out = zsh_in(
        &dir,
        "zmodload zsh/system\nsysread -s 2147483647 a <big\nprint $#a\nsysread -s 200000 a <big\nprint $#a\n\
         sysread -s 5 a <big\nprint $a\nprint abc | sysread -s 2147483647 a\nprint -rn -- $a\n",
    );
    assert_eq!(out.stdout, "300000\n200000\nxxxxx\nabc\n", "{out:?}");
}

#[test]
fn a_deeply_nested_zsh_pattern_is_a_bad_pattern() {
    let groups = |n: usize| format!("{}x{}", "(".repeat(n), ")".repeat(n));
    let script = |p: &str| {
        format!("setopt extendedglob\np='{p}'\n[[ x == ${{~p}} ]] && print yes\nprint end\n")
    };
    zsh(&script(&groups(200)), "yes\nend\n");
    zsh(&script(&format!("{}x", "^".repeat(4))), "yes\nend\n");
    zsh_fails(&script(&groups(6000)), "bad pattern");
    zsh_fails(&script(&format!("{}x", "^".repeat(6000))), "bad pattern");
}

#[test]
fn an_element_of_a_zsh_parameter_table_can_be_unset() {
    zsh(
        "zmodload zsh/parameter\n\
         ll() { print hi }\n\
         alias q=1\nalias -g GG=1\nalias -s txt=1\nsetopt extendedglob\n\
         unset 'functions[ll]' 'aliases[q]' 'galiases[GG]' 'saliases[txt]' 'options[extendedglob]'\n\
         print $+functions[ll] $+aliases[q] $+galiases[GG] $+saliases[txt] $options[extendedglob]\n\
         unset 'functions[none]' 'aliases[none]'\n\
         alias a=1 b=2\naliases=(c 3)\nprint ${(k)aliases}\naliases[d]=4\nprint ${(ok)aliases}\n\
         aliases=()\nprint $#aliases\n",
        "0 0 0 0 off\nc\nc d\n0\n",
    );
    zsh_fails(
        "zmodload zsh/parameter\nll() { print hi }\nunset 'functions[ll]'\nll\n",
        "command not found: ll",
    );
}

#[test]
fn a_zsh_array_index_far_past_the_end_is_refused() {
    zsh(
        "a=(1 2)\nb=(\"${(@)a[5,8]}\")\nprint $#b\nb=(\"${(@)a[3,99999]}\")\nprint $#b\n\
         b=(\"${(@)a[2,8]}\")\nprint $#b\na[5]=x\nprint $#a\na=([4]=y)\nprint $#a\n",
        "1\n1\n1\n5\n4\n",
    );
    for script in [
        "a[9000000000000000000]=x",
        "a=(1); a[9000000000]=x",
        "a=(1); a[9000000000,9000000001]=(x y)",
        "a=([9000000000000000000]=x)",
        "a=(1); a+=([9000000000]=x)",
    ] {
        zsh_fails(script, "a: subscript too large");
    }
    let err = bash("a[9000000000000000000]=x\nemulate zsh\nprint $#a", "");
    assert!(err.contains("a: subscript too large"), "{err}");
}

#[test]
fn a_unique_tied_array_keeps_its_scalar_unique() {
    zsh(
        "typeset -T FOO foo\ntypeset -U foo\nfoo=(a a b)\nprint $FOO\nfoo+=(a c)\nprint $FOO\n\
         foo[4]=a\nprint $FOO $#foo\ntypeset -UT BAR bar\nbar=(x y x)\nprint $BAR $#bar\n",
        "a:b\na:b:c\na:b:c 3\nx:y 2\n",
    );
}

#[test]
fn shifting_a_long_list_takes_linear_time() {
    bash(
        "set -- 1 2 3 4 5; (shift; echo $*); shift 4; echo \"$# $1\"; shift 2; echo $?\n\
         f() { shift 2; echo \"$*\"; shift 2; echo \"$?$*\"; }; f a b c d; echo $*\n\
         ( set -- a b c; shift 2; echo $* ); shift; echo $#\n",
        "2 3 4 5\n1 5\n1\nc d\n0\n5\nc\n0\n",
    );
    zsh(
        "set -- 1 2 3 4 5\nshift 2\nprint $*\nshift -p\nprint $*\na=(x y z)\nshift a\nprint $a\n",
        "3 4 5\n3 4\ny z\n",
    );
    for shell in ["bash", "zsh -f"] {
        let time = |n: u32| {
            let dir = Dir::new();
            dir.write(
                "s",
                format!("set -- {{1..{n}}}\nwhile (( $# )); do shift; done\necho done\n"),
            );
            let start = Instant::now();
            let out = run(dir.path(), &format!("{shell} ./s"), json!({}), 120_000);
            let took = start.elapsed();
            assert_eq!(out.stdout, "done\n", "{out:?}");
            took
        };
        linear(shell, time(10_000), time(40_000));
    }
}

#[test]
fn deeply_nested_quotes_in_history_text_are_one_word() {
    bash(
        "printf -v x %0100000d 0; x=${x//0/'\"$('}\n\
         history -s \"echo $x\"; history -p '!!:0'; echo after",
        "echo\nafter\n",
    );
    bash(
        "history -s 'echo \"a $(b ${c}) d\" e'\nhistory -p '!!:1' '!!:2'",
        "\"a $(b ${c}) d\"\ne\n",
    );
}

#[test]
fn a_brace_range_can_be_padded_to_any_width() {
    zsh(
        "x=${(l:70000::0:):-1}\nfor i in {$x..2}; do print $#i; done\nprint {-01..1}\n",
        "70000\n70000\n-01 000 001\n",
    );
}

#[test]
fn an_array_has_no_index_after_the_last() {
    let err = bash(
        "a[9223372036854775807]=1\na+=(x)\necho \"$? ${!a[*]} ${a[-1]}\"\n\
         b=([9223372036854775807]=1 2)\necho \"$? ${!b[*]}\"\n\
         c[9223372036854775806]=1\nc+=(x y)\necho \"$? ${!c[*]}\"\n\
         a[-1]=2; echo ${a[-1]} ${#a[@]}\n",
        "1 9223372036854775807 1\n1 9223372036854775807\n1 9223372036854775806 9223372036854775807\n2 1\n",
    );
    for name in ["a", "b", "c"] {
        let message = format!("{name}[-9223372036854775808]: bad array subscript");
        assert_eq!(err.matches(&message).count(), 1, "{message}: {err}");
    }
}

#[test]
fn a_case_attribute_replaces_the_others() {
    bash(
        "declare -u u=abc; declare -l u; u=DEF; declare -p u; declare -c u; u=dEF; declare -p u\n\
         declare -u u; declare -p u; u=x; declare -p u\n\
         declare -lu b; b=aBc; declare -p b; declare -l c; declare -lu c; c=aB; declare -p c\n\
         declare -lc d; d=aB; declare -p d; declare -u e; declare +u e; e=aB; declare -p e\n",
        "declare -l u=\"def\"\ndeclare -c u=\"Def\"\ndeclare -u u=\"Def\"\ndeclare -u u=\"X\"\n\
         declare -- b=\"aBc\"\ndeclare -- c=\"aB\"\ndeclare -- d=\"aB\"\ndeclare -- e=\"aB\"\n",
    );
}

#[test]
fn listing_a_variable_never_changes_it() {
    let err = bash(
        "declare -p a=b; echo $? [$a]; x=1; declare -p x=2; echo $? $x; typeset -p x y=1; echo $?\n\
         f() { local z=1; local -p z=2; echo $? $z; }; f\n",
        "1 []\n1 1\ndeclare -- x=\"1\"\n1\n1 1\n",
    );
    for name in ["a=b", "x=2", "y=1", "z=2"] {
        assert!(err.contains(&format!("{name}: not found")), "{name}: {err}");
    }
    // With a name, `export -p` and `readonly -p` do what they do without `-p`.
    bash(
        "x=1; export -p x; bash -c 'echo $x'; export -p y=3; declare -p y; readonly -p x; declare -p x",
        "1\ndeclare -x y=\"3\"\ndeclare -rx x=\"1\"\n",
    );
}

#[test]
fn variables_traps_and_options_behave_as_in_bash() {
    let dir = Dir::new();
    dir.sh("LC_ALL=C.UTF-8\n\
         declare -c x; x=$'\\xffABC'; printf %s \"$x\" >o; x=$'a\\xffBC'; printf %s \"$x\" >>o\n\
         x=$'\\u00e9\\xffBC'; printf %s \"$x\" >>o");
    assert_eq!(dir.read("o"), b"\xffabcA\xffbc\xc3\x89\xffbc");

    let err = bash("readonly RANDOM\nRANDOM=5\necho $?", "1\n");
    assert!(err.contains("RANDOM: readonly variable"), "{err}");

    bash(
        "set -a; a=(1 2); declare -p a; b=1; declare -p b; a+=(3); a[1]=3; declare -p a; z[2]=1; declare -p z\n\
         b=(1); declare -p b; a=4; declare -p a; v+=5; declare -p v",
        "declare -a a=([0]=\"1\" [1]=\"2\")\ndeclare -x b=\"1\"\ndeclare -a a=([0]=\"1\" [1]=\"3\" [2]=\"3\")\n\
         declare -a z=([2]=\"1\")\ndeclare -ax b=([0]=\"1\")\ndeclare -ax a=([0]=\"4\" [1]=\"3\" [2]=\"3\")\n\
         declare -x v=\"5\"\n",
    );

    bash("set -o nope; echo $?; set +o nope; echo $?", "2\n2\n");
    bash("set -o posix; set -o nope\necho alive", "");

    bash(
        "trap 'echo bye' EXIT; (trap); echo 1; (trap - INT; trap); echo 2; (trap 'echo int' INT; trap); echo 3\n\
         (trap -p EXIT; trap - EXIT; trap -p); echo 4; (trap 'echo sub' EXIT; trap -p)",
        "trap -- 'echo bye' EXIT\n1\n2\ntrap -- 'echo int' SIGINT\n3\ntrap -- 'echo bye' EXIT\n4\n\
         trap -- 'echo sub' EXIT\nsub\nbye\n",
    );
}

#[test]
fn history_path_modifiers_cut_as_in_bash() {
    for (word, h, t, r, e) in [
        ("abc", "abc", "abc", "abc", "abc"),
        ("a/b/c", "a/b", "c", "a/b/c", "a/b/c"),
        ("/abc", "", "abc", "/abc", "/abc"),
        ("a.b", "a.b", "a.b", "a", ".b"),
        ("a/b.c/d", "a/b.c", "d", "a/b", ".c/d"),
        ("a/", "a", "", "a/", "a/"),
        ("x/a.tar.gz", "x", "a.tar.gz", "x/a.tar", ".gz"),
    ] {
        bash(
            &format!(
                "for m in h t r e; do bash -c 'history -s echo \"$1\"; echo \"[$(history -p \"!!:\\$:$2\")]\"' \
                 x {word} $m; done"
            ),
            &format!("[{h}]\n[{t}]\n[{r}]\n[{e}]\n"),
        );
    }
}
