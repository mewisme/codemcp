//! The output filters keep what a run was started for: the cause of a failure, and the text a program printed.
#![allow(clippy::unwrap_used, clippy::expect_used)]

use std::fmt::Write as _;

use codemcp_shell_engine::minimizer::{self, MinimizerConfig, MinimizerOptions};

fn minimize(command: &str, exit_code: i32, text: &str) -> String {
    assert!(
        text.chars().count() >= minimizer::engine::MIN_MINIMIZE_CHARS,
        "the transcript is too short to reach a filter"
    );
    let config = MinimizerConfig::from_options(&MinimizerOptions {
        enabled: Some(true),
        ..Default::default()
    });
    minimizer::apply(command, text, exit_code, &config).text
}

#[track_caller]
fn assert_keeps(out: &str, wanted: &[&str]) {
    for want in wanted {
        assert!(out.contains(want), "lost {want:?} in:\n{out}");
    }
}

#[track_caller]
fn assert_drops(out: &str, noise: &[&str]) {
    for line in noise {
        assert!(!out.contains(line), "kept {line:?} in:\n{out}");
    }
}

/// `count` numbered lines.
fn lines(count: usize, line: impl Fn(usize) -> String) -> String {
    (0..count).fold(String::new(), |mut out, i| {
        let _ = writeln!(out, "{}", line(i));
        out
    })
}

// ---- Gradle ----

fn gradle_tasks() -> String {
    "Starting a Gradle Daemon (subsequent builds will be faster)\n".to_owned()
        + &lines(40, |i| {
            format!("> Task :module{i}:processResources UP-TO-DATE")
        })
}

const GRADLE_TRY: &str = "\n* Try:\n> Run with --stacktrace option to get the stack trace.\n\
    > Run with --info or --debug option to get more log output.\n> Get more help at https://help.gradle.org.\n\n\
    BUILD FAILED in 3s\n";

#[test]
fn gradle_script_error_keeps_its_cause() {
    let report = "\nFAILURE: Build failed with an exception.\n\n* Where:\nBuild file '/work/app/build.gradle' line: 12\n\n\
        * What went wrong:\nA problem occurred evaluating project ':app'.\n\
        class org.acme.Plugin could not be loaded\n\
        > No signature of method: build_x.android() is applicable for argument types: (closure)\n";
    for command in [
        "gradle build",
        "./gradlew test",
        "gradle lint",
        "gradle dependencies",
        "gradle publish",
        "gradle bootRun",
    ] {
        let out = minimize(command, 1, &(gradle_tasks() + report + GRADLE_TRY));
        assert_keeps(
            &out,
            &[
                "build.gradle' line: 12",
                "A problem occurred evaluating project ':app'.",
                "class org.acme.Plugin could not be loaded",
                "No signature of method: build_x.android()",
                "BUILD FAILED in 3s",
            ],
        );
        assert_drops(&out, &["UP-TO-DATE"]);
    }
}

#[test]
fn gradle_dependency_error_keeps_the_missing_module() {
    let report = "\nFAILURE: Build failed with an exception.\n\n* What went wrong:\n\
        Execution failed for task ':app:compileJava'.\n\
        > Could not resolve all files for configuration ':app:compileClasspath'.\n   \
        > Could not find com.acme:missing:1.2.3.\n     Searched in the following locations:\n       \
        - https://repo.maven.apache.org/maven2/com/acme/missing/1.2.3/missing-1.2.3.pom\n     \
        Required by:\n         project :app\n";
    for command in ["gradle build", "gradle test"] {
        let out = minimize(command, 1, &(gradle_tasks() + report + GRADLE_TRY));
        assert_keeps(
            &out,
            &[
                "Execution failed for task ':app:compileJava'.",
                "Could not find com.acme:missing:1.2.3.",
                "missing-1.2.3.pom",
                "project :app",
            ],
        );
        assert_drops(&out, &["* Try:", "--stacktrace"]);
    }
}

