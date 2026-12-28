//! Sparse indexed shell arrays shared across forked process images.
//!
//! The persistent vector shares unchanged elements when an image is cloned. An
//! append or in-place write copies only the path to its element. An insert or a
//! removal elsewhere splits the sequence there and keeps the split, so the next
//! edit close by costs only the elements between the two places: removing or
//! adding elements in order takes linear time from either end.

use std::{
	iter::FusedIterator,
	ops::{Index, IndexMut},
};

use bstr::BString;
use serde::{Deserialize, Deserializer, Serialize, Serializer};

use super::pvec::Vector;

type Item = (i64, BString);

/// Sorted, sparse indexed elements; cloning shares the existing elements.
#[derive(Clone, Default)]
pub struct IndexedArray {
	/// The elements before the split; all of them without one.
	flat:  Vector<Item>,
	/// The rest, not empty when present.
	split: Option<Box<Split>>,
}

/// The elements of an [`IndexedArray`] after its split.
#[derive(Clone, Default)]
struct Split {
	/// The elements after the split, last one first.
	right: Vector<Item>,
	/// The elements appended since, in order.
	tail:  Vector<Item>,
}

impl Split {
	fn len(&self) -> usize {
		self.right.len() + self.tail.len()
	}
}

impl IndexedArray {
	/// Number of set elements.
	pub fn len(&self) -> usize {
		self.flat.len() + self.split.as_ref().map_or(0, |s| s.len())
	}

	/// Whether there are no set elements.
	pub const fn is_empty(&self) -> bool {
		self.flat.is_empty() && self.split.is_none()
	}

	/// First set element.
	pub fn first(&self) -> Option<&Item> {
		self.get(0)
	}

	/// Last set element.
	pub fn last(&self) -> Option<&Item> {
		match &self.split {
			None => self.flat.last(),
			Some(s) => s.tail.last().or_else(|| s.right.first()),
		}
	}

	/// Element at a position in index order.
	pub fn get(&self, position: usize) -> Option<&Item> {
		let Some(at) = position.checked_sub(self.flat.len()) else {
			return self.flat.get(position);
		};
		let s = self.split.as_ref()?;
		match s.right.len().checked_sub(at + 1) {
			Some(from_end) => s.right.get(from_end),
			None => s.tail.get(at - s.right.len()),
		}
	}

	/// Elements in ascending index order.
	pub fn iter(&self) -> Iter<'_> {
		Iter { items: self, front: 0, back: self.len() }
	}

	/// Locate an index in the sorted sequence.
	pub fn position(&self, index: i64) -> Result<usize, usize> {
		let (mut lo, mut hi) = (0, self.len());
		while lo < hi {
			let mid = lo.midpoint(hi);
			if self[mid].0 < index {
				lo = mid + 1;
			} else {
				hi = mid;
			}
		}
		if lo < self.len() && self[lo].0 == index {
			Ok(lo)
		} else {
			Err(lo)
		}
	}

	/// Append an element greater than every current index.
	pub fn push(&mut self, item: Item) {
		match &mut self.split {
			None => self.flat.push(item),
			Some(s) => s.tail.push(item),
		}
	}

	/// Insert at a sorted position, appending when it is the end.
	///
	/// # Panics
	/// `position` exceeds the number of elements.
	pub fn insert(&mut self, position: usize, item: Item) {
		assert!(position <= self.len(), "insert position out of bounds");
		if position == self.len() {
			self.push(item);
		} else {
			self.split_at(position);
			self.flat.push(item);
		}
	}

	/// Remove an element, preserving sorted order.
	///
	/// # Panics
	/// `position` does not name an element.
	pub fn remove(&mut self, position: usize) {
		assert!(position < self.len(), "remove position out of bounds");
		if self.split.is_none() && position + 1 == self.flat.len() {
			self.flat.pop_arc();
			return;
		}
		let s = self.split_at(position);
		if s.right.is_empty() {
			for at in (0..s.tail.len()).rev() {
				if let Some(item) = s.tail.get_arc(at) {
					s.right.push_arc(item.clone());
				}
			}
			s.tail.clear();
		}
		s.right.pop_arc();
		if s.len() == 0 {
			self.split = None;
		}
	}

	/// Move the split to `position`: `flat` holds the elements before it.
	fn split_at(&mut self, position: usize) -> &mut Split {
		let flat = &mut self.flat;
		let s = self.split.get_or_insert_default();
		if position > flat.len() + s.right.len() {
			while let Some(item) = s.right.pop_arc() {
				flat.push_arc(item);
			}
			let tail = std::mem::take(&mut s.tail);
			if flat.is_empty() {
				*flat = tail;
			} else {
				for at in 0..tail.len() {
					if let Some(item) = tail.get_arc(at) {
						flat.push_arc(item.clone());
					}
				}
			}
		}
		while flat.len() < position
			&& let Some(item) = s.right.pop_arc()
		{
			flat.push_arc(item);
		}
		while flat.len() > position
			&& let Some(item) = flat.pop_arc()
		{
			s.right.push_arc(item);
		}
		s
	}

	/// Remove every element.
	pub fn clear(&mut self) {
		*self = Self::default();
	}
}

impl std::fmt::Debug for IndexedArray {
	fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
		f.debug_list().entries(self).finish()
	}
}

impl PartialEq for IndexedArray {
	fn eq(&self, other: &Self) -> bool {
		self.len() == other.len() && self.iter().eq(other.iter())
	}
}

