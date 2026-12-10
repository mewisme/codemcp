//! Endpoint naming and the `endpoint.json` file clients read to find (and authenticate to) the running gateway.

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::path::Path;

/// Contents of `endpoint.json`. Holds a per-run secret token, so it is only ever created owner-readable.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct EndpointFile {
    /// Pipe name (Windows) or socket path (Unix).
    pub endpoint: String,
    /// Gateway process id.
    pub pid: u32,
    /// Gateway build version.
    pub version: String,
    /// Wire protocol version.
    pub protocol_version: u32,
    /// Per-run authentication token.
    pub token: String,
}

/// Pipe name unique to this state directory and user, so concurrent test runs and different users never collide.
pub fn pipe_name(state_dir: &Path) -> String {
    let mut h = Sha256::new();
    h.update(state_dir.to_string_lossy().to_lowercase().as_bytes());
    h.update(
        std::env::var("USERNAME")
            .or_else(|_| std::env::var("USER"))
            .unwrap_or_default()
            .as_bytes(),
    );
    let d = h.finalize();
    let hex: String = d.iter().take(10).map(|b| format!("{b:02x}")).collect();
    format!("codemcp-{hex}-v1")
}

/// Random 256-bit token, hex encoded.
pub fn random_token() -> std::io::Result<String> {
    let mut b = [0u8; 32];
    getrandom::fill(&mut b).map_err(|_| std::io::Error::other("no OS randomness"))?;
    Ok(b.iter().map(|x| format!("{x:02x}")).collect())
}

/// Constant-time comparison of two tokens.
pub fn tokens_equal(a: &str, b: &str) -> bool {
    let (a, b) = (a.as_bytes(), b.as_bytes());
    let mut diff = a.len() ^ b.len();
    for i in 0..a.len().max(b.len()) {
        diff |= usize::from(a.get(i).copied().unwrap_or(0) ^ b.get(i).copied().unwrap_or(0));
    }
    diff == 0
}

/// Writes the endpoint file atomically (temp + rename), owner-only on Unix.
pub fn write_endpoint(path: &Path, file: &EndpointFile) -> std::io::Result<()> {
    write_json_private(path, file)
}

/// Writes `file` as JSON so that a reader (or a restart after a crash) sees either the old content or the new one,
/// never a mix: a private, uniquely named temporary file in the same directory (owner-only on Unix), flushed to disk,
/// then renamed over the target. A failure leaves the target untouched and removes the temporary file.
pub fn write_json_private<T: Serialize>(path: &Path, file: &T) -> std::io::Result<()> {
    use std::io::Write;
    use std::sync::atomic::{AtomicU64, Ordering};
    static SEQ: AtomicU64 = AtomicU64::new(0);
    let body = serde_json::to_vec(file)?;
    let name = path
        .file_name()
        .map_or_else(|| "state".to_owned(), |n| n.to_string_lossy().into_owned());
    let tmp = path.with_file_name(format!(
        ".{name}.{}.{}.tmp",
        std::process::id(),
        SEQ.fetch_add(1, Ordering::Relaxed)
    ));
    let write = || -> std::io::Result<()> {
        let mut opts = std::fs::OpenOptions::new();
        opts.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(0o600);
        }
        let mut f = opts.open(&tmp)?;
        f.write_all(&body)?;
        f.sync_all()?;
        drop(f);
        std::fs::rename(&tmp, path)
    };
    if let Err(e) = write() {
        let _ = std::fs::remove_file(&tmp);
        return Err(e);
    }
    #[cfg(unix)]
    if let Some(dir) = path.parent() {
        // Best effort: make the rename itself durable.
        if let Ok(d) = std::fs::File::open(dir) {
            let _ = d.sync_all();
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn token_comparison_is_exact() {
        assert!(tokens_equal("abc", "abc"));
        assert!(!tokens_equal("abc", "abd"));
        assert!(!tokens_equal("abc", "abcd"));
        assert!(!tokens_equal("", "a"));
    }

    #[test]
    fn pipe_names_differ_per_state_dir_and_are_stable() {
        let a = pipe_name(Path::new("/tmp/a"));
        assert_eq!(a, pipe_name(Path::new("/tmp/a")));
        assert_ne!(a, pipe_name(Path::new("/tmp/b")));
        assert!(a.starts_with("codemcp-") && a.ends_with("-v1"));
    }

    #[test]
    fn tokens_are_random_and_long() {
        let a = random_token().unwrap();
        assert_eq!(a.len(), 64);
        assert_ne!(a, random_token().unwrap());
    }
}
