//! `comm` builtin: compare two sorted files line by line.
//!
//! Ported from uutils coreutils 0.8.0.

use std::{
	cmp::Ordering,
	ffi::{OsStr, OsString},
	io::{self, BufRead, BufReader, Read, Write},
	path::Path,
	sync::Arc,
};

use clap::{Arg, ArgAction, ArgMatches, Command};
use icu_collator::CollatorBorrowed;
use codemcp_shell_vfs::BlockingFs;
use uucore::{display::Quotable, line_ending::LineEnding};

use crate::{
	host::{Host, Utility, format_usage, matches_parser},
	locale::shell_collator,
};

mod options {
	pub const COLUMN_1: &str = "1";
	pub const COLUMN_2: &str = "2";
	pub const COLUMN_3: &str = "3";
	pub const DELIMITER: &str = "output-delimiter";
	pub const FILE_1: &str = "FILE1";
	pub const FILE_2: &str = "FILE2";
	pub const TOTAL: &str = "total";
	pub const ZERO_TERMINATED: &str = "zero-terminated";
	pub const CHECK_ORDER: &str = "check-order";
	pub const NO_CHECK_ORDER: &str = "nocheck-order";
}

#[derive(Clone, Copy)]
enum FileNumber {
	One,
	Two,
}

impl FileNumber {
	fn as_str(self) -> &'static str {
		match self {
			Self::One => "1",
			Self::Two => "2",
		}
	}
}

/// The order `sort` writes lines in for the shell's `LC_COLLATE`: its
/// collation with bytes breaking ties, or bytes alone. Line endings are left
/// out of the comparison, as GNU's are.
struct LineOrder {
	collator: Option<Arc<CollatorBorrowed<'static>>>,
	ending:   u8,
}

impl LineOrder {
	fn cmp(&self, a: &[u8], b: &[u8]) -> Ordering {
		let a = a.strip_suffix(&[self.ending]).unwrap_or(a);
		let b = b.strip_suffix(&[self.ending]).unwrap_or(b);
		match &self.collator {
			Some(collator) => collator.compare_utf8(a, b).then_with(|| a.cmp(b)),
			None => a.cmp(b),
		}
	}
}

/// One operand: its current line and the two before it, which the order check
/// looks at.
struct Side<'r, 'a> {
	reader:    &'r mut LineReader<'a>,
	name:      &'r OsStr,
	file_num:  FileNumber,
	/// The current line; empty at the end of the input.
	line:      Vec<u8>,
	/// The line before it and the one before that; empty when there is none.
	previous:  [Vec<u8>; 2],
	has_error: bool,
}

impl<'r, 'a> Side<'r, 'a> {
	fn new(
		reader: &'r mut LineReader<'a>,
		name: &'r OsStr,
		file_num: FileNumber,
	) -> Result<Self, String> {
		let mut line = Vec::new();
		read_context(reader, &mut line, name)?;
		Ok(Self { reader, name, file_num, line, previous: [Vec::new(), Vec::new()], has_error: false })
	}

	/// Steps to the next line and, when `check`, compares it with the one
	/// before. At the end of the input the last two lines are compared again:
	/// they were read before the line in hand turned out to have no pair.
	fn advance(&mut self, check: bool, order: &LineOrder, stderr: &mut impl Write) -> Result<(), String> {
		self.previous.swap(0, 1);
		std::mem::swap(&mut self.previous[0], &mut self.line);
		self.line.clear();
		read_context(self.reader, &mut self.line, self.name)?;
		let (before, after) = if self.line.is_empty() {
			(&self.previous[1], &self.previous[0])
		} else {
			(&self.previous[0], &self.line)
		};
		if check && !self.has_error && !before.is_empty() && order.cmp(before, after).is_gt() {
			let _ = writeln!(stderr, "comm: file {} is not in sorted order", self.file_num.as_str());
			self.has_error = true;
		}
		Ok(())
	}
}

struct LineReader<'a> {
	line_ending: u8,
	input:       Box<dyn BufRead + 'a>,
}

impl<'a> LineReader<'a> {
	fn new(input: Box<dyn BufRead + 'a>, line_ending: LineEnding) -> Self {
		Self { input, line_ending: line_ending.into() }
	}

	fn read_line(&mut self, buf: &mut Vec<u8>) -> io::Result<usize> {
		let result = self.input.read_until(self.line_ending, buf)?;
		if result != 0 && !buf.ends_with(&[self.line_ending]) {
			buf.push(self.line_ending);
		}
		Ok(result)
	}
}

