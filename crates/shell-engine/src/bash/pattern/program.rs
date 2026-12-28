//! A pattern as a small state machine, for matches whose cost must not
//! depend on backtracking.
//!
//! bash tries every end (and for `${x/pat/r}` every start) of a match one
//! after the other, and repeats an extglob group by recursion: the time
//! grows with the square of the subject and the stack with its length. A
//! [`Program`] follows every way to match at once, in one pass over the
//! subject and without recursion.
//!
//! [`Program::compile`] answers `None` for a pattern that means something
//! else in bash's matcher than the text says: a group or a trailing
//! backslash that is not closed, `!( )`, a `*` before a group that can be
//! empty. Those stay with the port ([`strmatch`](super::strmatch)).

use super::strmatch::{CASEFOLD, EXTMATCH, Halt, Matcher, StopFn, Unit, is_ext_op};

/// Deepest group nesting compiled; compiling recurses per level.
const MAX_NESTING: u32 = 64;

/// Machine steps between two looks at whether the match is to stop.
const STOP_STEPS: usize = 4096;

/// A bracket expression.
#[derive(Clone, Debug, PartialEq, Eq)]
struct Set {
	/// Pattern index just past the `[`.
	at:    usize,
	/// Which ASCII units it matches.
	ascii: u128,
}

#[derive(Clone, Debug, PartialEq, Eq)]
enum Inst {
	/// This unit, by its (folded) code.
	Lit(u32),
	/// `?`.
	Any,
	/// `[…]`.
	Set(Set),
	/// Both places.
	Split(usize, usize),
	/// This place.
	Jump(usize),
	/// The end of the pattern.
	Accept,
}

/// How many units a piece matches.
#[derive(Clone, Copy)]
struct Len {
	min: usize,
	max: Option<usize>,
}

impl Len {
	const ONE: Self = Self { min: 1, max: Some(1) };
	const ZERO: Self = Self { min: 0, max: Some(0) };

	fn then(self, next: Self) -> Self {
		Self {
			min: self.min.saturating_add(next.min),
			max: self
				.max
				.zip(next.max)
				.map(|(a, b)| a.saturating_add(b)),
		}
	}

	fn or(self, other: Self) -> Self {
		Self {
			min: self.min.min(other.min),
			max: self.max.zip(other.max).map(|(a, b)| a.max(b)),
		}
	}
}

/// What to look for in a subject.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Search {
	/// The whole subject.
	Whole,
	/// A match from the start.
	Prefix { longest: bool },
	/// A match up to the end.
	Suffix { longest: bool },
	/// The leftmost match at or after the start, and of those the longest.
	Find,
}

/// A compiled pattern without pathname rules.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct Program {
	insts:      Vec<Inst>,
	/// The number of units of every match, when they all have the same.
	fixed:      Option<usize>,
	/// The pattern has an extglob group.
	pub groups: bool,
}

struct Compiler<'a, C> {
	m:      Matcher<'a, C>,
	flags:  u32,
	insts:  Vec<Inst>,
	groups: bool,
}

