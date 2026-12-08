//! Native Windows development runtime: the Go CLI is built from a local source
//! checkout and executed directly. No WSL involvement and no shell.
use super::*;
use std::{
    collections::hash_map::DefaultHasher,
    fs,
    hash::{Hash, Hasher},
    path::{Path, PathBuf},
    time::SystemTime,
};

const NATIVE_DEV_BUILD_TIMEOUT: Duration = Duration::from_secs(5 * 60);
const PRUNED_DIRECTORIES: [&str; 5] = [".git", "node_modules", "target", "dist", ".cm"];
// cmd.exe interprets these when it launches a .cmd shim such as pnpm.cmd.
const FORBIDDEN_PATH_CHARACTERS: &str = "\"%&|<>^!";

// Serializes builds of the shared cache across every launcher instance.
static BUILD_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct NativeDevRuntime {
    pub(super) source_dir: PathBuf,
}

/// Accept only a local drive-letter directory. UNC and `\\wsl$` paths would
/// silently reintroduce the Windows/WSL split this mode exists to avoid.
pub(crate) fn validate_native_source_dir(value: &str) -> Result<PathBuf, RuntimeLauncherError> {
    let bytes = value.as_bytes();
    let drive_rooted = bytes.len() >= 3
        && bytes[0].is_ascii_alphabetic()
        && bytes[1] == b':'
        && matches!(bytes[2], b'\\' | b'/');
    if !drive_rooted
        || value.len() > 4096
        || value
            .chars()
            .any(|c| c.is_control() || FORBIDDEN_PATH_CHARACTERS.contains(c))
        || value.split(['\\', '/']).any(|part| part == "..")
    {
        return Err(RuntimeLauncherError::Contract(
            "native source directory must be a local absolute drive path".to_owned(),
        ));
    }
    Ok(PathBuf::from(value))
}

/// Verify the directory is a CodeMCP checkout using bounded file reads.
pub(crate) fn verify_native_source_dir(source: &Path) -> bool {
    const MAX_GO_MOD_BYTES: u64 = 64 * 1024;
    let go_mod = source.join("go.mod");
    let Ok(metadata) = fs::metadata(&go_mod) else {
        return false;
    };
    if metadata.len() > MAX_GO_MOD_BYTES || !source.join("desktop").join("package.json").is_file() {
        return false;
    }
    fs::read_to_string(go_mod).is_ok_and(|text| {
        text.lines().any(|line| {
            line.split_whitespace()
                .eq(["module", "go.mewis.me/codemcp"])
        })
    })
}

fn cache_dir(source: &Path) -> Result<PathBuf, RuntimeLauncherError> {
    let base = env::var_os("LOCALAPPDATA")
        .map(PathBuf::from)
        .ok_or_else(|| {
            RuntimeLauncherError::Contract("LOCALAPPDATA is not available".to_owned())
        })?;
    let mut hasher = DefaultHasher::new();
    source.to_string_lossy().to_lowercase().hash(&mut hasher);
    Ok(base
        .join("codemcp")
        .join("desktop-dev")
        .join(format!("{:016x}", hasher.finish())))
}

fn newest_go_source(root: &Path) -> Option<SystemTime> {
    let mut newest = None;
    let mut pending = vec![root.to_path_buf()];
    while let Some(directory) = pending.pop() {
        let Ok(entries) = fs::read_dir(&directory) else {
            continue;
        };
        for entry in entries.flatten() {
            let Ok(kind) = entry.file_type() else {
                continue;
            };
            let name = entry.file_name();
            let name = name.to_string_lossy();
            if kind.is_dir() {
                if !PRUNED_DIRECTORIES.contains(&name.as_ref()) {
                    pending.push(entry.path());
                }
            } else if kind.is_file()
                && (name.ends_with(".go")
                    || matches!(
                        name.as_ref(),
                        "go.mod" | "go.sum" | "go.work" | "go.work.sum"
                    ))
            {
                if let Ok(modified) = entry.metadata().and_then(|m| m.modified()) {
                    newest = newest.max(Some(modified));
                }
            }
        }
    }
    newest
}

fn build_is_stale(source: &Path, binary: &Path) -> bool {
    let Ok(built) = fs::metadata(binary).and_then(|m| m.modified()) else {
        return true;
    };
    newest_go_source(source).is_some_and(|newest| newest > built)
}

