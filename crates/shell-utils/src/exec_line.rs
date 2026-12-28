//! Command lines sized to what one `exec` takes, for `xargs`,
//! `find -exec … +` and `fd -X`: the system's `ARG_MAX` less the
//! environment and POSIX's 2048 bytes of headroom (Windows: `CreateProcess`'s
//! 32767-character command line, or `cmd.exe`'s 8191 for a batch file, less
//! the same headroom).

use std::{
	ffi::{OsStr, OsString},
	io,
};

/// Left free for what is added to the arguments: the child's own variables
/// (POSIX), or on Windows the program's resolved path, a script's interpreter
/// and the `cmd.exe` invocation around a batch file.
const HEADROOM: usize = 2048;

/// The argument or file name spelled by `bytes`: any bytes on Unix, elsewhere
/// only UTF-8, and `None` for others.
pub fn os_string(bytes: Vec<u8>) -> Option<OsString> {
	#[cfg(unix)]
	{
		Some(std::os::unix::ffi::OsStringExt::from_vec(bytes))
	}
	#[cfg(not(unix))]
	{
		String::from_utf8(bytes).ok().map(OsString::from)
	}
}

/// What `arg`'s string takes on its own: its bytes and NUL (Unix), or its
/// UTF-16 units and the separating space (Windows).
pub fn string_size(arg: &OsStr) -> usize {
	#[cfg(unix)]
	let units = std::os::unix::ffi::OsStrExt::as_bytes(arg).len();
	#[cfg(windows)]
	let units = std::os::windows::ffi::OsStrExt::encode_wide(arg).count();
	units + 1
}

/// What `arg` takes of the room [`system_room`] reports: its string and its
/// `argv` pointer.
#[cfg(unix)]
pub fn cost(arg: &OsStr) -> usize {
	string_size(arg) + size_of::<*const u8>()
}

/// What `arg` takes of the room [`system_room`] reports: its string as the
/// command line spells it, always counting the quotes most arguments with
/// special characters need.
///
/// Covers both ways an argument is escaped: for the C runtime a `"` takes a
/// backslash and doubles those before it, for a batch file each `%` takes a
/// seven-character guard.
#[cfg(windows)]
pub fn cost(arg: &OsStr) -> usize {
	let mut size = string_size(arg) + 2;
	let mut backslashes = 0;
	for unit in std::os::windows::ffi::OsStrExt::encode_wide(arg) {
		if unit == u16::from(b'\\') {
			backslashes += 1;
			continue;
		}
		if unit == u16::from(b'"') {
			size += backslashes + 1;
		} else if unit == u16::from(b'%') {
			size += 7;
		}
		backslashes = 0;
	}
	// Those before the closing quote are doubled too.
	size + backslashes
}

/// The room one `exec` of `program` leaves its arguments, itself included, as
/// [`cost`] counts them, when it passes `env`; at least 1.
#[cfg(unix)]
pub fn system_room<K: AsRef<OsStr>, V: AsRef<OsStr>>(
	_program: &OsStr,
	env: impl IntoIterator<Item = (K, V)>,
) -> usize {
	// SAFETY: sysconf only reads a configuration value.
	let arg_max = unsafe { libc::sysconf(libc::_SC_ARG_MAX) };
	// Indeterminate (-1): Linux's historical 128 KiB.
	let arg_max = usize::try_from(arg_max)
		.ok()
		.filter(|&max| max > 0)
		.unwrap_or(128 * 1024);
	// Each `NAME=value` string (the two sizes count '=' and NUL) and its
	// `envp` pointer.
	let env_size: usize = env
		.into_iter()
		.map(|(name, value)| string_size(name.as_ref()) + cost(value.as_ref()))
		.sum();
	arg_max.saturating_sub(HEADROOM).saturating_sub(env_size).max(1)
}

/// The room one `exec` of `program` leaves its arguments, itself included, as
/// [`cost`] counts them: `CreateProcess` takes a command line of up to 32767
/// characters and `cmd.exe`, which runs batch files, one of 8191, whatever
/// the environment. A batch file only runs under its full name, so that tells.
#[cfg(windows)]
pub fn system_room<K: AsRef<OsStr>, V: AsRef<OsStr>>(
	program: &OsStr,
	_env: impl IntoIterator<Item = (K, V)>,
) -> usize {
	let batch = std::path::Path::new(program)
		.extension()
		.is_some_and(|ext| ext.eq_ignore_ascii_case("bat") || ext.eq_ignore_ascii_case("cmd"));
	(if batch { 8191 } else { 32_767 }) - HEADROOM
}

/// A command line filled argument by argument; it refuses any argument that
/// would not fit in one `exec` under this process's environment.
#[derive(Clone)]
pub struct ExecLine {
	argv: Vec<OsString>,
	/// What is left of the room.
	room: usize,
}

impl ExecLine {
	/// `program` alone.
	pub fn new(program: impl Into<OsString>) -> Self {
		let program = program.into();
		let room = system_room(&program, std::env::vars_os()).saturating_sub(cost(&program));
		Self { argv: vec![program], room }
	}

	/// Whether `args` would all fit.
	pub fn fits<'a>(&self, args: impl IntoIterator<Item = &'a OsStr>) -> bool {
		args.into_iter().map(cost).sum::<usize>() <= self.room
	}

	/// Adds `arg` if it fits.
	///
	/// # Errors
	/// `E2BIG` when it does not; nothing is added.
	pub fn try_arg(&mut self, arg: &OsStr) -> io::Result<()> {
		self.try_args(std::slice::from_ref(&arg))
	}

	/// Adds `args` if they all fit.
	///
	/// # Errors
	/// `E2BIG` when they do not; nothing is added.
	pub fn try_args(&mut self, args: &[impl AsRef<OsStr>]) -> io::Result<()> {
		let size: usize = args.iter().map(|arg| cost(arg.as_ref())).sum();
		if size > self.room {
			return Err(too_long());
		}
		self.room -= size;
		self.argv.extend(args.iter().map(|arg| arg.as_ref().to_os_string()));
		Ok(())
	}

	/// The program and its arguments.
	pub fn into_argv(self) -> Vec<OsString> {
		self.argv
	}
}

fn too_long() -> io::Error {
	#[cfg(unix)]
	return io::Error::from_raw_os_error(libc::E2BIG);
	#[cfg(windows)]
	return io::ErrorKind::ArgumentListTooLong.into();
}