impl<C: Unit> Compiler<'_, C> {
	fn emit(&mut self, inst: Inst) -> usize {
		self.insts.push(inst);
		self.insts.len() - 1
	}

	/// Compile `p[p..pe]`.
	fn sequence(&mut self, mut p: usize, pe: usize, nesting: u32) -> Option<Len> {
		if nesting > MAX_NESTING {
			return None;
		}
		let mut len = Len::ZERO;
		// After a `*` and what bash's matcher folds into it.
		let mut starred = false;
		while p < pe {
			let c = self.m.pc(p);
			p += 1;
			let op = c.ascii();
			if self.flags & EXTMATCH != 0 && self.m.pc(p) == C::of(b'(') && op.is_some_and(is_ext_op) {
				let op = op?;
				let end = self.m.patscan(p + 1, pe, 0, self.flags)?;
				let group = self.group(op, p + 1, end, pe, nesting)?;
				if matches!(op, b'+' | b'@') {
					// bash looks for what follows a `*` at a unit, so
					// nothing there does not match at the very end.
					if starred && group.min == 0 {
						return None;
					}
					starred = false;
				}
				len = len.then(group);
				p = end;
				continue;
			}
			match op {
				Some(b'*') => {
					starred = true;
					let split = self.emit(Inst::Any);
					self.emit(Inst::Any);
					self.emit(Inst::Jump(split));
					self.insts[split] = Inst::Split(split + 1, split + 3);
					len = len.then(Len { min: 0, max: None });
					continue;
				},
				Some(b'?') => {
					self.emit(Inst::Any);
					len = len.then(Len::ONE);
					continue;
				},
				Some(b'\\') => {
					if p == pe {
						return None;
					}
					let code = self.m.pc(p).fold(self.flags).code();
					self.emit(Inst::Lit(code));
					p += 1;
				},
				Some(b'[') => match self.m.bracket(p, C::of(1), self.flags) {
					Some((_, end)) if end <= pe => {
						let mut ascii = 0;
						for b in 1..=127u8 {
							let (hit, at) = self.m.bracket(p, C::of(b), self.flags)?;
							if at != end {
								return None;
							}
							ascii |= u128::from(hit) << b;
						}
						self.emit(Inst::Set(Set { at: p, ascii }));
						p = end;
					},
					Some(_) => return None,
					None => {
						self.emit(Inst::Lit(u32::from(b'[')));
					},
				},
				Some(0) => return None,
				_ => {
					self.emit(Inst::Lit(c.fold(self.flags).code()));
				},
			}
			starred = false;
			len = len.then(Len::ONE);
		}
		Some(len)
	}

	/// Compile the group `op(…)` with its body at `body` and ending before
	/// `end`, in a sequence that ends at `pe`.
	fn group(&mut self, op: u8, body: usize, end: usize, pe: usize, nesting: u32) -> Option<Len> {
		if op == b'!' {
			return None;
		}
		self.groups = true;
		// `?` and `*` may skip the body.
		let skip = matches!(op, b'?' | b'*').then(|| self.emit(Inst::Any));
		let start = self.insts.len();
		let mut len: Option<Len> = None;
		let mut ends = Vec::new();
		let mut alt = body;
		loop {
			let next = self.m.patscan(alt, pe, b'|', self.flags).unwrap_or(end);
			if next > end {
				return None;
			}
			let last = next == end;
			let split = (!last).then(|| self.emit(Inst::Any));
			let one = self.sequence(alt, next - 1, nesting + 1)?;
			len = Some(len.map_or(one, |len| len.or(one)));
			if let Some(split) = split {
				ends.push(self.emit(Inst::Any));
				self.insts[split] = Inst::Split(split + 1, self.insts.len());
			}
			if last {
				break;
			}
			alt = next;
		}
		let after = self.insts.len();
		for at in ends {
			self.insts[at] = Inst::Jump(after);
		}
		let mut len = len?;
		match op {
			b'+' => {
				self.emit(Inst::Split(start, after + 1));
			},
			b'*' => {
				self.emit(Inst::Jump(start - 1));
			},
			_ => {},
		}
		if let Some(skip) = skip {
			self.insts[skip] = Inst::Split(start, self.insts.len());
			len.min = 0;
		}
		if matches!(op, b'+' | b'*') {
			len.max = len.max.filter(|&max| max == 0);
		}
		Some(len)
	}
}

/// The states a match can be in at one place of the subject, best start
/// first, each once.
struct States {
	list: Vec<(usize, usize)>,
	/// `seen[i] == mark`: instruction `i` was reached here.
	seen: Vec<usize>,
	mark: usize,
	todo: Vec<usize>,
	/// The start of the best way that ended here.
	done: Option<usize>,
}

impl States {
	fn new(insts: usize) -> Self {
		Self {
			list: Vec::with_capacity(insts),
			seen: vec![0; insts],
			mark: 0,
			todo: Vec::new(),
			done: None,
		}
	}

	fn clear(&mut self) {
		self.list.clear();
		self.mark += 1;
		self.done = None;
	}

	/// A way that began at `start` reaches instruction `at`.
	fn add(&mut self, insts: &[Inst], at: usize, start: usize) {
		self.todo.push(at);
		while let Some(at) = self.todo.pop() {
			if self.seen[at] == self.mark {
				continue;
			}
			self.seen[at] = self.mark;
			match insts[at] {
				Inst::Split(a, b) => {
					self.todo.push(b);
					self.todo.push(a);
				},
				Inst::Jump(to) => self.todo.push(to),
				Inst::Accept => {
					self.done.get_or_insert(start);
				},
				Inst::Lit(_) | Inst::Any | Inst::Set(_) => self.list.push((at, start)),
			}
		}
	}
}

