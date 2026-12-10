//! Stable scalar stand-in for the `core::simd` surface xutf uses (portable_simd is nightly-only).
//! Lanes are plain arrays; LLVM auto-vectorizes the simple loops.

use core::ops::*;

pub trait SimdElement: Copy + Default + PartialEq + PartialOrd + 'static {
	type Mask: MaskElement;
}
pub trait MaskElement: SimdElement {}

#[derive(Clone, Copy, PartialEq, Debug)]
#[repr(transparent)]
pub struct Simd<T: SimdElement, const N: usize>(pub [T; N]);

#[derive(Clone, Copy, PartialEq, Debug)]
#[repr(transparent)]
pub struct Mask<M: MaskElement, const N: usize>(pub [bool; N], core::marker::PhantomData<M>);

pub trait SimdCast: SimdElement {
	fn to_i128(self) -> i128;
	fn from_i128(v: i128) -> Self;
}

macro_rules! elem {
	($($t:ty => $m:ty),* $(,)?) => { $( impl SimdElement for $t { type Mask = $m; } impl SimdCast for $t { #[inline(always)] fn to_i128(self) -> i128 { self as i128 } #[inline(always)] fn from_i128(v: i128) -> Self { v as $t } } )* };
}
elem!(u8 => i8, u16 => i16, u32 => i32, u64 => i64, i8 => i8, i16 => i16, i32 => i32, i64 => i64, usize => isize, isize => isize);
impl MaskElement for i8 {}
impl MaskElement for i16 {}
impl MaskElement for i32 {}
impl MaskElement for i64 {}
impl MaskElement for isize {}

/// Integer helpers (wrapping/saturating semantics of the lane-wise ops).
pub trait Int: SimdElement {
	const MAXV: Self;
	const MINV: Self;
	fn wadd(self, o: Self) -> Self;
	fn wsub(self, o: Self) -> Self;
	fn wmul(self, o: Self) -> Self;
	fn sadd(self, o: Self) -> Self;
	fn ssub(self, o: Self) -> Self;
	fn band(self, o: Self) -> Self;
	fn bor(self, o: Self) -> Self;
	fn bxor(self, o: Self) -> Self;
	fn bnot(self) -> Self;
	fn shl_(self, o: u32) -> Self;
	fn shr_(self, o: u32) -> Self;
	fn to_u64(self) -> u64;
	fn swap_b(self) -> Self;
}
macro_rules! int_impl {
	($($t:ty),*) => { $( impl Int for $t {
		const MAXV: Self = <$t>::MAX;
		const MINV: Self = <$t>::MIN;
		#[inline(always)] fn wadd(self, o: Self) -> Self { self.wrapping_add(o) }
		#[inline(always)] fn wsub(self, o: Self) -> Self { self.wrapping_sub(o) }
		#[inline(always)] fn wmul(self, o: Self) -> Self { self.wrapping_mul(o) }
		#[inline(always)] fn sadd(self, o: Self) -> Self { self.saturating_add(o) }
		#[inline(always)] fn ssub(self, o: Self) -> Self { self.saturating_sub(o) }
		#[inline(always)] fn band(self, o: Self) -> Self { self & o }
		#[inline(always)] fn bor(self, o: Self) -> Self { self | o }
		#[inline(always)] fn bxor(self, o: Self) -> Self { self ^ o }
		#[inline(always)] fn bnot(self) -> Self { !self }
		#[inline(always)] fn shl_(self, o: u32) -> Self { self.wrapping_shl(o) }
		#[inline(always)] fn shr_(self, o: u32) -> Self { self.wrapping_shr(o) }
		#[inline(always)] fn to_u64(self) -> u64 { self as u64 }
		#[inline(always)] fn swap_b(self) -> Self { self.swap_bytes() }
	} )* };
}
int_impl!(u8, u16, u32, u64, i8, i16, i32, i64, usize, isize);

impl<T: SimdElement, const N: usize> Simd<T, N> {
	pub const LEN: usize = N;
	#[inline(always)]
	pub const fn splat(v: T) -> Self {
		Simd([v; N])
	}
	#[inline(always)]
	pub const fn from_array(a: [T; N]) -> Self {
		Simd(a)
	}
	#[inline(always)]
	pub const fn from_slice(s: &[T]) -> Self {
		assert!(s.len() >= N);
		// SAFETY: length checked above; `T` is a plain integer lane.
		unsafe { Simd(core::ptr::read_unaligned(s.as_ptr() as *const [T; N])) }
	}
	#[inline(always)]
	pub const fn as_array(&self) -> &[T; N] {
		&self.0
	}
	#[inline(always)]
	pub fn as_mut_array(&mut self) -> &mut [T; N] {
		&mut self.0
	}
	#[inline(always)]
	pub const fn to_array(self) -> [T; N] {
		self.0
	}
	#[inline(always)]
	pub fn copy_to_slice(self, s: &mut [T]) {
		s[..N].copy_from_slice(&self.0);
	}
	#[inline(always)]
	pub fn cast<U: SimdCast>(self) -> Simd<U, N>
	where
		T: SimdCast,
	{
		Simd(self.0.map(|x| U::from_i128(x.to_i128())))
	}
	#[inline(always)]
	pub fn rotate_elements_right<const K: usize>(self) -> Self {
		let mut a = self.0;
		a.rotate_right(K);
		Simd(a)
	}
	#[inline(always)]
	pub fn rotate_elements_left<const K: usize>(self) -> Self {
		let mut a = self.0;
		a.rotate_left(K);
		Simd(a)
	}
	#[inline(always)]
	pub fn swizzle_dyn(self, idx: Simd<u8, N>) -> Self {
		let mut o = [T::default(); N];
		let mut i = 0;
		while i < N {
			let k = idx.0[i] as usize;
			if k < N {
				o[i] = self.0[k];
			}
			i += 1;
		}
		Simd(o)
	}
	#[inline(always)]
	pub fn gather_or_default(slice: &[T], idx: Simd<usize, N>) -> Self {
		let mut o = [T::default(); N];
		for i in 0..N {
			if let Some(v) = slice.get(idx.0[i]) {
				o[i] = *v;
			}
		}
		Simd(o)
	}
	#[inline(always)]
	fn zip2(self, o: Self, f: impl Fn(T, T) -> T) -> Self {
		let mut r = self.0;
		for i in 0..N {
			r[i] = f(self.0[i], o.0[i]);
		}
		Simd(r)
	}
	#[inline(always)]
	fn cmp(self, o: Self, f: impl Fn(&T, &T) -> bool) -> Mask<T::Mask, N> {
		let mut r = [false; N];
		for i in 0..N {
			r[i] = f(&self.0[i], &o.0[i]);
		}
		Mask(r, core::marker::PhantomData)
	}
}

impl<T: SimdElement, const N: usize> Default for Simd<T, N> {
	fn default() -> Self {
		Simd([T::default(); N])
	}
}
impl<T: SimdElement, const N: usize> From<[T; N]> for Simd<T, N> {
	fn from(a: [T; N]) -> Self {
		Simd(a)
	}
}
/// Lossless conversions between the scalar lanes and the NEON registers of the same size and element type.
#[cfg(target_arch = "aarch64")]
macro_rules! neon_convert {
	($($t:ty, $n:literal => $v:ty),* $(,)?) => { $(
		impl From<$v> for Simd<$t, $n> {
			#[inline(always)]
			fn from(v: $v) -> Self {
				// SAFETY: a NEON register and `[$t; $n]` have the same size and every bit pattern is valid for both.
				Simd(unsafe { core::mem::transmute::<$v, [$t; $n]>(v) })
			}
		}
		impl From<Simd<$t, $n>> for $v {
			#[inline(always)]
			fn from(s: Simd<$t, $n>) -> Self {
				// SAFETY: as above.
				unsafe { core::mem::transmute::<[$t; $n], $v>(s.0) }
			}
		}
	)* };
}
#[cfg(target_arch = "aarch64")]
neon_convert!(
	u8, 16 => core::arch::aarch64::uint8x16_t,
	u8, 8 => core::arch::aarch64::uint8x8_t,
	u16, 8 => core::arch::aarch64::uint16x8_t,
	u16, 4 => core::arch::aarch64::uint16x4_t,
	u32, 4 => core::arch::aarch64::uint32x4_t,
	u32, 2 => core::arch::aarch64::uint32x2_t,
	u64, 2 => core::arch::aarch64::uint64x2_t,
);
impl<T: SimdElement, const N: usize> From<Simd<T, N>> for [T; N] {
	fn from(s: Simd<T, N>) -> Self {
		s.0
	}
}

pub mod cmp {
	use super::*;
	pub trait SimdPartialEq {
		type Mask;
		fn simd_eq(self, o: Self) -> Self::Mask;
		fn simd_ne(self, o: Self) -> Self::Mask;
	}
	pub trait SimdPartialOrd: SimdPartialEq {
		fn simd_lt(self, o: Self) -> Self::Mask;
		fn simd_le(self, o: Self) -> Self::Mask;
		fn simd_gt(self, o: Self) -> Self::Mask;
		fn simd_ge(self, o: Self) -> Self::Mask;
	}
	pub trait SimdOrd: Sized {
		fn simd_max(self, o: Self) -> Self;
		fn simd_min(self, o: Self) -> Self;
		fn simd_clamp(self, lo: Self, hi: Self) -> Self {
			self.simd_max(lo).simd_min(hi)
		}
	}
	impl<T: SimdElement, const N: usize> SimdPartialEq for Simd<T, N> {
		type Mask = Mask<T::Mask, N>;
		#[inline(always)]
		fn simd_eq(self, o: Self) -> Self::Mask {
			self.cmp(o, |a, b| a == b)
		}
		#[inline(always)]
		fn simd_ne(self, o: Self) -> Self::Mask {
			self.cmp(o, |a, b| a != b)
		}
	}
	impl<T: SimdElement, const N: usize> SimdPartialOrd for Simd<T, N> {
		#[inline(always)]
		fn simd_lt(self, o: Self) -> Self::Mask {
			self.cmp(o, |a, b| a < b)
		}
		#[inline(always)]
		fn simd_le(self, o: Self) -> Self::Mask {
			self.cmp(o, |a, b| a <= b)
		}
		#[inline(always)]
		fn simd_gt(self, o: Self) -> Self::Mask {
			self.cmp(o, |a, b| a > b)
		}
		#[inline(always)]
		fn simd_ge(self, o: Self) -> Self::Mask {
			self.cmp(o, |a, b| a >= b)
		}
	}
	impl<T: SimdElement, const N: usize> SimdOrd for Simd<T, N> {
		#[inline(always)]
		fn simd_max(self, o: Self) -> Self {
			self.zip2(o, |a, b| if a > b { a } else { b })
		}
		#[inline(always)]
		fn simd_min(self, o: Self) -> Self {
			self.zip2(o, |a, b| if a < b { a } else { b })
		}
	}
}

pub mod num {
	use super::*;
	pub trait SimdUint: Sized {
		type Scalar;
		fn wrapping_add(self, o: Self) -> Self;
		fn wrapping_sub(self, o: Self) -> Self;
		fn saturating_add(self, o: Self) -> Self;
		fn saturating_sub(self, o: Self) -> Self;
		fn reduce_max(self) -> Self::Scalar;
		fn reduce_min(self) -> Self::Scalar;
		fn reduce_sum(self) -> Self::Scalar;
		fn swap_bytes(self) -> Self;
	}
	pub trait SimdInt: SimdUint {}
	impl<T: Int, const N: usize> SimdUint for Simd<T, N> {
		type Scalar = T;
		#[inline(always)]
		fn wrapping_add(self, o: Self) -> Self {
			self.zip2(o, T::wadd)
		}
		#[inline(always)]
		fn wrapping_sub(self, o: Self) -> Self {
			self.zip2(o, T::wsub)
		}
		#[inline(always)]
		fn saturating_add(self, o: Self) -> Self {
			self.zip2(o, T::sadd)
		}
		#[inline(always)]
		fn saturating_sub(self, o: Self) -> Self {
			self.zip2(o, T::ssub)
		}
		#[inline(always)]
		fn swap_bytes(self) -> Self {
			Simd(self.0.map(T::swap_b))
		}
		#[inline(always)]
		fn reduce_max(self) -> T {
			self.0.iter().copied().fold(T::MINV, |a, b| if b > a { b } else { a })
		}
		#[inline(always)]
		fn reduce_min(self) -> T {
			self.0.iter().copied().fold(T::MAXV, |a, b| if b < a { b } else { a })
		}
		#[inline(always)]
		fn reduce_sum(self) -> T {
			self.0.iter().copied().fold(T::default(), T::wadd)
		}
	}
	impl<T: Int, const N: usize> SimdInt for Simd<T, N> {}
}

macro_rules! binop {
	($tr:ident, $f:ident, $m:ident) => {
		impl<T: Int, const N: usize> $tr for Simd<T, N> {
			type Output = Self;
			#[inline(always)]
			fn $f(self, o: Self) -> Self {
				self.zip2(o, T::$m)
			}
		}
		impl<T: Int, const N: usize> $tr<T> for Simd<T, N> {
			type Output = Self;
			#[inline(always)]
			fn $f(self, o: T) -> Self {
				self.zip2(Simd::splat(o), T::$m)
			}
		}
	};
}
binop!(Add, add, wadd);
binop!(Sub, sub, wsub);
binop!(Mul, mul, wmul);
binop!(BitAnd, bitand, band);
binop!(BitOr, bitor, bor);
binop!(BitXor, bitxor, bxor);
impl<T: Int, const N: usize> Not for Simd<T, N> {
	type Output = Self;
	#[inline(always)]
	fn not(self) -> Self {
		Simd(self.0.map(T::bnot))
	}
}
impl<T: Int, const N: usize> Shl<u32> for Simd<T, N> {
	type Output = Self;
	#[inline(always)]
	fn shl(self, o: u32) -> Self {
		Simd(self.0.map(|x| x.shl_(o)))
	}
}
impl<T: Int, const N: usize> Shr<u32> for Simd<T, N> {
	type Output = Self;
	#[inline(always)]
	fn shr(self, o: u32) -> Self {
		Simd(self.0.map(|x| x.shr_(o)))
	}
}
impl<T: Int, const N: usize> Shl for Simd<T, N> {
	type Output = Self;
	#[inline(always)]
	fn shl(self, o: Self) -> Self {
		self.zip2(o, |a, b| a.shl_(b.to_u64() as u32))
	}
}
impl<T: Int, const N: usize> Shr for Simd<T, N> {
	type Output = Self;
	#[inline(always)]
	fn shr(self, o: Self) -> Self {
		self.zip2(o, |a, b| a.shr_(b.to_u64() as u32))
	}
}
impl<T: Int, const N: usize> BitOrAssign for Simd<T, N> {
	#[inline(always)]
	fn bitor_assign(&mut self, o: Self) {
		*self = *self | o;
	}
}
impl<T: Int, const N: usize> BitAndAssign for Simd<T, N> {
	#[inline(always)]
	fn bitand_assign(&mut self, o: Self) {
		*self = *self & o;
	}
}
impl<T: Int, const N: usize> AddAssign for Simd<T, N> {
	#[inline(always)]
	fn add_assign(&mut self, o: Self) {
		*self = *self + o;
	}
}
impl<T: Int, const N: usize> SubAssign for Simd<T, N> {
	#[inline(always)]
	fn sub_assign(&mut self, o: Self) {
		*self = *self - o;
	}
}

impl<M: MaskElement, const N: usize> Mask<M, N> {
	#[inline(always)]
	pub const fn splat(b: bool) -> Self {
		Mask([b; N], core::marker::PhantomData)
	}
	#[inline(always)]
	pub const fn from_array(a: [bool; N]) -> Self {
		Mask(a, core::marker::PhantomData)
	}
	#[inline(always)]
	pub const fn to_array(self) -> [bool; N] {
		self.0
	}
	#[inline(always)]
	pub fn test(&self, i: usize) -> bool {
		self.0[i]
	}
	#[inline(always)]
	pub fn set(&mut self, i: usize, v: bool) {
		self.0[i] = v;
	}
	#[inline(always)]
	pub fn any(self) -> bool {
		self.0.iter().any(|b| *b)
	}
	#[inline(always)]
	pub fn all(self) -> bool {
		self.0.iter().all(|b| *b)
	}
	#[inline(always)]
	pub fn first_set(self) -> Option<usize> {
		self.0.iter().position(|b| *b)
	}
	#[inline(always)]
	pub fn to_bitmask(self) -> u64 {
		let mut r = 0u64;
		for i in 0..N {
			r |= (self.0[i] as u64) << i;
		}
		r
	}
	#[inline(always)]
	pub fn from_bitmask(m: u64) -> Self {
		let mut r = [false; N];
		for i in 0..N {
			r[i] = (m >> i) & 1 != 0;
		}
		Mask(r, core::marker::PhantomData)
	}
	#[inline(always)]
	pub fn cast<M2: MaskElement>(self) -> Mask<M2, N> {
		Mask(self.0, core::marker::PhantomData)
	}
	#[inline(always)]
	pub fn to_simd(self) -> Simd<M, N>
	where
		bool: CastBool<M>,
	{
		Simd(self.0.map(<bool as CastBool<M>>::conv))
	}
	#[inline(always)]
	pub fn from_simd(s: Simd<M, N>) -> Self {
		let z = M::default();
		let mut r = [false; N];
		for i in 0..N {
			r[i] = s.0[i] != z;
		}
		Mask(r, core::marker::PhantomData)
	}
	#[inline(always)]
	pub fn select<S: Select<Self>>(self, t: S, f: S) -> S {
		S::select(self, t, f)
	}
}
pub trait CastBool<M> {
	fn conv(self) -> M;
}
macro_rules! castbool {
	($($m:ty),*) => { $( impl CastBool<$m> for bool { #[inline(always)] fn conv(self) -> $m { if self { !0 } else { 0 } } } )* };
}
castbool!(i8, i16, i32, i64, isize);

pub trait Select<M>: Sized {
	fn select(m: M, t: Self, f: Self) -> Self;
}
impl<T: SimdElement, M: MaskElement, const N: usize> Select<Mask<M, N>> for Simd<T, N> {
	#[inline(always)]
	fn select(m: Mask<M, N>, t: Self, f: Self) -> Self {
		let mut r = f.0;
		for i in 0..N {
			if m.0[i] {
				r[i] = t.0[i];
			}
		}
		Simd(r)
	}
}
impl<M: MaskElement, M2: MaskElement, const N: usize> Select<Mask<M, N>> for Mask<M2, N> {
	#[inline(always)]
	fn select(m: Mask<M, N>, t: Self, f: Self) -> Self {
		let mut r = f.0;
		for i in 0..N {
			if m.0[i] {
				r[i] = t.0[i];
			}
		}
		Mask(r, core::marker::PhantomData)
	}
}

impl<M: MaskElement, const N: usize> BitAnd for Mask<M, N> {
	type Output = Self;
	#[inline(always)]
	fn bitand(self, o: Self) -> Self {
		let mut r = self.0;
		for i in 0..N {
			r[i] &= o.0[i];
		}
		Mask(r, core::marker::PhantomData)
	}
}
impl<M: MaskElement, const N: usize> BitOr for Mask<M, N> {
	type Output = Self;
	#[inline(always)]
	fn bitor(self, o: Self) -> Self {
		let mut r = self.0;
		for i in 0..N {
			r[i] |= o.0[i];
		}
		Mask(r, core::marker::PhantomData)
	}
}
impl<M: MaskElement, const N: usize> BitXor for Mask<M, N> {
	type Output = Self;
	#[inline(always)]
	fn bitxor(self, o: Self) -> Self {
		let mut r = self.0;
		for i in 0..N {
			r[i] ^= o.0[i];
		}
		Mask(r, core::marker::PhantomData)
	}
}
impl<M: MaskElement, const N: usize> Not for Mask<M, N> {
	type Output = Self;
	#[inline(always)]
	fn not(self) -> Self {
		Mask(self.0.map(|b| !b), core::marker::PhantomData)
	}
}
impl<M: MaskElement, const N: usize> BitOrAssign for Mask<M, N> {
	#[inline(always)]
	fn bitor_assign(&mut self, o: Self) {
		*self = *self | o;
	}
}
impl<M: MaskElement, const N: usize> BitAndAssign for Mask<M, N> {
	#[inline(always)]
	fn bitand_assign(&mut self, o: Self) {
		*self = *self & o;
	}
}

/// Byte views, implemented for the lane/width pairs xutf uses.
pub trait ToBytes {
	type Bytes;
	fn to_ne_bytes(self) -> Self::Bytes;
	fn to_le_bytes(self) -> Self::Bytes;
	fn to_be_bytes(self) -> Self::Bytes;
}
macro_rules! tobytes {
	($t:ty, $n:literal, $bytes:literal) => {
		impl ToBytes for Simd<$t, $n> {
			type Bytes = Simd<u8, $bytes>;
			fn to_ne_bytes(self) -> Self::Bytes {
				let mut o = [0u8; $bytes];
				for (i, v) in self.0.iter().enumerate() {
					o[i * core::mem::size_of::<$t>()..][..core::mem::size_of::<$t>()].copy_from_slice(&v.to_ne_bytes());
				}
				Simd(o)
			}
			fn to_le_bytes(self) -> Self::Bytes {
				let mut o = [0u8; $bytes];
				for (i, v) in self.0.iter().enumerate() {
					o[i * core::mem::size_of::<$t>()..][..core::mem::size_of::<$t>()].copy_from_slice(&v.to_le_bytes());
				}
				Simd(o)
			}
			fn to_be_bytes(self) -> Self::Bytes {
				let mut o = [0u8; $bytes];
				for (i, v) in self.0.iter().enumerate() {
					o[i * core::mem::size_of::<$t>()..][..core::mem::size_of::<$t>()].copy_from_slice(&v.to_be_bytes());
				}
				Simd(o)
			}
		}
	};
}
tobytes!(u16, 8, 16);
tobytes!(u16, 4, 8);
tobytes!(u16, 16, 32);
tobytes!(u32, 4, 16);
tobytes!(u32, 8, 32);
tobytes!(u32, 16, 64);
tobytes!(u64, 2, 16);
tobytes!(u64, 4, 32);
tobytes!(u64, 8, 64);
tobytes!(i16, 8, 16);
tobytes!(i32, 4, 16);

/// `simd_swizzle!(a, [idx..])` and `simd_swizzle!(a, b, [idx..])` (indices into the concatenation).
#[macro_export]
macro_rules! psimd_swizzle {
	($a:expr, [$($i:expr),* $(,)?]) => {{
		let a = $a;
		$crate::psimd::Simd::from_array([$( a.0[$i] ),*])
	}};
	($a:expr, $b:expr, [$($i:expr),* $(,)?]) => {{
		let a = $a;
		let b = $b;
		let n = a.0.len();
		$crate::psimd::Simd::from_array([$( { let k: usize = $i; if k < n { a.0[k % n] } else { b.0[(k - n) % n] } } ),*])
	}};
}
pub use psimd_swizzle as simd_swizzle;

impl<T: SimdElement, const N: usize> Index<usize> for Simd<T, N> {
	type Output = T;
	#[inline(always)]
	fn index(&self, i: usize) -> &T {
		&self.0[i]
	}
}
impl<T: SimdElement, const N: usize> IndexMut<usize> for Simd<T, N> {
	#[inline(always)]
	fn index_mut(&mut self, i: usize) -> &mut T {
		&mut self.0[i]
	}
}
macro_rules! frombytes {
	($t:ty, $n:literal, $bytes:literal) => {
		impl Simd<$t, $n> {
			pub fn from_le_bytes(b: Simd<u8, $bytes>) -> Self {
				let w = core::mem::size_of::<$t>();
				let mut o = [0 as $t; $n];
				for i in 0..$n {
					o[i] = <$t>::from_le_bytes(b.0[i * w..][..w].try_into().unwrap());
				}
				Simd(o)
			}
			pub fn from_ne_bytes(b: Simd<u8, $bytes>) -> Self {
				let w = core::mem::size_of::<$t>();
				let mut o = [0 as $t; $n];
				for i in 0..$n {
					o[i] = <$t>::from_ne_bytes(b.0[i * w..][..w].try_into().unwrap());
				}
				Simd(o)
			}
		}
	};
}
frombytes!(u16, 8, 16);
frombytes!(u16, 4, 8);
frombytes!(u16, 16, 32);
frombytes!(u32, 4, 16);
frombytes!(u32, 8, 32);
frombytes!(u32, 16, 64);
frombytes!(u64, 2, 16);
frombytes!(u64, 4, 32);
frombytes!(u64, 8, 64);
