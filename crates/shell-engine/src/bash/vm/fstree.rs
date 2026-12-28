//! The file tree walk of zsh/files' `rm`, `chmod`, `chown` and `chgrp`
//! (zsh `recursivecmd` and its helpers).
//!
//! A builtin runs again from scratch after each answered probe, so asking
//! for every file system call of a walk by itself takes quadratic time. The
//! walk is one request instead ([`FsReq::Tree`]) which keeps its place
//! between polls. It answers with what failed, or stops at a question for
//! the user; [`FsReq::TreeAnswer`] takes it on from there.
//!
//! Ported from zsh 5.9 `Src/Modules/files.c` (MIT-style licence, Copyright
//! (c) 1996-1997 Andrew Main and the zsh development group), with zsh's
//! chdir-relative paths replaced by absolute ones.

use std::{
	io,
	task::{Context, Poll},
};

use bstr::BString;
use serde::{Deserialize, Serialize};

use super::{
	Cx,
	fsprobe::{self, FsAns, FsErr, FsReq, FsResult},
	probe::yield_turn,
};
use crate::bash::{
	event::WaitKey,
	fs::{FsPending, FsPoll, Stat, StatKind},
};

/// File system calls one poll makes before it gives the turn back, so that a
/// cancel is seen during a long walk.
const CALLS_PER_TURN: u32 = 256;

/// What the walk does to each file.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum TreeAct {
	/// `rm`.
	Rm {
		/// `-f`: no questions, failures are not reported.
		force:     bool,
		/// `-i`: a question for everything.
		interact:  bool,
		/// `-d`: unlink directories too.
		unlinkdir: bool,
	},
	/// `chmod` to the mode.
	Chmod(u32),
	/// `chown` (`follow`) or `lchown`.
	Chown {
		uid:    Option<u32>,
		gid:    Option<u32>,
		follow: bool,
	},
}

/// How far a walk came. Paths are relative to its root and start with `/`;
/// the root itself is empty.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct TreeStep {
	/// Failures to report, in the order they happened.
	pub failed: Vec<(BString, FsErr)>,
	/// Whether anything failed, reported or not.
	pub err:    bool,
	/// The walk waits for an answer: may this be removed? With the mode of a
	/// file the user cannot write.
	pub ask:    Option<(BString, Option<u32>)>,
}

/// A directory whose entries are being worked on.
struct Dir {
	rel:   BString,
	names: std::vec::IntoIter<BString>,
}

/// The call to make next, with the path it is about.
enum Call {
	/// Whether the path is a directory to go into.
	Lstat(BString),
	/// The metadata `rm` decides by.
	LeafStat(BString),
	/// Whether the user can write the file.
	Writable(BString, u32),
	/// The change itself; a directory is then entered.
	Act { rel: BString, dir: bool },
	/// Whether the directory can be entered.
	Enter(BString),
	/// The directory's entries.
	List(BString),
	/// The emptied directory's removal.
	Rmdir(BString),
	/// Nothing until [`TreeWalk::resume`].
	Asked { rel: BString, dir: bool },
	/// The walk is over.
	Done,
}

/// A walk in progress.
pub struct TreeWalk {
	root: BString,
	act:  TreeAct,
	/// The directories above the current file, outermost first.
	dirs: Vec<Dir>,
	call: Call,
	/// `call` in flight.
	live: Option<Box<dyn FsPending<FsAns>>>,
	step: TreeStep,
}

impl TreeWalk {
	/// A walk over the host path `root`; without `recurse` it handles only
	/// `root`.
	pub fn new(root: BString, act: TreeAct, recurse: bool) -> Self {
		let mut walk = Self {
			root,
			act,
			dirs: Vec::new(),
			call: Call::Done,
			live: None,
			step: TreeStep::default(),
		};
		let rel = BString::default();
		walk.call = if recurse {
			Call::Lstat(rel)
		} else if walk.asks_stat() {
			Call::LeafStat(rel)
		} else {
			Call::Act { rel, dir: false }
		};
		walk
	}

	/// Whether the walk waits for [`Self::resume`].
	pub const fn asked(&self) -> bool {
		matches!(self.call, Call::Asked { .. })
	}

	/// The user's answer to the question the walk stopped at.
	pub fn resume(&mut self, yes: bool) {
		match std::mem::replace(&mut self.call, Call::Done) {
			Call::Asked { rel, dir: true } if yes => self.call = Call::Rmdir(rel),
			Call::Asked { rel, dir: false } if yes => self.call = Call::Act { rel, dir: false },
			Call::Asked { .. } => self.next(),
			call => self.call = call,
		}
	}

	/// Go on until the end, a question or a call that has to wait (`Err`).
	pub fn poll(&mut self, tcx: &mut Context<'_>, cx: &mut Cx<'_>) -> Result<TreeStep, WaitKey> {
		let mut calls = 0;
		loop {
			let Some(req) = self.request() else {
				return Ok(std::mem::take(&mut self.step));
			};
			if calls == CALLS_PER_TURN {
				return Err(yield_turn(tcx, WaitKey::Fs { op: req.op(), path: req.path() }));
			}
			calls += 1;
			let polled = match &mut self.live {
				Some(fut) => fut.poll(tcx),
				None => match fsprobe::start(cx.host.fs(), &req) {
					FsPoll::Ready(r) => Poll::Ready(r),
					FsPoll::Pending(mut fut) => {
						let polled = fut.poll(tcx);
						if polled.is_pending() {
							self.live = Some(fut);
						}
						polled
					},
				},
			};
			match polled {
				Poll::Ready(r) => {
					self.live = None;
					self.answer(r.map_err(|e| FsErr::of(&e)));
				},
				Poll::Pending => return Err(WaitKey::Fs { op: req.op(), path: req.path() }),
			}
		}
	}

