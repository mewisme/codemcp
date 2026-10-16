//! Validated WSL discovery, distribution decoding and source-scoped dev CLI cache.
use super::*;

// Build the development CLI at most once per source revision, not on every
// inspect/bootstrap. A source-scoped cache and flock protect concurrent
// Desktop inventory and attachment requests from racing Go compilation.
// The source directory and CLI arguments are always positional parameters.
pub(super) const WSL_DEV_CACHED_COMMAND: &str = r#"
PATH="$HOME/go/bin:/usr/local/go/bin:$PATH"; export PATH
source_dir="$1"; shift
cd "$source_dir" || exit 1
umask 077
hash=$(printf %s "$source_dir" | sha256sum) || exit 1
hash=${hash%% *}
cache_dir="$HOME/.cache/codemcp/desktop-dev/$hash"
mkdir -p "$cache_dir" || exit 1
exec 9>"$cache_dir/.lock" || exit 1
flock -x 9 || exit 1
binary="$cache_dir/codemcp"
if [ ! -x "$binary" ] || find "$source_dir" \( -name .git -o -name node_modules -o -name target -o -name dist -o -name .cm \) -prune -o -type f \( -name '*.go' -o -name go.mod -o -name go.sum -o -name go.work -o -name go.work.sum \) -newer "$binary" -print -quit | grep -q .; then
  tmp="$cache_dir/codemcp-$$"
  trap 'rm -f "$tmp"' EXIT
  go build -o "$tmp" . || exit 1
  mv -f "$tmp" "$binary" || exit 1
  trap - EXIT
fi
flock -u 9
exec "$binary" "$@"
"#;

// Development mode executes from the Go source tree. It does not depend on
// or modify a separately installed CodeMCP release binary.
#[derive(Debug, Clone)]
pub(super) struct WslDevRuntime {
    pub(super) distribution: String,
    pub(super) source_dir: String,
}

pub(crate) fn validate_distribution(value: &str) -> Result<(), RuntimeLauncherError> {
    if value.is_empty()
        || value.len() > 256
        || value
            .chars()
            .any(|character| character.is_control() || character == '\0')
    {
        return Err(RuntimeLauncherError::Contract(
            "WSL distribution name is invalid".to_owned(),
        ));
    }
    Ok(())
}

pub(super) fn decode_wsl_distributions(bytes: &[u8]) -> Result<Vec<String>, RuntimeLauncherError> {
    let text = if bytes.starts_with(&[0xff, 0xfe]) || bytes.contains(&0) {
        let source = bytes.strip_prefix(&[0xff, 0xfe]).unwrap_or(bytes);
        if !source.len().is_multiple_of(2) {
            return Err(RuntimeLauncherError::InvalidOutput);
        }
        let (pairs, remainder) = source.as_chunks::<2>();
        if !remainder.is_empty() {
            return Err(RuntimeLauncherError::InvalidOutput);
        }
        let units = pairs
            .iter()
            .map(|pair| u16::from_le_bytes(*pair))
            .collect::<Vec<_>>();
        String::from_utf16(&units).map_err(|_| RuntimeLauncherError::InvalidOutput)?
    } else {
        String::from_utf8(bytes.to_vec()).map_err(|_| RuntimeLauncherError::InvalidOutput)?
    };
    let mut distributions = Vec::new();
    for line in text.lines() {
        let value = line.trim_matches(|character: char| {
            character == '\u{feff}' || character == '\0' || character.is_whitespace()
        });
        if value.is_empty() {
            continue;
        }
        validate_distribution(value)?;
        if !distributions.iter().any(|existing| existing == value) {
            distributions.push(value.to_owned());
        }
        if distributions.len() > MAX_WSL_DISTRIBUTIONS {
            return Err(RuntimeLauncherError::OutputTooLarge);
        }
    }
    distributions.sort();
    Ok(distributions)
}

impl CommandRuntimeLauncher {
    pub(super) async fn list_wsl_distributions(&self) -> Result<Vec<String>, RuntimeLauncherError> {
        let args = vec!["--list".to_owned(), "--quiet".to_owned()];
        let output = self
            .runner
            .run(&self.wsl_program, &args, WSL_LIST_TIMEOUT)
            .await?;
        decode_wsl_distributions(&output.stdout)
    }

    pub(super) async fn run_wsl_desktop(
        &self,
        locator: &RuntimeTargetLocator,
        args: &[&str],
        deadline: Duration,
    ) -> Result<CommandOutput, RuntimeLauncherError> {
        let distribution = locator.distribution.as_deref().ok_or_else(|| {
            RuntimeLauncherError::Contract("WSL distribution is required".to_owned())
        })?;
        validate_distribution(distribution)?;
        let mut command_args = vec![
            "--distribution".to_owned(),
            distribution.to_owned(),
            "--exec".to_owned(),
            "/bin/sh".to_owned(),
            "-lc".to_owned(),
        ];
        if let Some(dev) = self
            .wsl_dev
            .as_ref()
            .filter(|dev| dev.distribution == distribution)
        {
            // Use a fixed shell program and argv-positioned source
            // path. Never interpolate developer paths into shell code.
            command_args.extend([
                WSL_DEV_CACHED_COMMAND.to_owned(),
                "codemcp-dev".to_owned(),
                dev.source_dir.clone(),
            ]);
        } else {
            command_args.extend([
                "PATH=\"$HOME/.local/bin:$HOME/go/bin:$PATH\"; export PATH; exec \"$0\" \"$@\""
                    .to_owned(),
                self.wsl_runtime_program.clone(),
            ]);
        }
        command_args.extend(args.iter().map(|value| (*value).to_owned()));
        self.runner
            .run(
                &self.wsl_program,
                &command_args,
                if self
                    .wsl_dev
                    .as_ref()
                    .is_some_and(|dev| dev.distribution == distribution)
                {
                    deadline.max(WSL_DEV_INSPECT_TIMEOUT)
                } else {
                    deadline
                },
            )
            .await
    }
}
