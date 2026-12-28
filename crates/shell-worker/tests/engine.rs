//! Statements, variables and process substitution of the embedded engine, with the results GNU bash 5.3 gives.
#![allow(missing_docs)]

mod common;

use std::io::{PipeReader, PipeWriter, pipe};
use std::path::Path;
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use codemcp_shell_worker::frame::{Kind, read_frame, write_frame};
use common::{Dir, Out, run};
use serde_json::{Value, json};

/// Runs `script` `times` times, each in its own directory holding `files`, and hands every result to `check`.
fn repeat(times: usize, files: &[(&str, &str)], script: &str, check: impl Fn(&Dir, &Out)) {
    for _ in 0..times {
        let dir = Dir::new();
        for (name, text) in files {
            dir.write(name, text);
        }
        let out = dir.sh(script);
        check(&dir, &out);
    }
}

/// `script` writes exactly `text` to the file `o` through an output substitution, in every one of `times` runs.
fn writes(times: usize, script: &str, text: &str) {
    repeat(times, &[], script, |dir, out| {
        assert_eq!(out.code, Some(0), "{script}: {out:?}");
        assert!(dir.exists("o"), "{script}: no file: {out:?}");
        assert_eq!(
            String::from_utf8_lossy(&dir.read("o")),
            text,
            "{script}: {out:?}"
        );
    });
}

/// A worker in persistent mode.
struct Session {
    input: PipeWriter,
    output: PipeReader,
    worker: Option<JoinHandle<i32>>,
    seq: u32,
}

const NONCE: [u8; 16] = [9; 16];

impl Session {
    fn new() -> Self {
        let (in_r, input) = pipe().unwrap();
        let (output, out_w) = pipe().unwrap();
        let worker = std::thread::spawn(move || codemcp_shell_worker::serve(in_r, out_w));
        let mut s = Self {
            input,
            output,
            worker: Some(worker),
            seq: 0,
        };
        s.send(
            Kind::Hello,
            &json!({"v": 1, "requestId": "s", "persistent": true}),
        );
        assert_eq!(read_frame(&mut s.output).unwrap().kind, Kind::Ready);
        s
    }

    fn send(&mut self, kind: Kind, v: &Value) {
        write_frame(
            &mut self.input,
            kind,
            self.seq,
            &NONCE,
            v.to_string().as_bytes(),
        )
        .unwrap();
        self.seq += 1;
    }

    /// The output and the `done` payload of `script`.
    fn sh(&mut self, cwd: &Path, script: &str, timeout_ms: u32) -> (String, Value) {
        let id = format!("r{}", self.seq);
        self.send(
            Kind::Execute,
            &json!({"requestId": id, "command": script, "env": {}, "timeoutMs": timeout_ms, "cwd": cwd.to_str()}),
        );
        let mut out = Vec::new();
        loop {
            let f = read_frame(&mut self.output).unwrap();
            if f.kind == Kind::Stdout {
                out.extend_from_slice(&f.payload);
                continue;
            }
            assert_eq!(
                f.kind,
                Kind::Done,
                "{}",
                String::from_utf8_lossy(&f.payload)
            );
            return (
                String::from_utf8_lossy(&out).into_owned(),
                serde_json::from_slice(&f.payload).unwrap(),
            );
        }
    }

    fn close(mut self) {
        let worker = self.worker.take().unwrap();
        drop(self);
        worker.join().unwrap();
    }
}

#[test]
fn a_session_run_moves_to_the_directory_it_names_and_keeps_exported_variables() {
    let (one, two) = (Dir::new(), Dir::new());
    one.write("here", "one");
    two.write("here", "two");
    let mut s = Session::new();
    let path = |s: &mut Session, dir: &Path| s.sh(dir, "cat here; export PATH=/x:$PATH", 10_000).0;
    assert_eq!(path(&mut s, one.path()), "one");
    assert_eq!(path(&mut s, two.path()), "two");
    let (out, _) = s.sh(two.path(), "echo \"$PATH\"", 10_000);
    assert!(out.starts_with("/x:/x:"), "{out}");
    s.close();
}

#[test]
fn output_substitutions_of_ended_subshells_keep_their_output() {
    writes(20, "echo c | tee >(cat >o) >/dev/null", "c\n");
    writes(
        5,
        "echo c | tee >(cat >o) >/dev/null; wait; sleep 0.2; cat o",
        "c\n",
    );
    writes(20, "(echo c > >(cat >o))", "c\n");
    writes(20, "x=$(echo c > >(cat >o))", "c\n");
    writes(20, "f() { echo c > >(cat >o); }; f", "c\n");
    writes(20, "f() { (echo c > >(cat >o)); }; f | cat", "c\n");
    writes(20, "(echo c > >(cat >o)) & wait", "c\n");
    writes(20, "bash -c 'echo c > >(cat >o)'", "c\n");
    writes(20, "timeout 9 bash -c 'echo c > >(cat >o)'", "c\n");
    writes(20, "(echo c > >(cat > >(cat >o)))", "c\n");
    writes(
        20,
        "make() { echo out; echo 'error: x' >&2; }; make 2>&1 | tee >(grep error > o) >/dev/null",
        "error: x\n",
    );
    writes(
        5,
        "seq 1 50000 | tee >(wc -l | tr -d ' ' >o) >/dev/null",
        "50000\n",
    );
}

#[test]
fn a_substitution_that_outlives_its_command_finishes() {
    writes(5, "echo c | tee >(sleep 0.3; cat >o) >/dev/null", "c\n");
    writes(5, "echo c > >(sleep 0.3; cat >o)", "c\n");
    writes(5, "(echo c > >(sleep 0.3; cat >o)); true", "c\n");
    // The shell's own descriptors close when it exits.
    writes(5, "exec 3> >(sort >o); echo b >&3; echo a >&3", "a\nb\n");
    writes(5, "exec > >(sort >o); echo b; echo a", "a\nb\n");
}