#[test]
fn gradle_test_compile_error_keeps_the_compiler_output() {
    let compiler = "> Task :app:compileTestJava FAILED\n\
        /work/app/src/test/java/FooTest.java:12: error: cannot find symbol\n        foo.bar();\n           ^\n  \
        symbol:   method bar()\n  location: variable foo of type Foo\n1 error\n\n";
    let kotlin = "> Task :lib:compileTestKotlin FAILED\ne: file:///work/lib/BarTest.kt:7:5 Unresolved reference: baz\n";
    let report = "\nFAILURE: Build completed with 2 failures.\n\n1: Task failed with an exception.\n-----------\n\
        * What went wrong:\nExecution failed for task ':app:compileTestJava'.\n\
        > Compilation failed; see the compiler error output for details.\n";
    let out = minimize(
        "gradle test",
        1,
        &(gradle_tasks() + compiler + kotlin + report + GRADLE_TRY),
    );
    assert_keeps(
        &out,
        &[
            "FooTest.java:12: error: cannot find symbol",
            "foo.bar();",
            "symbol:   method bar()",
            "BarTest.kt:7:5 Unresolved reference: baz",
            "> Compilation failed;",
        ],
    );
}

#[test]
fn gradle_failure_without_a_known_shape_is_not_reduced_to_its_status() {
    let text = gradle_tasks()
        + "Toolchain installation '/opt/jdk' does not provide the required capabilities\n\nBUILD FAILED in 1s\n";
    for command in ["gradle build", "gradle test", "gradle lint"] {
        assert_keeps(
            &minimize(command, 1, &text),
            &["Toolchain installation '/opt/jdk'", "BUILD FAILED"],
        );
    }
}

#[test]
fn passing_gradle_test_run_stays_short() {
    let out = minimize(
        "gradle test",
        0,
        &(gradle_tasks() + "\nBUILD SUCCESSFUL in 3s\n"),
    );
    assert_eq!(out, "BUILD SUCCESSFUL in 3s\n");
}

// ---- pytest ----

fn pytest_header() -> String {
    "============================= test session starts ==============================\n\
     platform linux -- Python 3.12.1, pytest-8.0.0, pluggy-1.4.0\nrootdir: /work\nplugins: cov-4.1.0\ncollected 12 items\n\n"
        .to_owned()
        + &lines(20, |i| format!("tests/test_module_{i}.py ........                                    [ {i}%]"))
}

#[test]
fn pytest_keeps_a_missed_coverage_limit() {
    let table = "\n---------- coverage: platform linux, python 3.12.1-final-0 -----------\n\
        Name           Stmts   Miss  Cover\nsrc/app.py       100     25    75%\nTOTAL            100     25    75%\n\n";
    let out = minimize(
        "pytest --cov-fail-under=80",
        1,
        &(pytest_header()
            + table
            + "FAIL Required test coverage of 80% not reached. Total coverage: 75.00%\n\n\
            ============================== 12 passed in 0.31s ==============================\n"),
    );
    assert_keeps(
        &out,
        &[
            "FAIL Required test coverage of 80% not reached. Total coverage: 75.00%",
            "12 passed",
        ],
    );
    assert_drops(&out, &["test_module_3.py"]);
}

#[test]
fn pytest_keeps_an_internal_error() {
    let crash = "INTERNALERROR> Traceback (most recent call last):\n\
        INTERNALERROR>   File \"/work/conftest.py\", line 9, in pytest_runtest_makereport\n\
        INTERNALERROR> KeyError: 'nodeid'\n\n\
        ============================== 3 passed in 0.31s ===============================\n";
    let out = minimize("python -m pytest", 3, &(pytest_header() + crash));
    assert_keeps(
        &out,
        &[
            "conftest.py\", line 9",
            "INTERNALERROR> KeyError: 'nodeid'",
            "3 passed",
        ],
    );
}