fn write_delimited(writer: &mut impl Write, delim: &[u8], line: &[u8]) -> io::Result<()> {
	writer.write_all(delim)?;
	writer.write_all(line)
}

fn read_context(reader: &mut LineReader<'_>, buf: &mut Vec<u8>, name: &OsStr) -> Result<usize, String> {
	reader.read_line(buf).map_err(|e| format!("{}: {e}", name.maybe_quote()))
}

fn compare(
	a: &mut LineReader<'_>,
	b: &mut LineReader<'_>,
	name1: &OsStr,
	name2: &OsStr,
	delim: &str,
	opts: &ArgMatches,
	order: &LineOrder,
	stdout: &mut impl Write,
	stderr: &mut impl Write,
) -> Result<bool, String> {
	let col2 = delim.repeat(usize::from(!opts.get_flag(options::COLUMN_1)));
	let col3 = delim.repeat(
		usize::from(!opts.get_flag(options::COLUMN_1))
			+ usize::from(!opts.get_flag(options::COLUMN_2)),
	);
	let mut one = Side::new(a, name1, FileNumber::One)?;
	let mut two = Side::new(b, name2, FileNumber::Two)?;
	let (mut n1, mut n2, mut n3) = (0usize, 0usize, 0usize);
	let explicit = opts.get_flag(options::CHECK_ORDER);
	let unchecked = opts.get_flag(options::NO_CHECK_ORDER);
	// Without `--check-order`, disorder counts only once a line had no pair.
	let mut seen_unpairable = false;
	while !one.line.is_empty() || !two.line.is_empty() {
		let ord = match (one.line.is_empty(), two.line.is_empty()) {
			(true, _) => Ordering::Greater,
			(_, true) => Ordering::Less,
			_ => order.cmp(&one.line, &two.line),
		};
		match ord {
			Ordering::Less => {
				if !opts.get_flag(options::COLUMN_1) {
					stdout.write_all(&one.line).map_err(|e| format!("write error: {e}"))?;
				}
				n1 += 1;
			},
			Ordering::Greater => {
				if !opts.get_flag(options::COLUMN_2) {
					write_delimited(&mut *stdout, col2.as_bytes(), &two.line)
						.map_err(|e| format!("write error: {e}"))?;
				}
				n2 += 1;
			},
			Ordering::Equal => {
				if !opts.get_flag(options::COLUMN_3) {
					write_delimited(&mut *stdout, col3.as_bytes(), &one.line)
						.map_err(|e| format!("write error: {e}"))?;
				}
				n3 += 1;
			},
		}
		seen_unpairable |= ord.is_ne();
		let check = !unchecked && (explicit || seen_unpairable);
		if ord.is_le() {
			one.advance(check, order, stderr)?;
		}
		if ord.is_ge() && !(explicit && one.has_error) {
			two.advance(check, order, stderr)?;
		}
		if explicit && (one.has_error || two.has_error) {
			stdout.flush().map_err(|e| format!("write error: {e}"))?;
			return Ok(false);
		}
	}
	if opts.get_flag(options::TOTAL) {
		let ending = LineEnding::from_zero_flag(opts.get_flag(options::ZERO_TERMINATED));
		write!(stdout, "{n1}{delim}{n2}{delim}{n3}{delim}total{ending}")
			.map_err(|e| format!("write error: {e}"))?;
	}
	stdout.flush().map_err(|e| format!("write error: {e}"))?;
	if one.has_error || two.has_error {
		let _ = writeln!(stderr, "comm: input is not in sorted order");
		Ok(false)
	} else {
		Ok(true)
	}
}

fn open_file<'a>(
	fs: &BlockingFs,
	name: &OsStr,
	resolved: &Path,
	stdin: Option<&'a mut dyn Read>,
	ending: LineEnding,
) -> io::Result<LineReader<'a>> {
	if name == "-" {
		return Ok(LineReader::new(Box::new(BufReader::new(stdin.expect("stdin operand"))), ending));
	}
	if fs.metadata(resolved)?.is_dir() {
		return Err(io::Error::other("is a directory"));
	}
	Ok(LineReader::new(Box::new(BufReader::new(fs.open(resolved)?)), ending))
}

/// Parsed `comm` invocation.
pub(crate) struct Comm {
	matches: ArgMatches,
}

matches_parser!(Comm, app);

impl Utility for Comm {
	const NAME: &'static str = "comm";

