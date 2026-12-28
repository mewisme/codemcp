//! Keeps the cause of a failed run in its condensed output.
//!
//! A filter keeps the shapes it knows. When a run fails with output of another
//! shape, the lines that say why can be among those it drops. This module
//! compares the condensed text of a failed run with the capture and puts the
//! missing error lines back, within a fixed number of lines.

use std::{borrow::Cow, collections::HashSet, sync::LazyLock};

use regex::Regex;

use crate::minimizer::primitives;

/// Missing error lines put back from the start of the capture: compilers print
/// the first, decisive error there.
const FIRST_LINES: usize = 20;
/// Missing error lines put back from the end, where runners print the failure.
const LAST_LINES: usize = 20;
/// Lines put back when no line of the capture looks like an error.
const PLAIN_LINES: usize = 10;
/// Characters kept of one line that is put back.
const LINE_CHARS: usize = 600;
/// A shorter line has to be in the condensed text literally.
const MIN_WORDS: usize = 4;

fn regex(pattern: &str) -> Regex {
	Regex::new(pattern).expect("static pattern")
}

/// Words that state a failure.
static FAILURE: LazyLock<Regex> = LazyLock::new(|| {
	regex(
		r"(?x)
		\b(?i:
			errors? | fail(?:s|ed|ing|ures?)? | panic(?:ked)? | fatal? | severe | exception | traceback
			| assert(?:ion)? | denied | cannot | can't | couldn't | could\ not | unable | undefined
			| unresolved | unknown | not\ found | no\ such | no\ rule | not\ exist | invalid | illegal
			| missing | conflicts? | mismatch(?:ed)? | abort(?:ed|ing)? | killed | refused | timed\ out
			| unreachable | segmentation\ fault | core\ dumped
		)\b
		| [a-z](?:Error|Exception)\b
		| (?:^|\s)\*{2,3}\s\S
		| ^E[:\s]
		",
	)
});

/// Counts that state the absence of failures or warnings, such as `0 failed` or
/// `failed=0`.
static NO_FAILURE: LazyLock<Regex> = LazyLock::new(|| {
	regex(
		r"(?i)\b(?:0|no)\s+(?:errors?|warnings?|fail(?:ed|ures?)|conflicts?|missing)(?:[,;.)\s]|$)|\b(?:errors?|warnings?|fail(?:ed|ures?)|unreachable)\s*[=:]\s*0\b",
	)
});

static WARNING: LazyLock<Regex> = LazyLock::new(|| regex(r"(?i)\bwarn(?:ing)?s?\b"));

/// A test that passed, whatever its name says.
static PASSED: LazyLock<Regex> = LazyLock::new(|| {
	regex(
		r"^\s*(?:[✓✔√]|PASS\b|ok\b|--- PASS)|(?:\.\.\.\s*ok|\.{3,}\s*Passed|\sPASSED)\s*(?:[(\[][^)\]]*[)\]])?\s*$",
	)
});

/// Progress that names a package or file, such as `Compiling quick-error v2`.
static PROGRESS: LazyLock<Regex> = LazyLock::new(|| {
	regex(
		r"^\s*(?:- )?(?:Compiling|Checking|Download(?:ing|ed)|Installing|Adding|Locking|Fresh|Building|Fetching|Collecting|Using cached|Unpacking|Extracting|Linking|Running)\s",
	)
});

fn states_failure(line: &str) -> bool {
	let line = NO_FAILURE.replace_all(line, " ");
	let Some(failure) = FAILURE.find(&line) else {
		return false;
	};
	if WARNING
		.find(&line)
		.is_some_and(|warning| warning.start() < failure.start())
	{
		return false;
	}
	!PASSED.is_match(&line)
		&& (!PROGRESS.is_match(&line) || line.contains("failed") || line.contains("error:"))
}

/// Whether a line of a successful run asks for attention all the same: it warns
/// or states a failure.
pub(super) fn needs_attention(line: &str) -> bool {
	states_failure(line)
		|| WARNING.is_match(&NO_FAILURE.replace_all(line, " "))
			&& !PASSED.is_match(line)
			&& !PROGRESS.is_match(line)
}

