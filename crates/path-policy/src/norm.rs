//! Normalization of caller-supplied workspace-relative paths.

use serde::Serialize;

use crate::pattern::fold_char;

const MAX_PATH_BYTES: usize = 4096;
const MAX_SEGMENT_CHARS: usize = 255;
const MAX_SEGMENTS: usize = 256;

/// Why a path was refused before any pattern was consulted.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, thiserror::Error)]
#[serde(rename_all = "camelCase")]
pub enum PathError {
    /// The path was empty.
    #[error("empty path")]
    Empty,
    /// The path contained a NUL byte.
    #[error("path contains NUL")]
    Nul,
    /// The path was longer than 4096 bytes.
    #[error("path too long")]
    TooLong,
    /// A segment was longer than 255 characters.
    #[error("path segment too long")]
    SegmentTooLong,
    /// The path had more than 256 segments.
    #[error("path too deep")]
    TooDeep,
    /// The path was absolute (leading separator or UNC).
    #[error("absolute path")]
    Absolute,
    /// The path started with a drive letter.
    #[error("drive letter")]
    DriveLetter,
    /// The path contained a `..` segment.
    #[error("parent segment")]
    ParentSegment,
    /// A Windows path contained `:` (drive or alternate data stream).
    #[error("reserved character")]
    ReservedChar,
}

/// A validated path split into segments (folded when matching is case-insensitive).
#[derive(Debug, Clone)]
pub(crate) struct Normalized {
    pub segs: Vec<Vec<char>>,
    pub is_dir: bool,
}

pub(crate) fn normalize(raw: &str, windows: bool, fold: bool) -> Result<Normalized, PathError> {
    if raw.is_empty() {
        return Err(PathError::Empty);
    }
    if raw.len() > MAX_PATH_BYTES {
        return Err(PathError::TooLong);
    }
    if raw.contains('\0') {
        return Err(PathError::Nul);
    }
    let converted;
    let p = if windows {
        converted = raw.replace('\\', "/");
        converted.as_str()
    } else {
        raw
    };
    if p.starts_with('/') {
        return Err(PathError::Absolute);
    }
    let mut it = p.chars();
    if let (Some(a), Some(':')) = (it.next(), it.next())
        && a.is_ascii_alphabetic()
    {
        return Err(PathError::DriveLetter);
    }
    let mut segs = Vec::new();
    for part in p.split('/') {
        match part {
            "" | "." => continue,
            ".." => return Err(PathError::ParentSegment),
            _ => {}
        }
        if windows && part.contains(':') {
            return Err(PathError::ReservedChar);
        }
        if part.chars().count() > MAX_SEGMENT_CHARS {
            return Err(PathError::SegmentTooLong);
        }
        if segs.len() >= MAX_SEGMENTS {
            return Err(PathError::TooDeep);
        }
        segs.push(
            part.chars()
                .map(|c| if fold { fold_char(c) } else { c })
                .collect(),
        );
    }
    let is_dir = segs.is_empty() || p.ends_with('/');
    Ok(Normalized { segs, is_dir })
}