#[test]
fn a_script_that_sends_its_output_through_tee_loses_none_of_it() {
    let body = "exec > >(tee log) 2>&1\necho a\necho b >&2\n";
    let both = |dir: &Dir, out: &Out| {
        assert_eq!(out.stdout, "a\nb\n", "{out:?}");
        assert_eq!(dir.read("log"), b"a\nb\n", "{out:?}");
        assert_eq!(out.code, Some(0));
    };
    repeat(20, &[("s.sh", body)], "bash s.sh", both);
    repeat(20, &[("s.sh", body)], "(bash s.sh) | cat", both);
    repeat(20, &[], body, both);
}

#[test]
fn a_command_substitution_reads_what_its_output_substitutions_write() {
    let shows = |times, script: &str, text: &str| {
        repeat(times, &[], script, |_, out| {
            assert_eq!(out.stdout, text, "{script}: {out:?}");
        });
    };
    shows(20, "x=$(echo c > >(cat)); echo \"[$x]\"", "[c]\n");
    shows(5, "x=$(echo c > >(sleep 0.3; cat)); echo \"[$x]\"", "[c]\n");
    shows(
        5,
        "x=$((echo c > >(sleep 0.2; cat)) ; echo d); echo $x",
        "d c\n",
    );
    shows(5, "x=$(exec > >(tee log); echo a); echo \"[$x]\"", "[a]\n");
    shows(
        5,
        "x=`echo c > >(cat > >(sleep 0.2; cat))`; echo \"[$x]\"",
        "[c]\n",
    );
    // One that closed the capture is not waited for.
    shows(
        3,
        "x=$(echo c > >(exec >/dev/null; sleep 1; echo x >late)); [ -e late ] || echo \"[$x]\"",
        "[]\n",
    );
}

#[test]
fn a_substitution_that_never_ends_does_not_hold_the_script() {
    let scripts = [
        "echo c > >(sleep 60); echo done",
        "(echo c > >(sleep 60)); echo done",
        "(echo c > >(while :; do sleep 0.05; done)); echo done",
        "echo c | tee >(sleep 60) >/dev/null; echo done",
    ];
    // Together, as each waits a while for its substitution.
    std::thread::scope(|s| {
        for script in scripts {
            s.spawn(move || {
                let start = Instant::now();
                let out = Dir::new().sh(script);
                assert_eq!(out.stdout, "done\n", "{script}: {out:?}");
                assert_eq!(out.code, Some(0), "{script}: {out:?}");
                assert!(start.elapsed() < Duration::from_secs(12), "{script}");
            });
        }
    });
}

#[test]
fn a_timeout_ends_the_substitutions() {
    let beats = "while :; do echo x >>beat; sleep 0.05; done";
    for script in [
        format!("echo c > >({beats}); sleep 60"),
        format!("(echo c > >({beats})); sleep 60"),
        // The script is over; only its substitution runs.
        format!("(echo c > >({beats}))"),
    ] {
        let dir = Dir::new();
        let start = Instant::now();
        let out = run(dir.path(), &script, json!({}), 700);
        assert!(out.timed_out, "{script}: {out:?}");
        assert!(start.elapsed() < Duration::from_secs(5), "{script}");
        let seen = dir.read("beat").len();
        std::thread::sleep(Duration::from_millis(300));
        assert_eq!(dir.read("beat").len(), seen, "{script}: still running");
    }
}

#[test]
fn background_loops_left_behind_still_end() {
    let count = "a=$(wc -l <beat); sleep 0.4; b=$(wc -l <beat); [ $a = $b ] && echo ended";
    let beats = "while :; do echo x >>beat; sleep 0.05; done";
    for script in [
        format!("({beats} & sleep 0.2); sleep 0.1; {count}"),
        format!("x=$({beats} & sleep 0.2); sleep 0.1; {count}"),
        // A job inside a substitution, and one that writes to a substitution.
        format!("(echo c > >({beats} & sleep 0.2)); sleep 0.5; {count}"),
        format!("({beats} > >(cat) & sleep 0.2); sleep 0.1; {count}"),
        // One in a command substitution that reads such a substitution.
        format!("x=$({beats} > >(cat) & sleep 0.2); sleep 0.1; {count}"),
        // Nobody can read what an input substitution would still write.
        format!("(true <({beats}); sleep 0.2); sleep 0.1; {count}"),
    ] {
        let out = Dir::new().sh(&script);
        assert_eq!(out.stdout, "ended\n", "{script}: {out:?}");
    }
}

#[test]
fn a_persistent_session_keeps_the_output_of_substitutions() {
    let dir = Dir::new();
    let mut s = Session::new();
    for i in 0..10 {
        let (out, done) = s.sh(
            dir.path(),
            &format!("echo c{i} | tee >(cat >o{i}) >/dev/null"),
            20_000,
        );
        assert_eq!((out.as_str(), &done["exitCode"]), ("", &json!(0)));
        assert_eq!(dir.read(&format!("o{i}")), format!("c{i}\n").as_bytes());
    }
    // `exec` redirects the standard output of that command only.
    for _ in 0..3 {
        let (out, _) = s.sh(dir.path(), "exec > >(tee log); echo a; echo b", 20_000);
        assert_eq!(out, "a\nb\n");
        assert_eq!(dir.read("log"), b"a\nb\n");
        assert_eq!(s.sh(dir.path(), "echo next", 20_000).0, "next\n");
        assert_eq!(dir.read("log"), b"a\nb\n");
    }
    // A descriptor kept open keeps its reader, and no command waits for it.
    s.sh(dir.path(), "exec 5> >(cat >kept)", 20_000);
    let start = Instant::now();
    for _ in 0..5 {
        s.sh(dir.path(), "echo k >&5", 20_000);
    }
    // A command that waited would run into its 20 s limit; a loaded runner needs seconds for the five.
    assert!(start.elapsed() < Duration::from_secs(15));
    s.sh(dir.path(), "exec 5>&-", 20_000);
    assert_eq!(dir.read("kept"), b"k\nk\nk\nk\nk\n");
    // One that outlasts its command goes on, and is waited for once.
    s.sh(dir.path(), "echo c > >(sleep 7; cat >late)", 20_000);
    let start = Instant::now();
    s.sh(dir.path(), "true", 20_000);
    assert!(start.elapsed() < Duration::from_secs(1));
    s.sh(dir.path(), "sleep 4", 20_000);
    assert_eq!(dir.read("late"), b"c\n");
    // Closing the session ends the rest.
    s.sh(
        dir.path(),
        "(echo c > >(while :; do echo x >>beat; sleep 0.05; done))",
        20_000,
    );
    s.close();
    std::thread::sleep(Duration::from_millis(500));
    let seen = dir.read("beat").len();
    std::thread::sleep(Duration::from_millis(300));
    assert_eq!(dir.read("beat").len(), seen);
}

