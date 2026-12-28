//! Cargo build/test output filters.

use std::{
	collections::{BTreeMap, HashSet},
	fmt::{NumBuffer, Write as _},
};

use super::excerpt;
use crate::minimizer::{MinimizerCtx, MinimizerOutput, primitives};

#[must_use]
pub fn supports(subcommand: Option<&str>) -> bool {
	matches!(
		subcommand,
		Some(
			"build"
				| "check"
				| "test"
				| "clippy"
				| "nextest"
				| "fmt"
				| "doc"
				| "bench"
				| "run"
				| "metadata"
				| "tree"
				| "update"
				| "install"
				| "publish"
		)
	)
}

#[must_use]
pub fn filter(ctx: &MinimizerCtx<'_>, input: &str, exit_code: i32) -> MinimizerOutput {
	let cleaned = primitives::strip_ansi(input);
	// Owned because the passthrough arm below moves `cleaned`; allocates only
	// when cargo waited.
	let lock_line = first_lock_wait_line(&cleaned).map(str::to_owned);
	let mut text = match ctx.subcommand {
		Some("metadata") => input.to_string(),
		Some("test") => failures_only(&cleaned, exit_code),
		Some("bench") => filter_bench(&cleaned, exit_code),
		Some("nextest") => filter_nextest(&cleaned, exit_code),
		Some("clippy") => filter_clippy(&cleaned, exit_code),
		Some("build" | "check" | "doc") => condense_build(&cleaned, exit_code),
		Some("run") => filter_run(&cleaned, exit_code),
		Some("fmt") => condense_fmt(&cleaned),
		Some("install") => filter_install(&cleaned, exit_code),
		Some("tree" | "update" | "publish") => compact_general(&cleaned),
		_ => cleaned,
	};
	// The condensing paths drop lock waits as progress noise and the
	// failed-test, fmt and tree bodies may keep some, but the first one is
	// the only sign that another cargo (a parallel agent, rust-analyzer) held
	// the lock. Drop every wait from the body and put the first one back at
	// the top, once.
	if !matches!(ctx.subcommand, Some("metadata"))
		&& let Some(lock_line) = lock_line
	{
		let mut body = String::with_capacity(lock_line.len() + 1 + text.len());
		body.push_str(&lock_line);
		body.push('\n');
		for line in text.split_inclusive('\n') {
			if !line.trim_start().starts_with(LOCK_WAIT_PREFIX) {
				body.push_str(line);
			}
		}
		text = body;
	}
	if text == input {
		MinimizerOutput::passthrough(input)
	} else {
		MinimizerOutput::transformed(text, input.len())
	}
}

fn condense_build(input: &str, exit_code: i32) -> String {
	let stripped = primitives::strip_lines(input, &[is_compiling_noise]);
	if exit_code != 0 {
		return keep_error_blocks(&stripped);
	}
	let grouped = primitives::group_by_file(&stripped, 20);
	let deduped = primitives::dedup_consecutive_lines(&grouped);
	primitives::head_tail_lines(&deduped, 120, 60)
}

/// Lines of a failed build shown before warnings are cut.
const FAILED_BUILD_LINES: usize = 180;
/// Warnings and other lines shown even when the errors fill the budget.
const MIN_CONTEXT_LINES: usize = 40;
/// Lines always kept from the end of a failed build.
const FAILED_BUILD_TAIL: usize = 10;
/// Errors beyond the whole-output budget that still show message and location.
const MAX_ERROR_HEADLINES: usize = 200;

/// Shorten the diagnostics of a failed build in their original order: the error
/// blocks come first, and warnings only fill the lines left over.
fn keep_error_blocks(input: &str) -> String {
	let deduped = primitives::dedup_consecutive_lines(input);
	let lines: Vec<&str> = deduped.lines().collect();
	if lines.len() <= FAILED_BUILD_LINES {
		return deduped;
	}

	let mut keep = vec![false; lines.len()];
	let mut spent = 0usize;
	let mut headlines = 0usize;
	let mut at = 0usize;
	while at < lines.len() {
		if !is_diagnostic(lines[at], "error") {
			at += 1;
			continue;
		}
		// A block runs to the next diagnostic: a build script failure holds
		// blank lines and the script's own output.
		let end = (at + 1..lines.len())
			.find(|&next| is_diagnostic(lines[next], "error") || is_diagnostic(lines[next], "warning"))
			.unwrap_or(lines.len());
		let bytes: usize = lines[at..end].iter().map(|line| line.len() + 1).sum();
		if spent + bytes <= primitives::WHOLE_OUTPUT_BYTES {
			keep[at..end].fill(true);
			spent += bytes;
		} else if spent == 0 {
			let edge = MIN_CONTEXT_LINES.min(end - at);
			keep[at..at + edge].fill(true);
			keep[end - edge..end].fill(true);
			spent = primitives::WHOLE_OUTPUT_BYTES;
		} else if headlines < MAX_ERROR_HEADLINES {
			headlines += 1;
			keep[at] = true;
			if let Some(location) =
				(at + 1..end).find(|&line| lines[line].trim_start().starts_with("--> "))
			{
				keep[location] = true;
			}
		}
		at = end;
	}
	if spent == 0 {
		return primitives::head_tail_lines(&deduped, 120, 60);
	}

	let tail = lines.len() - FAILED_BUILD_TAIL;
	keep[tail..].fill(true);
	let kept = keep.iter().filter(|keep| **keep).count();
	let mut room = FAILED_BUILD_LINES
		.saturating_sub(kept)
		.max(MIN_CONTEXT_LINES);
	for keep in &mut keep {
		if room == 0 {
			break;
		}
		if !*keep {
			*keep = true;
			room -= 1;
		}
	}
	excerpt::render_kept(&lines, &keep)
}

/// Whether `line` starts a rustc or cargo diagnostic of `level`: `error: …`,
/// `error[E0308]: …`, or `src/a.rs:1:2: error…` of `--message-format short`.
fn is_diagnostic(line: &str, level: &str) -> bool {
	let opens = |text: &str| {
		text
			.strip_prefix(level)
			.is_some_and(|rest| rest.starts_with(':') || rest.starts_with('['))
	};
	opens(line)
		|| !line.starts_with(' ')
			&& line.match_indices(": ").any(|(at, _)| {
				line[..at].ends_with(|ch: char| ch.is_ascii_digit()) && opens(&line[at + 2..])
			})
}