#[test]
fn pytest_failure_without_a_failed_test_shows_the_output() {
    let end = "\n============================== 12 passed in 0.31s ==============================\n\
        plugin license check: license expired\n";
    assert_keeps(
        &minimize("pytest", 1, &(pytest_header() + end)),
        &["license expired"],
    );
    let usage = "\n============================ no tests ran in 0.01s =============================\n\
        ERROR: file or directory not found: tests/missing.py\n";
    assert_keeps(
        &minimize("pytest tests/missing.py", 4, &(pytest_header() + usage)),
        &["not found: tests/missing.py"],
    );
}

// ---- cargo ----

fn cargo_compiling() -> String {
    lines(30, |i| format!("   Compiling dependency-{i} v1.0.{i}"))
}

#[test]
fn nextest_keeps_the_names_of_tests_that_did_not_just_fail() {
    let statuses = [
        "     TIMEOUT [  60.002s] ( 41/ 45) app net::waits_forever",
        "     SIGSEGV [   0.012s] ( 42/ 45) app ffi::frees_twice",
        "       ABORT [   0.010s] ( 43/ 45) app ffi::overflows_stack",
        "  TRY 1 FAIL [   0.004s] ( 44/ 45) app io::is_flaky",
        "        LEAK [   0.104s] ( 45/ 45) app proc::leaves_a_child",
    ];
    let mut text = cargo_compiling()
        + "    Finished `test` profile [unoptimized + debuginfo] target(s) in 3.10s\n────────────\n\
           Nextest run ID 00000000 with nextest profile: default\n    Starting 45 tests across 2 binaries\n";
    text += &lines(40, |i| {
        format!("        PASS [   0.004s] ({i:3}/ 45) app unit::passes_{i}")
    });
    for status in statuses {
        let _ = writeln!(text, "{status}");
    }
    text += "────────────\n     Summary [  60.010s] 45 tests run: 41 passed (1 leaky), 3 failed, 1 timed out, 0 skipped\n";
    for status in &statuses[..3] {
        let _ = writeln!(text, "{status}");
    }
    text += "error: test run failed\n";
    let out = minimize("cargo nextest run", 100, &text);
    for status in statuses {
        assert_eq!(out.matches(status.trim()).count(), 1, "{status} in:\n{out}");
    }
    assert_keeps(&out, &["1 timed out"]);
    assert_drops(&out, &["PASS [", "Compiling"]);
}

#[test]
fn nextest_keeps_output_printed_after_the_summary() {
    let text = "    Starting 41 tests across 1 binary\n".to_owned()
        + &lines(40, |i| {
            format!("        PASS [   0.004s] ({i:3}/ 41) app unit::passes_{i}")
        })
        + "        FAIL [   0.004s] ( 41/ 41) app unit::breaks\n────────────\n\
           \u{20}    Summary [   0.010s] 41 tests run: 40 passed, 1 failed, 0 skipped\n\
           \u{20}       FAIL [   0.004s] ( 41/ 41) app unit::breaks\n  stderr ───\n\
           \u{20}   thread 'unit::breaks' panicked at src/lib.rs:9:5:\n    left is not right\n";
    let out = minimize("cargo nextest run --failure-output final", 100, &text);
    assert_keeps(
        &out,
        &["app unit::breaks", "src/lib.rs:9:5", "left is not right"],
    );
}