/// Each script prints what bash 5.3 prints.
fn prints(cases: &[(&str, &str)]) {
    for (script, expected) in cases {
        let out = Dir::new().sh(script);
        assert_eq!(out.stdout, *expected, "{script}: {out:?}");
    }
}

#[test]
fn the_directory_just_made_is_the_last_argument() {
    // Never deletes: on the old engine the second command ran in the home directory.
    for (script, made) in [
        (
            "mkdir -p d/e && cd $_ && [ \"$PWD\" != \"$HOME\" ] && echo x >here",
            "d/e/here",
        ),
        (
            "mkdir -p d/e >log && cd $_ && [ \"$PWD\" != \"$HOME\" ] && echo x >here",
            "d/e/here",
        ),
        (
            "mkdir 'a b'; cd \"$_\" && [ \"$PWD\" != \"$HOME\" ] && echo x >here",
            "a b/here",
        ),
        (
            "set -u; mkdir -p d/e && cd $_ && [ \"$PWD\" != \"$HOME\" ] && echo x >here",
            "d/e/here",
        ),
    ] {
        let dir = Dir::new();
        let out = dir.sh(script);
        assert!(dir.exists(made), "{script}: {out:?}");
    }
}

#[test]
fn the_last_argument_follows_every_simple_command() {
    prints(&[
        ("echo a b; echo \"[$_]\"", "a b\n[b]\n"),
        ("echo a b >f; echo \"[$_]\"", "[b]\n"),
        ("{ echo a b; } >f; echo \"[$_]\"", "[b]\n"),
        ("true; echo \"[$_]\"", "[true]\n"),
        (": 'x y'; echo \"[$_]\"", "[x y]\n"),
        (": one ''; echo \"[$_]\"", "[]\n"),
        ("x=5 true k; echo \"[$_]\"", "[k]\n"),
        ("[ x = x ]; echo \"[$_]\"", "[]]\n"),
        ("let 1+1; echo \"[$_]\"", "[1+1]\n"),
        ("touch g1.t g2.t; true *.t; echo \"[$_]\"", "[g2.t]\n"),
        ("touch g1.t g2.t; echo *.t >f; echo \"[$_]\"", "[g2.t]\n"),
        ("f() { :; }; f a{1,2,3}; echo \"[$_]\"", "[a3]\n"),
        ("e=true; $e z; echo \"[$_]\"", "[z]\n"),
        ("nosuchcmd foo 2>/dev/null; echo \"[$_]\"", "[foo]\n"),
        ("./nofile zz 2>/dev/null; echo \"[$_]\"", "[zz]\n"),
        ("cat </dev/null; echo \"[$_]\"", "[cat]\n"),
        ("cat nofile 2>/dev/null; echo \"[$_]\"", "[nofile]\n"),
        ("true c d <nofile 2>/dev/null; echo \"[$_]\"", "[d]\n"),
        ("read v <<<'q r'; echo \"[$_]\"", "[v]\n"),
        ("printf -v q %s zz; echo \"[$_]\"", "[zz]\n"),
        ("builtin true d; echo \"[$_]\"", "[d]\n"),
        ("command true d; echo \"[$_]\"", "[d]\n"),
        ("exec 3>f3; echo \"[$_]\"", "[exec]\n"),
        ("set -- 1 2 3; echo \"[$_]\"", "[3]\n"),
        ("set -k; true c x=1; echo \"[$_]\"", "[c]\n"),
        ("set -o posix; echo a b; echo \"[$_]\"", "a b\n[b]\n"),
        ("for i in 1; do break; done; echo \"[$_]\"", "[break]\n"),
        ("time true k 2>/dev/null; echo \"[$_]\"", "[k]\n"),
        (
            "echo a b; echo c \"$_\" x$_; echo \"[$_]\"",
            "a b\nc b xb\n[xb]\n",
        ),
        // The command's words are expanded before it becomes the previous one.
        ("echo a b; x=$_ y=$_ echo \"[$_]\"", "a b\n[b]\n"),
    ]);
}

#[test]
fn an_assignment_empties_the_last_argument() {
    prints(&[
        ("true b; x=1; echo \"[$_]\"", "[]\n"),
        ("true b; x=1 y=$(echo q); echo \"[$_]\"", "[]\n"),
        ("true b; a=(1 2); echo \"[$_]\"", "[]\n"),
        ("true b; x=$_; echo \"[$x][$_]\"", "[b][]\n"),
        ("true b; a=(1 $_ 2); echo \"${a[1]}[$_]\"", "b[]\n"),
        (
            "true b; x=$(echo \"[$_]\"; echo w); echo \"$x[$_]\"",
            "[b]\nw[]\n",
        ),
        ("true b; >f1; echo \"[$_]\"", "[]\n"),
        ("true b; x=1 <nofile 2>/dev/null; echo \"[$_]\"", "[]\n"),
        ("true b; $(:); echo \"[$_]\"", "[]\n"),
        ("true b; while x=1; do echo \"[$_]\"; break; done", "[]\n"),
        ("set -u; true b; x=1; echo \"[$_]\"", "[]\n"),
        (
            "true b; x=1; echo \"${_:-none}|${_-unset}|${_+set}\"",
            "none||set\n",
        ),
        // `declare` and its kin are commands; an array operand is its name.
        ("declare z=3; echo \"[$_]\"", "[z=3]\n"),
        ("declare -a z=(3 4); echo \"[$_]\"", "[z]\n"),
        ("declare -a z+=(5); echo \"[$_]\"", "[z]\n"),
        ("declare z=(1) y; echo \"[$_]\"", "[y]\n"),
        ("declare -a z='(3 4)'; echo \"[$_]\"", "[z=(3 4)]\n"),
        ("f() { local -a q=(1 2); echo \"[$_]\"; }; f", "[q]\n"),
        ("export z=3; echo \"[$_]\"", "[z=3]\n"),
    ]);
}