/// Condense what cargo printed before it started the program; the program's
/// own output follows verbatim.
fn filter_run(input: &str, exit_code: i32) -> String {
	let mut start = 0usize;
	for line in input.split_inclusive('\n') {
		let end = start + line.len();
		if line.starts_with(' ') && line.trim_start().starts_with("Running `") {
			let mut out = primitives::strip_lines(&input[..start], &[is_cargo_status]);
			out = primitives::head_tail_lines(&out, 120, 60);
			out.push_str(&input[end..]);
			return out;
		}
		start = end;
	}
	// Without that line (`--quiet`) only a failed compilation is known not to
	// be the program's own output.
	let compile_failed = exit_code != 0
		&& input.lines().any(|line| {
			line.starts_with("error: could not compile") || line.starts_with("   Compiling ")
		});
	if compile_failed {
		condense_build(input, exit_code)
	} else {
		input.to_string()
	}
}

/// A status line of cargo itself, told from a program's `Running …` by cargo's
/// right alignment.
fn is_cargo_status(line: &str) -> bool {
	line.starts_with(' ') && (is_compiling_noise(line) || line.trim_start().starts_with("Doc-tests "))
}

/// Benchmark output is the result that was asked for: drop only build and
/// sampling progress.
fn filter_bench(input: &str, exit_code: i32) -> String {
	if exit_code != 0
		&& !input
			.lines()
			.any(|line| line.trim_start().starts_with("Running "))
	{
		return condense_build(input, exit_code);
	}
	primitives::strip_lines(input, &[is_general_cargo_noise, is_criterion_progress])
}

/// `Benchmarking fib 20: Warming up for 3.0000 s` and its later steps.
fn is_criterion_progress(line: &str) -> bool {
	line.starts_with("Benchmarking ")
		&& !line.contains('\r')
		&& (!line.contains(": ")
			|| [": Warming up", ": Collecting ", ": Analyzing"]
				.iter()
				.any(|step| line.contains(step)))
}

fn is_compiling_noise(line: &str) -> bool {
	let trimmed = line.trim_start();
	trimmed.starts_with("Compiling ")
		|| trimmed.starts_with("Checking ")
		|| trimmed.starts_with("Fresh ")
		|| trimmed.starts_with("Finished ")
		|| trimmed.starts_with("Documenting ")
		|| trimmed.starts_with("Running ")
		|| trimmed.starts_with("Downloading ")
		|| trimmed.starts_with("Downloaded ")
		|| trimmed.starts_with("Locking ")
		|| trimmed.starts_with("Updating ")
		// Dropped here as progress noise; `filter` puts the first one back (first_lock_wait_line).
		|| trimmed.starts_with("Blocking ")
		|| is_generated_warnings_rollup(trimmed)
}

const LOCK_WAIT_PREFIX: &str = "Blocking waiting for file lock";

/// First `Blocking waiting for file lock on <what>` line, trimmed of cargo's
/// right alignment. Repeats and later lock waits collapse into this one line.
fn first_lock_wait_line(input: &str) -> Option<&str> {
	input
		.lines()
		.map(str::trim)
		.find(|line| line.starts_with(LOCK_WAIT_PREFIX))
}

/// The per-crate rollup line warning: `crate` (lib) generated N warnings.
/// The individual `warning: ...` diagnostic blocks are kept; this redundant
/// tally is dropped.  Clippy/install paths already skip it explicitly, so
/// stripping it here only affects build/check/doc/run condensing.
fn is_generated_warnings_rollup(trimmed: &str) -> bool {
	let Some(rest) = trimmed.strip_prefix("warning: ") else {
		return false;
	};
	rest.contains(" generated ") && (rest.ends_with(" warnings") || rest.ends_with(" warning"))
}

fn failures_only(input: &str, exit_code: i32) -> String {
	if exit_code == 0 {
		return summarize_successful_test_run(input);
	}
	let mut out = String::new();
	let mut keep = false;
	for line in input.lines() {
		let trimmed = line.trim_start();
		if trimmed.starts_with("failures:")
			|| trimmed.starts_with("---- ")
			|| trimmed.starts_with("error:")
			|| trimmed.starts_with("error[")
			|| trimmed.starts_with("thread '")
			|| trimmed.starts_with("test result: FAILED")
			|| trimmed.starts_with("test result: FAILED.")
		{
			keep = true;
		}
		// Passing test lines carry no failure signal — drop them unconditionally,
		// even after the keep flag latches, so a later passing suite in a
		// multi-suite run does not re-emit its `test <name> ... ok` lines.
		if is_passing_test_line(trimmed) {
			continue;
		}
		if keep || trimmed.starts_with("running ") {
			out.push_str(line);
			out.push('\n');
		}
	}
	if out.is_empty() {
		condense_build(input, exit_code)
	} else {
		out
	}
}

struct CargoTestTotals {
	suites:   usize,
	passed:   u64,
	failed:   u64,
	ignored:  u64,
	measured: u64,
	filtered: u64,
	warnings: u64,
	/// Sum of the suites' `finished in` times; `None` once any suite's time
	/// is missing or unparseable, so a partial sum is never shown as the total.
	seconds:  Option<f64>,
}

impl Default for CargoTestTotals {
	fn default() -> Self {
		Self {
			suites:   0,
			passed:   0,
			failed:   0,
			ignored:  0,
			measured: 0,
			filtered: 0,
			warnings: 0,
			seconds:  Some(0.0),
		}
	}
}

