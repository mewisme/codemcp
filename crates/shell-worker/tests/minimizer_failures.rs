//! A condensed failed run still says why it failed, whatever filter condensed it.
#![allow(missing_docs)]

use codemcp_shell_engine::minimizer::{MinimizerConfig, MinimizerOptions, MinimizerOutput, apply};

fn condense(command: &str, output: &str, exit: i32) -> MinimizerOutput {
    let config = MinimizerConfig::from_options(&MinimizerOptions {
        enabled: Some(true),
        ..Default::default()
    });
    apply(command, output, exit, &config)
}

fn filler(n: usize, line: &str) -> String {
    (0..n).map(|i| format!("{line} {i}\n")).collect()
}

#[test]
fn output_of_an_unknown_shape_is_never_emptied() {
    let output = filler(60, "something this filter has never seen, number");
    let r = condense("./gradlew build", &output, 1);
    assert!(
        r.text.contains("never seen, number 59\n"),
        "the last lines stay: {:?}",
        r.text
    );
}

#[test]
fn a_dropped_error_line_comes_back_once() {
    let output = format!(
        "{}\u{1b}[31mthe daemon disappeared: connection refused\u{1b}[0m\n{}the daemon disappeared: connection refused\n{}",
        filler(60, "cc -c unit"),
        filler(60, "cc -c part"),
        filler(60, "cc -c last")
    );
    let r = condense("make", &output, 1);
    assert!(r.changed);
    assert_eq!(
        r.text.matches("the daemon disappeared").count(),
        1,
        "{}",
        r.text
    );
}

#[test]
fn many_missing_errors_are_bounded_and_keep_the_first_and_the_last() {
    let errors: String = (0..500)
        .map(|i| format!("step{i} cannot find widget{i} in store{i}\n"))
        .collect();
    let r = condense("make", &format!("{}{errors}", filler(60, "cc -c unit")), 2);
    assert!(r.changed);
    assert!(r.text.contains("step0 cannot"), "{}", r.text);
    assert!(r.text.contains("step499 cannot"), "{}", r.text);
    assert!(r.text.lines().count() < 110, "{}", r.text.lines().count());
}

#[test]
fn passing_tests_warnings_and_zero_counts_are_not_put_back() {
    let mut output = String::from("============ test session starts ============\n");
    for i in 0..60 {
        output.push_str(&format!("tests/test_a.py::test_error_{i} PASSED [ {i}%]\n"));
    }
    output.push_str("tests/test_a.py::test_x FAILED [100%]\n");
    output.push_str("============ FAILURES ============\n___ test_x ___\nE   assert 1 == 2\n");
    output.push_str("============ short test summary info ============\n");
    output.push_str("FAILED tests/test_a.py::test_x - assert 1 == 2\n");
    output.push_str("============ 1 failed, 60 passed in 0.10s ============\n");
    let r = condense("pytest -v", &output, 1);
    assert!(r.text.contains("E   assert 1 == 2"), "{}", r.text);
    assert!(!r.text.contains("test_error_7 "), "{}", r.text);

    let cargo = format!(
        "{}warning: unused variable: `error`\nerror[E0425]: cannot find value `x` in this scope\n --> src/lib.rs:3:5\nerror: could not compile `a` (lib) due to 1 previous error\n",
        filler(60, "   Compiling quick-error v1.2.")
    );
    let r = condense("cargo build", &cargo, 101);
    assert!(r.text.contains("error[E0425]"), "{}", r.text);
    assert!(!r.text.contains("Compiling quick-error"), "{}", r.text);
}

#[test]
fn a_diff_that_exits_1_is_an_answer_not_a_failure() {
    let mut diff =
        String::from("diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1,900 +1,900 @@\n");
    for i in 0..900 {
        diff.push_str(&format!("+  throw new Error(\"cannot open {i}\");\n"));
    }
    let shown = condense("git diff --exit-code", &diff, 1);
    assert_eq!(shown.text, condense("git diff", &diff, 0).text);
}

#[test]
fn a_successful_run_is_condensed_as_before() {
    let output = format!("{}error count: 0\n", filler(80, "> Task :compile"));
    let ok = condense("./gradlew build", &output, 0);
    assert!(!ok.text.contains("left out above"), "{}", ok.text);
}
