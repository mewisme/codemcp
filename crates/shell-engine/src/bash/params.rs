//! [`Params`]: a list of positional parameters.

use std::ops::Deref;

use bstr::BString;
use serde::{Deserialize, Serialize};

/// Positional parameters. [`Self::drop_front`] (`shift`) only marks the first
/// ones as gone, and closes the gap once it is half of the list: a loop that
/// shifts a list away takes time linear in its length.
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(from = "Vec<BString>", into = "Vec<BString>")]
pub struct Params {
	items: Vec<BString>,
	/// How many items at the front are gone (and empty).
	gone:  usize,
}

impl Params {
	/// Drop the first `n` parameters (all when there are fewer).
	pub fn drop_front(&mut self, n: usize) {
		let n = n.min(self.len());
		for item in &mut self.items[self.gone..self.gone + n] {
			*item = BString::default();
		}
		self.gone += n;
		if self.gone * 2 >= self.items.len() {
			self.items.drain(..self.gone);
			self.gone = 0;
		}
	}
}

impl Deref for Params {
	type Target = [BString];

	fn deref(&self) -> &[BString] {
		&self.items[self.gone..]
	}
}

impl PartialEq for Params {
	fn eq(&self, other: &Self) -> bool {
		**self == **other
	}
}

impl Eq for Params {}

impl From<Vec<BString>> for Params {
	fn from(items: Vec<BString>) -> Self {
		Self { items, gone: 0 }
	}
}

impl From<Params> for Vec<BString> {
	fn from(mut params: Params) -> Self {
		params.items.drain(..params.gone);
		params.items
	}
}
