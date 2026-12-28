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

/// A filter that panics would end the extension host: a release build aborts. Every program
/// with a filter gets mixed lines of the shapes the filters look for.
#[test]
fn no_filter_panics_on_mixed_input() {
    const COMMANDS: &str = "git status|git diff|git show HEAD|git log --stat|git commit -m a|git pull|git push|git fetch|git stash list|git branch|git worktree list|gt log|bun test|bun install|cargo build|cargo test|cargo nextest run|cargo clippy|cargo install a|go test ./...|go build|go vet|golangci-lint run|cmake --build .|ctest|ninja|gtest|dotnet build|dotnet test|dotnet format|mvn test|gradle build|gradle test|gradle lint|gradle dependencies|gradle bootRun|ls -l|tree|find .|grep -r a .|rg a|wc a b|cat a.rs|stat a|du a|df|jq . a|aws s3 ls|aws ec2 describe-instances|curl http://a|wget http://a|psql -c a|docker ps|docker logs a|docker build .|docker compose up|kubectl get pods|kubectl get pods -o json|helm list|gh pr view 1|gh pr checks|glab ci trace|glab release view|pytest|ruff check|mypy a|python -m pytest|rspec|rake test|rails db:seed|rubocop|rustfmt --check a.rs|xxd a|strings a|od a|tsc|eslint a|biome ci|oxlint a|pyright|shellcheck a|jest|vitest|playwright test|next build|prettier --check .|prisma generate|npx tsc|npm run lint|pnpm install|yarn test|pip list|bundle exec rspec|brew install a|composer install|uv run pytest|poetry install|env|log|deps|summary|err|test|diff -r a b|format|pipe|ps aux|ping a|ssh a|sops -d a|make|terraform plan|xcodebuild build|ansible a|systemctl status a|rustc a.rs|iptables -L";
    const LINES: &[&str] = &[
        "",
        " ",
        "\t",
        ":",
        "::::",
        "C:",
        "C:\\",
        "é:1:2: erreur",
        "diff --git a/é b/é",
        "@@ -1,2 +3 @@",
        "@@",
        "--- a/x",
        "+++ b/x",
        "+",
        "-",
        "commit ",
        "commit é",
        "[main 1a2b3c4]",
        "[",
        "]",
        " x | 2 +-",
        "1 file changed, 1 insertion(+)",
        "{",
        "}",
        "[{\"a\":1}]",
        "{\"Action\":\"output\",\"Package\":\"é\"}",
        "error:",
        "error[E0001]: ünïcode",
        "warning: …",
        "  --> é.rs:1:2",
        "   |",
        "1 | é",
        "==== FAILURES ====",
        "____ t ____",
        "E   assert",
        "--- FAIL: é (0.00s)",
        "=== RUN é",
        "● é › é",
        "✓ é",
        "× é",
        "Tests:",
        "test é ... FAILED",
        "running 1 test",
        "test result: ok.",
        "* What went wrong:",
        "> Task :é",
        "[INFO] ",
        "[ERROR] é.java:[1,2] é",
        "Failures:",
        "  1) é",
        "rake aborted!",
        "| é | é |",
        "-[ RECORD 1 ]-",
        "(1 row)",
        "100%[",
        "% Total % Received",
        "0K .... 50% 1M",
        "é.cs(1,2): error CS1: é [é.csproj]",
        "  1:2  error  é  é",
        "├── é",
        "drwxr-xr-x  2 é é 4096 Jan  1 00:00 é",
        "Filesystem",
        "* [new branch] é -> é",
        "stash@{0}: WIP on é: é",
        "## é...é [ahead 1]",
        " M é",
        "\u{1b}[31mé\u{1b}[0m",
        "a\rb",
        "\u{fffd}\u{0}",
        "日本語テキスト",
    ];
    let long = "é💥 ".repeat(400);
    let mut seed = 0x2545_f491_4f6c_dd1du64;
    let mut next = |n: usize| {
        seed ^= seed << 13;
        seed ^= seed >> 7;
        seed ^= seed << 17;
        (seed % n as u64) as usize
    };
    for command in COMMANDS.split('|') {
        for round in 0..6 {
            let mut output = String::new();
            for _ in 0..[3, 40, 120, 300, 700, 1500][round] {
                let at = next(LINES.len() + 1);
                let line = LINES.get(at).copied().unwrap_or(&long[..]);
                // A character prefix reaches the cuts in the middle of a shape.
                let keep = next(line.chars().count() + 1);
                if next(4) == 0 {
                    output.extend(line.chars().take(keep));
                } else {
                    output.push_str(line);
                }
                output.push(if next(12) == 0 { ' ' } else { '\n' });
            }
            for exit in [0, 1] {
                condense(command, &output, exit);
            }
        }
    }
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