impl CommandRuntimeLauncher {
    pub(super) fn native_dev_active(&self, kind: RuntimeTargetKind) -> bool {
        self.platform == HostPlatform::Windows
            && kind == RuntimeTargetKind::NativeWindows
            && self.native_dev.is_some()
    }

    /// Return the cached development CLI, rebuilding when Go sources are newer
    /// than the binary or when `force` is set.
    pub(super) async fn native_dev_binary(
        &self,
        force: bool,
    ) -> Result<PathBuf, RuntimeLauncherError> {
        let source = self
            .native_dev
            .as_ref()
            .ok_or_else(|| {
                RuntimeLauncherError::Contract("native development profile is required".into())
            })?
            .source_dir
            .clone();
        let _guard = BUILD_LOCK.lock().await;
        let directory = cache_dir(&source)?;
        let binary = directory.join("cm.exe");
        if !force {
            let (probe_source, probe_binary) = (source.clone(), binary.clone());
            let stale =
                tokio::task::spawn_blocking(move || build_is_stale(&probe_source, &probe_binary))
                    .await
                    .map_err(|_| RuntimeLauncherError::CommandFailed)?;
            if !stale {
                return Ok(binary);
            }
        }
        fs::create_dir_all(&directory).map_err(|_| RuntimeLauncherError::CommandStart)?;
        let temporary = directory.join(format!("cm-{}.tmp.exe", std::process::id()));
        let args = [
            "build".to_owned(),
            "-C".to_owned(),
            source.to_string_lossy().into_owned(),
            "-o".to_owned(),
            temporary.to_string_lossy().into_owned(),
            ".".to_owned(),
        ];
        if let Err(error) = self.runner.run("go", &args, NATIVE_DEV_BUILD_TIMEOUT).await {
            let _ = fs::remove_file(&temporary);
            return Err(error);
        }
        // A previous CLI may still be exiting; Windows refuses to replace a
        // running image, so retry briefly before reporting failure.
        let mut replaced = fs::rename(&temporary, &binary);
        for _ in 0..10 {
            if replaced.is_ok() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(300)).await;
            let _ = fs::remove_file(&binary);
            replaced = fs::rename(&temporary, &binary);
        }
        if replaced.is_err() {
            let _ = fs::remove_file(&temporary);
            return Err(RuntimeLauncherError::CommandFailed);
        }
        Ok(binary)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_local_drive_paths_without_shell_metacharacters_are_accepted() {
        assert!(validate_native_source_dir(r"I:\Project\golang\codemcp").is_ok());
        assert!(validate_native_source_dir("C:/src/codemcp").is_ok());
        for value in [
            "",
            "relative\\path",
            "/home/user/codemcp",
            r"\\wsl$\Ubuntu\home\codemcp",
            r"\\?\C:\codemcp",
            r"C:\src\..\other",
            "C:\\src\\a&b",
            "C:\\src\\%PATH%",
            "C:\\src\nnext",
        ] {
            assert!(validate_native_source_dir(value).is_err(), "{value}");
        }
    }

    #[test]
    fn source_verification_requires_module_identity_and_desktop_package() {
        let root = env::temp_dir().join(format!("codemcp-native-dev-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(root.join("desktop")).unwrap();
        assert!(!verify_native_source_dir(&root));
        fs::write(root.join("go.mod"), "module example.com/other\n").unwrap();
        fs::write(root.join("desktop").join("package.json"), "{}").unwrap();
        assert!(!verify_native_source_dir(&root));
        fs::write(
            root.join("go.mod"),
            "module go.mewis.me/codemcp\n\ngo 1.27\n",
        )
        .unwrap();
        assert!(verify_native_source_dir(&root));
        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn stale_detection_tracks_go_sources_and_ignores_pruned_directories() {
        let root = env::temp_dir().join(format!("codemcp-native-stale-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(root.join("node_modules")).unwrap();
        fs::write(root.join("main.go"), "package main\n").unwrap();
        let binary = root.join("cm.exe");
        assert!(build_is_stale(&root, &binary), "missing binary is stale");
        fs::write(&binary, b"binary").unwrap();
        assert!(!build_is_stale(&root, &binary));
        std::thread::sleep(Duration::from_millis(50));
        fs::write(root.join("node_modules").join("ignored.go"), "package x\n").unwrap();
        assert!(!build_is_stale(&root, &binary));
        fs::write(root.join("main.go"), "package main\n// edited\n").unwrap();
        assert!(build_is_stale(&root, &binary));
        fs::remove_dir_all(&root).unwrap();
    }
}