/// One-line summary of a passing `cargo test` run, after whatever the tests
/// printed themselves (`--nocapture`, `--show-output`, custom harnesses).
///
/// Only top-level suites count: a test that runs `cargo test` itself (with
/// `--nocapture`) prints a nested `running N tests` … `test result:` block
/// inside its suite, which is tracked by nesting depth and left out of the
/// totals.
fn summarize_successful_test_run(input: &str) -> String {
	let mut totals = CargoTestTotals::default();
	let mut depth = 0usize;
	let mut out = String::new();
	// A blank line is kept only between two kept lines.
	let mut blank = false;
	let mut in_warning = false;
	let mut running = false;

	for line in input.lines() {
		let trimmed = line.trim();
		if is_running_tests_line(trimmed) {
			depth += 1;
			running = true;
			in_warning = false;
			continue;
		}
		if let Some(result) = trimmed.strip_prefix("test result: ") {
			let top_level = depth <= 1;
			depth = depth.saturating_sub(1);
			if top_level && let Some(summary) = result.strip_prefix("ok.") {
				totals.suites += 1;
				collect_cargo_test_summary(summary, &mut totals);
			}
			if top_level || result.starts_with("ok.") {
				continue;
			}
		}
		if depth == 0 {
			if let Some(warnings) = parse_generated_warning_count(trimmed) {
				totals.warnings += warnings;
				in_warning = false;
				continue;
			}
			if is_cargo_status(line) || !running && is_compiling_noise(line) {
				running |= trimmed.starts_with("Running ");
				in_warning = false;
				continue;
			}
			// Compiler warnings are counted, not shown; each ends at a blank line.
			if line.starts_with("warning: ") || line.starts_with("warning[") {
				in_warning = true;
			}
			if in_warning {
				in_warning = !trimmed.is_empty();
				continue;
			}
		}
		if trimmed.is_empty() {
			blank = !out.is_empty();
			continue;
		}
		if is_finished_test_line(trimmed) {
			continue;
		}
		if blank {
			out.push('\n');
			blank = false;
		}
		primitives::push_line(&mut out, line);
	}

	if totals.suites == 0 {
		return strip_passing_tests(input);
	}

	out.push_str("cargo test:");
	if totals.passed > 0 {
		out.push(' ');
		out.push_str(totals.passed.format_into(&mut NumBuffer::new()));
		out.push_str(" passed");
	} else {
		out.push_str(" ok");
	}

	let mut details = Vec::new();
	details.push(format_suite_count(totals.suites));
	if totals.failed > 0 {
		details.push(format!("{} failed", totals.failed));
	}
	if totals.ignored > 0 {
		details.push(format!("{} ignored", totals.ignored));
	}
	if totals.measured > 0 {
		details.push(format!("{} measured", totals.measured));
	}
	if totals.filtered > 0 {
		details.push(format!("{} filtered", totals.filtered));
	}
	if totals.warnings > 0 {
		details.push(format!("{} warnings", totals.warnings));
	}
	if let Some(seconds) = totals.seconds
		&& totals.suites > 0
	{
		details.push(format!("{seconds:.2}s"));
	}
	if !details.is_empty() {
		out.push_str(" (");
		out.push_str(&details.join(", "));
		out.push(')');
	}
	out.push('\n');
	out
}

fn collect_cargo_test_summary(summary: &str, totals: &mut CargoTestTotals) {
	let mut suite_seconds = None;
	for part in summary.split(';') {
		let trimmed = part.trim().trim_end_matches('.');
		if let Some(value) = parse_count_prefix(trimmed, "passed") {
			totals.passed += value;
		} else if let Some(value) = parse_count_prefix(trimmed, "failed") {
			totals.failed += value;
		} else if let Some(value) = parse_count_prefix(trimmed, "ignored") {
			totals.ignored += value;
		} else if let Some(value) = parse_count_prefix(trimmed, "measured") {
			totals.measured += value;
		} else if let Some(value) = parse_count_prefix(trimmed, "filtered out") {
			totals.filtered += value;
		} else if let Some(duration) = trimmed.strip_prefix("finished in ") {
			suite_seconds = duration
				.strip_suffix('s')
				.and_then(|secs| secs.parse::<f64>().ok());
		}
	}
	totals.seconds = totals
		.seconds
		.zip(suite_seconds)
		.map(|(sum, secs)| sum + secs);
}

/// `running 3 tests` / `running 1 test`: the start of a test binary's run.
fn is_running_tests_line(trimmed: &str) -> bool {
	trimmed
		.strip_prefix("running ")
		.and_then(|rest| rest.split_once(' '))
		.is_some_and(|(count, noun)| {
			count.bytes().all(|byte| byte.is_ascii_digit()) && matches!(noun, "test" | "tests")
		})
}

/// The count from cargo's per-target rollup, `warning: `crate` (lib) generated
/// N warning(s)`, optionally followed by `(run `cargo fix …`)` or `(N
/// duplicates)`.
fn parse_generated_warning_count(line: &str) -> Option<u64> {
	if !line.starts_with("warning: ") {
		return None;
	}
	let (_, after) = line.rsplit_once(" generated ")?;
	let (count, rest) = after.split_once(' ')?;
	let noun = rest.split_once(' ').map_or(rest, |(noun, _)| noun);
	if !matches!(noun, "warning" | "warnings") {
		return None;
	}
	count.parse().ok()
}

fn parse_count_prefix(text: &str, label: &str) -> Option<u64> {
	let (count, rest) = text.split_once(' ')?;
	if rest != label {
		return None;
	}
	count.parse().ok()
}

fn format_suite_count(suites: usize) -> String {
	if suites == 1 {
		"1 suite".to_string()
	} else {
		format!("{suites} suites")
	}
}

fn strip_passing_tests(input: &str) -> String {
	let mut out = String::new();
	for line in input.lines() {
		let trimmed = line.trim_start();
		if is_passing_test_line(trimmed) {
			continue;
		}
		out.push_str(line);
		out.push('\n');
	}
	out
}

/// A test line that says no more than the totals do: passed or ignored, and the
/// bare `ok` that ends a line a test printed into.
fn is_finished_test_line(trimmed: &str) -> bool {
	trimmed == "ok"
		|| is_passing_test_line(trimmed)
		|| trimmed.starts_with("test ") && trimmed.contains(" ... ignored")
		|| trimmed.starts_with("all doctests ran in ")
}

fn is_passing_test_line(trimmed: &str) -> bool {
	trimmed.starts_with("test ") && (trimmed.ends_with(" ... ok") || trimmed.ends_with("... ok"))
}

