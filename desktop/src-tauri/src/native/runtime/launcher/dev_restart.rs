//! Deliberate WSL development rebuild, independent of the cached inspect CLI.
use super::wsl::validate_distribution;
use super::*;

const DEV_FRONTEND_TIMEOUT: Duration = Duration::from_secs(5 * 60);
const DEV_RUNTIME_TIMEOUT: Duration = Duration::from_secs(5 * 60);
const DEV_RESTART_TIMEOUT: Duration = Duration::from_secs(3 * 60);

#[derive(Debug, Clone, Copy)]
pub(crate) enum DevRestartStep {
    Frontend,
    Runtime,
    Restart,
}

// Source is passed as $1 (never interpolated into the shell source). Paths,
// binaries and arguments are not supplied by the invoking webview.
const FRONTEND_SCRIPT: &str = r#"
set -eu
PATH="$HOME/.local/share/pnpm:$HOME/.local/bin:$HOME/go/bin:/usr/local/go/bin:$PATH"; export PATH
source_dir="$1"
cd "$source_dir"
test -f go.mod && test -d desktop
pnpm --dir desktop build:embedded
"#;

const RUNTIME_SCRIPT: &str = r#"
set -eu
PATH="$HOME/.local/bin:$HOME/go/bin:/usr/local/go/bin:$PATH"; export PATH
source_dir="$1"
cd "$source_dir"
test -f go.mod
umask 077
hash=$(printf %s "$source_dir" | sha256sum)
hash=${hash%% *}
cache_dir="$HOME/.cache/codemcp/desktop-dev/$hash"
mkdir -p "$cache_dir"
exec 9>"$cache_dir/.lock"
flock -x 9
binary="$cache_dir/codemcp"
tmp="$cache_dir/codemcp-$$"
trap 'rm -f "$tmp"' EXIT
go build -o "$tmp" .
mv -f "$tmp" "$binary"
trap - EXIT
"#;

const RESTART_SCRIPT: &str = r#"
set -eu
PATH="$HOME/.local/bin:$HOME/go/bin:/usr/local/go/bin:$PATH"; export PATH
source_dir="$1"; shift
expected="$1"; shift
scope="$1"
cd "$source_dir"
test -f go.mod
hash=$(printf %s "$source_dir" | sha256sum)
hash=${hash%% *}
binary="$HOME/.cache/codemcp/desktop-dev/$hash/codemcp"
test -x "$binary"
exec "$binary" _desktop restart --target-id "$expected" --scope "$scope" --confirmed
"#;

pub(crate) trait WslDevRestartExecutor {
    fn is_wsl_dev_target(&self, locator: &RuntimeTargetLocator) -> bool;
    fn run_dev_step<'a>(
        &'a self,
        locator: &'a RuntimeTargetLocator,
        target_id: &'a str,
        scope: &'a str,
        step: DevRestartStep,
    ) -> impl std::future::Future<Output = Result<(), RuntimeLauncherError>> + Send + 'a;
}

impl WslDevRestartExecutor for CommandRuntimeLauncher {
    fn is_wsl_dev_target(&self, locator: &RuntimeTargetLocator) -> bool {
        self.platform == HostPlatform::Windows
            && locator.kind == RuntimeTargetKind::Wsl
            && self.wsl_dev.as_ref().is_some_and(|dev| {
                locator.distribution.as_deref() == Some(dev.distribution.as_str())
                    && validate_distribution(&dev.distribution).is_ok()
                    && dev.source_dir.starts_with('/')
                    && !dev.source_dir.chars().any(char::is_control)
            })
    }

    async fn run_dev_step(
        &self,
        locator: &RuntimeTargetLocator,
        target_id: &str,
        scope: &str,
        step: DevRestartStep,
    ) -> Result<(), RuntimeLauncherError> {
        if !self.is_wsl_dev_target(locator) {
            return Err(RuntimeLauncherError::Contract(
                "WSL development profile is required".into(),
            ));
        }
        if matches!(step, DevRestartStep::Restart)
            && (validate_id("target_id", target_id, "target", 8).is_err()
                || !matches!(scope, "user" | "system"))
        {
            return Err(RuntimeLauncherError::Contract(
                "invalid development restart target or service scope".into(),
            ));
        }
        let dev = self
            .wsl_dev
            .as_ref()
            .expect("validated development profile");
        let (script, budget) = match step {
            DevRestartStep::Frontend => (FRONTEND_SCRIPT, DEV_FRONTEND_TIMEOUT),
            DevRestartStep::Runtime => (RUNTIME_SCRIPT, DEV_RUNTIME_TIMEOUT),
            DevRestartStep::Restart => (RESTART_SCRIPT, DEV_RESTART_TIMEOUT),
        };
        let mut args = vec![
            "--distribution".to_owned(),
            dev.distribution.clone(),
            "--exec".to_owned(),
            "/bin/sh".to_owned(),
            "-lc".to_owned(),
            script.to_owned(),
            "codemcp-dev-restart".to_owned(),
            dev.source_dir.clone(),
        ];
        if matches!(step, DevRestartStep::Restart) {
            if scope != "user" && scope != "system" {
                return Err(RuntimeLauncherError::Contract(
                    "unsupported managed service scope".into(),
                ));
            }
            args.push(target_id.to_owned());
            args.push(scope.to_owned());
        }
        self.runner.run(&self.wsl_program, &args, budget).await?;
        Ok(())
    }
}