/// A bracket expression that ends elsewhere for one unit than for others.
struct Odd;

impl Program {
	/// `pattern` as a program under `flags` (no pathname rules).
	pub fn compile<C: Unit>(pattern: &[C], flags: u32) -> Option<Self> {
		if flags & !(EXTMATCH | CASEFOLD) != 0 {
			return None;
		}
		let mut c = Compiler {
			m: Matcher::new(pattern, &[], &|| false),
			flags,
			insts: Vec::new(),
			groups: false,
		};
		let len = c.sequence(0, pattern.len(), 0)?;
		c.emit(Inst::Accept);
		Some(Self {
			insts:  c.insts,
			fixed:  len.max.filter(|&max| max == len.min),
			groups: c.groups,
		})
	}

	/// Look for a match in `s[from..]`: its range, `Ok(None)` when there is
	/// none. `Err(None)` leaves the pattern to bash's matcher. `pattern` and
	/// `flags` are what the program was compiled from.
	pub fn search<C: Unit>(
		&self,
		pattern: &[C],
		s: &[C],
		flags: u32,
		from: usize,
		search: Search,
		stop: StopFn<'_>,
	) -> Result<Option<(usize, usize)>, Option<Halt>> {
		let m = Matcher::new(pattern, s, stop);
		let hits = |inst: &Inst, unit: C| -> Result<bool, Odd> {
			Ok(match inst {
				Inst::Lit(code) => unit.fold(flags).code() == *code,
				Inst::Any => true,
				Inst::Set(set) => match unit.ascii() {
					Some(b) => set.ascii >> b & 1 != 0,
					None => m.bracket(set.at, unit, flags).ok_or(Odd)?.0,
				},
				Inst::Split(..) | Inst::Jump(_) | Inst::Accept => false,
			})
		};
		if let (Some(len), false) = (self.fixed, self.groups) {
			return self
				.fixed(s, len, from, search, stop, hits)
				.map_err(|halt| halt.ok());
		}
		let n = s.len();
		let anchored = matches!(search, Search::Whole | Search::Prefix { .. });
		// The latest start wins, not the earliest.
		let latest = search == Search::Suffix { longest: false };
		let mut now = States::new(self.insts.len());
		let mut before = States::new(self.insts.len());
		let mut best: Option<(usize, usize)> = None;
		let mut steps = 0;
		for at in from..=n {
			std::mem::swap(&mut now, &mut before);
			now.clear();
			let seed = if anchored { at == from } else { best.is_none() };
			if seed && latest {
				now.add(&self.insts, 0, at);
			}
			if at > from {
				let unit = s[at - 1];
				for &(inst, start) in &before.list {
					if best.is_some_and(|(first, _)| search == Search::Find && start > first) {
						break;
					}
					if hits(&self.insts[inst], unit).map_err(|Odd| None)? {
						now.add(&self.insts, inst + 1, start);
					}
				}
			}
			if seed && !latest {
				now.add(&self.insts, 0, at);
			}
			if let Some(start) = now.done {
				match search {
					Search::Prefix { longest: false } => return Ok(Some((start, at))),
					Search::Prefix { longest: true } => best = Some((start, at)),
					Search::Whole | Search::Suffix { .. } if at == n => return Ok(Some((start, at))),
					Search::Whole | Search::Suffix { .. } => {},
					Search::Find if best.is_none_or(|(first, _)| start <= first) => {
						best = Some((start, at));
					},
					Search::Find => {},
				}
			}
			let over = match (anchored, best) {
				(true, _) => now.list.is_empty(),
				(false, Some((first, _))) => now.list.first().is_none_or(|&(_, start)| start > first),
				(false, None) => false,
			};
			if over {
				break;
			}
			steps += now.list.len() + 1;
			if steps >= STOP_STEPS {
				steps = 0;
				if stop() {
					return Err(Some(Halt::Stopped));
				}
			}
		}
		Ok(best)
	}