impl Eq for IndexedArray {}

impl Serialize for IndexedArray {
	fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
		serializer.collect_seq(self)
	}
}

impl<'de> Deserialize<'de> for IndexedArray {
	fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
		Vec::<Item>::deserialize(deserializer).map(Self::from)
	}
}

impl From<Vec<Item>> for IndexedArray {
	fn from(value: Vec<Item>) -> Self {
		Self { flat: value.into(), split: None }
	}
}

impl FromIterator<Item> for IndexedArray {
	fn from_iter<I: IntoIterator<Item = Item>>(iter: I) -> Self {
		Self { flat: iter.into_iter().collect(), split: None }
	}
}

impl Extend<Item> for IndexedArray {
	fn extend<I: IntoIterator<Item = Item>>(&mut self, iter: I) {
		for item in iter {
			self.push(item);
		}
	}
}

impl Index<usize> for IndexedArray {
	type Output = Item;

	fn index(&self, index: usize) -> &Self::Output {
		self.get(index).expect("index out of bounds")
	}
}

impl IndexMut<usize> for IndexedArray {
	fn index_mut(&mut self, index: usize) -> &mut Self::Output {
		let Some(at) = index.checked_sub(self.flat.len()) else {
			return &mut self.flat[index];
		};
		let s = self.split.as_mut().expect("index out of bounds");
		match s.right.len().checked_sub(at + 1) {
			Some(from_end) => &mut s.right[from_end],
			None => &mut s.tail[at - s.right.len()],
		}
	}
}

impl<'a> IntoIterator for &'a IndexedArray {
	type IntoIter = Iter<'a>;
	type Item = &'a Item;

	fn into_iter(self) -> Self::IntoIter {
		self.iter()
	}
}

/// Borrowing iterator over an [`IndexedArray`].
#[derive(Clone)]
pub struct Iter<'a> {
	items: &'a IndexedArray,
	front: usize,
	back:  usize,
}

impl<'a> Iterator for Iter<'a> {
	type Item = &'a Item;

	fn next(&mut self) -> Option<Self::Item> {
		if self.front >= self.back {
			return None;
		}
		let item = self.items.get(self.front);
		self.front += 1;
		item
	}

	fn size_hint(&self) -> (usize, Option<usize>) {
		let left = self.back - self.front;
		(left, Some(left))
	}
}

impl DoubleEndedIterator for Iter<'_> {
	fn next_back(&mut self) -> Option<Self::Item> {
		if self.front >= self.back {
			return None;
		}
		self.back -= 1;
		self.items.get(self.back)
	}
}

impl ExactSizeIterator for Iter<'_> {}
impl FusedIterator for Iter<'_> {}

#[cfg(test)]
mod tests {
	use super::*;

	fn item(index: i64) -> Item {
		(index, BString::from(index.to_string()))
	}

	fn same(array: &IndexedArray, model: &[Item]) {
		assert_eq!(array.len(), model.len());
		assert_eq!(array.is_empty(), model.is_empty());
		assert!(array.iter().eq(model.iter()));
		assert!(array.iter().rev().eq(model.iter().rev()));
		assert_eq!((array.first(), array.last()), (model.first(), model.last()));
		assert_eq!(array.get(model.len()), None);
	}

	/// Edits at every kind of place give what a plain vector gives, and a copy
	/// never sees the edits made after it.
	#[test]
	fn edits_match_a_plain_vector_and_leave_copies_alone() {
		let mut state = 0x9e37_79b9_7f4a_7c15_u64;
		let mut next = move |below: usize| {
			state ^= state << 13;
			state ^= state >> 7;
			state ^= state << 17;
			usize::try_from(state >> 33).unwrap_or(0) % below
		};
		let mut array = IndexedArray::default();
		let mut model: Vec<Item> = Vec::new();
		let mut copies = Vec::new();
		for step in 0..6000 {
			// Never the same index twice in a row at one place; the order of the
			// indices does not matter here.
			let new = item(step);
			let at = match next(4) {
				0 => 0,
				1 => model.len(),
				_ => next(model.len() + 1),
			};
			match next(5) {
				0 | 1 => {
					array.insert(at, new.clone());
					model.insert(at, new);
				},
				2 => {
					array.push(new.clone());
					model.push(new);
				},
				3 if at < model.len() => {
					array.remove(at);
					model.remove(at);
				},
				_ if at < model.len() => {
					array[at] = new.clone();
					model[at] = new;
				},
				_ => {},
			}
			if step % 97 == 0 {
				same(&array, &model);
				copies.push((array.clone(), model.clone()));
			}
		}
		same(&array, &model);
		for (copy, expected) in &copies {
			same(copy, expected);
		}
		let bytes = postcard::to_stdvec(&array).expect("serializes");
		assert_eq!(bytes, postcard::to_stdvec(&model).expect("serializes"));
		assert_eq!(postcard::from_bytes::<IndexedArray>(&bytes).expect("reads"), array);
	}

	#[test]
	fn an_index_is_found_across_the_split() {
		let mut array: IndexedArray = (0..100).map(|i| item(i * 2)).collect();
		array.remove(40);
		array.push(item(1000));
		assert_eq!(array.position(78), Ok(39));
		assert_eq!(array.position(80), Err(40));
		assert_eq!(array.position(82), Ok(40));
		assert_eq!(array.position(1000), Ok(99));
		assert_eq!(array.position(1001), Err(100));
	}
}