/// Drop passed tests and build progress from a nextest run and keep everything
/// else: a test can end in `FAIL`, `TIMEOUT`, `SIGSEGV`, `ABORT`, `LEAK` or
/// `TRY 2 FAIL`, so only the known passing form is safe to leave out.
fn filter_nextest(input: &str, exit_code: i32) -> String {
	let mut out = String::new();
	let mut started = false;
	let mut past_summary = false;
	let mut statuses = HashSet::new();

	for line in input.lines() {
		let trimmed = line.trim();
		let status = nextest_status(trimmed);
		if !started {
			started = status.is_some() || trimmed.starts_with("Starting ");
			if status.is_none() {
				continue;
			}
		}
		if status.is_some_and(|status| status == "PASS" || status.ends_with(" PASS"))
			|| trimmed.starts_with("────")
			|| trimmed.starts_with("error: test run failed")
		{
			continue;
		}
		let summary = trimmed.starts_with("Summary [");
		past_summary |= summary;
		// The recap after the summary repeats the status lines above it.
		if status.is_some() && !statuses.insert(trimmed) && past_summary {
			continue;
		}
		let shown = if summary || status.is_some() { trimmed } else { line };
		primitives::push_line(&mut out, shown);
	}

	if started && primitives::has_content(&out) {
		out
	} else if exit_code != 0 {
		condense_build(input, exit_code)
	} else {
		compact_general(input)
	}
}

/// The status word of a nextest line, `TIMEOUT` in
/// `TIMEOUT [  60.002s] (3/9) crate test`; `None` for any other line.
fn nextest_status(trimmed: &str) -> Option<&str> {
	let (status, rest) = trimmed.split_once(" [")?;
	let timed = rest
		.trim_start_matches(['>', ' '])
		.starts_with(|ch: char| ch.is_ascii_digit())
		&& rest.contains("s]");
	(timed
		&& status.starts_with(|ch: char| ch.is_ascii_uppercase())
		&& status
			.bytes()
			.all(|byte| byte.is_ascii_uppercase() || byte.is_ascii_digit() || b" -+/".contains(&byte)))
	.then_some(status)
}

fn condense_fmt(input: &str) -> String {
	let deduped = primitives::dedup_consecutive_lines(input);
	let grouped = primitives::group_by_file(&deduped, 20);
	primitives::head_tail_lines(&grouped, 80, 40)
}

fn compact_general(input: &str) -> String {
	let stripped = primitives::strip_lines(input, &[is_general_cargo_noise]);
	let deduped = primitives::dedup_consecutive_lines(&stripped);
	primitives::head_tail_lines(&deduped, 80, 40)
}

fn is_general_cargo_noise(line: &str) -> bool {
	let trimmed = line.trim_start();
	trimmed.starts_with("Downloaded ")
		|| trimmed.starts_with("Downloading ")
		|| trimmed.starts_with("Compiling ")
		|| trimmed.starts_with("Checking ")
		|| trimmed.starts_with("Fresh ")
}
/// Filter `cargo install` output: strip compilation/download noise, keep
/// install/error summaries.
fn filter_install(input: &str, exit_code: i32) -> String {
	let stripped = primitives::strip_lines(input, &[is_compiling_noise]);

	if exit_code != 0 {
		return keep_error_blocks(&stripped);
	}

	let mut summaries = String::new();
	for line in stripped.lines() {
		let trimmed = line.trim_start();
		if is_install_summary(trimmed) || trimmed.starts_with("WARNING:") {
			summaries.push_str(line);
			summaries.push('\n');
		}
	}

	if summaries.is_empty() {
		let deduped = primitives::dedup_consecutive_lines(&stripped);
		primitives::head_tail_lines(&deduped, 60, 20)
	} else {
		primitives::dedup_consecutive_lines(&summaries)
	}
}

fn is_install_summary(line: &str) -> bool {
	line.starts_with("Installed ")
		|| line.starts_with("Replaced ")
		|| line.starts_with("Replacing ")
		|| line.starts_with("Ignored ")
}

#[derive(Debug)]
struct ClippyWarning {
	location:  String,
	message:   String,
	lint_rule: Option<String>,
}

/// Filter `cargo clippy`: group warnings by lint rule; keep errors verbatim.
fn filter_clippy(input: &str, exit_code: i32) -> String {
	let no_noise = primitives::strip_lines(input, &[is_compiling_noise]);

	let has_compile_error = no_noise.lines().any(|l| {
		let t = l.trim_start();
		(t.starts_with("error:")
			&& !t.starts_with("error: could not compile")
			&& !t.starts_with("error: aborting"))
			|| t.starts_with("error[")
	});

	if has_compile_error {
		return keep_error_blocks(&no_noise);
	}

	let warnings = parse_clippy_warnings(&no_noise);
	if warnings.is_empty() {
		let deduped = primitives::dedup_consecutive_lines(&no_noise);
		return primitives::head_tail_lines(&deduped, 80, 40);
	}

	format_clippy_grouped(&warnings, exit_code)
}

fn parse_clippy_warnings(input: &str) -> Vec<ClippyWarning> {
	let mut warnings = Vec::new();
	let lines: Vec<&str> = input.lines().collect();
	let mut i = 0;

	while i < lines.len() {
		let trimmed = lines[i].trim();
		if !trimmed.starts_with("warning: ") {
			i += 1;
			continue;
		}

		let msg = trimmed.strip_prefix("warning: ").unwrap_or("");
		// Skip summary lines like "warning: `crate` (lib) generated N warning(s)"
		if msg.contains(" generated ") && (msg.ends_with(" warnings") || msg.ends_with(" warning")) {
			i += 1;
			continue;
		}

		let message = msg.to_string();
		let mut location = String::new();
		let mut lint_rule = None;

		i += 1;
		while i < lines.len() {
			let t = lines[i].trim();
			if t.starts_with("--> ") {
				location = t.strip_prefix("--> ").unwrap_or("").to_string();
			}
			if let Some(rule) = extract_lint_rule(t) {
				lint_rule = Some(rule);
			}
			i += 1;
			if i >= lines.len() {
				break;
			}
			let next = lines[i].trim();
			if next.starts_with("warning: ")
				|| next.starts_with("error:")
				|| next.starts_with("error[")
			{
				break;
			}
		}

		if !message.is_empty() {
			warnings.push(ClippyWarning { location, message, lint_rule });
		}
	}

	warnings
}

