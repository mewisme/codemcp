//! How the engine meets the machine it runs on: Windows spellings, scripts of other languages, bundled utilities in
//! the zsh dialect, traps and collected jobs. Bash results are those of GNU bash 5.3.
#![allow(missing_docs)]

mod common;

use std::path::Path;
use std::time::Duration;

use codemcp_shell_worker::frame::{Kind, read_frame, write_frame};
#[cfg(windows)]
use common::Out;
use common::{Dir, run};
use serde_json::json;

fn text(s: &str) -> String {
    s.replace("\r\n", "\n")
}

/// `script` prints exactly `stdout` and ends with `code`.
fn gives(script: &str, stdout: &str, code: i64) {
    let out = Dir::new().sh(script);
    assert_eq!(
        (text(&out.stdout).as_str(), out.code),
        (stdout, Some(code)),
        "{script}: {out:?}"
    );
}

/// [`gives`] for code the zsh dialect runs, without single quotes in it.
fn zsh(code: &str, stdout: &str) {
    gives(&format!("zsh -fc '{code}'"), stdout, 0);
}

#[test]
fn a_collected_job_keeps_its_status_for_later_waits() {
    gives(
        "(exit 3) & p=$!; wait $p; echo $?; wait $p; echo $?",
        "3\n3\n",
        0,
    );
    gives(
        "(exit 4) & p=$!; wait -n; echo $?; wait $p; echo $?",
        "4\n4\n",
        0,
    );
    gives(
        "(exit 5) & (exit 6) & p=$!; wait; wait $p; echo $?; wait $p; echo $?",
        "6\n6\n",
        0,
    );
    gives(
        "(exit 1) & a=$!; (exit 2) & b=$!; wait -n; wait -n; wait $a; echo $?; wait $b; echo $?",
        "1\n2\n",
        0,
    );
    gives("(exit 2) & p=$!; wait %1; wait $p; echo $?", "2\n", 0);
}

#[test]
fn a_collected_job_is_known_only_to_the_shell_that_ran_it_and_until_wait_forgets_it() {
    gives(
        "(exit 8) & p=$!; wait $p; (wait $p; echo $?) 2>/dev/null; echo $(wait $p 2>/dev/null; echo $?)",
        "127\n127\n",
        0,
    );
    // `wait` without operands forgets all but the last job; `wait -n` never returns a collected one.
    gives(
        "(exit 5) & p=$!; (exit 6) & wait; wait $p 2>/dev/null; echo $?",
        "127\n",
        0,
    );
    gives(
        "(exit 9) & p=$!; wait $p; wait -n $p 2>/dev/null; echo $?",
        "127\n",
        0,
    );
}

#[test]
fn zsh_option_and_style_builtins_work_without_the_line_editor() {
    zsh(
        "set -- -a 1 -b rest; zparseopts -D -E -A o -- a: b; print -r -- ${o[-a]} ${+o[-b]} $*",
        "1 1 rest\n",
    );
    zsh(
        "zstyle \":x:*\" mode fast; zstyle -s \":x:y\" mode m; print -r -- $m",
        "fast\n",
    );
    zsh("zformat -f r \"%a-%b\" a:1 b:2; print -r -- $r", "1-2\n");
    zsh(
        "zmodload zsh/zutil && zstyle a b c && zstyle -L",
        "zstyle a b c\n",
    );
    for module in ["zsh/zle", "zsh/complete", "zsh/compctl"] {
        zsh(
            &format!("zmodload {module} 2>/dev/null || print refused"),
            "refused\n",
        );
    }
}

#[test]
fn file_commands_run_in_the_zsh_dialect_with_and_without_their_module() {
    for load in ["", "zmodload zsh/files; "] {
        zsh(
            &format!(
                "{load}mkdir d && print x >d/a && mv d/a d/b && ln d/b d/c && chmod 644 d/c && rm d/b d/c && rmdir d \
                 && print done"
            ),
            "done\n",
        );
    }
    // Not the programs of the machine: the shell brings these.
    for load in ["", "zmodload zsh/files; "] {
        gives(
            &format!(
                "PATH=/nonexistent zsh -fc '{load}mkdir d && print x >d/a && mv d/a d/b && ln d/b d/c && chmod 644 d/c \
                 && rm d/b d/c && rmdir d && print done'"
            ),
            "done\n",
            0,
        );
    }
    gives(
        "print() { :; }; echo abc >f; PATH=/nonexistent zsh -fc 'stat -c %s f; command stat -c %s f; disable stat; stat -c %s f'",
        "4\n4\n4\n",
        0,
    );
    zsh("print abc >f; zmodload zsh/stat; stat +size f", "4\n");
    let dir = Dir::new();
    let out = dir.sh("PATH=/nonexistent; emulate zsh; mkdir -p a/b && print ok");
    assert_eq!(text(&out.stdout), "ok\n", "{out:?}");
    assert!(dir.exists("a/b"));
}

