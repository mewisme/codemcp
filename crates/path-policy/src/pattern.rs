//! Gitignore-style glob patterns matched segment by segment with a linear-time NFA walk.

use unicode_normalization::UnicodeNormalization;

use crate::PolicyError;

/// Longest accepted pattern in bytes.
pub(crate) const MAX_PATTERN_BYTES: usize = 256;
/// Most explicit `**` segments accepted in one pattern.
const MAX_DOUBLE_STARS: usize = 8;

#[derive(Debug, Clone, PartialEq, Eq)]
enum Seg {
    /// `**`: zero or more whole segments.
    DoubleStar,
    /// A segment glob with `*` and `?` over folded characters.
    Glob(Vec<char>),
}

/// Result of walking a path through one pattern.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct Eval {
    /// The path itself, or one of its ancestor directories, matches.
    pub hit: bool,
    /// Some path below the walked directory could still match.
    pub live: bool,
}

#[derive(Debug, Clone)]
pub(crate) struct Pattern {
    segs: Vec<Seg>,
    dir_only: bool,
    pub source: String,
}

/// Lowercases one character when that stays a single character (simple case folding).
fn fold_char(c: char) -> char {
    let mut it = c.to_lowercase();
    match (it.next(), it.next()) {
        (Some(a), None) => a,
        _ => c,
    }
}

/// How the characters of names compare.
#[derive(Debug, Clone, Copy)]
pub(crate) struct Folding {
    /// Letter case does not matter.
    pub case: bool,
    /// A letter with an accent is the same name whether it is written as one character or as two, as on macOS.
    pub composed: bool,
}

impl Folding {
    /// The characters of `part` in the form that is compared.
    pub(crate) fn apply(self, part: &str) -> Vec<char> {
        let fold = |c| if self.case { fold_char(c) } else { c };
        if self.composed {
            part.nfc().map(fold).collect()
        } else {
            part.chars().map(fold).collect()
        }
    }
}

fn glob_match(p: &[char], s: &[char]) -> bool {
    let (mut pi, mut si) = (0, 0);
    let mut star: Option<(usize, usize)> = None;
    while si < s.len() {
        if pi < p.len() && (p[pi] == '?' || (p[pi] != '*' && p[pi] == s[si])) {
            pi += 1;
            si += 1;
        } else if pi < p.len() && p[pi] == '*' {
            star = Some((pi, si));
            pi += 1;
        } else if let Some((sp, ss)) = star {
            pi = sp + 1;
            si = ss + 1;
            star = Some((sp, ss + 1));
        } else {
            return false;
        }
    }
    p[pi..].iter().all(|c| *c == '*')
}

impl Pattern {
    pub(crate) fn parse(source: &str, folding: Folding) -> Result<Self, String> {
        if source.is_empty() {
            return Err("empty pattern".into());
        }
        if source.len() > MAX_PATTERN_BYTES {
            return Err(format!("longer than {MAX_PATTERN_BYTES} bytes"));
        }
        if source.starts_with('!') {
            return Err("negation (`!`) is not supported".into());
        }
        if source.contains('\0') || source.contains('\\') || source.contains('[') {
            return Err("NUL, backslash and `[` are not supported".into());
        }
        let dir_only = source.ends_with('/');
        let mut raw: Vec<&str> = Vec::new();
        for part in source.split('/') {
            match part {
                "" | "." => {}
                ".." => return Err("`..` segments are not allowed".into()),
                p => raw.push(p),
            }
        }
        if raw.is_empty() {
            return Err("pattern matches no path segment".into());
        }
        let anchored = source.starts_with('/') || raw.len() > 1;
        let mut stars = 0;
        let mut segs: Vec<Seg> = Vec::new();
        for part in raw {
            if part == "**" {
                stars += 1;
                if stars > MAX_DOUBLE_STARS {
                    return Err(format!("more than {MAX_DOUBLE_STARS} `**` segments"));
                }
                if segs.last() != Some(&Seg::DoubleStar) {
                    segs.push(Seg::DoubleStar);
                }
                continue;
            }
            let mut chars: Vec<char> = Vec::new();
            for c in folding.apply(part) {
                if c == '*' && chars.last() == Some(&'*') {
                    continue;
                }
                chars.push(c);
            }
            segs.push(Seg::Glob(chars));
        }
        // Everything below a matched directory matches too, so a trailing `**` is just `*`.
        if segs.last() == Some(&Seg::DoubleStar) {
            segs.pop();
            segs.push(Seg::Glob(vec!['*']));
        }
        if !anchored {
            segs.insert(0, Seg::DoubleStar);
        }
        Ok(Self {
            segs,
            dir_only,
            source: source.to_owned(),
        })
    }

    /// Walks `path` (already folded when the policy is case-insensitive).
    pub(crate) fn eval(&self, path: &[Vec<char>], is_dir: bool) -> Eval {
        let m = self.segs.len();
        let mut cur = vec![false; m + 1];
        cur[0] = true;
        self.close(&mut cur);
        for (idx, seg) in path.iter().enumerate() {
            let mut next = vec![false; m + 1];
            for i in 0..m {
                if !cur[i] {
                    continue;
                }
                match &self.segs[i] {
                    Seg::DoubleStar => next[i] = true,
                    Seg::Glob(g) => {
                        if glob_match(g, seg) {
                            next[i + 1] = true;
                        }
                    }
                }
            }
            self.close(&mut next);
            if next[m] {
                let last = idx + 1 == path.len();
                if !last || !self.dir_only || is_dir {
                    return Eval {
                        hit: true,
                        live: false,
                    };
                }
                next[m] = false;
            }
            cur = next;
        }
        Eval {
            hit: false,
            live: cur[..m].iter().any(|b| *b),
        }
    }

    fn close(&self, states: &mut [bool]) {
        for i in 0..self.segs.len() {
            if states[i] && self.segs[i] == Seg::DoubleStar {
                states[i + 1] = true;
            }
        }
    }
}

impl From<(&'static str, usize, String)> for PolicyError {
    fn from((list, index, reason): (&'static str, usize, String)) -> Self {
        Self::Pattern {
            list,
            index,
            reason,
        }
    }
}
