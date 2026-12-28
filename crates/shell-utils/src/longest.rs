//! POSIX leftmost-longest matching, shared by `awk`, `grep -o` and `sed`.
//!
//! The `regex` crate finds leftmost-first matches: of `foo|foobar` it takes
//! `foo`. POSIX wants the longest match at the leftmost position. That
//! position is the same under both rules, so a match is found with `regex`
//! and then extended by a search anchored there that considers every match,
//! whose last one is the longest.

#[cfg(feature = "util.sed")]
use std::ops::Range;
use std::{
	panic::{RefUnwindSafe, UnwindSafe},
	sync::OnceLock,
};

use regex_automata::{
	Anchored, Input, MatchKind,
	hybrid::dfa::{self, DFA},
	nfa::thompson::{
		self,
		pikevm::{self, PikeVM},
	},
	util::{pool::Pool, syntax},
};

type CachePool<T> = Pool<T, Box<dyn Fn() -> T + Send + Sync + UnwindSafe + RefUnwindSafe>>;

/// Extends the first match of a pattern to the longest one that starts there.
#[derive(Debug)]
pub(crate) struct Longest {
	pattern: Box<str>,
	syntax:  syntax::Config,
	/// Compiled for the first match, which most inputs never reach.
	engine:  OnceLock<Option<Engine>>,
}

#[derive(Debug)]
struct Engine {
	/// Finds the end of the longest match. It gives up on a Unicode word
	/// boundary next to text that is not ASCII, which `vm` then searches.
	dfa: Option<(DFA, CachePool<dfa::Cache>)>,
	vm:  (PikeVM, CachePool<pikevm::Cache>),
}

impl Longest {
	/// For `pattern`, in the `regex` crate's syntax read as `syntax` says.
	/// `None` where the first match is always the longest: a pattern that has
	/// no alternatives and repeats at most one item tries longer matches first.
	pub(crate) fn new(pattern: &str, syntax: syntax::Config) -> Option<Self> {
		let choices = |c| matches!(c, b'*' | b'+' | b'?' | b'{');
		(pattern.contains('|') || pattern.bytes().filter(|&c| choices(c)).nth(1).is_some())
			.then(|| Self { pattern: pattern.into(), syntax, engine: OnceLock::new() })
	}

	/// The end of the longest match in `hay` that starts where the match
	/// `start..end` does.
	pub(crate) fn end(&self, hay: &[u8], start: usize, end: usize) -> usize {
		if end == hay.len() {
			return end;
		}
		let Some(engine) = self.engine() else {
			return end;
		};
		let input = Input::new(hay).range(start..).anchored(Anchored::Yes);
		if let Some((dfa, caches)) = &engine.dfa
			&& let Ok(found) = dfa.try_search_fwd(&mut caches.get(), &input)
		{
			return found.map_or(end, |found| end.max(found.offset()));
		}
		let (vm, caches) = &engine.vm;
		let mut slots = [None; 2];
		vm.search_slots(&mut caches.get(), &input, &mut slots);
		slots[1].map_or(end, |longest| end.max(longest.get()))
	}

	/// The groups of the match `start..end`, whose end [`Self::end`] returned;
	/// the whole match is the first.
	#[cfg(feature = "util.sed")]
	pub(crate) fn groups(&self, hay: &[u8], start: usize, end: usize) -> Vec<Option<Range<usize>>> {
		let Some(engine) = self.engine() else {
			return vec![Some(start..end)];
		};
		let (vm, caches) = &engine.vm;
		let mut slots = vec![None; vm.get_nfa().group_info().slot_len()];
		let input = Input::new(hay).range(start..end).anchored(Anchored::Yes);
		vm.search_slots(&mut caches.get(), &input, &mut slots);
		slots
			.chunks_exact(2)
			.map(|slot| Some(slot[0]?.get()..slot[1]?.get()))
			.collect()
	}

	fn engine(&self) -> Option<&Engine> {
		self.engine.get_or_init(|| Engine::new(&self.pattern, self.syntax)).as_ref()
	}
}

impl Engine {
	/// `None` for a pattern that does not compile, which `regex` refused too.
	fn new(pattern: &str, syntax: syntax::Config) -> Option<Self> {
		let nfa = thompson::Compiler::new()
			.syntax(syntax)
			.configure(thompson::Config::new().utf8(false))
			.build(pattern)
			.ok()?;
		let dfa = DFA::builder()
			.configure(
				DFA::config()
					.match_kind(MatchKind::All)
					.unicode_word_boundary(true)
					.skip_cache_capacity_check(true),
			)
			.build_from_nfa(nfa.clone())
			.ok()
			.map(|dfa| {
				let caches = dfa.clone();
				(dfa, CachePool::new(Box::new(move || caches.create_cache())))
			});
		let vm = PikeVM::builder()
			.configure(PikeVM::config().match_kind(MatchKind::All))
			.build_from_nfa(nfa)
			.ok()?;
		let caches = vm.clone();
		Some(Self { dfa, vm: (vm, CachePool::new(Box::new(move || caches.create_cache()))) })
	}
}