fn extract_lint_rule(line: &str) -> Option<String> {
	let line = line.trim();
	if !line.starts_with("= note:") {
		return None;
	}
	let after_note = line.strip_prefix("= note:")?.trim();
	// Attribute form: `#[warn(rule)]` / `#[deny(rule)]` / `#[allow(rule)]`.
	if let Some(rest) = after_note
		.strip_prefix("`#[warn(")
		.or_else(|| after_note.strip_prefix("`#[deny("))
		.or_else(|| after_note.strip_prefix("`#[allow("))
	{
		return Some(rest.split(")]`").next()?.to_string());
	}
	// CLI form: `requested on the command line with `-W <rule>`` (also -D).
	// Lints enabled this way carry no `#[warn(...)]` note, so without this
	// branch they fall into the ungrouped bucket instead of grouping by rule.
	let cli = after_note.strip_prefix("requested on the command line with ")?;
	let flag = cli.strip_prefix('`')?.split('`').next()?.trim();
	let rule = flag
		.strip_prefix("-W ")
		.or_else(|| flag.strip_prefix("-D "))
		.or_else(|| flag.strip_prefix("-A "))?
		.trim();
	if rule.is_empty() {
		return None;
	}
	Some(rule.to_string())
}

fn format_clippy_grouped(warnings: &[ClippyWarning], exit_code: i32) -> String {
	let mut groups: BTreeMap<String, Vec<&ClippyWarning>> = BTreeMap::new();
	let mut ungrouped = Vec::new();

	for w in warnings {
		if let Some(ref rule) = w.lint_rule {
			groups.entry(rule.clone()).or_default().push(w);
		} else {
			ungrouped.push(w);
		}
	}

	let mut out = String::new();

	for (rule, warns) in &groups {
		if warns.len() == 1 {
			let loc = if warns[0].location.is_empty() {
				String::new()
			} else {
				format!("{}  ", warns[0].location)
			};
			let _ = writeln!(out, "clippy: {} — {}{}", rule, loc, warns[0].message);
		} else {
			let _ = writeln!(out, "clippy: {} ({} warnings)", rule, warns.len());
			for w in warns {
				let _ = writeln!(out, "  {}  {}", w.location, w.message);
			}
		}
	}

	for w in &ungrouped {
		let _ = writeln!(out, "clippy warning: {}  {}", w.location, w.message);
	}

	if exit_code != 0 {
		out.push_str("(clippy found issues)\n");
	}

	if out.is_empty() {
		"cargo clippy: ok\n".to_string()
	} else {
		out
	}
}

#[cfg(any())] // upstream test code: not built in CodeMCP
mod tests {
	use super::*;
	use crate::minimizer::MinimizerConfig;

	#[test]
	fn strips_compiling_noise() {
		let cfg = MinimizerConfig { enabled: true, ..Default::default() };
		let ctx = MinimizerCtx {
			program:    "cargo",
			subcommand: Some("build"),
			command:    "cargo build",
			config:     &cfg,
		};
		let out = filter(&ctx, "   Compiling foo v0.1.0\nerror: nope\nsrc/lib.rs:1:1 bad\n", 1);
		assert!(!out.text.contains("Compiling"));
		assert!(out.text.contains("error: nope"));
	}

	#[test]
	fn build_keeps_one_blocking_lock_line_and_strips_warning_rollup() {
		// The first `Blocking waiting for file lock` line is kept once, at the
		// top; the `warning: \`crate\` (lib) generated N warnings` rollup
		// is a redundant tally of the per-warning blocks, which are kept.
		let cfg = MinimizerConfig { enabled: true, ..Default::default() };
		let ctx = MinimizerCtx {
			program:    "cargo",
			subcommand: Some("build"),
			command:    "cargo build",
			config:     &cfg,
		};
		let input = concat!(
			"    Blocking waiting for file lock on build directory\n",
			"   Compiling foo v0.1.0\n",
			"warning: unused variable: `x`\n",
			" --> src/lib.rs:2:9\n",
			"warning: `foo` (lib) generated 1 warning\n",
			"    Finished dev [unoptimized + debuginfo] target(s) in 1.2s\n",
		);
		let out = filter(&ctx, input, 0);
		assert!(
			out.text
				.starts_with("Blocking waiting for file lock on build directory\n"),
			"{:?}",
			out.text
		);
		assert_eq!(out.text.matches("Blocking waiting for file lock").count(), 1);
		assert!(
			!out.text.contains("generated 1 warning"),
			"warning rollup must be stripped: {:?}",
			out.text
		);
		// Per-warning diagnostic block is kept.
		assert!(
			out.text.contains("unused variable: `x`"),
			"warning block must survive: {:?}",
			out.text
		);
		assert!(out.text.contains("src/lib.rs:2:9"), "warning location must survive: {:?}", out.text);
	}

	#[test]
	fn test_success_summary_keeps_blocking_lock_line() {
		let cfg = MinimizerConfig { enabled: true, ..Default::default() };
		let ctx = MinimizerCtx {
			program:    "cargo",
			subcommand: Some("test"),
			command:    "cargo test",
			config:     &cfg,
		};
		let input = concat!(
			"    Blocking waiting for file lock on build directory\n",
			"   Compiling foo v0.1.0\n",
			"running 2 tests\n",
			"test a ... ok\n",
			"test b ... ok\n",
			"test result: ok. 2 passed; 0 failed; 0 ignored; 0 measured\n",
		);
		let out = filter(&ctx, input, 0);
		assert_eq!(
			out.text,
			"Blocking waiting for file lock on build directory\ncargo test: 2 passed (1 suite)\n"
		);
	}

	#[test]
	fn test_failure_keeps_only_first_blocking_lock_line() {
		let cfg = MinimizerConfig { enabled: true, ..Default::default() };
		let ctx = MinimizerCtx {
			program:    "cargo",
			subcommand: Some("test"),
			command:    "cargo test",
			config:     &cfg,
		};
		let input = concat!(
			"    Blocking waiting for file lock on build directory\n",
			"   Compiling foo v0.1.0\n",
			"running 1 test\n",
			"test a ... FAILED\n",
			"\n",
			"failures:\n",
			"    Blocking waiting for file lock on build directory\n",
			"    Blocking waiting for file lock on package cache\n",
			"---- a stdout ----\n",
			"thread 'a' panicked at src/lib.rs:1:1:\n",
			"test result: FAILED. 0 passed; 1 failed; 0 ignored; 0 measured\n",
		);
		let out = filter(&ctx, input, 101);
		assert!(
			out.text
				.starts_with("Blocking waiting for file lock on build directory\n"),
			"{:?}",
			out.text
		);
		assert_eq!(out.text.matches("Blocking waiting for file lock").count(), 1, "{:?}", out.text);
		assert!(out.text.contains("test result: FAILED"), "{:?}", out.text);
	}

