//! Process substitution and `$_` of the embedded engine, with the results GNU bash 5.3 gives.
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
    assert!(start.elapsed() < Duration::from_secs(4));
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