	/// [`Self::search`] for a pattern of `len` single units: one place per
	/// start to compare. `Err(Err(Odd))` leaves it to bash's matcher.
	fn fixed<C: Unit>(
		&self,
		s: &[C],
		len: usize,
		from: usize,
		search: Search,
		stop: StopFn<'_>,
		hits: impl Fn(&Inst, C) -> Result<bool, Odd>,
	) -> Result<Option<(usize, usize)>, Result<Halt, Odd>> {
		let n = s.len();
		let Some(last) = n.checked_sub(len).filter(|&last| last >= from) else {
			return Ok(None);
		};
		let starts = match search {
			Search::Whole if last != from => return Ok(None),
			Search::Whole | Search::Prefix { .. } => from..=from,
			Search::Suffix { .. } => last..=last,
			Search::Find => from..=last,
		};
		'start: for start in starts {
			if (start - from) % STOP_STEPS == STOP_STEPS - 1 && stop() {
				return Err(Ok(Halt::Stopped));
			}
			for (inst, &unit) in self.insts.iter().zip(&s[start..start + len]) {
				if !hits(inst, unit).map_err(Err)? {
					continue 'start;
				}
			}
			return Ok(Some((start, start + len)));
		}
		Ok(None)
	}
}

#[cfg(test)]
mod tests {
	use super::{
		super::strmatch::{CASEFOLD, EXTMATCH, strmatch},
		Program, Search,
	};

	/// Every text over `letters` of up to `len` units.
	fn texts(letters: &[u8], len: usize) -> Vec<Vec<u8>> {
		let mut out = vec![Vec::new()];
		let mut from = 0;
		for _ in 0..len {
			let to = out.len();
			for i in from..to {
				for &c in letters {
					let mut t = out[i].clone();
					t.push(c);
					out.push(t);
				}
			}
			from = to;
		}
		out
	}

	/// Patterns put together from every kind of piece.
	fn patterns() -> Vec<String> {
		let pieces = [
			"a", "*", "?", "[ab]", "[!a]", "[a", "\\a", "B", "[[:alpha:]]", "+(a)", "*(ab|b)", "?(a|)",
			"@(|b)", "@(a|ab)", "+(a*|b)", "*(+(a)b)", "@(a", "|", "+(?|[b])", "!(a)",
		];
		let mut out = Vec::new();
		for a in pieces {
			out.push(a.to_owned());
			for b in pieces {
				out.push(format!("{a}{b}"));
				for c in ["a", "*", "?(b)", "@(|a)", "[^b]"] {
					out.push(format!("{a}{b}{c}"));
				}
			}
		}
		out
	}

	/// The program finds what trying every start and end with bash's
	/// matcher finds.
	#[test]
	fn programs_agree_with_the_matcher() {
		let subjects = texts(b"abA", 4);
		let mut compiled = 0;
		for flags in [EXTMATCH, EXTMATCH | CASEFOLD, 0] {
			for pattern in patterns() {
				let p = pattern.as_bytes();
				let Some(program) = Program::compile(p, flags) else {
					continue;
				};
				compiled += 1;
				for s in &subjects {
					let n = s.len();
					let hit = |a: usize, b: usize| strmatch(p, &s[a..b], flags, &|| false).unwrap();
					let find = |search| {
						let r = program.search(p, s, flags, 0, search, &|| false);
						r.unwrap_or_else(|_| panic!("{pattern}: no answer"))
					};
					let context = (&pattern, String::from_utf8_lossy(s), flags);
					let whole = hit(0, n).then_some((0, n));
					assert_eq!(find(Search::Whole), whole, "{context:?}");
					let mut ends: Vec<_> = (0..=n).filter(|&e| hit(0, e)).map(|e| (0, e)).collect();
					assert_eq!(find(Search::Prefix { longest: false }), ends.first().copied(), "{context:?}");
					assert_eq!(find(Search::Prefix { longest: true }), ends.pop(), "{context:?}");
					let mut starts: Vec<_> = (0..=n).filter(|&b| hit(b, n)).map(|b| (b, n)).collect();
					assert_eq!(find(Search::Suffix { longest: true }), starts.first().copied(), "{context:?}");
					assert_eq!(find(Search::Suffix { longest: false }), starts.pop(), "{context:?}");
					let first = (0..=n)
						.find_map(|b| (b..=n).rev().find(|&e| hit(b, e)).map(|e| (b, e)));
					assert_eq!(find(Search::Find), first, "{context:?}");
				}
			}
		}
		assert!(compiled > 1000, "{compiled}");
	}
}