#[test]
fn compound_commands_and_subshells_leave_the_last_argument_alone() {
    prints(&[
        ("true b; [[ x == x ]]; echo \"[$_]\"", "[b]\n"),
        ("true b; ((1+1)); echo \"[$_]\"", "[b]\n"),
        (
            "true b; for i in $_ c; do echo \"$i[$_]\"; done",
            "b[b]\nc[b[b]]\n",
        ),
        ("true b; case $_ in b) echo \"[$_]\";; esac", "[b]\n"),
        ("true b; if [[ a ]]; then echo \"[$_]\"; fi", "[b]\n"),
        ("true b; f() { :; }; echo \"[$_]\"", "[b]\n"),
        (
            "true b; (echo \"[$_]\"; true z); echo \"[$_]\"",
            "[b]\n[b]\n",
        ),
        (
            "true b; echo c | echo \"[$_]\"; echo \"[$_]\"",
            "[b]\n[b]\n",
        ),
        ("true b; true k & wait; echo \"[$_]\"", "[wait]\n"),
        ("true b; true k & echo \"[$_]\"; wait", "[b]\n"),
        (
            "true b; echo $(echo \"[$_]\") t; echo \"[$_]\"",
            "[b] t\n[t]\n",
        ),
        ("true b; x=${ true d; }; echo \"[$_]\"", "[]\n"),
        ("true b; echo ${ echo c d; } \"[$_]\"", "c d [d]\n"),
        (
            "shopt -s lastpipe; true b; echo c | read v; echo \"[$_]$v\"",
            "[v]c\n",
        ),
        (
            "while read l; do echo \"[$_]\"; done <<< $'1\\n2'",
            "[l]\n[l]\n",
        ),
    ]);
}

#[test]
fn functions_eval_and_source_set_the_last_argument_when_they_return() {
    let dir = Dir::new();
    dir.write("s.sh", "echo \"[$_]\"; true m n; return 4");
    let out = dir.sh("true a b; . ./s.sh; echo \"[$_]\"; . ./s.sh x y; echo \"[$_]\"");
    assert_eq!(out.stdout, "[b]\n[./s.sh]\n[[./s.sh]]\n[y]\n");
    prints(&[
        (
            "f() { echo \"in[$_]\"; true x y; echo \"in[$_]\"; }; true b; f p q; echo \"[$_]\"",
            "in[b]\nin[y]\n[q]\n",
        ),
        ("f() { x=1; }; true b; f; echo \"[$_]\"", "[f]\n"),
        ("f() { return 5; }; true b; f x y; echo \"[$_]\"", "[y]\n"),
        ("f() { local v=3; echo \"[$_]\"; }; f", "[v=3]\n"),
        ("f() { (echo \"[$_]\"); }; true b; f k", "[b]\n"),
        (
            "true b; eval 'echo \"[$_]\"; true c d'; echo \"[$_]\"",
            "[b]\n[echo \"[$_]\"; true c d]\n",
        ),
        ("true b; eval ''; echo \"[$_]\"", "[]\n"),
        ("trap 'echo \"[$_]\"' EXIT; true b; exit 3", "[b]\n"),
    ]);
}

#[test]
fn the_last_argument_is_a_variable() {
    prints(&[
        ("_=5; echo \"[$_]\"", "[]\n"),
        (
            "f() { echo \"[$_]\"; }; true b; _=5 f; echo \"[$_]\"",
            "[5]\n[f]\n",
        ),
        ("for _ in 1 2; do echo \"[$_]\"; done", "[1]\n[2]\n"),
        ("read -r _ x <<<'1 2'; echo \"[$_]$x\"", "[x]2\n"),
        ("true b; ((_=3)); echo \"[$_]\"", "[3]\n"),
        ("true 5; echo $((_+1))", "6\n"),
        (
            "f() { local _=7; echo \"[$_]\"; }; f; echo \"[$_]\"",
            "[_=7]\n[f]\n",
        ),
        ("v=_; true b; echo \"[${!v}]\"", "[b]\n"),
        ("declare -n r=_; true b; echo \"$r\"", "b\n"),
        ("true b; [ -v _ ] && echo isset", "isset\n"),
        (
            "true b; echo \"${_^^}|${_/b/c}|${#_}|${_@Q}\"",
            "B|c|1|'b'\n",
        ),
        ("true b; declare -p _", "declare -- _=\"b\"\n"),
        ("true b; set | grep '^_='", "_=b\n"),
        ("(true b; set | grep '^_=')", "_=b\n"),
        ("true b; compgen -v _ | grep -x _", "_\n"),
        ("true b; unset _; echo \"[$_]\"", "[_]\n"),
        ("export _; true b; declare -p _", "declare -- _=\"b\"\n"),
    ]);
}

#[test]
fn programs_get_the_path_of_their_command() {
    let dir = Dir::new();
    dir.write("s.sh", "echo \"[$_]\"\n");
    let out = dir.sh("true a b; bash ./s.sh q; echo \"[$_]\"");
    assert_eq!(out.stdout, "[bash]\n[q]\n", "{out:?}");
    // At the start: the inherited value, else the shell's name.
    let start = "echo \"[$_]\"";
    let inherited = std::env::var("_").unwrap_or_else(|_| "bash".into());
    assert_eq!(dir.sh(start).stdout, format!("[{inherited}]\n"));
    assert_eq!(
        run(dir.path(), start, json!({"_": "/bin/foo"}), 20_000).stdout,
        "[/bin/foo]\n"
    );
    #[cfg(windows)]
    let (line, script) = (
        r"_=C:\Windows\System32\cmd.exe",
        r#"true a b; _=5 'C:\Windows\System32\cmd.exe' /c set _; echo "[$_]""#,
    );
    #[cfg(not(windows))]
    let (line, script) = (
        "_=/usr/bin/env",
        "true a b; _=5 /usr/bin/env -u _nothing; true _; echo \"[$_]\"",
    );
    let out = dir.sh(script);
    assert!(out.stdout.lines().any(|l| l == line), "{out:?}");
    assert!(out.stdout.ends_with("[_]\n"), "{out:?}");
}