	fn run(self, host: &mut Host) -> i32 {
		let name1 = self.matches.get_one::<OsString>(options::FILE_1).unwrap();
		let name2 = self.matches.get_one::<OsString>(options::FILE_2).unwrap();
		if name1 == "-" && name2 == "-" {
			host.error("standard input is specified twice", 1);
			return 1;
		}
		let path1 = host.resolve(name1);
		let path2 = host.resolve(name2);
		// Cloned so opening files does not hold a `host` borrow alongside the
		// `&mut host.stdin` handed to one of the readers.
		let fs = host.fs().clone();
		let delimiters: Vec<_> = self
			.matches
			.get_many::<String>(options::DELIMITER)
			.unwrap()
			.collect();
		if delimiters[1..].iter().any(|d| *d != delimiters[0]) {
			host.error("multiple conflicting output delimiters specified", 1);
			return 1;
		}
		let delim = if delimiters[0].is_empty() { "\0" } else { delimiters[0] };
		let ending = LineEnding::from_zero_flag(self.matches.get_flag(options::ZERO_TERMINATED));
		let order = LineOrder { collator: shell_collator(host), ending: ending.into() };
		// Taken before the `LineReader`s below hold `&mut host.stdin`; a
		// method borrow of `host` would otherwise conflict with them.
		let mut stdout = host.stdout_writer();
		let opened: Result<_, (&OsStr, io::Error)> = if name1 == "-" {
			open_file(&fs, name2, &path2, None, ending)
				.map_err(|e| (name2.as_os_str(), e))
				.and_then(|f2| {
					open_file(&fs, name1, &path1, Some(&mut host.stdin), ending)
						.map(|f1| (f1, f2))
						.map_err(|e| (name1.as_os_str(), e))
				})
		} else if name2 == "-" {
			open_file(&fs, name1, &path1, None, ending)
				.map_err(|e| (name1.as_os_str(), e))
				.and_then(|f1| {
					open_file(&fs, name2, &path2, Some(&mut host.stdin), ending)
						.map(|f2| (f1, f2))
						.map_err(|e| (name2.as_os_str(), e))
				})
		} else {
			open_file(&fs, name1, &path1, None, ending)
				.map_err(|e| (name1.as_os_str(), e))
				.and_then(|f1| {
					open_file(&fs, name2, &path2, None, ending)
						.map(|f2| (f1, f2))
						.map_err(|e| (name2.as_os_str(), e))
				})
		};
		let (mut f1, mut f2) = match opened {
			Ok(files) => files,
			Err((name, e)) => {
				let _ = writeln!(host.stderr, "comm: {}: {e}", name.maybe_quote());
				return 1;
			},
		};
		match compare(
			&mut f1,
			&mut f2,
			name1,
			name2,
			delim,
			&self.matches,
			&order,
			&mut stdout,
			&mut host.stderr,
		) {
			Ok(true) => 0,
			Ok(false) => 1,
			Err(e) => {
				let _ = writeln!(host.stderr, "comm: {e}");
				1
			},
		}
	}
}

fn app() -> Command {
	Command::new(Comm::NAME)
		.version("0.8.0")
		.about("Compare sorted files FILE1 and FILE2 line by line.")
		.override_usage(format_usage("comm [OPTION]... FILE1 FILE2"))
		.infer_long_args(true)
		.args_override_self(true)
		.arg(Arg::new(options::COLUMN_1).short('1').help("suppress column 1 (lines unique to FILE1)").action(ArgAction::SetTrue))
		.arg(Arg::new(options::COLUMN_2).short('2').help("suppress column 2 (lines unique to FILE2)").action(ArgAction::SetTrue))
		.arg(Arg::new(options::COLUMN_3).short('3').help("suppress column 3 (lines that appear in both files)").action(ArgAction::SetTrue))
		.arg(Arg::new(options::DELIMITER).long(options::DELIMITER).help("separate columns with STR").value_name("STR").default_value("\t").allow_hyphen_values(true).action(ArgAction::Append).hide_default_value(true))
		.arg(Arg::new(options::ZERO_TERMINATED).long(options::ZERO_TERMINATED).short('z').overrides_with(options::ZERO_TERMINATED).help("line delimiter is NUL, not newline").action(ArgAction::SetTrue))
		.arg(Arg::new(options::FILE_1).required(true).value_hint(clap::ValueHint::FilePath).value_parser(clap::value_parser!(OsString)))
		.arg(Arg::new(options::FILE_2).required(true).value_hint(clap::ValueHint::FilePath).value_parser(clap::value_parser!(OsString)))
		.arg(Arg::new(options::TOTAL).long(options::TOTAL).help("output a summary").action(ArgAction::SetTrue))
		.arg(Arg::new(options::CHECK_ORDER).long(options::CHECK_ORDER).help("check that input is correctly sorted, even if all input lines are pairable").action(ArgAction::SetTrue))
		.arg(Arg::new(options::NO_CHECK_ORDER).long(options::NO_CHECK_ORDER).help("do not check that input is correctly sorted").action(ArgAction::SetTrue).conflicts_with(options::CHECK_ORDER))
}

