//! Non-secret settings files: strict reads, atomic writes and the one-time adoption of the files of earlier releases.
//!
//! A file that cannot be read as it was written is a [`StoreFault`], never an empty document: an empty document would
//! look like a valid configuration and the next change would overwrite what the owner had.

use serde_json::{Value, json};
use std::io::Write as _;
use std::path::{Path, PathBuf};

/// Why a settings file is not used. The text is for the owner; it names no path and quotes no content.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum StoreFault {
    /// The file exists but could not be read or written.
    Io,
    /// The file is not valid.
    Malformed(String),
    /// The file was written by a newer version.
    Newer,
    /// Settings of an earlier release exist beside different settings that were never adopted from them.
    Conflict,
    /// The settings were adopted before and are gone.
    Missing,
}

impl StoreFault {
    /// A stable word for the editor.
    pub fn code(&self) -> &'static str {
        match self {
            Self::Io => "io",
            Self::Malformed(_) => "malformed",
            Self::Newer => "newer",
            Self::Conflict => "conflict",
            Self::Missing => "missing",
        }
    }
}

impl std::fmt::Display for StoreFault {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Io => f.write_str("the settings file could not be read or written"),
            Self::Malformed(why) => write!(f, "the settings file is not valid: {why}"),
            Self::Newer => f.write_str("the settings file was written by a newer version"),
            Self::Conflict => {
                f.write_str("settings of an earlier version differ from the current ones")
            }
            Self::Missing => f.write_str("the settings file is missing"),
        }
    }
}

/// The file's JSON value, `None` when there is no file. `newest` is the highest `version` this build reads.
pub fn read_json(path: &Path, newest: u64) -> Result<Option<Value>, StoreFault> {
    let text = match std::fs::read_to_string(path) {
        Ok(t) => t,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) if e.kind() == std::io::ErrorKind::InvalidData => {
            return Err(StoreFault::Malformed("it is not text".to_owned()));
        }
        Err(_) => return Err(StoreFault::Io),
    };
    let v: Value = serde_json::from_str(&text)
        .map_err(|_| StoreFault::Malformed("it is not JSON".to_owned()))?;
    if !v.is_object() {
        return Err(StoreFault::Malformed("it is not an object".to_owned()));
    }
    if v.get("version")
        .and_then(Value::as_u64)
        .is_some_and(|n| n > newest)
    {
        return Err(StoreFault::Newer);
    }
    Ok(Some(v))
}

/// Writes a JSON file atomically (synced temporary file, then rename), creating its folder.
pub fn write_json_atomic(path: &Path, value: &Value) -> std::io::Result<()> {
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)?;
    }
    let tmp = path.with_extension("json.tmp");
    let mut f = std::fs::File::create(&tmp)?;
    f.write_all(serde_json::to_string_pretty(value)?.as_bytes())?;
    f.sync_all()?;
    drop(f);
    std::fs::rename(&tmp, path)
}

fn marker_of(target: &Path) -> PathBuf {
    target.with_extension("adopted.json")
}

/// Adopts `legacy` (settings an earlier release kept elsewhere, already validated) as `target`, once. The old files
/// are never changed. A marker beside the target is written last, so an interrupted run continues and a finished one
/// is not repeated: from then on only the target counts. A target nobody adopted is never overwritten.
pub fn adopt(target: &Path, legacy: Option<&Value>, newest: u64) -> Result<(), StoreFault> {
    let marker = marker_of(target);
    let current = read_json(target, newest)?;
    if marker.try_exists().map_err(|_| StoreFault::Io)? {
        return if current.is_some() {
            Ok(())
        } else {
            Err(StoreFault::Missing)
        };
    }
    let Some(legacy) = legacy else {
        return Ok(());
    };
    match current {
        Some(c) if c != *legacy => return Err(StoreFault::Conflict),
        Some(_) => {}
        None => {
            write_json_atomic(target, legacy).map_err(|_| StoreFault::Io)?;
            if read_json(target, newest)?.as_ref() != Some(legacy) {
                return Err(StoreFault::Io);
            }
        }
    }
    write_json_atomic(&marker, &json!({"version": 1})).map_err(|_| StoreFault::Io)
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Dir(PathBuf);

    impl Drop for Dir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn dir(name: &str) -> Dir {
        let d = std::env::temp_dir().join(format!("codemcp-store-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        Dir(d)
    }

    #[test]
    fn a_damaged_or_newer_file_is_a_fault_and_a_missing_one_is_not() {
        let d = dir("read");
        let p = d.0.join("a.json");
        assert_eq!(read_json(&p, 1), Ok(None));
        for (text, code) in [
            ("{", "malformed"),
            ("[]", "malformed"),
            ("", "malformed"),
            (r#"{"version": 2}"#, "newer"),
        ] {
            std::fs::write(&p, text).unwrap();
            assert_eq!(read_json(&p, 1).unwrap_err().code(), code, "{text:?}");
        }
        std::fs::write(&p, r#"{"version": 1}"#).unwrap();
        assert!(read_json(&p, 1).unwrap().is_some());
    }

    #[test]
    fn adoption_happens_once_and_later_edits_win_over_the_old_file() {
        let d = dir("once");
        let p = d.0.join("new").join("a.json");
        let old = json!({"version": 1, "a": 1});
        adopt(&p, Some(&old), 1).unwrap();
        assert_eq!(read_json(&p, 1).unwrap(), Some(old.clone()));
        let edited = json!({"version": 1, "a": 2});
        write_json_atomic(&p, &edited).unwrap();
        adopt(&p, Some(&old), 1).unwrap();
        assert_eq!(read_json(&p, 1).unwrap(), Some(edited));
    }

    #[test]
    fn an_adoption_interrupted_before_its_marker_continues() {
        let d = dir("resume");
        let p = d.0.join("a.json");
        let old = json!({"version": 1, "a": 1});
        // The copy was made, the marker was not; a half-written temporary file is also left.
        write_json_atomic(&p, &old).unwrap();
        std::fs::write(p.with_extension("json.tmp"), "{").unwrap();
        adopt(&p, Some(&old), 1).unwrap();
        assert!(marker_of(&p).exists());
        assert_eq!(read_json(&p, 1).unwrap(), Some(old));
    }

    #[test]
    fn different_settings_are_a_conflict_and_neither_side_changes() {
        let d = dir("conflict");
        let p = d.0.join("a.json");
        let mine = json!({"version": 1, "a": 2});
        write_json_atomic(&p, &mine).unwrap();
        assert_eq!(
            adopt(&p, Some(&json!({"version": 1, "a": 1})), 1),
            Err(StoreFault::Conflict)
        );
        assert_eq!(read_json(&p, 1).unwrap(), Some(mine));
        assert!(!marker_of(&p).exists());
    }

    #[test]
    fn adopted_settings_that_vanish_are_reported_instead_of_adopted_again() {
        let d = dir("gone");
        let p = d.0.join("a.json");
        let old = json!({"version": 1, "a": 1});
        adopt(&p, Some(&old), 1).unwrap();
        std::fs::remove_file(&p).unwrap();
        assert_eq!(adopt(&p, Some(&old), 1), Err(StoreFault::Missing));
        assert!(!p.exists());
    }

    #[test]
    fn a_fresh_install_adopts_nothing() {
        let d = dir("fresh");
        let p = d.0.join("a.json");
        adopt(&p, None, 1).unwrap();
        assert!(!p.exists() && !marker_of(&p).exists());
    }
}