	#[test]
	fn clippy_keeps_single_blocking_line_for_repeats() {
		let cfg = MinimizerConfig { enabled: true, ..Default::default() };
		let ctx = MinimizerCtx {
			program:    "cargo",
			subcommand: Some("clippy"),
			command:    "cargo clippy",
			config:     &cfg,
		};
		let input = concat!(
			"    Blocking waiting for file lock on build directory\n",
			"    Blocking waiting for file lock on build directory\n",
			"    Checking foo v0.1.0\n",
			"warning: unused variable: `x`\n",
			" --> src/lib.rs:1:5\n",
			"  = note: `#[warn(unused_variables)]` on by default\n",
		);
		let out = filter(&ctx, input, 0);
		assert_eq!(out.text.matches("Blocking waiting for file lock").count(), 1, "{:?}", out.text);
	}

	#[test]
	fn drops_passing_test_lines_on_success() {
		let out =
			strip_passing_tests("running 2 tests\ntest a ... ok\ntest b ... ok\ntest result: ok\n");
		assert_eq!(out, "running 2 tests\ntest result: ok\n");
	}

	#[test]
	fn summarizes_successful_cargo_test_run() {
		let input = "warning: unused variable: `start`\nwarning: `rtk` (bin \"rtk\" test) generated \
		             17 warnings\nrunning 262 tests\ntest a ... ok\ntest b ... ok\ntest result: ok. \
		             262 passed; 0 failed; 0 ignored; 0 measured\n";
		let out = summarize_successful_test_run(input);
		assert_eq!(out, "cargo test: 262 passed (1 suite, 17 warnings)\n");
	}

	#[test]
	fn successful_cargo_test_sums_suite_durations() {
		let input = "\
warning: `app` (lib) generated 10 warnings (run `cargo fix --lib -p app` to apply 3 suggestions)
warning: `app` (lib test) generated 1 warning
running 30 tests
test result: ok. 30 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 6.67s
running 2 tests
test result: ok. 2 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.24s
running 0 tests
test result: ok. 0 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.00s
";
		let out = summarize_successful_test_run(input);
		assert_eq!(out, "cargo test: 32 passed (3 suites, 11 warnings, 6.91s)\n");
	}

	#[test]
	fn successful_cargo_test_skips_nested_cargo_runs() {
		// A test spawning `cargo test` with --nocapture prints the child's
		// suite inside its own.
		let input = "\
running 2 tests
running 1 test
test inner ... ok
test result: ok. 1 passed; 0 failed; 0 ignored; 0 measured; 3 filtered out; finished in 0.01s
test outer_spawns_cargo ... ok
test other ... ok
test result: ok. 2 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 1.50s
";
		let out = summarize_successful_test_run(input);
		assert_eq!(out, "cargo test: 2 passed (1 suite, 1.50s)\n");
	}

	#[test]
	fn supports_nextest_and_keeps_failures_with_summary() {
		assert!(supports(Some("nextest")));
		// nextest re-lists failing tests as a recap AFTER the Summary line.  The
		// recap `FAIL [...]` row and `error: test run failed` trailer must be
		// dropped (past_summary), while the in-run FAIL block + verbatim Summary
		// line survive.
		let out = filter_nextest(
			"Starting 3 tests across 1 binary\nPASS crate::ok\nFAIL crate::bad\nstdout text\nSummary \
			 [0.2s] 2 tests run: 1 passed, 1 failed\nFAIL [   0.011s] crate::bad\nerror: test run \
			 failed\n",
		);
		assert!(!out.contains("PASS crate::ok"));
		assert!(out.contains("FAIL crate::bad"));
		assert!(out.contains("stdout text"));
		assert!(out.contains("Summary [0.2s] 2 tests run: 1 passed, 1 failed"));
		// Post-Summary recap row and trailing noise are dropped.
		assert!(!out.contains("FAIL [   0.011s]"), "post-Summary recap must be dropped: {out:?}");
		assert!(
			!out.contains("error: test run failed"),
			"post-Summary trailer must be dropped: {out:?}"
		);
	}
	#[test]
	fn install_strips_noise_keeps_summary() {
		assert!(supports(Some("install")));
		let input = concat!(
			"    Updating crates.io index\n",
			"  Downloaded foo v1.0.0\n",
			"   Compiling bar v0.1.0\n",
			"   Compiling tool v3.0.0\n",
			"    Finished release [optimized] target(s) in 45.2s\n",
			"  Installing /home/user/.cargo/bin/tool\n",
			"   Installed package `tool v3.0.0` (executable `tool`)\n",
		);
		let out = filter_install(input, 0);
		assert!(!out.contains("Compiling"));
		assert!(!out.contains("Downloaded"));
		assert!(!out.contains("Updating"));
		assert!(!out.contains("Finished"));
		assert!(out.contains("Installed package `tool v3.0.0`"));
	}

	#[test]
	fn install_already_installed() {
		let input = concat!(
			"    Updating crates.io index\n",
			"     Ignored package `tool v1.0.0` is already installed, use --force to override\n",
		);
		let out = filter_install(input, 0);
		assert!(!out.contains("Updating"));
		assert!(out.contains("Ignored package `tool v1.0.0`"));
	}

	#[test]
	fn install_error_preserves_context() {
		let input = concat!(
			"    Updating crates.io index\n",
			"   Compiling foo v0.1.0\n",
			"error[E0425]: cannot find value `x` in this scope\n",
			" --> src/main.rs:5:9\n",
			"  |\n",
			"5 |     let y = x;\n",
			"  |             ^ not found in this scope\n",
			"error: could not compile `foo` due to 1 previous error\n",
		);
		let out = filter_install(input, 1);
		assert!(!out.contains("Compiling"));
		assert!(!out.contains("Updating"));
		assert!(out.contains("error[E0425]"));
		assert!(out.contains("cannot find value `x`"));
	}