	/// The host path of `rel`.
	fn host(&self, rel: &BString) -> BString {
		let mut path = self.root.clone();
		if path.ends_with(b"/") && !rel.is_empty() {
			path.pop();
		}
		path.extend_from_slice(rel);
		path
	}

	/// The request of the next call; `None` when there is none to make.
	fn request(&self) -> Option<FsReq> {
		Some(match &self.call {
			Call::Lstat(rel) | Call::LeafStat(rel) => {
				FsReq::Stat { path: self.host(rel), follow: false }
			},
			Call::Writable(rel, _) => FsReq::Access { path: self.host(rel), mode: 2 },
			Call::Act { rel, .. } => {
				let path = self.host(rel);
				match self.act {
					TreeAct::Rm { .. } => FsReq::Unlink { path },
					TreeAct::Chmod(mode) => FsReq::Chmod { path, mode },
					TreeAct::Chown { uid, gid, follow } => FsReq::Chown { path, uid, gid, follow },
				}
			},
			Call::Enter(rel) => FsReq::Access { path: self.host(rel), mode: 4 },
			Call::List(rel) => FsReq::ReadDir { path: self.host(rel) },
			Call::Rmdir(rel) => FsReq::Rmdir { path: self.host(rel) },
			Call::Asked { .. } | Call::Done => return None,
		})
	}

	/// Take the answer to the call and choose the next one.
	fn answer(&mut self, res: FsResult) {
		match std::mem::replace(&mut self.call, Call::Done) {
			// zsh `recursivecmd_doone`.
			Call::Lstat(rel) => match res {
				Ok(FsAns::Stat(st)) if st.kind == StatKind::Dir => {
					// `chmod` and `chown` change a directory before its
					// contents, `rm` after them.
					self.call = if matches!(self.act, TreeAct::Rm { .. }) {
						Call::Enter(rel)
					} else {
						Call::Act { rel, dir: true }
					};
				},
				Ok(FsAns::Stat(st)) if self.asks_stat() => self.check(rel, &st),
				_ => self.call = Call::Act { rel, dir: false },
			},
			Call::LeafStat(rel) => match res {
				Ok(FsAns::Stat(st)) => self.check(rel, &st),
				_ => self.call = Call::Act { rel, dir: false },
			},
			Call::Writable(rel, mode) => {
				if res.is_ok() {
					self.call = Call::Act { rel, dir: false };
				} else {
					self.ask(rel, Some(mode), false);
				}
			},
			Call::Act { rel, dir } => {
				if let Err(e) = res
					&& !self.force()
				{
					self.fail(&rel, e);
				}
				if dir {
					self.call = Call::Enter(rel);
				} else {
					self.next();
				}
			},
			Call::Enter(rel) => match res {
				Ok(_) => self.call = Call::List(rel),
				Err(e) => {
					self.fail(&rel, e);
					self.next();
				},
			},
			Call::List(rel) => {
				let names = match res {
					Ok(FsAns::Names(names)) => names,
					Ok(_) => Vec::new(),
					Err(e) => {
						self.fail(&rel, e);
						Vec::new()
					},
				};
				self.dirs.push(Dir { rel, names: names.into_iter() });
				self.next();
			},
			Call::Rmdir(rel) => {
				if let Err(e) = res
					&& !self.force()
				{
					self.fail(&rel, e);
				}
				self.next();
			},
			call @ (Call::Asked { .. } | Call::Done) => self.call = call,
		}
	}

	/// zsh `rm_leaf` up to the `unlink`: what `st` says about removing `rel`.
	fn check(&mut self, rel: BString, st: &Stat) {
		let TreeAct::Rm { force, interact, unlinkdir } = self.act else {
			self.call = Call::Act { rel, dir: false };
			return;
		};
		if !unlinkdir && st.kind == StatKind::Dir {
			if !force {
				self.fail(&rel, FsErr::of(&io::ErrorKind::IsADirectory.into()));
			}
			self.next();
		} else if interact {
			self.ask(rel, None, false);
		} else if !force && st.kind != StatKind::Symlink {
			self.call = Call::Writable(rel, st.mode);
		} else {
			self.call = Call::Act { rel, dir: false };
		}
	}

	/// Go to the next entry, or leave directories that have no more.
	fn next(&mut self) {
		while let Some(dir) = self.dirs.last_mut() {
			if let Some(name) = dir.names.next() {
				let mut rel = dir.rel.clone();
				rel.push(b'/');
				rel.extend_from_slice(&name);
				self.call = Call::Lstat(rel);
				return;
			}
			let rel = std::mem::take(&mut dir.rel);
			self.dirs.pop();
			// zsh `rm_dirpost`.
			if let TreeAct::Rm { interact, .. } = self.act {
				if interact {
					self.ask(rel, None, true);
				} else {
					self.call = Call::Rmdir(rel);
				}
				return;
			}
		}
		self.call = Call::Done;
	}

	/// Stop with a question about `rel`.
	fn ask(&mut self, rel: BString, mode: Option<u32>, dir: bool) {
		self.step.ask = Some((rel.clone(), mode));
		self.call = Call::Asked { rel, dir };
	}

	/// Whether `rm` looks at a file before it unlinks it.
	const fn asks_stat(&self) -> bool {
		matches!(self.act, TreeAct::Rm { force, unlinkdir, .. } if !(force && unlinkdir))
	}

	/// `rm -f`.
	const fn force(&self) -> bool {
		matches!(self.act, TreeAct::Rm { force: true, .. })
	}

	/// Note the failure `e` of `rel`; `rm -f` does not report it.
	fn fail(&mut self, rel: &BString, e: FsErr) {
		self.step.err = true;
		if !self.force() {
			self.step.failed.push((rel.clone(), e));
		}
	}
}