#[test]
fn zsh_name_lookups_find_the_bundled_utilities() {
    zsh("command -v jq", "jq\n");
    zsh("whence jq", "jq\n");
    zsh("whence -w jq", "jq: builtin\n");
    zsh("which jq", "jq: shell built-in command\n");
    zsh("type jq", "jq is a shell builtin\n");
    gives(
        "PATH=/nonexistent zsh -fc 'command -v jq rmdir && print 1 | command jq . && which -a jq'",
        "jq\nrmdir\n1\njq: shell built-in command\n",
        0,
    );
    zsh(
        "command -v no-such-tool; print $?; which no-such-tool; print $?",
        "1\nno-such-tool not found\n1\n",
    );
    zsh("jq() { :; }; whence -w jq", "jq: function\n");
}

#[test]
fn zsh_trap_functions_run_in_every_kind_of_shell() {
    zsh("TRAPEXIT() { print bye }; print hi", "hi\nbye\n");
    zsh(
        "( TRAPEXIT() { print sub }; print in ); print out",
        "in\nsub\nout\n",
    );
    zsh(
        "x=$(TRAPEXIT() { print sub }; print in); print -r -- ${(j:,:)${(f)x}}",
        "in,sub\n",
    );
    // A subshell does not run its parent's.
    zsh("TRAPEXIT() { print bye }; ( : ); print hi", "hi\nbye\n");
    zsh(
        "TRAPEXIT() { print bye }; unfunction TRAPEXIT; print hi",
        "hi\n",
    );
    let dir = Dir::new();
    dir.write("s.zsh", "TRAPEXIT() { print bye }\nprint hi\n");
    assert_eq!(text(&dir.sh("zsh -f ./s.zsh").stdout), "hi\nbye\n");
}

#[test]
fn zsh_trap_functions_catch_signals() {
    zsh(
        "TRAPUSR1() { print got $1 }; kill -USR1 $$; print after",
        if cfg!(target_os = "macos") {
            "got 30\nafter\n"
        } else {
            "got 10\nafter\n"
        },
    );
    zsh(
        "TRAPTERM() { print term }; kill -TERM $$; print after",
        "term\nafter\n",
    );
    zsh(
        "functions[TRAPUSR1]=\"print got\"; kill -USR1 $$; print after",
        "got\nafter\n",
    );
    gives(
        "emulate zsh\nTRAPUSR1() { print got }\nkill -USR1 $$; print after",
        "got\nafter\n",
        0,
    );
    // Without the function the signal ends the shell again.
    gives(
        "zsh -fc 'TRAPTERM() { print term }; unfunction TRAPTERM; kill -TERM $$; print after'; echo $?",
        "143\n",
        0,
    );
}