	#[test]
	fn clippy_groups_warnings_by_lint_rule() {
		assert!(supports(Some("clippy")));
		let input = concat!(
			"    Checking foo v0.1.0\n",
			"warning: unused variable: `x`\n",
			" --> src/lib.rs:2:9\n",
			"  |\n",
			"2 |     let x = 1;\n",
			"  |         ^ help: if this is intentional, prefix with an underscore: `_x`\n",
			"  |\n",
			"  = note: `#[warn(unused_variables)]` on by default\n",
			"\n",
			"warning: unused variable: `y`\n",
			" --> src/lib.rs:5:9\n",
			"  |\n",
			"5 |     let y = 2;\n",
			"  |         ^ help: if this is intentional, prefix with an underscore: `_y`\n",
			"  |\n",
			"  = note: `#[warn(unused_variables)]` on by default\n",
			"\n",
			"warning: `foo` (lib) generated 2 warnings\n",
		);
		let out = filter_clippy(input, 0);
		assert!(!out.contains("Checking"));
		assert!(!out.contains("generated"));
		assert!(out.contains("unused_variables"));
		assert!(out.contains("2 warnings"));
		assert!(out.contains("src/lib.rs:2:9"));
		assert!(out.contains("src/lib.rs:5:9"));
	}

	#[test]
	fn clippy_single_warning_compact() {
		let input = concat!(
			"warning: redundant clone\n",
			" --> src/main.rs:10:3\n",
			"  |\n",
			"10|     foo.clone()\n",
			"  |     ^^^^^^^^^^^^ help: remove this\n",
			"  |\n",
			"  = note: `#[warn(clippy::redundant_clone)]` on by default\n",
			"\n",
			"warning: `foo` (bin \"foo\") generated 1 warning\n",
		);
		let out = filter_clippy(input, 0);
		assert!(!out.contains("generated"));
		assert!(out.contains("clippy::redundant_clone"));
		assert!(out.contains("src/main.rs:10:3"));
		assert!(out.contains("redundant clone"));
	}

	#[test]
	fn clippy_multiple_rules_grouped_separately() {
		let input = concat!(
			"warning: unused variable: `x`\n",
			" --> src/lib.rs:2:9\n",
			"  |\n",
			"2 |     let x = 1;\n",
			"  |         ^\n",
			"  |\n",
			"  = note: `#[warn(unused_variables)]` on by default\n",
			"\n",
			"warning: redundant clone\n",
			" --> src/main.rs:10:3\n",
			"  |\n",
			"10|     foo.clone()\n",
			"  |     ^^^^^^^^^^^^ help: remove this\n",
			"  |\n",
			"  = note: `#[warn(clippy::redundant_clone)]` on by default\n",
			"\n",
			"warning: `foo` (lib) generated 2 warnings\n",
		);
		let out = filter_clippy(input, 0);
		assert!(out.contains("unused_variables"));
		assert!(out.contains("clippy::redundant_clone"));
		// Two separate groups, not merged
		let unused_pos = out.find("unused_variables").unwrap();
		let clone_pos = out.find("clippy::redundant_clone").unwrap();
		assert_ne!(unused_pos, clone_pos);
	}

	#[test]
	fn clippy_groups_cli_enabled_lint_via_command_line_note() {
		// A lint enabled on the command line (`-W clippy::needless_return`) emits
		// a `requested on the command line with` note instead of `#[warn(...)]`.
		// It must still GROUP under its rule, not fall into the ungrouped bucket.
		let input = concat!(
			"warning: unneeded `return` statement\n",
			" --> src/lib.rs:3:5\n",
			"  |\n",
			"3 |     return x;\n",
			"  |     ^^^^^^^^^\n",
			"  |\n",
			"  = note: requested on the command line with `-W clippy::needless_return`\n",
			"\n",
			"warning: `foo` (lib) generated 1 warning\n",
		);
		let out = filter_clippy(input, 0);
		// Grouped renderer prefixes rule-grouped lines with `clippy: <rule>`.
		assert!(
			out.contains("clippy: clippy::needless_return"),
			"CLI-enabled lint must group by rule: {out:?}"
		);
		// Not emitted via the ungrouped `clippy warning:` path.
		assert!(!out.contains("clippy warning:"), "CLI-enabled lint must not be ungrouped: {out:?}");
		assert!(out.contains("src/lib.rs:3:5"), "location must survive: {out:?}");
	}

	#[test]
	fn extract_lint_rule_parses_note_forms() {
		assert_eq!(
			extract_lint_rule("  = note: `#[warn(unused_variables)]` on by default"),
			Some("unused_variables".to_string())
		);
		assert_eq!(
			extract_lint_rule(
				"= note: requested on the command line with `-W clippy::needless_return`"
			),
			Some("clippy::needless_return".to_string())
		);
		assert_eq!(
			extract_lint_rule("= note: requested on the command line with `-D warnings`"),
			Some("warnings".to_string())
		);
		assert_eq!(
			extract_lint_rule("= note: requested on the command line with `-W dead_code`"),
			Some("dead_code".to_string())
		);
		assert_eq!(extract_lint_rule("= note: some other note"), None);
	}

	#[test]
	fn clippy_compile_error_falls_back_to_build_style() {
		let input = concat!(
			"   Compiling foo v0.1.0\n",
			"error[E0425]: cannot find value `x` in this scope\n",
			" --> src/lib.rs:5:9\n",
			"  |\n",
			"5 |     let y = x;\n",
			"  |             ^ not found in this scope\n",
			"error: could not compile `foo` due to 1 previous error\n",
		);
		let out = filter_clippy(input, 1);
		assert!(!out.contains("Compiling"));
		assert!(out.contains("error[E0425]"));
		assert!(out.contains("cannot find value `x`"));
		// Should NOT have clippy: prefix since it fell back to build style
		assert!(!out.contains("clippy:"));
	}

	#[test]
	fn clippy_exit_code_signals_issues() {
		let input = concat!(
			"warning: unused variable: `x`\n",
			" --> src/lib.rs:2:9\n",
			"  |\n",
			"2 |     let x = 1;\n",
			"  |         ^\n",
			"  |\n",
			"  = note: `#[deny(unused_variables)]` on by default\n",
		);
		let out = filter_clippy(input, 1);
		assert!(out.contains("(clippy found issues)"));
	}

	#[test]
	fn metadata_is_passthrough() {
		let cfg = MinimizerConfig { enabled: true, ..Default::default() };
		let ctx = MinimizerCtx {
			program:    "cargo",
			subcommand: Some("metadata"),
			command:    "cargo metadata --format-version 1",
			config:     &cfg,
		};
		let input = r#"{"packages":[{"name":"app","targets":[{"kind":["bin"]}]}],"resolve":null}"#;
		let out = filter(&ctx, input, 0);
		assert_eq!(out.text, input);
		assert!(!out.changed);
	}