#[test]
fn cargo_bench_keeps_the_measurements() {
    let mut text = cargo_compiling()
        + "    Finished `bench` profile [optimized] target(s) in 9.10s\n     Running unittests src/lib.rs (target/release/deps/app-1)\n\n\
           running 1 test\ntest parses ... ignored\n\n\
           test result: ok. 0 passed; 0 failed; 1 ignored; 0 measured; 0 filtered out; finished in 0.00s\n\n\
           \u{20}    Running benches/fib.rs (target/release/deps/fib-1)\n";
    for id in ["fib 20", "fib 30"] {
        let _ = write!(
            text,
            "Benchmarking {id}\nBenchmarking {id}: Warming up for 3.0000 s\n\
             Benchmarking {id}: Collecting 100 samples in estimated 5.0 s\nBenchmarking {id}: Analyzing\n\
             {id}                  time:   [26.029 us 26.251 us 26.505 us]\n                        \
             change: [-0.8% +0.1% +1.2%] (p = 0.83 > 0.05)\n                        No change in performance detected.\n"
        );
    }
    let out = minimize("cargo bench", 0, &text);
    assert_eq!(
        out.matches("time:   [26.029 us 26.251 us 26.505 us]")
            .count(),
        2,
        "{out}"
    );
    assert_keeps(&out, &["fib 20", "fib 30", "change: [-0.8% +0.1% +1.2%]"]);
    assert_drops(&out, &["Warming up", "Compiling"]);
}

#[test]
fn passing_cargo_test_keeps_what_the_tests_printed() {
    let warning = "warning: unused variable: `x`\n --> src/lib.rs:3:9\n  |\n3 |     let x = 1;\n  |         ^\n\n\
        warning: `app` (lib) generated 1 warning\n";
    let text = cargo_compiling()
        + warning
        + "    Finished `test` profile [unoptimized] target(s) in 1.00s\n     Running unittests src/lib.rs (target/debug/deps/app-1)\n\n\
           running 3 tests\nRunning query plan 7\ntest quiet ... ok\ntest speaks ... measured latency = 42 ms\nok\n\n\
           error budget left: 3\ntest slow ... ignored, needs a server\n\n\
           test result: ok. 2 passed; 0 failed; 1 ignored; 0 measured; 0 filtered out; finished in 0.10s\n\n\
           \u{20}    Running tests/custom.rs (target/debug/deps/custom-1)\ncustom harness: 5 scenarios, seed 991\n\
           \u{20}  Doc-tests app\n\nrunning 0 tests\n\n\
           test result: ok. 0 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.00s\n";
    let out = minimize("cargo test -- --nocapture", 0, &text);
    assert_eq!(
        out,
        "Running query plan 7\ntest speaks ... measured latency = 42 ms\n\nerror budget left: 3\n\n\
         custom harness: 5 scenarios, seed 991\ncargo test: 2 passed (2 suites, 1 ignored, 1 warnings, 0.10s)\n"
    );
}

#[test]
fn quiet_passing_cargo_test_is_one_line() {
    let text = cargo_compiling()
        + "    Finished `test` profile [unoptimized] target(s) in 1.00s\n     Running unittests src/lib.rs (target/debug/deps/app-1)\n\nrunning 20 tests\n"
        + &lines(20, |i| format!("test unit::case_{i} ... ok"))
        + "\ntest result: ok. 20 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.10s\n\n";
    assert_eq!(
        minimize("cargo test", 0, &text),
        "cargo test: 20 passed (1 suite, 0.10s)\n"
    );
}

#[test]
fn cargo_run_leaves_the_program_output_alone() {
    let log = lines(200, |i| match i % 4 {
        0 => format!("12:00:{:02} worker {i} started", i % 60),
        1 => format!("2025-01-31T12:00:{:02}Z ERROR request {i} failed", i % 60),
        2 => "Updating index".to_owned(),
        _ => "Updating index".to_owned(),
    });
    let build = cargo_compiling()
        + "    Finished `dev` profile [unoptimized] target(s) in 1.00s\n     Running `target/debug/app --serve`\n";
    for exit_code in [0, 1] {
        assert_eq!(
            minimize("cargo run", exit_code, &(build.clone() + &log)),
            log
        );
        assert_eq!(minimize("cargo run -q", exit_code, &log), log);
    }
}

#[test]
fn timestamps_are_not_grouped_as_file_names() {
    let text = cargo_compiling()
        + &lines(40, |i| {
            format!("2025-01-31 12:00:{i:02} generated bindings {i}")
        });
    let out = minimize("cargo build", 0, &text);
    assert_keeps(
        &out,
        &[
            "2025-01-31 12:00:00 generated bindings 0\n2025-01-31 12:00:01",
            "generated bindings 39",
        ],
    );
}