/// The process started by [`helper`]: reads the pipe named by an argument, or prints its arguments and `PATH`.
#[test]
fn helper_process() {
    if std::env::var_os("HELPER").is_none() {
        return;
    }
    match std::env::var("HELPER").unwrap().as_str() {
        "beat" => return beat(),
        then @ ("hold" | "leave") => return start_detached(then),
        _ => {}
    }
    let args: Vec<String> = std::env::args().collect();
    if let Some(pipe) = args.iter().find(|a| a.starts_with(r"\\.\pipe\")) {
        if std::env::var("HELPER").unwrap() == "ignore" {
            println!("ignored");
            return;
        }
        std::thread::sleep(std::time::Duration::from_millis(300));
        println!("read {}", std::fs::read(pipe).unwrap().len());
        return;
    }
    println!("args {}", args[4..].join("|"));
    println!("path {}", std::env::var("PATH").unwrap());
}

/// Puts this test program into `dir` as `name`; run with [`HELPER_ARGS`] it is [`helper_process`].
#[cfg(windows)]
fn helper(dir: &Dir, name: &str) {
    std::fs::copy(std::env::current_exe().unwrap(), dir.path().join(name)).unwrap();
}

#[cfg(windows)]
const HELPER_ARGS: &str = "helper_process --exact --nocapture";

#[cfg(windows)]
fn with_path(dir: &Dir, script: &str, path: &str, helper: &str) -> Out {
    run(
        dir.path(),
        script,
        json!({ "PATH": path, "HELPER": helper }),
        20_000,
    )
}

#[cfg(windows)]
#[test]
fn a_script_runs_with_the_interpreter_its_first_line_names() {
    let dir = Dir::new();
    let bin = dir.path().join("bin");
    std::fs::create_dir(&bin).unwrap();
    helper(&dir, "bin/interp.exe");
    let trap = "\nprintf `touch pwned`\n";
    dir.write(
        "env",
        format!("#!/usr/bin/env -S interp {HELPER_ARGS}{trap}"),
    );
    // An absolute interpreter that does not exist here is looked up by name.
    dir.write("abs", format!("#!/opt/tools/interp {HELPER_ARGS}{trap}"));
    let path = bin.to_str().unwrap();
    let out = with_path(&dir, "./env a 'b c'", path, "args");
    assert!(
        // With one test thread libtest prints the test's name on the same line first.
        text(&out.stdout).contains("args ./env|a|b c\n"),
        "{out:?}"
    );
    assert_eq!(out.code, Some(0), "{out:?}");
    // One optional argument, as the kernel passes it: the test program then finds no such test, but it ran.
    let out = with_path(&dir, "./abs", path, "args");
    assert!(text(&out.stdout).contains("running 0 tests"), "{out:?}");
    // Found on `PATH`, and through a utility that starts programs.
    std::fs::rename(dir.path().join("env"), bin.join("tool")).unwrap();
    for script in ["tool a", "env tool a", "echo a | xargs tool", "exec tool a"] {
        let out = with_path(&dir, script, path, "args");
        let line = format!("args {}|a", bin.join("tool").display()).replace('\\', "/");
        assert!(
            text(&out.stdout).replace('\\', "/").contains(&line),
            "{script}: {out:?}"
        );
    }
    assert!(!dir.exists("pwned"), "the body ran as shell code");
}

#[cfg(windows)]
#[test]
fn a_script_without_its_interpreter_runs_nothing() {
    let dir = Dir::new();
    dir.write("bad", "#!/bin/nosuch\ntouch pwned\n");
    dir.write("noenv", "#!/usr/bin/env nosuch\ntouch pwned\n");
    let out = dir.sh("./bad");
    assert_eq!(out.code, Some(126), "{out:?}");
    assert!(
        out.stderr
            .contains("./bad: /bin/nosuch: bad interpreter: No such file or directory"),
        "{out:?}"
    );
    let out = dir.sh("./noenv");
    assert_eq!(out.code, Some(127), "{out:?}");
    assert!(
        out.stderr.contains("'nosuch': No such file or directory"),
        "{out:?}"
    );
    let out = dir.sh("zsh -fc ./bad");
    assert_eq!(out.code, Some(126), "{out:?}");
    // Interpreters that name each other end too.
    dir.write("a", "#!/usr/bin/env b\n");
    dir.write("b", "#!/usr/bin/env a\n");
    let out = with_path(&dir, "./a", dir.path().to_str().unwrap(), "");
    assert_eq!(out.code, Some(126), "{out:?}");
    assert!(!dir.exists("pwned"));
}

#[cfg(windows)]
#[test]
fn a_shell_script_gets_the_shell_and_options_of_its_first_line() {
    let dir = Dir::new();
    dir.write("strict", "#!/bin/bash -e\nfalse\necho no\n");
    dir.write("args", "#!/usr/bin/env bash\necho \"$0:$#:$2\"\n");
    dir.write(
        "posix",
        "#!/bin/sh\necho \"$POSIXLY_CORRECT${SHELLOPTS##*posix*}.\"\n",
    );
    dir.write("zsh", "#!/usr/bin/env zsh\nprint -r -- ${(U):-ok}\n");
    dir.write("plain", "echo plain $1\n");
    let out = dir.sh("./strict");
    assert_eq!((out.stdout.as_str(), out.code), ("", Some(1)), "{out:?}");
    for (script, stdout) in [
        ("./args a 'b c'", "./args:2:b c\n"),
        ("./posix", ".\n"),
        ("./zsh", "OK\n"),
        ("./plain x", "plain x\n"),
        ("zsh -fc './zsh'", "OK\n"),
    ] {
        let out = dir.sh(script);
        assert_eq!(
            (text(&out.stdout).as_str(), out.code),
            (stdout, Some(0)),
            "{script}: {out:?}"
        );
    }
}

#[cfg(windows)]
#[test]
fn a_posix_path_list_is_searched_and_handed_on_as_a_windows_one() {
    let dir = Dir::new();
    for name in ["new", "old", "base"] {
        dir.write(
            &format!("{name}/{name}-tool"),
            format!("#!/bin/sh\necho {name}\n"),
        );
    }
    let base = dir.path().join("base").to_str().unwrap().to_owned();
    let slashes = dir.path().to_str().unwrap().replace('\\', "/");
    let msys = format!("/{}{}", slashes[..1].to_lowercase(), &slashes[2..]);
    let all = "; new-tool; old-tool; base-tool";
    for assign in [
        "export PATH=\"$PWD/new:$PWD/old:$PATH\"".to_owned(),
        "PATH=\"$PATH:$PWD/new:$PWD/old\"".to_owned(),
        format!("PATH=\"{msys}/new:{msys}/old:$PATH\""),
        format!("PATH=\"{slashes}/new:$PATH:{slashes}/old\""),
        "PATH=\"$PWD/new;$PWD/old;$PATH\"".to_owned(),
        "PATH=\"new:old:$PATH\"".to_owned(),
    ] {
        for script in [format!("{assign}{all}"), format!("zsh -fc '{assign}{all}'")] {
            let out = with_path(&dir, &script, &base, "");
            assert_eq!(text(&out.stdout), "new\nold\nbase\n", "{script}: {out:?}");
        }
    }
    // What a program sees, and a utility that searches for one.
    helper(&dir, "native.exe");
    let child = format!("./native.exe {HELPER_ARGS}");
    let out = with_path(
        &dir,
        &format!("PATH=\"{msys}/new:$PATH:C:/x\"; {child}; PATH=\"$PWD/new:$PATH\" {child}"),
        &base,
        "",
    );
    let new = format!("{slashes}/new").replace('/', "\\");
    let lines: Vec<String> = out
        .stdout
        .lines()
        .filter_map(|l| Some(l.trim().strip_prefix("path ")?.replace('/', "\\")))
        .collect();
    assert_eq!(lines.len(), 2, "{out:?}");
    assert!(lines[0].starts_with(&format!("{new};{base}")), "{out:?}");
    assert!(lines[0].ends_with(";C:\\x"), "{out:?}");
    assert!(
        lines[1].starts_with(&format!("{new};{new};{base}")),
        "{out:?}"
    );
    let out = with_path(&dir, "env PATH=\"$PWD/new:$PATH\" new-tool", &base, "");
    assert_eq!(text(&out.stdout), "new\n", "{out:?}");
}

#[cfg(windows)]
#[test]
fn cd_reaches_the_posix_directories_the_rest_of_the_shell_uses() {
    let temp = common::temp_dir();
    let temp = temp
        .to_str()
        .unwrap()
        .trim_end_matches('\\')
        .replace('\\', "/");
    let same = |script: &str| {
        let out = Dir::new().sh(script);
        assert_eq!(
            text(&out.stdout).trim().replace('\\', "/").to_lowercase(),
            temp.to_lowercase(),
            "{script}: {out:?}"
        );
    };
    same("cd /tmp && pwd");
    same("cd /tmp/. && pwd");
    same("cd /tmp && pwd -P");
    same("pushd /tmp >/dev/null && pwd");
    same("cd /; CDPATH=/tmp/..; cd tmp >/dev/null 2>&1 || cd /tmp; pwd");
    same("zsh -fc 'cd /tmp && pwd'");
    same("zsh -fc 'pushd /tmp >/dev/null; pwd'");
    let dir = Dir::new();
    let name = dir.path().file_name().unwrap().to_str().unwrap();
    for script in [
        format!("cd /tmp && echo x >{name}/made && cat /tmp/{name}/made"),
        format!("CDPATH=/tmp; cd {name} >/dev/null && cat made"),
        format!("zsh -fc 'cdpath=(/tmp); cd {name} >/dev/null && cat made'"),
    ] {
        let out = dir.sh(&script);
        assert_eq!(text(&out.stdout), "x\n", "{script}: {out:?}");
    }
    let out = dir.sh("cd /dev/null");
    assert_eq!(out.code, Some(1), "{out:?}");
}

#[cfg(windows)]
#[test]
fn a_native_program_reads_an_empty_substitution_as_an_empty_file() {
    let dir = Dir::new();
    helper(&dir, "native.exe");
    let path = dir.path().to_str().unwrap();
    for body in ["true", "printf ''", "echo abc | grep x"] {
        let script = format!("native {HELPER_ARGS} <({body})");
        let out = with_path(&dir, &script, path, "read");
        assert!(text(&out.stdout).contains("read 0\n"), "{script}: {out:?}");
        assert_eq!(out.code, Some(0), "{script}: {out:?}");
    }
    let out = with_path(
        &dir,
        &format!("native {HELPER_ARGS} <(printf abc)"),
        path,
        "read",
    );
    assert!(text(&out.stdout).contains("read 3\n"), "{out:?}");
    // One that never opens it still ends.
    let out = with_path(
        &dir,
        &format!("native {HELPER_ARGS} <(true); echo end"),
        path,
        "ignore",
    );
    assert!(
        text(&out.stdout).contains("ignored\n") && text(&out.stdout).ends_with("end\n"),
        "{out:?}"
    );
}

#[test]
fn utilities_take_the_null_device_as_an_operand() {
    let dir = Dir::new();
    dir.write("f", "a\nb\n");
    dir.write("empty", "");
    for (script, stdout, code) in [
        ("grep a f /dev/null", "f:a\n", 0),
        ("grep z f /dev/null", "", 1),
        ("cat /dev/null", "", 0),
        ("cat /dev/null >out && wc -c <out | tr -d ' '", "0\n", 0),
        ("cat f /dev/null", "a\nb\n", 0),
        ("cmp empty /dev/null", "", 0),
        ("cmp -s f /dev/null", "", 1),
        ("cmp -s /dev/null f", "", 1),
        ("comm f /dev/null", "a\nb\n", 0),
        ("comm /dev/null f", "\ta\n\tb\n", 0),
        ("sort f /dev/null", "a\nb\n", 0),
        (
            "head -n1 /dev/null; tail -n1 /dev/null; tac /dev/null",
            "",
            0,
        ),
        (
            "sed p /dev/null; awk 1 /dev/null; nl /dev/null; uniq /dev/null",
            "",
            0,
        ),
        ("cp /dev/null c && wc -c <c | tr -d ' '", "0\n", 0),
        ("cat f | tee /dev/null", "a\nb\n", 0),
        ("[ -c /dev/null ] && echo device", "device\n", 0),
        ("stat -c '%F %s' /dev/null", "character special file 0\n", 0),
    ] {
        let out = dir.sh(script);
        assert_eq!(
            (text(&out.stdout).as_str(), out.code),
            (stdout, Some(code)),
            "{script}: {out:?}"
        );
        assert_eq!(out.stderr, "", "{script}: {out:?}");
    }
}

/// `env`, `xargs` and `find -exec` find a program as the shell itself does: by a name without its extension.
#[cfg(windows)]
#[test]
fn a_batch_file_runs_by_its_bare_name_through_a_utility() {
    let dir = Dir::new();
    dir.write("bin/hello.cmd", "@echo off\r\necho hello %1\r\n");
    dir.write("bin/both.bat", "@echo off\r\necho bat\r\n");
    dir.write("bin/both.cmd", "@echo off\r\necho cmd\r\n");
    let path = dir.path().join("bin");
    for (script, stdout) in [
        ("hello a", "hello a\n"),
        ("env hello a", "hello a\n"),
        ("env X=1 hello a", "hello a\n"),
        ("env -u PATHEXT hello a", "hello a\n"),
        ("echo a | xargs hello", "hello a\n"),
        ("find . -maxdepth 0 -exec hello a ';'", "hello a\n"),
        ("env PATHEXT='.EXE;.CMD' both", "cmd\n"),
        ("env ./bin/hello a", "hello a\n"),
    ] {
        let out = with_path(&dir, script, path.to_str().unwrap(), "");
        assert_eq!(
            (text(&out.stdout).as_str(), out.code),
            (stdout, Some(0)),
            "{script}: {out:?}"
        );
    }
    let out = with_path(&dir, "env hell a", path.to_str().unwrap(), "");
    assert_eq!(out.code, Some(127), "{out:?}");
}

/// Runs the test `name` of this program again as a process of its own, with `INNER` set and without a console window.
fn in_a_process_of_its_own(name: &str, prepare: impl FnOnce(&mut std::process::Command)) {
    let mut child = std::process::Command::new(std::env::current_exe().unwrap());
    child
        .args([name, "--exact", "--nocapture"])
        .env("INNER", name)
        .stdin(std::process::Stdio::null());
    #[cfg(windows)]
    std::os::windows::process::CommandExt::creation_flags(&mut child, 0x0800_0000);
    prepare(&mut child);
    let out = child.output().unwrap();
    assert!(
        out.status.success(),
        "{}\n{}",
        String::from_utf8_lossy(&out.stdout),
        String::from_utf8_lossy(&out.stderr)
    );
}

fn is_inner(name: &str) -> bool {
    std::env::var_os("INNER").is_some_and(|inner| inner == name)
}

/// Failure mode (Windows): the worker's hidden console answered for `/dev/tty`, so a read waited for a key nobody could
/// press, until the time limit, and what was written there was lost with status 0.
#[test]
fn the_shell_has_no_terminal() {
    const NAME: &str = "the_shell_has_no_terminal";
    if !is_inner(NAME) {
        return in_a_process_of_its_own(NAME, |_| {});
    }
    let dir = Dir::new();
    for shell in ["", "zsh -fc "] {
        for command in [
            "read -r x </dev/tty",
            "echo x >/dev/tty",
            "cat </dev/tty",
            "cat /dev/tty",
        ] {
            let script = if shell.is_empty() {
                command.to_owned()
            } else {
                format!("{shell}'{command}'")
            };
            let out = run(dir.path(), &script, json!({}), 5_000);
            assert!(!out.timed_out, "{script}: {out:?}");
            assert!(out.code.is_some_and(|code| code != 0), "{script}: {out:?}");
            assert!(!out.stderr.is_empty(), "{script}: {out:?}");
        }
    }
}

/// Failure mode: the walk kept up to 1024 directories open whatever the process may open, and with fewer left out what it
/// could not open.
#[cfg(unix)]
#[test]
fn a_search_of_a_wide_tree_stays_within_the_open_file_limit() {
    const NAME: &str = "a_search_of_a_wide_tree_stays_within_the_open_file_limit";
    const DIRS: usize = 1500;
    if !is_inner(NAME) {
        return in_a_process_of_its_own(NAME, |child| {
            use std::os::unix::process::CommandExt as _;
            // SAFETY: `setrlimit` is async-signal-safe and reads a value the closure owns.
            #[allow(unsafe_code)]
            unsafe {
                child.pre_exec(|| {
                    unsafe extern "C" {
                        fn setrlimit(resource: i32, limit: *const [u64; 2]) -> i32;
                    }
                    // `RLIMIT_NOFILE` is 7 on Linux and 8 on macOS and the BSDs.
                    let resource = if cfg!(target_os = "linux") { 7 } else { 8 };
                    if setrlimit(resource, &[256, 256]) == 0 {
                        Ok(())
                    } else {
                        Err(std::io::Error::last_os_error())
                    }
                });
            }
        });
    }
    let dir = Dir::new();
    for i in 0..DIRS {
        for sub in ["a", "b", "c"] {
            dir.write(&format!("tree/{i}/{sub}/f"), "needle\n");
        }
    }
    let found = format!("{}\n", DIRS * 3);
    for script in [
        "grep -r needle tree | wc -l | tr -d ' '",
        "rg needle tree | wc -l | tr -d ' '",
        "fd -t f . tree | wc -l | tr -d ' '",
    ] {
        let out = run(dir.path(), script, json!({}), 60_000);
        assert_eq!(
            (text(&out.stdout), out.stderr.as_str()),
            (found.clone(), ""),
            "{script}"
        );
    }
}

/// Makes the link `name` to a directory that does not exist.
fn dangling_link(dir: &Dir, name: &str) {
    #[cfg(unix)]
    std::os::unix::fs::symlink("nothing", dir.path().join(name)).unwrap();
    #[cfg(windows)]
    {
        // A junction, which needs no privilege.
        let target = dir.path().join("gone");
        std::fs::create_dir(&target).unwrap();
        let made = std::process::Command::new("cmd.exe")
            .args(["/c", "mklink", "/J"])
            .args([dir.path().join(name), target.clone()])
            .output()
            .unwrap();
        assert!(made.status.success(), "{made:?}");
        std::fs::remove_dir(target).unwrap();
    }
}

#[test]
fn a_followed_link_that_leads_nowhere_is_not_passed_over_in_silence() {
    let dir = Dir::new();
    dir.write("a.txt", "needle\n");
    dangling_link(&dir, "broken");
    for (script, stdout, code) in [
        ("fd -L . | sort", "a.txt\nbroken\n", 0),
        ("fd -L -t l", "broken\n", 0),
        ("rg -L -l needle", "a.txt\n", 2),
        ("grep -Rl needle .", "./a.txt\n", 2),
    ] {
        let out = dir.sh(script);
        assert_eq!(
            (text(&out.stdout).as_str(), out.code),
            (stdout, Some(code)),
            "{script}: {out:?}"
        );
        assert_eq!(
            out.stderr.contains("broken"),
            code == 2,
            "{script}: {out:?}"
        );
    }
    // Not followed, or left out before it is opened.
    for script in [
        "rg -l needle",
        "grep -rl needle .",
        "grep -Rl --include='*.txt' needle .",
    ] {
        let out = dir.sh(script);
        assert_eq!(
            (out.stderr.as_str(), out.code),
            ("", Some(0)),
            "{script}: {out:?}"
        );
    }
}

/// Failure mode: such a line in any repository overflowed the stack and ended the worker.
#[test]
fn an_ignore_file_cannot_end_the_worker() {
    const N: usize = 100_000;
    let dir = Dir::new();
    dir.write(
        ".ignore",
        format!(
            "{}none\n{}none{}\n{}\nleft-out\n",
            "*".repeat(N),
            "{".repeat(N),
            "}".repeat(N),
            "*a".repeat(N)
        ),
    );
    dir.write("aaaa", "needle\n");
    dir.write("left-out", "needle\n");
    for script in ["rg -l needle", "fd ."] {
        let out = dir.sh(script);
        assert_eq!(
            (text(&out.stdout).as_str(), out.code),
            ("aaaa\n", Some(0)),
            "{script}: {:?}",
            out.stderr.get(..200)
        );
    }
}

#[test]
fn a_perl_pattern_with_a_repeated_group_matches_a_long_line() {
    let dir = Dir::new();
    dir.write("long", format!("{}\n", "ab".repeat(50_000)));
    for script in ["rg -c -P '^(?:a|b)*$' long", "grep -c -P '^(?:a|b)*$' long"] {
        let out = dir.sh(script);
        assert_eq!(
            (text(&out.stdout).as_str(), out.code),
            ("1\n", Some(0)),
            "{script}: {out:?}"
        );
    }
}

/// `$!` of a job that runs inside the shell names no process of the system.
#[test]
fn tail_waits_for_a_job_inside_the_shell() {
    gives(
        ": >log; (sleep 1.5; echo last >>log) & tail --pid=$! -f log; echo end",
        "last\nend\n",
        0,
    );
    // One that ended already.
    gives(
        "echo x >log; (exit 0) & p=$!; wait $p; tail --pid=$p -f log; echo end",
        "x\nend\n",
        0,
    );
}

/// Appends to the file `beat` until the file `stop` exists, at most half a minute.
fn beat() {
    use std::io::Write as _;
    let mut file = std::fs::File::create("beat").unwrap();
    for _ in 0..1500 {
        if Path::new("stop").exists() {
            return;
        }
        file.write_all(b".").unwrap();
        std::thread::sleep(Duration::from_millis(20));
    }
}

/// A program that starts one nothing else is attached to, then runs on (`hold`) or ends (`leave`).
fn start_detached(then: &str) {
    let mut child = std::process::Command::new(std::env::current_exe().unwrap());
    child
        .args(["helper_process", "--exact", "--nocapture"])
        .env("HELPER", "beat")
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null());
    #[cfg(windows)]
    std::os::windows::process::CommandExt::creation_flags(&mut child, 0x0000_0008 | 0x0000_0200);
    #[cfg(unix)]
    std::os::unix::process::CommandExt::process_group(&mut child, 0);
    drop(child.spawn().unwrap());
    while !Path::new("beat").exists() {
        std::thread::sleep(Duration::from_millis(10));
    }
    if then == "hold" {
        std::thread::sleep(Duration::from_secs(30));
    }
}