	// --- cargo test failure — failure block and panic line survive ---

	#[test]
	fn cargo_test_failure_keeps_thread_panic_and_failures_block() {
		// `cargo test` with exit 101 must surface the thread panic message,
		// the `failures:` block listing the failing test names, and the
		// `test result: FAILED` summary line.  Passing test lines and
		// `Compiling` noise must not appear.
		let cfg = MinimizerConfig { enabled: true, ..Default::default() };
		let ctx = MinimizerCtx {
			program:    "cargo",
			subcommand: Some("test"),
			command:    "cargo test",
			config:     &cfg,
		};
		let input = concat!(
			"   Compiling codemcp-shell-engine v0.1.0\n",
			"running 3 tests\n",
			"test ok_one ... ok\n",
			"test ok_two ... ok\n",
			"test bad_parse ... FAILED\n",
			"\n",
			"---- bad_parse stdout ----\n",
			"thread 'bad_parse' panicked at 'assertion failed: result.is_ok()', src/lib.rs:42:5\n",
			"note: run with RUST_BACKTRACE=1 for a backtrace.\n",
			"\n",
			"failures:\n",
			"    bad_parse\n",
			"\n",
			"test result: FAILED. 2 passed; 1 failed; 0 ignored; 0 measured\n",
		);

		let out = filter(&ctx, input, 101);

		// Failure evidence must survive.
		assert!(
			out.text.contains("thread 'bad_parse' panicked"),
			"panic line must survive: {:?}",
			out.text
		);
		assert!(out.text.contains("failures:\n"), "failures block must survive: {:?}", out.text);
		assert!(out.text.contains("bad_parse"), "failing test name must survive: {:?}", out.text);
		assert!(out.text.contains("test result: FAILED"), "result line must survive: {:?}", out.text);
		// Noise must be stripped.
		assert!(!out.text.contains("Compiling"), "Compiling noise must be stripped");
		assert!(!out.text.contains("test ok_one"), "passing test lines must be stripped");
		assert!(!out.text.contains("test ok_two"), "passing test lines must be stripped");
	}

	#[test]
	fn cargo_test_multi_suite_drops_passing_lines_after_keep_latches() {
		// Suite 1 fails, latching the keep flag.  Suite 2 passes — its
		// `test <name> ... ok` lines must NOT leak through just because keep
		// is set.  Only failure evidence survives.
		let input = concat!(
			"running 1 tests\n",
			"test suite1_bad ... FAILED\n",
			"\n",
			"failures:\n",
			"    suite1_bad\n",
			"\n",
			"test result: FAILED. 0 passed; 1 failed; 0 ignored; 0 measured\n",
			"running 2 tests\n",
			"test suite2_ok_a ... ok\n",
			"test suite2_ok_b ... ok\n",
			"test result: ok. 2 passed; 0 failed; 0 ignored; 0 measured\n",
		);

		let out = failures_only(input, 101);

		// Failure evidence from suite 1 survives.
		assert!(out.contains("suite1_bad"), "failing test name must survive: {out:?}");
		assert!(out.contains("test result: FAILED"), "failed summary must survive: {out:?}");
		// Suite 2's passing lines must be dropped even though keep is latched.
		assert!(
			!out.contains("test suite2_ok_a"),
			"passing line after keep latch must be dropped: {out:?}"
		);
		assert!(
			!out.contains("test suite2_ok_b"),
			"passing line after keep latch must be dropped: {out:?}"
		);
	}

	#[test]
	fn cargo_test_success_via_filter_produces_one_line_summary() {
		// The token-savings contract: a full passing run must collapse to a
		// single `cargo test: N passed (M suite[s])` line through filter(),
		// not through the helper directly.
		let cfg = MinimizerConfig { enabled: true, ..Default::default() };
		let ctx = MinimizerCtx {
			program:    "cargo",
			subcommand: Some("test"),
			command:    "cargo test --workspace",
			config:     &cfg,
		};
		let input = concat!(
			"   Compiling codemcp-shell-engine v0.1.0\n",
			"running 42 tests\n",
			"test a ... ok\n",
			"test b ... ok\n",
			"test result: ok. 42 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out\n",
			"running 18 tests\n",
			"test c ... ok\n",
			"test result: ok. 18 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out\n",
			"warning: `codemcp-shell-engine` (test \"integration\") generated 2 warnings\n",
		);

		let out = filter(&ctx, input, 0);

		assert!(out.changed, "successful run must be compacted");
		// One-line summary: total passed, suite count, warnings.
		assert!(out.text.contains("60 passed"), "total across suites must be summed: {:?}", out.text);
		assert!(out.text.contains("2 suites"), "suite count must appear: {:?}", out.text);
		assert!(out.text.contains("2 warnings"), "warning count must appear: {:?}", out.text);
		// No per-test lines.
		assert!(!out.text.contains("test a"), "individual test lines must be stripped");
		assert!(!out.text.contains("Compiling"), "Compiling noise must be stripped");
	}

	#[test]
	fn cargo_test_failure_exit_code_non_zero_is_not_summarized() {
		// A run that reports `test result: ok` but then exits non-zero
		// (e.g. a post-test hook failing) must not be falsely summarized
		// as a clean pass — failures_only should fall through to condense_build
		// rather than fabricating a `cargo test: N passed` line.
		let cfg = MinimizerConfig { enabled: true, ..Default::default() };
		let ctx = MinimizerCtx {
			program:    "cargo",
			subcommand: Some("test"),
			command:    "cargo test",
			config:     &cfg,
		};
		// The test suite itself says ok, but a subsequent build step failed.
		let input = concat!(
			"running 1 tests\n",
			"test it_works ... ok\n",
			"test result: ok. 1 passed; 0 failed\n",
			"error: could not compile `codemcp-shell-engine` due to 1 previous error\n",
		);

		let out = filter(&ctx, input, 1);

		// Must not emit a clean "cargo test: N passed" summary because exit was
		// non-zero.
		assert!(
			!out.text.starts_with("cargo test:"),
			"must not fabricate a pass summary on non-zero exit: {:?}",
			out.text
		);
	}
}
