//! Shortening for failed runs that never cuts away the lines naming the
//! failure. Every gap is marked with the number of lines left out.

use std::fmt::NumBuffer;

use crate::minimizer::primitives;

/// Lines kept from the start and the end of an output that is too long.
const HEAD_LINES: usize = 120;
const TAIL_LINES: usize = 80;
/// Lines kept from between them because they name a failure.
const MAX_KEY_LINES: usize = 200;

/// Join the lines marked in `keep`, with `[…Nln elided…]` for every gap.
#[must_use]
pub fn render_kept(lines: &[&str], keep: &[bool]) -> String {
	let mut out = String::new();
	let mut gap = 0usize;
	for (line, keep) in lines.iter().zip(keep) {
		if !keep {
			gap += 1;
			continue;
		}
		push_gap(&mut out, gap);
		gap = 0;
		primitives::push_line(&mut out, line);
	}
	push_gap(&mut out, gap);
	out
}

fn push_gap(out: &mut String, lines: usize) {
	if lines > 0 {
		out.push_str("[…");
		out.push_str(lines.format_into(&mut NumBuffer::new()));
		out.push_str("ln elided…]\n");
	}
}

/// Return `text` whole up to [`primitives::WHOLE_OUTPUT_BYTES`]. Above that,
/// keep its head and tail and, from between them, the lines `is_key` accepts.
#[must_use]
pub fn failure_excerpt(text: String, is_key: impl Fn(&str) -> bool) -> String {
	if text.len() <= primitives::WHOLE_OUTPUT_BYTES {
		return text;
	}
	let lines: Vec<&str> = text.lines().collect();
	if lines.len() <= HEAD_LINES + TAIL_LINES {
		return text;
	}
	let tail = lines.len() - TAIL_LINES;
	let mut keys = 0usize;
	let keep: Vec<bool> = lines
		.iter()
		.enumerate()
		.map(|(index, line)| {
			if index < HEAD_LINES || index >= tail {
				return true;
			}
			let key = keys < MAX_KEY_LINES && is_key(line);
			keys += usize::from(key);
			key
		})
		.collect();
	render_kept(&lines, &keep)
}
