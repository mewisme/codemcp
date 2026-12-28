//! POSIX leftmost-longest matching, shared by `awk`, `grep -o` and `sed`.
//!
//! The `regex` crate finds leftmost-first matches: of `foo|foobar` it takes
//! `foo`. POSIX wants the longest match at the leftmost position. That
//! position is the same under both rules, so a match is found with `regex`
//! and then extended by a search anchored there that considers every match,
//! whose last one is the longest.

#[cfg(any(feature = "util.grep", feature = "util.sed"))]
use std::sync::LazyLock;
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

#[cfg(any(feature = "util.grep", feature = "util.sed"))]
use onig::{EncodedBytes, EncodedChars, MatchParam, RegexOptions, Region, SearchOptions, Syntax, SyntaxOperator};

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

/// Perl's syntax with `\<` and `\>`, which match at the edges of a word.
#[cfg(any(feature = "util.grep", feature = "util.sed"))]
pub(crate) static ONIG_SYNTAX: LazyLock<Syntax> = LazyLock::new(|| {
	let mut syntax = *Syntax::perl();
	syntax.enable_operators(SyntaxOperator::SYNTAX_OPERATOR_ESC_LTGT_WORD_BEGIN_END);
	syntax
});

/// The steps a [`BacktrackingLongest`] search may take. It tries every way to
/// match, which can grow exponentially with the text; past the limit the first
/// match stands.
#[cfg(any(feature = "util.grep", feature = "util.sed"))]
const BACKTRACKING_STEPS: u32 = 100_000;

/// [`Longest`] for a pattern with back-references, and in text that is not
/// UTF-8.
#[cfg(any(feature = "util.grep", feature = "util.sed"))]
#[derive(Debug)]
pub(crate) struct BacktrackingLongest {
	pattern:     Box<str>,
	ignore_case: bool,
	/// Compiled for the first match in text of each encoding.
	utf8:        OnceLock<Option<onig::Regex>>,
	bytes:       OnceLock<Option<onig::Regex>>,
}

#[cfg(any(feature = "util.grep", feature = "util.sed"))]
impl BacktrackingLongest {
	/// For `pattern`, in the syntax [`ONIG_SYNTAX`].
	pub(crate) fn new(pattern: &str, ignore_case: bool) -> Self {
		Self { pattern: pattern.into(), ignore_case, utf8: OnceLock::new(), bytes: OnceLock::new() }
	}

	/// The groups of the longest match in `text` that starts where the match
	/// `start..end` does, if it is longer.
	pub(crate) fn longer_in_str(&self, text: &str, start: usize, end: usize) -> Option<Region> {
		let regex = self.utf8.get_or_init(|| {
			onig::Regex::with_options(&self.pattern, self.options(), &ONIG_SYNTAX).ok()
		});
		longer_match(regex.as_ref()?, text, start, end)
	}

	/// [`Self::longer_in_str`] where each byte is a character.
	pub(crate) fn longer_in_bytes(&self, text: &[u8], start: usize, end: usize) -> Option<Region> {
		let regex = self.bytes.get_or_init(|| {
			let pattern = EncodedBytes::ascii(self.pattern.as_bytes());
			onig::Regex::with_options_and_encoding(pattern, self.options(), &ONIG_SYNTAX).ok()
		});
		longer_match(regex.as_ref()?, EncodedBytes::ascii(text), start, end)
	}

	fn options(&self) -> RegexOptions {
		let case = if self.ignore_case { RegexOptions::REGEX_OPTION_IGNORECASE } else { RegexOptions::REGEX_OPTION_NONE };
		RegexOptions::REGEX_OPTION_FIND_LONGEST | case
	}
}

#[cfg(any(feature = "util.grep", feature = "util.sed"))]
fn longer_match(regex: &onig::Regex, text: impl EncodedChars, start: usize, end: usize) -> Option<Region> {
	let mut region = Region::new();
	let mut limits = MatchParam::default();
	limits.set_retry_limit_in_match(BACKTRACKING_STEPS);
	// `onig_match` returns the longest match only when its own options ask for
	// it, whatever those of the pattern say. (`onig_search` would look at later
	// positions too, and restricting it to one cuts the text there.)
	let options = SearchOptions::from_bits_retain(RegexOptions::REGEX_OPTION_FIND_LONGEST.bits());
	regex.match_with_param(text, start, options, Some(&mut region), limits).ok()??;
	(region.pos(0)?.1 > end).then_some(region)
}