fn rustc_warnings(from: usize, count: usize) -> String {
    (from..from + count).fold(String::new(), |mut out, i| {
        let _ = write!(
            out,
            "warning: unused variable: `value_{i}`\n   --> src/file_{i}.rs:{i}:9\n    |\n{i:3} |     let value_{i} = 1;\n    |         ^^^^^^^\n    |\n    = note: `#[warn(unused_variables)]` on by default\n\n"
        );
        out
    })
}

const RUSTC_ERROR: &str = "error[E0308]: mismatched types\n   --> src/deep/core.rs:77:18\n    |\n\
    77  |     let n: u32 = \"text\";\n    |            ---   ^^^^^^ expected `u32`, found `&str`\n    |            |\n    |            expected due to this\n\n";

#[test]
fn cargo_failure_keeps_the_only_error_between_warnings() {
    let text = cargo_compiling()
        + &rustc_warnings(100, 60)
        + RUSTC_ERROR
        + &rustc_warnings(200, 60)
        + "warning: `app` (lib) generated 120 warnings\nerror: could not compile `app` (lib) due to 1 previous error; 120 warnings emitted\n";
    for command in [
        "cargo build",
        "cargo check",
        "cargo clippy",
        "cargo run",
        "cargo doc",
        "cargo install --path .",
    ] {
        let out = minimize(command, 101, &text);
        assert_keeps(
            &out,
            &[
                RUSTC_ERROR.trim_end(),
                "could not compile `app`",
                "value_100",
                "ln elided…]",
            ],
        );
        assert!(
            out.lines().count() < 220,
            "{command}: {} lines",
            out.lines().count()
        );
    }
}

#[test]
fn cargo_failure_with_countless_errors_still_names_each() {
    let text = lines(120, |i| {
        RUSTC_ERROR.replace("core.rs:77", &format!("core_{i}.rs:77"))
            + "    = note: "
            + &"detail ".repeat(20)
            + "\n"
    });
    let out = minimize("cargo check", 101, &text);
    for i in 0..120 {
        assert_keeps(&out, &[&format!("core_{i}.rs:77")]);
    }
    assert!(
        out.len() < text.len() * 3 / 4,
        "{} of {}",
        out.len(),
        text.len()
    );
}

// ---- go ----

#[test]
fn go_test_keeps_a_multi_line_diff() {
    let diff = "        user_test.go:41: Load() mismatch (-want +got):\n              &store.User{\n              \t... // 3 identical fields\n            \
        - \tName: \"alice\",\n            + \tName: \"bob\",\n              }\n";
    let verbose = lines(30, |i| {
        format!(
            "=== RUN   TestPasses{i}\n    log_test.go:9: expected step {i}\n--- PASS: TestPasses{i} (0.00s)"
        )
    });
    let text = verbose
        + "=== RUN   TestLoad\n=== RUN   TestLoad/quiet\n=== RUN   TestLoad/by_name\n"
        + diff
        + "--- FAIL: TestLoad (0.00s)\n    --- PASS: TestLoad/quiet (0.00s)\n    --- FAIL: TestLoad/by_name (0.00s)\nFAIL\nFAIL\texample.com/store\t0.004s\n\
           ok  \texample.com/other\t0.002s\nFAIL\n";
    let out = minimize("go test -v ./...", 1, &text);
    assert_keeps(
        &out,
        &[
            "=== RUN   TestLoad/by_name",
            diff,
            "--- FAIL: TestLoad/by_name",
            "FAIL\texample.com/store",
        ],
    );
    assert_drops(&out, &["TestPasses", "expected step", "TestLoad/quiet\n"]);
}

