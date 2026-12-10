//! Verified installation of WebAssembly grammar modules.
//!
//! The network is deliberately not here: the caller downloads the pinned release asset (`<file>.zst` of
//! [`RELEASE`](crate::language::wasm_grammars::RELEASE)) and hands the compressed bytes to [`install_compressed`], which
//! decompresses with a hard size bound, checks the pinned size and SHA-256, and only then makes the module visible by an
//! atomic rename. A module that fails any check never appears in the grammar directory.

use crate::language::SupportLang;
use crate::language::grammar::{GrammarError, GrammarSource, LanguageGrammar, WasmGrammar};
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::fmt::Write as _;
use std::io::Read;
use std::path::Path;

/// Largest module accepted, whatever the manifest says.
pub const MAX_MODULE_BYTES: u64 = 64 * 1024 * 1024;

/// Lowercase hex SHA-256.
pub fn sha256_hex(bytes: &[u8]) -> String {
    Sha256::digest(bytes)
        .iter()
        .fold(String::new(), |mut s, b| {
            let _ = write!(s, "{b:02x}");
            s
        })
}

/// Why an installation was refused.
#[derive(Debug, thiserror::Error, PartialEq, Eq)]
pub enum InstallError {
    /// The language has a linked grammar; nothing to install.
    #[error("the {0} grammar is linked into the build and needs no installation")]
    NotWasm(&'static str),
    /// No grammar directory has been set.
    #[error("no grammar directory is configured")]
    NoDirectory,
    /// The pinned size is above the global bound.
    #[error("the pinned module size exceeds the {MAX_MODULE_BYTES} byte limit")]
    TooLarge,
    /// The compressed data is not valid zstd or ends early.
    #[error("the downloaded data is not a valid compressed module")]
    Corrupt,
    /// The decompressed module is larger than the pinned size (decompression bomb or wrong asset).
    #[error("the decompressed module is larger than its pinned size")]
    Oversize,
    /// Size or SHA-256 differs from the pinned manifest.
    #[error("the module does not match the pinned size and SHA-256")]
    DigestMismatch,
    /// The directory could not be written.
    #[error("the grammar directory could not be written")]
    Io,
}

/// What is known about one language's grammar.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GrammarStatus {
    /// Canonical language name.
    pub language: &'static str,
    /// `native` (linked) or `wasm` (downloaded on demand).
    pub kind: &'static str,
    /// `linked`, `installed`, `notInstalled` or `invalid`.
    pub state: &'static str,
    /// Asset file name for wasm grammars.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub file: Option<&'static str>,
    /// Pinned size of the decompressed module.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub size: Option<u64>,
    /// Pinned SHA-256 of the decompressed module.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sha256: Option<&'static str>,
}

/// Status of `lang`'s grammar; an installed file is re-verified against the pinned digest.
pub fn status(lang: SupportLang) -> GrammarStatus {
    let name = lang.canonical_name();
    match lang.grammar() {
        GrammarSource::Native(_) => GrammarStatus {
            language: name,
            kind: "native",
            state: "linked",
            file: None,
            size: None,
            sha256: None,
        },
        GrammarSource::Wasm(g) => {
            let state = match g.installed_path() {
                None => "notInstalled",
                Some(path) => match std::fs::read(path) {
                    Ok(b) if b.len() as u64 == g.size && sha256_hex(&b) == g.sha256 => "installed",
                    _ => "invalid",
                },
            };
            GrammarStatus {
                language: name,
                kind: "wasm",
                state,
                file: Some(g.file),
                size: Some(g.size),
                sha256: Some(g.sha256),
            }
        }
    }
}

/// Status of every language in the registry.
pub fn statuses() -> Vec<GrammarStatus> {
    SupportLang::all_langs()
        .iter()
        .map(|l| status(*l))
        .collect()
}

/// Decompresses `compressed` for `grammar`, verifies it and installs it into `dir` atomically.
///
/// A module that is already installed and valid is left alone, so concurrent installers cannot disturb each other.
pub fn install_compressed(
    grammar: &WasmGrammar,
    dir: &Path,
    compressed: &[u8],
) -> Result<(), InstallError> {
    if grammar.size > MAX_MODULE_BYTES {
        return Err(InstallError::TooLarge);
    }
    let mut module = Vec::with_capacity(usize::try_from(grammar.size).unwrap_or(0));
    let decoder =
        ruzstd::decoding::StreamingDecoder::new(compressed).map_err(|_| InstallError::Corrupt)?;
    // one byte more than pinned: reaching it proves the module is too large without inflating a bomb
    decoder
        .take(grammar.size + 1)
        .read_to_end(&mut module)
        .map_err(|_| InstallError::Corrupt)?;
    if module.len() as u64 > grammar.size {
        return Err(InstallError::Oversize);
    }
    if module.len() as u64 != grammar.size || sha256_hex(&module) != grammar.sha256 {
        return Err(InstallError::DigestMismatch);
    }
    std::fs::create_dir_all(dir).map_err(|_| InstallError::Io)?;
    let lock = std::fs::OpenOptions::new()
        .create(true)
        .truncate(false)
        .read(true)
        .write(true)
        .open(dir.join(".install.lock"))
        .map_err(|_| InstallError::Io)?;
    lock.lock().map_err(|_| InstallError::Io)?;
    let target = dir.join(grammar.file);
    let result = (|| {
        if let Ok(existing) = std::fs::read(&target)
            && existing.len() as u64 == grammar.size
            && sha256_hex(&existing) == grammar.sha256
        {
            return Ok(());
        }
        let tmp = dir.join(format!(".{}.tmp-{}", grammar.file, std::process::id()));
        // (fsync needs the handle that wrote: a read-only handle cannot flush on Windows)
        let written = std::fs::File::create(&tmp).and_then(|mut f| {
            use std::io::Write as _;
            f.write_all(&module)?;
            f.sync_all()
        });
        if written.is_err() {
            let _ = std::fs::remove_file(&tmp);
            return Err(InstallError::Io);
        }
        std::fs::rename(&tmp, &target).map_err(|_| {
            let _ = std::fs::remove_file(&tmp);
            InstallError::Io
        })
    })();
    let _ = lock.unlock();
    result
}

/// Installs `lang`'s grammar into the configured grammar directory.
pub fn install(lang: SupportLang, compressed: &[u8]) -> Result<(), InstallError> {
    let GrammarSource::Wasm(g) = lang.grammar() else {
        return Err(InstallError::NotWasm(lang.canonical_name()));
    };
    let dir = WasmGrammar::dir().ok_or(InstallError::NoDirectory)?;
    let installed = install_compressed(g, &dir, compressed);
    crate::cache::invalidate_grammars();
    installed
}

/// Maps a grammar load failure to its stable status word.
pub fn error_state(e: &GrammarError) -> &'static str {
    match e {
        GrammarError::NotInstalled { .. } => "notInstalled",
        GrammarError::Invalid { .. } => "invalid",
    }
}