#[test]
fn a_persistent_session_keeps_the_last_argument() {
    let dir = Dir::new();
    let mut s = Session::new();
    s.sh(dir.path(), "mkdir -p d/e", 20_000);
    assert_eq!(s.sh(dir.path(), "echo \"[$_]\"", 20_000).0, "[d/e]\n");
    s.close();
}

#[test]
fn zsh_keeps_its_own_rules() {
    prints(&[
        ("emulate zsh\ntrue a b\necho \"[$_]\"", "[b]\n"),
        (
            "emulate zsh\nf() { true x y; }\ntrue a b\nf p q\necho \"[$_]\"",
            "[q]\n",
        ),
    ]);
}

/// Each script says `text` on stderr, and the shell goes on to print `after`.
fn refuses(cases: &[(&str, &str)]) {
    for (script, text) in cases {
        let out = Dir::new().sh(&format!("({script}\n)\necho after"));
        let shown = script.get(..200).unwrap_or(script);
        assert!(
            out.stderr.contains(text),
            "{shown}: {}",
            out.stderr.get(..500).unwrap_or(&out.stderr)
        );
        assert_eq!(out.stdout, "after\n", "{shown}");
    }
}

#[test]
fn a_flat_list_can_be_as_long_as_the_script() {
    let list = "true\n".repeat(20_000);
    let chain = "true && ".repeat(20_000);
    for body in [list.as_str(), chain.as_str()] {
        prints(&[
            (&format!("x=$({body}echo done); echo $x"), "done\n"),
            (
                &format!("{{ {body}echo done >o; }} & wait $!; cat o"),
                "done\n",
            ),
        ]);
    }
    prints(&[
        (
            &format!("f() {{ {list}}}\ndeclare -f f | wc -l | tr -d ' '"),
            "20003\n",
        ),
        (
            &format!("f() {{ {chain}echo done; }}\neval \"$(declare -f f)\"; f"),
            "done\n",
        ),
    ]);
}

#[test]
fn a_function_prints_as_bash_prints_it() {
    let script = "f() { a; b & c && d || e; f | g |& h; ! i; time j; { k; l & }; \
         if m; then n; elif o; then p; elif q; then r; else s; fi; cat <<E; t\ndoc\nE\n}\ndeclare -f f\n\
         g() { x <<A | y <<B && z; w; }\na\nA\nb\nB\ndeclare -f g\n";
    let text = "f () 
{ 
    a;
    b & c && d || e;
    f | g 2>&1 | h;
    ! i;
    time j;
    { 
        k;
        l &
    };
    if m; then
        n;
    else
        if o; then
            p;
        else
            if q; then
                r;
            else
                s;
            fi;
        fi;
    fi;
    cat <<E
doc
E

    t
}
g () 
{ 
    x <<A |
a
A
  y <<B && 
b
B
 z
    w
}
";
    prints(&[(script, text)]);
}

#[test]
fn a_copied_function_keeps_documents_that_follow_it() {
    let define = "f() { cat <<A; }\none\nA\ng() { cat <<A; cat <<B; }\none $1\nA\ntwo\nB\n";
    prints(&[
        (&format!("{define}eval \"$(declare -f f)\"; f"), "one\n"),
        (
            &format!("{define}eval \"$(declare -f g)\"; g x"),
            "one x\ntwo\n",
        ),
        (
            &format!("{define}export -f f g; bash -c 'f; g y'"),
            "one\none y\ntwo\n",
        ),
        (
            &format!("{define}declare -f f"),
            "f () \n{ \n    cat <<A\none\nA\n\n}\n",
        ),
    ]);
}

#[test]
fn exec_runs_a_bundled_utility_and_ends_the_shell() {
    for (script, text) in [
        ("(exec cat file; echo no); echo \"s $?\"", "data\ns 0\n"),
        (
            "(exec cat missing 2>/dev/null; echo no); echo \"s $?\"",
            "s 1\n",
        ),
        ("exec cat file\necho no", "data\n"),
        ("cat() { echo no; }; (exec cat file)", "data\n"),
        ("(exec cat <file)", "data\n"),
        (
            "(exec printf '%s\\n' a b); (exec false); echo $?",
            "a\nb\n1\n",
        ),
        (
            "printf 'exec \"$@\"\\n' >wrap; bash wrap cat file; echo \"s $?\"",
            "data\ns 0\n",
        ),
        ("(exec env X=1 cat file)", "data\n"),
        ("(exec bash -c 'cat file'; echo no)", "data\n"),
        (
            "export X=1; (exec -c sh -c 'echo ${X-none}'); (exec sh -c 'echo ${X-none}')",
            "none\n1\n",
        ),
        (
            "(exec nosuch 2>/dev/null; echo no); echo \"s $?\"",
            "s 127\n",
        ),
    ] {
        let dir = Dir::new();
        dir.write("file", "data\n");
        // No program on `PATH`: only the bundled utility can answer.
        let out = run(dir.path(), script, json!({"PATH": "/nonexistent"}), 20_000);
        assert_eq!(out.stdout, text, "{script}: {out:?}");
    }
}

/// The shell's own `sh`: a `sh` found on `PATH` may be a launcher that drops the name, as
/// Git for Windows' `bin/sh.exe` does.
#[test]
fn exec_a_names_the_shell_it_starts() {
    let out = run(
        Dir::new().path(),
        "(exec -a me sh -c 'echo $0')",
        json!({"PATH": "/nonexistent"}),
        20_000,
    );
    assert_eq!(out.stdout, "me\n", "{out:?}");
}