#[test]
fn go_test_json_keeps_the_diff_of_interleaved_packages() {
    let event = |package: &str, action: &str, test: &str, output: Option<&str>| {
        let output = output.map_or(String::new(), |text| {
            format!(",\"Output\":{}", serde_json::Value::from(text))
        });
        format!(
            "{{\"Time\":\"2025-01-31T12:00:00Z\",\"Action\":\"{action}\",\"Package\":\"{package}\",\"Test\":\"{test}\"{output}}}\n"
        )
    };
    let text = event("ex/a", "run", "TestLoad", None)
        + &event("ex/a", "output", "TestLoad", Some("=== RUN   TestLoad\n"))
        + &event("ex/b", "run", "TestLoad", None)
        + &event("ex/b", "output", "TestLoad", Some("=== RUN   TestLoad\n"))
        + &event(
            "ex/a",
            "output",
            "TestLoad",
            Some("    a_test.go:4: mismatch (-want +got):\n"),
        )
        + &event(
            "ex/a",
            "output",
            "TestLoad",
            Some("        -  \tName: \"alice\",\n"),
        )
        + &event(
            "ex/b",
            "output",
            "TestLoad",
            Some("    b_test.go:4: expected log\n"),
        )
        + &event(
            "ex/b",
            "output",
            "TestLoad",
            Some("--- PASS: TestLoad (0.00s)\n"),
        )
        + &event("ex/b", "pass", "TestLoad", None)
        // A passed test is no failure, whatever its name says.
        + &event("ex/b", "run", "TestGet/no_such_file: not found", None)
        + &event(
            "ex/b",
            "output",
            "TestGet/no_such_file: not found",
            Some("    --- PASS: TestGet/no_such_file: not found (0.00s)\n"),
        )
        + &event("ex/b", "pass", "TestGet/no_such_file: not found", None)
        + &event(
            "ex/a",
            "output",
            "TestLoad",
            Some("--- FAIL: TestLoad (0.00s)\n"),
        )
        + &event("ex/a", "fail", "TestLoad", None);
    let out = minimize("go test -json ./...", 1, &text);
    assert_eq!(
        out,
        "    a_test.go:4: mismatch (-want +got):\n        -  \tName: \"alice\",\n--- FAIL: TestLoad (0.00s)\n"
    );
}

#[test]
fn go_test_crash_keeps_the_running_test_and_its_log() {
    let text = lines(40, |i| {
        format!("=== RUN   TestPasses{i}\n--- PASS: TestPasses{i} (0.00s)")
    }) + "=== RUN   TestHangs\n    hang_test.go:5: dialing db.internal\npanic: test timed out after 1s\n\trunning tests:\n\t\tTestHangs (1s)\n\n\
           goroutine 17 [running]:\ntesting.(*M).startAlarm.func1()\nFAIL\texample.com/x\t1.004s\n";
    let out = minimize("go test -v", 1, &text);
    assert_keeps(
        &out,
        &[
            "dialing db.internal",
            "test timed out after 1s",
            "TestHangs (1s)",
            "goroutine 17",
        ],
    );
}

#[test]
fn go_build_keeps_linker_errors_and_type_details() {
    let downloads = lines(40, |i| {
        format!("go: downloading example.com/dep{i} v1.0.{i}")
    });
    let errors = "# example.com/x\n/usr/local/go/pkg/tool/linux_amd64/link: running gcc failed: exit status 1\n\
        /usr/bin/ld: cannot find -lfoo: No such file or directory\ncollect2: error: ld returned 1 exit status\n\
        # example.com/y\n./main.go:9:14: not enough arguments in call to open\n\thave (string)\n\twant (string, int)\n";
    for command in ["go build ./...", "go vet ./...", "go test ./..."] {
        assert_eq!(
            minimize(command, 1, &(downloads.clone() + errors)),
            errors,
            "{command}"
        );
    }
}

// ---- JavaScript tests ----

fn passing_js_tests() -> String {
    lines(40, |i| {
        format!(" ✓ src/passing_{i}.test.ts (3 tests) {i}ms")
    })
}

