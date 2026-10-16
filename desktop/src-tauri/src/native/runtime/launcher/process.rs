//! Bounded, kill-on-drop process execution shared by native and WSL launchers.
use super::*;

// Native setup catalog is metadata-rich; bound command output independently
// of the smaller Desktop framed-protocol payload limit.
const COMMAND_STDOUT_LIMIT: usize = 512 * 1024;
const COMMAND_STDERR_LIMIT: usize = 16 * 1024;

#[derive(Debug, Error)]
pub(crate) enum RuntimeLauncherError {
    #[error("verified CodeMCP runtime executable is not installed")]
    RuntimeBinaryMissing,
    #[error("runtime command could not be started")]
    CommandStart,
    #[error("runtime command exceeded its time limit")]
    CommandTimeout,
    #[error("runtime command output exceeded its bounded limit")]
    OutputTooLarge,
    #[error("runtime command failed")]
    CommandFailed,
    #[error("runtime command returned invalid structured output")]
    InvalidOutput,
    #[error("{0}")]
    Contract(String),
}

pub(crate) struct CommandOutput {
    pub stdout: Vec<u8>,
}

#[async_trait]
pub(crate) trait CommandRunner: Send + Sync {
    async fn run(
        &self,
        program: &str,
        args: &[String],
        deadline: Duration,
    ) -> Result<CommandOutput, RuntimeLauncherError>;
}

#[derive(Debug, Default)]
pub(crate) struct TokioCommandRunner;

#[async_trait]
impl CommandRunner for TokioCommandRunner {
    async fn run(
        &self,
        program: &str,
        args: &[String],
        deadline: Duration,
    ) -> Result<CommandOutput, RuntimeLauncherError> {
        let mut command = Command::new(program);
        command
            .args(args)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        let mut child = command.spawn().map_err(|error| {
            if error.kind() == std::io::ErrorKind::NotFound {
                RuntimeLauncherError::RuntimeBinaryMissing
            } else {
                RuntimeLauncherError::CommandStart
            }
        })?;
        let stdout = child
            .stdout
            .take()
            .ok_or(RuntimeLauncherError::CommandStart)?;
        let stderr = child
            .stderr
            .take()
            .ok_or(RuntimeLauncherError::CommandStart)?;

        let execution = async move {
            let (stdout, stderr, status) = tokio::join!(
                read_bounded(stdout, COMMAND_STDOUT_LIMIT),
                read_bounded(stderr, COMMAND_STDERR_LIMIT),
                child.wait()
            );
            let stdout = stdout?;
            let _stderr = stderr?;
            let status = status.map_err(|_| RuntimeLauncherError::CommandFailed)?;
            if !status.success() {
                return Err(RuntimeLauncherError::CommandFailed);
            }
            Ok(CommandOutput { stdout })
        };

        timeout(deadline, execution)
            .await
            .map_err(|_| RuntimeLauncherError::CommandTimeout)?
    }
}

async fn read_bounded(
    reader: impl AsyncRead + Unpin,
    limit: usize,
) -> Result<Vec<u8>, RuntimeLauncherError> {
    let mut bytes = Vec::with_capacity(limit.min(8192));
    reader
        .take((limit + 1) as u64)
        .read_to_end(&mut bytes)
        .await
        .map_err(|_| RuntimeLauncherError::CommandFailed)?;
    if bytes.len() > limit {
        return Err(RuntimeLauncherError::OutputTooLarge);
    }
    Ok(bytes)
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::AsyncWriteExt;

    #[tokio::test]
    async fn missing_runtime_executable_is_a_prerequisite_not_a_failed_install() {
        let result = TokioCommandRunner
            .run(
                "codemcp_missing_runtime_binary_0123456789abcdef",
                &[],
                Duration::from_secs(2),
            )
            .await;
        assert!(matches!(
            result,
            Err(RuntimeLauncherError::RuntimeBinaryMissing)
        ));
    }

    #[tokio::test]
    async fn command_output_cap_accepts_boundary_and_rejects_extra_byte() {
        for (len, oversized) in [
            (COMMAND_STDERR_LIMIT, false),
            (COMMAND_STDERR_LIMIT + 1, true),
        ] {
            let (mut tx, rx) = tokio::io::duplex(COMMAND_STDERR_LIMIT + 2);
            let writer = tokio::spawn(async move {
                tx.write_all(&vec![b'x'; len]).await.unwrap();
            });
            let result = read_bounded(rx, COMMAND_STDERR_LIMIT).await;
            writer.await.unwrap();
            if oversized {
                assert!(matches!(result, Err(RuntimeLauncherError::OutputTooLarge)));
            } else {
                assert_eq!(result.unwrap().len(), COMMAND_STDERR_LIMIT);
            }
        }
        let (mut tx, rx) = tokio::io::duplex(COMMAND_STDOUT_LIMIT + 2);
        let writer = tokio::spawn(async move {
            tx.write_all(&vec![b'x'; COMMAND_STDOUT_LIMIT + 1])
                .await
                .unwrap();
        });
        assert!(matches!(
            read_bounded(rx, COMMAND_STDOUT_LIMIT).await,
            Err(RuntimeLauncherError::OutputTooLarge)
        ));
        writer.await.unwrap();
    }
}