#[cfg(windows)]
#[test]
fn exec_prefers_a_bundled_utility_to_the_windows_program_of_its_name() {
    let system = format!("{}\\System32", std::env::var("SystemRoot").unwrap());
    let out = run(
        Dir::new().path(),
        "printf 'b\\na\\n' | (exec sort)",
        json!({"PATH": system}),
        20_000,
    );
    assert_eq!(out.stdout, "a\nb\n", "{out:?}");
}

#[test]
fn the_exit_trap_is_gone_after_exec() {
    prints(&[
        ("trap 'echo trap' EXIT; exec printf 'x\\n'", "x\n"),
        (
            "(trap 'echo trap' EXIT; exec printf 'x\\n'); echo \"s $?\"",
            "x\ns 0\n",
        ),
        (
            "(h() { trap 'echo trap' EXIT; exec true; }; h); echo \"s $?\"",
            "s 0\n",
        ),
        (
            "bash -c 'trap \"echo trap\" EXIT; exec true'; echo \"s $?\"",
            "s 0\n",
        ),
        // Where nothing took the shell's place it still runs.
        (
            "(trap 'echo trap' EXIT; exec nosuch 2>/dev/null); echo \"s $?\"",
            "trap\ns 127\n",
        ),
        (
            "(h() { trap 'echo trap' EXIT; exec nosuch 2>/dev/null; }; h); echo \"s $?\"",
            "trap\ns 127\n",
        ),
        ("trap 'echo trap' EXIT; exec nosuch 2>/dev/null", "trap\n"),
        (
            "shopt -s execfail; trap 'echo trap' EXIT; exec nosuch 2>/dev/null; echo on",
            "on\ntrap\n",
        ),
    ]);
}

#[test]
fn a_descriptor_above_the_limit_is_refused() {
    prints(&[
        ("echo a 100000>o; echo \"s $?\"", "s 1\n"),
        ("echo a 2000000000>o; echo \"s $?\"", "s 1\n"),
        ("echo a 2000000000<<<x; echo \"s $?\"", "s 1\n"),
        ("{ echo a; } 2000000000>o; echo \"s $?\"", "s 1\n"),
        // Nothing to close.
        ("echo a 2000000000>&-; echo \"s $?\"", "a\ns 0\n"),
        ("echo a 300>o; echo \"s $?\"", "a\ns 0\n"),
    ]);
    refuses(&[("echo a 2000000000>o", "2000000000: Bad file descriptor")]);
}

#[test]
fn an_output_substitution_can_be_waited_for_at_once() {
    prints(&[(
        "exec 4> >(cat >o); p=$!; echo z >&4; exec 4>&-; wait $p; echo \"w $? $(cat o)\"",
        "w 0 z\n",
    )]);
}

#[test]
fn seconds_count_from_the_assigned_value() {
    prints(&[
        (
            "SECONDS=100; echo $SECONDS; SECONDS=0; echo $((SECONDS)); SECONDS+=5; echo $SECONDS",
            "100\n0\n5\n",
        ),
        (
            "SECONDS=2+3; echo $SECONDS; ((SECONDS = 7)); echo $SECONDS; SECONDS=-5; echo $SECONDS",
            "5\n7\n-5\n",
        ),
        // A subshell has its own count, a local is a variable like any other.
        (
            "SECONDS=50; (SECONDS=9; echo $SECONDS); echo $SECONDS; \
             f() { local SECONDS=7; echo $SECONDS; }; f; SECONDS=70 eval 'echo $SECONDS'; echo $SECONDS",
            "9\n50\n7\n70\n50\n",
        ),
        ("SECONDS=5; sleep 1.2; echo $SECONDS", "6\n"),
        ("readonly SECONDS; (SECONDS=5) 2>/dev/null; echo $?", "1\n"),
    ]);
}

#[test]
fn a_nested_shell_starts_afresh() {
    prints(&[
        (
            "SECONDS=500; bash -c 'echo $SECONDS'; echo $SECONDS",
            "0\n500\n",
        ),
        ("SECONDS=33 bash -c 'echo $SECONDS'", "33\n"),
        ("zsh -c 'SECONDS=500; zsh -fc \"print \\$SECONDS\"'", "0\n"),
        (
            "zsh -c 'SECONDS=500; (SECONDS=3; print $SECONDS); print $SECONDS'",
            "3\n500\n",
        ),
        ("zsh -c 'alias -g GG=zz; zsh -fc \"print GG\"'", "GG\n"),
        (
            "zsh -c 'hash -d nd=/x; print ~nd; zsh -fc \"print ~nd\" 2>/dev/null || print none'",
            "/x\nnone\n",
        ),
        (
            "zsh -c 'disable -r time; whence -w time; zsh -fc \"whence -w time\"' | tail -n 1",
            "time: reserved\n",
        ),
        // What a process hands on stays.
        ("umask 027; bash -c umask", "0027\n"),
        (
            "trap '' TERM; bash -c 'kill -TERM $$; echo alive'",
            "alive\n",
        ),
        (
            "alias a=b; f() { :; }; bash -c 'alias; declare -F'; echo end",
            "end\n",
        ),
    ]);
}

/// Nested `n` deep: `(what, text)`.
fn nested(n: usize) -> Vec<(&'static str, String)> {
    let wrap = |open: &str, inner: &str, close: &str| {
        format!("{}{inner}{}", open.repeat(n), close.repeat(n))
    };
    vec![
        ("braces", wrap("{ ", "true", "; }")),
        ("subshells", wrap("( ", "true", " )")),
        ("if", wrap("if true; then ", "true", "; fi")),
        ("while", wrap("while false; do ", "true", "; done")),
        ("case", wrap("case a in b) ", "true", ";; esac")),
        ("functions", wrap("f() { ", "true", "; }")),
        (
            "substitutions",
            format!("echo {}", wrap("$(echo ", "x", ")")),
        ),
        (
            "backquotes",
            format!("echo {}", wrap("$(", "`echo x`", ")")),
        ),
        ("operands", format!("echo {}", wrap("${x:-", "x", "}"))),
        (
            "quoted operands",
            format!("echo {}", wrap("\"${x:-", "x", "}\"")),
        ),
        ("arithmetic", format!("echo {}", wrap("$((", "1", "))"))),
        ("conditions", format!("[[ {} ]]", wrap("( ", "-n x", " )"))),
        ("negations", format!("[[ {} ]]", wrap("! ", "-n x", ""))),
        (
            "process substitutions",
            format!("echo {}", wrap("<(echo ", "x", ")")),
        ),
    ]
}