/// What a `go test -json` event says, and whether that states a failure: the
/// line it printed, or the name of what failed. The filters show the event's
/// text, never the event. `None` for any other line.
fn go_event(line: &str) -> Option<(String, bool)> {
	if !line.starts_with('{') || !line.contains("\"Action\"") {
		return None;
	}
	let event: serde_json::Value = serde_json::from_str(line).ok()?;
	let field = |name| event.get(name).and_then(serde_json::Value::as_str);
	let unit = field("Package").or_else(|| field("ImportPath"))?;
	Some(match field("Action")? {
		"output" | "build-output" => {
			let text = field("Output")?.trim_end();
			(text.to_owned(), states_failure(text))
		},
		"fail" | "build-fail" => (field("Test").unwrap_or(unit).to_owned(), true),
		_ => (String::new(), false),
	})
}

fn words(line: &str) -> impl Iterator<Item = &str> {
	line
		.split(|c: char| !c.is_alphanumeric())
		.filter(|word| !word.is_empty() && !word.eq_ignore_ascii_case("error"))
}

/// What the condensed text says, for asking whether a line is still in it.
struct Condensed<'a> {
	text:  &'a str,
	lines: HashSet<&'a str>,
	words: HashSet<&'a str>,
	/// Lines cut with a `…[+N]` marker, up to the marker.
	cut:   Vec<&'a str>,
}

impl<'a> Condensed<'a> {
	fn new(text: &'a str) -> Self {
		Self {
			text,
			lines: text.lines().map(str::trim).collect(),
			words: words(text).collect(),
			cut: text
				.lines()
				.filter_map(|line| line.split_once("…[+").map(|(kept, _)| kept.trim()))
				.filter(|kept| !kept.is_empty())
				.collect(),
		}
	}

	/// Whether `line` is in the text: literally, or rewritten (grouped under
	/// its file, renumbered, cut) with every word of it still there.
	fn has(&self, line: &str) -> bool {
		let line = line.trim();
		if self.lines.contains(line) || self.text.contains(line) {
			return true;
		}
		if self.cut.iter().any(|kept| line.contains(kept)) {
			return true;
		}
		let mut count = 0;
		words(line).all(|word| {
			count += 1;
			self.words.contains(word)
		}) && count >= MIN_WORDS
	}
}

/// Returns `condensed` with the error lines of `captured` it lacks, or the
/// whole `captured` when `condensed` is blank or no shorter than that.
///
/// When nothing in `captured` looks like an error, its last lines stand in for
/// the cause.
pub(super) fn keep_cause<'a>(captured: &'a str, condensed: Cow<'a, str>) -> Cow<'a, str> {
	if condensed.trim().is_empty() {
		return Cow::Borrowed(captured);
	}
	let plain: Cow<'_, str> = if captured.contains('\x1b') {
		Cow::Owned(primitives::strip_ansi(captured))
	} else {
		Cow::Borrowed(captured)
	};
	// A carriage return ends a progress line that the next one overwrites.
	let lines = || {
		plain
			.split(['\n', '\r'])
			.map(str::trim_end)
			.filter(|line| !line.is_empty())
	};
	let mut seen = HashSet::new();
	let mut causes: Vec<&str> = lines()
		.filter(|line| {
			states_failure(line)
				&& go_event(line).is_none_or(|(_, failure)| failure)
				&& seen.insert(*line)
		})
		.collect();
	if causes.is_empty() {
		causes = lines().rev().take(PLAIN_LINES).collect();
		causes.reverse();
	}

	let shown = if condensed.contains('\x1b') {
		Cow::Owned(primitives::strip_ansi(&condensed))
	} else {
		Cow::Borrowed(condensed.as_ref())
	};
	let shown = Condensed::new(&shown);
	let missing = |line: &str| match go_event(line) {
		Some((text, _)) => !shown.has(&text),
		None => !shown.has(line),
	};
	let mut first = Vec::new();
	let mut rest = causes.iter();
	while first.len() < FIRST_LINES
		&& let Some(line) = rest.next()
	{
		if missing(line) {
			first.push(*line);
		}
	}
	let mut last = Vec::new();
	while last.len() < LAST_LINES
		&& let Some(line) = rest.next_back()
	{
		if missing(line) {
			last.push(*line);
		}
	}
	let more = rest.any(|line| missing(line));
	if first.is_empty() {
		return condensed;
	}

	let mut out = condensed.trim_end().to_owned();
	out.push_str("\n[…lines of the failure left out above…]\n");
	for line in first {
		primitives::push_line(&mut out, &primitives::truncate_line(line, LINE_CHARS));
	}
	if more {
		out.push_str("[…more error lines elided…]\n");
	}
	for line in last.iter().rev() {
		primitives::push_line(&mut out, &primitives::truncate_line(line, LINE_CHARS));
	}
	if out.len() >= captured.len() {
		return Cow::Borrowed(captured);
	}
	Cow::Owned(out)
}
