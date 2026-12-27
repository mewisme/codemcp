//! Workspace identity: stable, canonical, multi-root aware.
//!
//! Rules (documented in the architecture notes):
//! * scheme and authority are lower-cased;
//! * the path keeps its case, except for `file` URIs with a Windows drive letter (case-insensitive filesystem),
//!   which are lower-cased entirely;
//! * percent-escapes of unreserved characters are decoded, the rest are normalised to upper-case hex;
//! * duplicate slashes, `.` and `..` segments and trailing slashes are removed lexically;
//! * the identity of a multi-root workspace is independent of root order but changes when roots are added or removed;
//! * the environment id (`local`, `wsl+<distro>`, `ssh-remote+<host>`, ...) is part of the identity, the editor product is not.

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

/// One workspace folder as reported by the editor.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct FolderUri {
    /// URI scheme, e.g. `file` or `vscode-remote`.
    pub scheme: String,
    /// URI authority, e.g. `wsl+Debian`; empty for local files.
    #[serde(default)]
    pub authority: String,
    /// URI path (already decoded or percent-encoded).
    pub path: String,
}

/// Why an identity could not be computed.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum IdentityError {
    /// No folders: there is no workspace to identify.
    #[error("no workspace folders")]
    NoFolders,
    /// A folder URI is malformed.
    #[error("invalid folder uri")]
    Invalid,
}

fn is_unreserved(b: u8) -> bool {
    b.is_ascii_alphanumeric() || matches!(b, b'-' | b'.' | b'_' | b'~')
}

fn normalize_escapes(path: &str) -> Result<String, IdentityError> {
    let bytes = path.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            let hex = bytes.get(i + 1..i + 3).ok_or(IdentityError::Invalid)?;
            let v = u8::from_str_radix(
                std::str::from_utf8(hex).map_err(|_| IdentityError::Invalid)?,
                16,
            )
            .map_err(|_| IdentityError::Invalid)?;
            if is_unreserved(v) {
                out.push(v);
            } else {
                out.extend_from_slice(format!("%{v:02X}").as_bytes());
            }
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).map_err(|_| IdentityError::Invalid)
}

fn normalize_path(path: &str) -> Result<String, IdentityError> {
    let path = normalize_escapes(&path.replace('\\', "/"))?;
    let mut segs: Vec<&str> = Vec::new();
    for seg in path.split('/') {
        match seg {
            "" | "." => {}
            ".." => {
                segs.pop();
            }
            s => segs.push(s),
        }
    }
    Ok(format!("/{}", segs.join("/")))
}

fn has_drive_letter(path: &str) -> bool {
    let b = path.as_bytes();
    b.len() >= 3 && b[0] == b'/' && b[1].is_ascii_alphabetic() && b[2] == b':'
}

/// Canonical string form of one folder.
pub fn canonical_folder(f: &FolderUri) -> Result<String, IdentityError> {
    if f.scheme.is_empty()
        || !f
            .scheme
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'+' | b'-' | b'.'))
    {
        return Err(IdentityError::Invalid);
    }
    let mut path = normalize_path(&f.path)?;
    let scheme = f.scheme.to_ascii_lowercase();
    if scheme == "file" && has_drive_letter(&path) {
        path = path.to_lowercase();
    }
    Ok(format!(
        "{scheme}://{}{path}",
        f.authority.to_ascii_lowercase()
    ))
}

/// Stable identity for a set of folders in an environment, e.g. `ws1:3f9a…`.
pub fn workspace_identity(env_id: &str, folders: &[FolderUri]) -> Result<String, IdentityError> {
    if folders.is_empty() {
        return Err(IdentityError::NoFolders);
    }
    let mut canon: Vec<String> = folders
        .iter()
        .map(canonical_folder)
        .collect::<Result<_, _>>()?;
    canon.sort();
    canon.dedup();
    let mut h = Sha256::new();
    h.update(env_id.to_ascii_lowercase().as_bytes());
    for c in &canon {
        h.update(b"\n");
        h.update(c.as_bytes());
    }
    let digest = h.finalize();
    let hex: String = digest.iter().take(16).map(|b| format!("{b:02x}")).collect();
    Ok(format!("ws1:{hex}"))
}

fn hex16(digest: &[u8]) -> String {
    digest.iter().take(16).map(|b| format!("{b:02x}")).collect()
}

/// Stable identity of one folder in an environment, e.g. `r1:3f9a…`. The hex part equals the one of the
/// [`workspace_identity`] of that folder alone, which names the folder's own (project) stores.
pub fn root_id(env_id: &str, folder: &FolderUri) -> Result<String, IdentityError> {
    let ws = workspace_identity(env_id, std::slice::from_ref(folder))?;
    Ok(format!("r1:{}", ws.trim_start_matches("ws1:")))
}