/// An object diff with the changed field after `before` equal ones.
fn object_diff(before: usize) -> String {
    "- Expected\n+ Received\n\n  Object {\n".to_owned()
        + &lines(before, |i| format!("    \"field_{i}\": {i},"))
        + "    Duration: 5,\n-   \"changed\": \"before\",\n+   \"changed\": \"after\",\n  }\n"
}

#[test]
fn vitest_keeps_a_long_object_diff() {
    let text = passing_js_tests()
        + "\n⎯⎯⎯⎯⎯⎯⎯ Failed Tests 1 ⎯⎯⎯⎯⎯⎯⎯\n\n FAIL  src/bad.test.ts > store > loads\nAssertionError: expected { …(32) } to deeply equal { …(32) }\n\n"
        + &object_diff(30)
        + "\n ❯ src/bad.test.ts:5:13\n\n Test Files  1 failed | 40 passed (41)\n      Tests  1 failed | 120 passed (121)\n";
    let out = minimize("npx vitest run", 1, &text);
    assert_keeps(
        &out,
        &[
            "store > loads",
            "\"field_29\": 29",
            "-   \"changed\": \"before\"",
            "+   \"changed\": \"after\"",
            "src/bad.test.ts:5:13",
            "1 failed | 120 passed",
        ],
    );
    assert_drops(&out, &["passing_3"]);
}

#[test]
fn jest_keeps_a_long_object_diff() {
    let text = lines(40, |i| format!("PASS src/passing_{i}.test.js"))
        + "FAIL src/bad.test.js\n  ● store › loads\n\n    expect(received).toEqual(expected) // deep equality\n\n"
        + &object_diff(30).replace("- Expected\n+ Received", "- Expected  - 1\n+ Received  + 1")
        + "\n      12 |   const got = load();\n    > 13 |   expect(got).toEqual(want);\n         |               ^\n\nPASS src/last.test.js\n\n\
           Test Suites: 1 failed, 41 passed, 42 total\nTests:       1 failed, 99 passed, 100 total\n";
    let out = minimize("npx jest", 1, &text);
    assert_keeps(
        &out,
        &[
            "● store › loads",
            "+   \"changed\": \"after\"",
            "> 13 |",
            "Tests:       1 failed",
        ],
    );
    assert_drops(&out, &["PASS "]);
}

#[test]
fn node_test_runner_keeps_names_and_diff() {
    let diff = "  AssertionError [ERR_ASSERTION]: Expected values to be strictly deep-equal:\n  + actual - expected\n  \n    {\n"
        .to_owned()
        + &lines(14, |i| format!("      field_{i}: {i},"))
        + "      Duration: 5,\n  +   changed: 2\n  -   changed: 3\n    }\n  \n      at TestContext.<anonymous> (file:///work/a.test.js:5:10)\n";
    let spec = lines(30, |i| format!("✔ passes {i} (0.{i}ms)"))
        + "✖ loads the store (1.2ms)\n✔ passes last (0.1ms)\nℹ tests 32\nℹ pass 31\nℹ fail 1\n\n✖ failing tests:\n\n\
           test at a.test.js:5:1\n✖ loads the store (1.2ms)\n"
        + &diff;
    let out = minimize("npm test", 1, &spec);
    assert_keeps(
        &out,
        &[
            "✖ loads the store",
            "ℹ fail 1",
            "test at a.test.js:5:1",
            "Duration: 5",
            "+   changed: 2",
            "-   changed: 3",
            "a.test.js:5:10",
        ],
    );
    assert_drops(&out, &["✔ passes"]);

    let tap = "TAP version 13\n".to_owned()
        + &lines(30, |i| {
            format!(
                "# Subtest: passes {i}\nok {} - passes {i}\n  ---\n  duration_ms: 0.1\n  ...",
                i + 1
            )
        })
        + "# Subtest: loads the store\nnot ok 31 - loads the store\n  ---\n  duration_ms: 0.8\n  error: 'boom'\n  ...\n1..31\n# pass 30\n# fail 1\n";
    let out = minimize("npm test", 1, &tap);
    assert_keeps(
        &out,
        &["not ok 31 - loads the store", "error: 'boom'", "# fail 1"],
    );
    assert_drops(&out, &["\nok 3 "]);
}