#[test]
fn deep_nesting_is_run_or_refused_but_never_ends_the_worker() {
    // Defined and printed, not run: 399 subshells within each other are another matter.
    let script = |text: &str| format!("f_() {{ {text}\n}}\ndeclare -f f_ >/dev/null\n");
    for (what, text) in nested(399) {
        let dir = Dir::new();
        dir.write("deep", script(&text));
        let out = dir.sh("bash ./deep 2>/dev/null; echo after");
        assert_eq!(out.stdout, "after\n", "{what}: {out:?}");
        let mut s = Session::new();
        let (out, _) = s.sh(dir.path(), "bash ./deep 2>/dev/null; echo after", 60_000);
        assert_eq!(out, "after\n", "{what}");
        s.close();
    }
    for (what, text) in nested(30) {
        let out = Dir::new().sh(&format!("{}echo after", script(&text)));
        assert_eq!(
            (out.stdout.as_str(), out.stderr.as_str()),
            ("after\n", ""),
            "{what}"
        );
    }
}

#[test]
fn recursion_through_subshells_ends() {
    for (script, text) in [
        ("f() { (f); }; f; echo \"s $?\"", "s 1\n"),
        ("f() { x=$(f); }; f; echo \"s $?\"", "s 1\n"),
        // bash counts the calls of the shells around a subshell.
        (
            "FUNCNEST=5; r() { echo $BASH_SUBSHELL; (r); echo \"e $?\"; }; r",
            "0\n1\n2\n3\n4\ne 1\ne 0\ne 0\ne 0\ne 0\n",
        ),
        // A chain in which each subshell ends is no recursion.
        (
            "f() { if [ $1 = 0 ]; then echo end >o; else f $(($1 - 1)) & fi; }; f 600; \
             until [ -s o ]; do sleep 0.05; done; cat o",
            "end\n",
        ),
    ] {
        let start = Instant::now();
        let out = Dir::new().sh(script);
        assert_eq!(out.stdout, text, "{script}: {}", out.stderr);
        assert!(start.elapsed() < Duration::from_secs(15), "{script}");
    }
    refuses(&[(
        "f() { (f); }; f",
        "f: maximum function nesting level exceeded",
    )]);
}

#[test]
fn deep_zsh_input_is_an_error() {
    const DEEP: usize = 3000;
    let shapes = |n: usize| {
        [
            format!("{}print ok", "repeat 1 ".repeat(n)),
            format!("{}print ok", "f() ".repeat(n)),
            format!(": {}1{}", "$[".repeat(n), "]".repeat(n)),
            format!(": {}1{}", "$((".repeat(n), "))".repeat(n)),
            format!(": {}x{}", "\"${a:-".repeat(n), "}\"".repeat(n)),
        ]
    };
    for text in shapes(DEEP) {
        let dir = Dir::new();
        dir.write("deep", &text);
        let shown = &text[..20];
        let out = dir.sh("zsh -f ./deep; echo after");
        assert_eq!(out.stdout, "after\n", "{shown}");
        assert!(
            out.stderr.contains("maximum nesting level exceeded"),
            "{shown}: {}",
            out.stderr.get(..300).unwrap_or(&out.stderr)
        );
        let out = dir.sh("zsh -fc 'zcompile deep' 2>/dev/null; echo after");
        assert_eq!(out.stdout, "after\n", "{shown}");
    }
    for text in shapes(60) {
        let dir = Dir::new();
        dir.write("deep", &text);
        let out = dir.sh("zsh -f ./deep; echo after");
        assert!(out.stdout.ends_with("after\n"), "{text}: {out:?}");
        assert_eq!(out.stderr, "", "{text}");
    }
    // Flat, however long.
    let dir = Dir::new();
    dir.write("flat", format!("{}true\n", "true && ".repeat(20_000)));
    dir.write("pipes", format!("{}true\n", "true | ".repeat(5000)));
    let out = dir.sh("zsh -fc 'zcompile flat; print $?; zcompile pipes; print $?'");
    assert_eq!(out.stdout, "0\n0\n", "{}", out.stderr);
}

#[test]
fn elements_are_removed_in_order_in_linear_time() {
    let start = Instant::now();
    prints(&[
        (
            "for ((i = 0; i < 20000; i++)); do a[i]=$i; done; \
             for i in \"${!a[@]}\"; do (( i % 1000 )) && unset \"a[i]\"; done; echo ${#a[@]} ${a[@]:0:3}",
            "20 0 1000 2000\n",
        ),
        (
            "for ((i = 19999; i >= 0; i--)); do a[i]=$i; done; echo ${#a[@]} ${a[0]} ${a[19999]}",
            "20000 0 19999\n",
        ),
        (
            "declare -A m; for ((i = 0; i < 20000; i++)); do m[$i]=$i; done; \
             for ((i = 0; i < 20000; i++)); do unset \"m[$i]\"; done; m[x]=1; echo ${#m[@]} ${!m[@]}",
            "1 x\n",
        ),
    ]);
    assert!(start.elapsed() < Duration::from_secs(60));
}