fn beats(dir: &Dir) -> bool {
    let before = dir.read("beat").len();
    std::thread::sleep(Duration::from_millis(400));
    dir.read("beat").len() > before
}

/// Runs `script`, cancels it once `beat` is there, and waits for the worker to end.
fn cancelled(dir: &Dir, script: &str, env: serde_json::Value) {
    let (in_r, mut input) = std::io::pipe().unwrap();
    let (mut output, out_w) = std::io::pipe().unwrap();
    let worker = std::thread::spawn(move || codemcp_shell_worker::serve(in_r, out_w));
    let mut send = |kind, seq, v: serde_json::Value| {
        write_frame(&mut input, kind, seq, &[5; 16], v.to_string().as_bytes()).unwrap();
    };
    send(Kind::Hello, 0, json!({"v": 1, "requestId": "r"}));
    send(
        Kind::Execute,
        1,
        json!({"requestId": "r", "command": script, "env": env, "timeoutMs": 60_000, "cwd": dir.path().to_str()}),
    );
    while !dir.exists("beat") || dir.read("beat").is_empty() {
        std::thread::sleep(Duration::from_millis(10));
    }
    send(Kind::Cancel, 2, json!({"requestId": "r"}));
    while read_frame(&mut output).unwrap().kind != Kind::Done {}
    worker.join().unwrap();
}