impl CommandRuntimeLauncher {
    /// Read only fixed, bounded WSL-local candidates. This does not execute
    /// repository code and does not walk the user's filesystem.
    pub(crate) async fn discover_dev_source(
        &self,
        distribution: &str,
    ) -> Result<Option<String>, RuntimeLauncherError> {
        validate_distribution(distribution)?;
        const DISCOVER_SCRIPT: &str = r#"
set -eu
config_root="${CM_CONFIG_DIR:-${XDG_CONFIG_HOME:-$HOME/.config}/cm}"
for candidate in "$config_root/runtime/bin/go-run/source-root"; do
  if [ -f "$candidate" ]; then
    IFS= read -r path < "$candidate" || :
    if [ -n "${path:-}" ] && [ -f "$path/go.mod" ] && [ -f "$path/desktop/package.json" ] && grep -Eq '^module[[:space:]]+go\.mewis\.me/codemcp[[:space:]]*$' "$path/go.mod"; then
      printf '%s\n' "$path"
      exit 0
    fi
  fi
done
for path in "$HOME/projects/mcp/chatgpt-mcp" "$HOME/projects/chatgpt-mcp" "$HOME/code/chatgpt-mcp" "$HOME/chatgpt-mcp"; do
  if [ -f "$path/go.mod" ] && [ -f "$path/desktop/package.json" ] && grep -Eq '^module[[:space:]]+go\.mewis\.me/codemcp[[:space:]]*$' "$path/go.mod"; then
    printf '%s\n' "$path"
    exit 0
  fi
done
"#;
        let args = vec![
            "--distribution".into(),
            distribution.into(),
            "--exec".into(),
            "/bin/sh".into(),
            "-lc".into(),
            DISCOVER_SCRIPT.into(),
        ];
        let output = self
            .runner
            .run(&self.wsl_program, &args, Duration::from_secs(8))
            .await?;
        let value = std::str::from_utf8(&output.stdout)
            .map_err(|_| RuntimeLauncherError::InvalidOutput)?
            .trim();
        if value.is_empty() {
            return Ok(None);
        }
        if !value.starts_with('/') || value.len() > 4096 || value.chars().any(char::is_control) {
            return Err(RuntimeLauncherError::InvalidOutput);
        }
        Ok(Some(value.to_owned()))
    }

    pub(crate) async fn verify_dev_source(
        &self,
        distribution: &str,
        source_dir: &str,
        script: &str,
        deadline: Duration,
    ) -> Result<(), RuntimeLauncherError> {
        validate_distribution(distribution)?;
        let args = vec![
            "--distribution".into(),
            distribution.into(),
            "--exec".into(),
            "/bin/sh".into(),
            "-lc".into(),
            script.into(),
            "codemcp-source-verification".into(),
            source_dir.into(),
        ];
        self.runner.run(&self.wsl_program, &args, deadline).await?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{Arc, Mutex};

    #[derive(Default)]
    struct CountingRunner(Mutex<usize>);

    #[async_trait]
    impl CommandRunner for CountingRunner {
        async fn run(&self, _: &str, _: &[String], _: Duration) -> Result<CommandOutput, RuntimeLauncherError> {
            *self.0.lock().unwrap() += 1;
            Ok(CommandOutput { stdout: Vec::new() })
        }
    }

    #[tokio::test]
    async fn developer_rebuild_requires_matching_windows_profile_and_valid_target() {
        let runner = Arc::new(CountingRunner::default());
        let build = |platform, dev| CommandRuntimeLauncher {
            runner: runner.clone(),
            platform,
            native_runtime_program: "cm".into(),
            wsl_program: "wsl.exe".into(),
            wsl_runtime_program: "cm".into(),
            wsl_dev: dev,
        };
        let profile = WslDevRuntime {
            distribution: "Ubuntu".into(),
            source_dir: "/home/test/project".into(),
        };
        let locator = RuntimeTargetLocator::wsl("Ubuntu");
        for (launcher, target, scope) in [
            (build(HostPlatform::Linux, Some(profile.clone())), "target_0123456789abcdef", "user"),
            (build(HostPlatform::Windows, None), "target_0123456789abcdef", "user"),
            (build(HostPlatform::Windows, Some(profile.clone())), "target_invalid!", "user"),
            (build(HostPlatform::Windows, Some(profile.clone())), "target_0123456789abcdef", "invalid"),
        ] {
            assert!(launcher.run_dev_step(&locator, target, scope, DevRestartStep::Restart).await.is_err());
        }
        assert_eq!(*runner.0.lock().unwrap(), 0);
    }
    #[test]
    fn scripts_never_interpolate_external_values_or_use_cached_build_check() {
        assert!(FRONTEND_SCRIPT.contains("pnpm --dir desktop build:embedded"));
        assert!(RUNTIME_SCRIPT.contains("go build -o \"$tmp\" ."));
        assert!(!RUNTIME_SCRIPT.contains("-newer"));
        assert!(RESTART_SCRIPT.contains("--target-id \"$expected\" --scope \"$scope\""));
        assert!(RUNTIME_SCRIPT.contains("flock -x 9"));
    }
}