#[test]
fn a_redirection_without_a_command_leaves_nothing_behind() {
    prints(&[
        (
            "{v}>f; echo \"[$v] $?\"; {v}<<<x; echo \"[$v]\"; {v}>f1 >g1; echo \"[$v]\"; ls",
            "[] 0\n[]\n[]\nf\nf1\ng1\n",
        ),
        (
            "v=old; {v}>f; echo \"[$v]\"; a=1 {v}>f; echo \"[$v] $a\"",
            "[old]\n[old] 1\n",
        ),
        // The descriptor is free again, and a command or `exec` keeps its own.
        (
            "{v}>f; : {w}>f; echo $w; exec {z}>f; echo $z; { :; } {b}>f; echo $b",
            "10\n11\n12\n",
        ),
        ("exec {v}>f; {v}>&-; echo ok >&$v; cat f", "ok\n"),
    ]);
}

#[test]
fn an_alias_may_end_in_the_operator_of_a_process_substitution() {
    prints(&[(
        "shopt -s expand_aliases\nalias x='cat <' y='echo to >'\nx(echo hi)\ny(cat)\nx(echo a) - </dev/null\n",
        "hi\nto /dev/fd/63\na\n",
    )]);
}

#[test]
fn an_alias_takes_its_value_whole() {
    prints(&[
        (
            "a='ls   -l *'; alias ll=$a; echo $?; alias ll",
            "0\nalias ll='ls   -l *'\n",
        ),
        (">x1; v='*'; alias g=$v; alias g", "alias g='*'\n"),
    ]);
}

#[test]
fn an_indirect_name_may_hold_a_command_in_its_subscript() {
    let vars = "a=(5 6); i='a[$(echo 1)]'; ";
    prints(&[
        (
            &format!("{vars}echo \"${{!i}}\"; b=${{!i}}; echo $b"),
            "6\n6\n",
        ),
        (&format!("{vars}[[ ${{!i}} -eq 6 ]] && echo ok"), "ok\n"),
    ]);
    // Arithmetic does not run what a variable holds.
    let text = "not supported by this engine yet";
    refuses(&[
        (&format!("{vars}: $((i))"), text),
        (&format!("{vars}[[ $i -eq 6 ]]"), text),
    ]);
}

#[test]
fn unset_forgets_a_prefix_assignment() {
    let show = "x=0; f() { unset x; echo ${x-unset}; }; ";
    prints(&[
        (&format!("{show}x=1 f; echo $x"), "0\n0\n"),
        (
            "x=0; g() { unset x; }; f() { g; echo ${x-unset}; }; x=1 f",
            "0\n",
        ),
        ("x=0; f() { x=7; unset x; echo ${x-unset}; }; x=1 f", "0\n"),
        ("x=0; f() { unset x; x=9; }; x=1 f; echo $x", "9\n"),
        (
            "x=0; f() { unset x; unset x; }; x=1 f; echo ${x-gone}",
            "gone\n",
        ),
        (
            "x=0; x=2 eval 'unset x; echo ${x-unset}'; echo $x",
            "0\n0\n",
        ),
        (
            "unset y; f() { unset y; echo ${y-unset}; }; y=1 f",
            "unset\n",
        ),
        (&format!("{show}(x=1 f)"), "0\n"),
        // A real local stays declared.
        (
            "x=0; f() { local x=5; unset x; echo ${x-unset}; }; f; x=1 f",
            "unset\nunset\n",
        ),
        (
            "zsh -c 'x=0; f() { unset x; print ${x-unset}; }; x=1 f; print $x'",
            "unset\n0\n",
        ),
    ]);
}

#[test]
fn a_trace_shows_the_negation_of_a_test() {
    let out = Dir::new().sh(
        "set -x\n[[ ! -n $(true) ]]\n[[ ! ! -n $(true) ]]\n[[ ! -n x ]]\n[[ ! $(echo a) == b ]]",
    );
    let trace: Vec<&str> = out
        .stderr
        .lines()
        .filter(|line| line.starts_with("+ "))
        .collect();
    assert_eq!(
        trace[..3],
        ["+ [[ ! -n '' ]]", "+ [[ -n '' ]]", "+ [[ ! -n x ]]"],
        "{out:?}"
    );
    assert!(trace[3].starts_with("+ [[ ! a == "), "{out:?}");
}

#[test]
fn a_slice_may_ask_for_more_than_there_is() {
    prints(&[
        ("x=hello; echo \"${x:1:9223372036854775807}\"", "ello\n"),
        ("set -- a b c; echo \"${@:2:9223372036854775807}\"", "b c\n"),
        (
            "a[9223372036854775807]=x; echo \"${a[@]:0}\" \"${a[@]: -1}\"",
            "x x\n",
        ),
    ]);
}

#[test]
fn adjacent_expansions_are_split_as_one_text() {
    let set = "IFS=' :'; x='a '; y=':b'; z=' '; c=':'; e=; \
               p() { printf '%d' $#; printf '<%s>' \"$@\"; echo; }; ";
    for (words, fields) in [
        ("$x$y", "2<a><b>"),
        ("${q-a }${y}", "2<a><b>"),
        ("\"$x\"$y", "2<a ><b>"),
        ("$x$z$y", "2<a><b>"),
        ("$x$e$y", "2<a><b>"),
        ("$x\"$e\"$y", "3<a><><b>"),
        ("a$z$y", "2<a><b>"),
        ("$c$c", "2<><>"),
        ("$x$c$c", "2<a><>"),
        ("$z$c", "1<>"),
        ("$z$c'b'", "2<><b>"),
        ("$x$(echo :b)", "2<a><b>"),
        ("${q-a }:b", "2<a><:b>"),
        ("$x$y$z$c", "2<a><b>"),
    ] {
        let script = format!("{set}p {words}");
        let out = Dir::new().sh(&script);
        assert_eq!(out.stdout, format!("{fields}\n"), "{words}: {out:?}");
    }
}

#[test]
fn a_brace_range_may_be_very_wide() {
    prints(&[
        (
            "printf -v x '%070000d' 1; eval \"set -- {$x..3}\"; echo $# ${#1} ${#3} ${3: -2}",
            "3 70000 70000 03\n",
        ),
        ("echo {-02..1} {001..3}", "-02 -01 000 001 001 002 003\n"),
    ]);
}