/// Token of the ordered folder list, e.g. `t1:9c2b…`. The workspace host computes the same value from its own view of
/// the folders (`topologyToken` in the TS protocol package), so the key form ignores what differs between the two
/// halves of the extension: a remote folder is `vscode-remote` to the UI and `file` to the host.
pub fn topology_token(folders: &[FolderUri]) -> String {
    let mut h = Sha256::new();
    for (i, f) in folders.iter().enumerate() {
        let remote = f.scheme.eq_ignore_ascii_case("vscode-remote");
        let scheme = if remote {
            "file".to_owned()
        } else {
            f.scheme.to_ascii_lowercase()
        };
        let authority = if remote {
            String::new()
        } else {
            f.authority.to_ascii_lowercase()
        };
        let trimmed = f.path.trim_end_matches('/');
        let path = if trimmed.is_empty() { "/" } else { trimmed };
        let path = if has_drive_letter(path) {
            path.to_lowercase()
        } else {
            path.to_owned()
        };
        if i > 0 {
            h.update(b"\n");
        }
        h.update(format!("{scheme}://{authority}{path}").as_bytes());
    }
    format!("t1:{}", hex16(&h.finalize()))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn f(scheme: &str, authority: &str, path: &str) -> FolderUri {
        FolderUri {
            scheme: scheme.into(),
            authority: authority.into(),
            path: path.into(),
        }
    }

    #[test]
    fn canonicalisation_collapses_equivalent_spellings() {
        let a = workspace_identity("local", &[f("file", "", "/c:/Work/Proj")]).unwrap();
        for variant in [
            "/C:/work/proj/",
            "/c:/Work//Proj",
            "/c:/Work/./Proj",
            "/c:/Work/x/../Proj",
            "/c:/Work/Pro%6A",
        ] {
            assert_eq!(
                a,
                workspace_identity("local", &[f("FILE", "", variant)]).unwrap(),
                "{variant}"
            );
        }
    }

    #[test]
    fn posix_paths_stay_case_sensitive() {
        let a = workspace_identity("local", &[f("file", "", "/home/u/Proj")]).unwrap();
        assert_ne!(
            a,
            workspace_identity("local", &[f("file", "", "/home/u/proj")]).unwrap()
        );
    }

    #[test]
    fn scheme_authority_and_environment_distinguish_workspaces() {
        let base = workspace_identity("local", &[f("file", "", "/w")]).unwrap();
        assert_ne!(
            base,
            workspace_identity("wsl+debian", &[f("file", "", "/w")]).unwrap()
        );
        assert_ne!(
            workspace_identity("ssh-remote+a", &[f("vscode-remote", "ssh-remote+a", "/w")])
                .unwrap(),
            workspace_identity("ssh-remote+b", &[f("vscode-remote", "ssh-remote+b", "/w")])
                .unwrap()
        );
        assert_eq!(
            workspace_identity("x", &[f("vscode-remote", "WSL+Debian", "/w")]).unwrap(),
            workspace_identity("x", &[f("vscode-remote", "wsl+debian", "/w")]).unwrap()
        );
    }

    #[test]
    fn root_ids_are_stable_and_topology_follows_order_only() {
        let a = f("file", "", "/c:/Work/A");
        let b = f("file", "", "/c:/Work/B");
        let id = root_id("local", &a).unwrap();
        assert!(id.starts_with("r1:") && id.len() == 35);
        assert_eq!(
            id.trim_start_matches("r1:"),
            workspace_identity("local", std::slice::from_ref(&a))
                .unwrap()
                .trim_start_matches("ws1:")
        );
        let ab = topology_token(&[a.clone(), b.clone()]);
        assert_ne!(ab, topology_token(&[b.clone(), a.clone()]));
        // The remote UI view and the host's `file` view of one list agree; so do trailing slashes and drive case.
        assert_eq!(
            topology_token(&[f("vscode-remote", "ssh-remote+h", "/w/a"), b.clone()]),
            topology_token(&[f("file", "", "/w/a/"), f("file", "", "/C:/WORK/b")])
        );
        // Shared with the TS test of `topologyToken`.
        assert_eq!(
            topology_token(&[f("file", "", "/c:/Work/A"), f("file", "", "/home/u/Proj")]),
            "t1:28cf9c9dac895d7e6b65db40697f2fdb"
        );
    }

    #[test]
    fn multi_root_is_order_independent_but_membership_sensitive() {
        let a = f("file", "", "/a");
        let b = f("file", "", "/b");
        let ab = workspace_identity("local", &[a.clone(), b.clone()]).unwrap();
        assert_eq!(
            ab,
            workspace_identity("local", &[b.clone(), a.clone(), a.clone()]).unwrap()
        );
        assert_ne!(ab, workspace_identity("local", &[a]).unwrap());
    }

    #[test]
    fn invalid_input_is_rejected() {
        assert_eq!(
            workspace_identity("local", &[]),
            Err(IdentityError::NoFolders)
        );
        assert_eq!(
            workspace_identity("local", &[f("", "", "/a")]),
            Err(IdentityError::Invalid)
        );
        assert_eq!(
            workspace_identity("local", &[f("fi le", "", "/a")]),
            Err(IdentityError::Invalid)
        );
        assert_eq!(
            workspace_identity("local", &[f("file", "", "/a%zz")]),
            Err(IdentityError::Invalid)
        );
        assert_eq!(
            workspace_identity("local", &[f("file", "", "/a%2")]),
            Err(IdentityError::Invalid)
        );
    }

    #[test]
    fn dotdot_cannot_escape_root_and_encoded_separators_are_preserved() {
        assert_eq!(
            canonical_folder(&f("file", "", "/../../a")).unwrap(),
            "file:///a"
        );
        // an encoded slash is data, not a separator
        assert_ne!(
            canonical_folder(&f("file", "", "/a%2Fb")).unwrap(),
            canonical_folder(&f("file", "", "/a/b")).unwrap()
        );
    }
}