#[test]
fn nothing_a_cancelled_run_started_is_left_when_the_worker_ends() {
    let exe = std::env::current_exe().unwrap();
    let exe = exe.to_str().unwrap().replace('\\', "/");
    for (then, script) in [
        (
            "hold",
            format!("'{exe}' helper_process --exact >/dev/null 2>&1"),
        ),
        (
            "leave",
            format!("'{exe}' helper_process --exact >/dev/null 2>&1; sleep 30"),
        ),
    ] {
        let dir = Dir::new();
        cancelled(&dir, &script, json!({ "HELPER": then }));
        assert!(!beats(&dir), "{then}: still running");
    }
}

#[test]
fn a_program_left_running_on_purpose_outlives_a_run_that_ends_by_itself() {
    let exe = std::env::current_exe().unwrap();
    let exe = exe.to_str().unwrap().replace('\\', "/");
    let dir = Dir::new();
    let out = run(
        dir.path(),
        &format!("'{exe}' helper_process --exact >/dev/null 2>&1; echo end"),
        json!({ "HELPER": "leave" }),
        20_000,
    );
    assert_eq!(text(&out.stdout), "end\n", "{out:?}");
    let runs = beats(&dir);
    dir.write("stop", "");
    std::thread::sleep(Duration::from_millis(200));
    assert!(runs);
}

#[cfg(unix)]
#[test]
fn a_program_that_ignores_term_is_gone_when_the_worker_ends() {
    let deaf = "/bin/sh -c 'trap \"\" TERM; while :; do echo x >>beat; /bin/sleep 0.05; done' >/dev/null 2>&1";
    let dir = Dir::new();
    cancelled(&dir, deaf, json!({}));
    assert!(!beats(&dir));
    // Also as a job the end of the script leaves.
    let dir = Dir::new();
    dir.sh(&format!("{deaf} & sleep 0.5"));
    assert!(!beats(&dir));
}