#[test]
fn js_failures_too_long_to_show_mark_the_gap_and_keep_every_name() {
    let text = lines(60, |i| {
        format!(
            " FAIL  src/bad.test.ts > case {i}\nAssertionError: wrong\n\n{}",
            object_diff(30)
        )
    });
    let out = minimize("npx vitest run", 1, &text);
    for i in 0..60 {
        assert_keeps(&out, &[&format!("> case {i}\n")]);
    }
    assert_keeps(&out, &["ln elided…]"]);
    assert!(out.len() < text.len() / 2);
}

// ---- rspec ----

#[test]
fn rspec_keeps_spec_files_that_failed_to_load() {
    let frames = lines(20, |i| {
        format!(
            "# /usr/lib/ruby/gems/3.2.0/gems/bootsnap-1.{i}/lib/core_ext/kernel_require.rb:32:in `require'"
        )
    });
    let error = |file: &str, library: &str| {
        format!(
            "\nAn error occurred while loading ./spec/{file}.\nFailure/Error: require '{library}'\n\nLoadError:\n  cannot load such file -- {library}\n{frames}# ./spec/{file}:1:in `<top (required)>'\n"
        )
    };
    let text = error("user_spec.rb", "simplecov")
        + &error("order_spec.rb", "money")
        + "No examples found.\n\n\nFinished in 0.00004 seconds (files took 0.1 seconds to load)\n0 examples, 0 failures, 2 errors occurred outside of examples\n";
    let out = minimize("rspec", 1, &text);
    assert_keeps(
        &out,
        &[
            "loading ./spec/user_spec.rb",
            "cannot load such file -- simplecov",
            "loading ./spec/order_spec.rb",
            "cannot load such file -- money",
            "2 errors occurred outside of examples",
        ],
    );
    assert_drops(&out, &["bootsnap"]);
}

#[test]
fn rspec_failure_without_details_shows_the_output() {
    let text = lines(40, |i| format!("  example {i} works"))
        + "after hook: could not drop database app_test\n\nFinished in 1.2 seconds\n40 examples, 0 failures\n\
           Line coverage (71.0%) is below the expected minimum coverage (80.00%).\n"
        + &" ".repeat(300);
    assert_keeps(
        &minimize("rspec", 2, &text),
        &[
            "could not drop database",
            "below the expected minimum coverage",
            "40 examples",
        ],
    );
}

// ---- cat ----

#[test]
fn cat_returns_a_source_file_whole() {
    let ts = lines(200, |i| {
        format!("export async function load{i}(id: string) {{ return fetchIt(id, {i}); }}")
    });
    let rs = lines(100, |i| {
        format!("pub(crate) const LIMIT_{i}: usize = {i};\npub async fn load_{i}() {{}}")
    });
    let toml = "[package]\nname = \"app\"\nversion = \"1.2.3\"\n\n[features]\ndefault = [\"tls\"]\n\n[dependencies]\n".to_owned()
        + &lines(60, |i| format!("dep-{i} = \"1.{i}\""));
    for (command, text) in [
        ("cat src/load.ts", &ts),
        ("cat src/limits.rs", &rs),
        ("cat Cargo.toml", &toml),
    ] {
        assert_eq!(&minimize(command, 0, text), text, "{command}");
    }
}

#[test]
fn cat_of_a_long_source_file_marks_what_it_cut() {
    let text = lines(2000, |i| format!("export const value{i} = {i};"));
    let out = minimize("cat src/values.ts", 0, &text);
    assert_keeps(
        &out,
        &["value0 ", "value199 ", "[…1700ln elided…]", "value1999 "],
    );
}