#[cfg(any())] // upstream test code: not built in CodeMCP
mod tests {
	use std::fs;

	use super::Comm;
	use crate::host::run_util;

	#[test]
	fn compares_three_columns_and_resolves_relative_paths() {
		let dir = tempfile::tempdir().unwrap();
		fs::write(dir.path().join("a"), "a\nb\nd\n").unwrap();
		fs::write(dir.path().join("b"), "b\nc\nd\n").unwrap();
		let (code, capture) = run_util::<Comm>(&["a", "b"], "", dir.path());
		assert_eq!(code, 0);
		assert_eq!(capture.out(), "a\n\t\tb\n\tc\n\t\td\n");
	}

	#[test]
	fn accepts_one_stdin_operand_and_column_suppression() {
		let dir = tempfile::tempdir().unwrap();
		fs::write(dir.path().join("b"), "b\nc\n").unwrap();
		let (code, capture) = run_util::<Comm>(&["-1", "-", "b"], "a\nb\n", dir.path());
		assert_eq!(code, 0);
		assert_eq!(capture.out(), "\tb\nc\n");
	}

	#[test]
	fn rejects_stdin_twice() {
		let (code, capture) = run_util::<Comm>(&["-", "-"], "", "/");
		assert_eq!(code, 1);
		assert_eq!(capture.err(), "comm: standard input is specified twice\n");
	}

	#[test]
	fn supports_delimiter_total_and_zero_termination() {
		let dir = tempfile::tempdir().unwrap();
		fs::write(dir.path().join("a"), b"a\0b\0").unwrap();
		fs::write(dir.path().join("b"), b"b\0c\0").unwrap();
		let (code, capture) = run_util::<Comm>(
			&["-z", "--output-delimiter=|", "--total", "a", "b"],
			"",
			dir.path(),
		);
		assert_eq!(code, 0);
		assert_eq!(capture.stdout(), b"a\0||b\0|c\01|1|1|total\0");
	}

	#[test]
	fn check_order_reports_unsorted_input() {
		let dir = tempfile::tempdir().unwrap();
		fs::write(dir.path().join("a"), "b\na\n").unwrap();
		fs::write(dir.path().join("b"), "b\na\n").unwrap();
		let (code, capture) = run_util::<Comm>(&["--check-order", "a", "b"], "", dir.path());
		assert_eq!(code, 1);
		assert!(capture.err().contains("file 1 is not in sorted order"));
	}

	// Failure mode: `comm` merged by bytes while `sort` ordered by the shell's
	// collation, so under a UTF-8 locale `comm -12` on two `sort` outputs
	// warned "not in sorted order" and dropped common lines.
	#[cfg(unix)]
	#[test]
	fn merges_lines_in_the_shell_collation() {
		use super::app;
		use crate::host::{Host, Utility};

		if !crate::locale::locale_loadable("en_US.UTF-8", libc::LC_ALL_MASK) {
			eprintln!("skipping: en_US.UTF-8 not installed");
			return;
		}
		// en_US order, as `sort` writes it: case and punctuation sort after
		// letters and digits, unlike byte order.
		let dir = tempfile::tempdir().unwrap();
		fs::write(dir.path().join("a"), "a\nB\nPASS3-r140\nPASS3-r14-moe\n").unwrap();
		fs::write(dir.path().join("b"), "B\nPASS3-r14-moe\nzzz\n").unwrap();
		let matches = app().try_get_matches_from(["comm", "-12", "a", "b"]).unwrap();
		let (mut host, capture) = Host::for_test("comm", "", dir.path());
		host.set_test_var("LANG", "en_US.UTF-8");

		let code = Comm { matches }.run(&mut host);

		assert_eq!(capture.err(), "");
		assert_eq!(code, 0);
		assert_eq!(capture.out(), "B\nPASS3-r14-moe\n");
	}

	#[test]
	fn nocheck_order_accepts_unsorted_input() {
		let dir = tempfile::tempdir().unwrap();
		fs::write(dir.path().join("a"), "b\na\n").unwrap();
		fs::write(dir.path().join("b"), "b\na\n").unwrap();
		let (code, _) = run_util::<Comm>(&["--nocheck-order", "a", "b"], "", dir.path());
		assert_eq!(code, 0);
	}
}
