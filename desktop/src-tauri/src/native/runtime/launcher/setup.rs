//! Canonical Go Setup Wizard response and step identity validation.
use super::*;

pub(super) fn validate_setup_response_target(
    target_id: &str,
    expected: &RuntimeTarget,
) -> Result<(), RuntimeLauncherError> {
    if target_id != expected.target_id {
        return Err(RuntimeLauncherError::Contract(
            "setup response target identity changed".to_owned(),
        ));
    }
    Ok(())
}

pub(super) fn validate_setup_step_id(step_id: &str) -> Result<(), RuntimeLauncherError> {
    if step_id != step_id.trim()
        || step_id.is_empty()
        || step_id.len() > 128
        || !step_id.bytes().all(|byte| {
            byte.is_ascii_lowercase() || byte.is_ascii_digit() || matches!(byte, b'.' | b'-')
        })
    {
        return Err(RuntimeLauncherError::Contract(
            "setup step identity is invalid".to_owned(),
        ));
    }
    Ok(())
}

impl CommandRuntimeLauncher {
    pub(super) async fn run_setup<T: DeserializeOwned>(
        &self,
        locator: &RuntimeTargetLocator,
        args: &[&str],
        deadline: Duration,
    ) -> Result<T, RuntimeLauncherError> {
        let output = self.run_desktop(locator, args, deadline).await?;
        let response: T = serde_json::from_slice(&output.stdout)
            .map_err(|_| RuntimeLauncherError::InvalidOutput)?;
        Ok(response)
    }
    pub(super) async fn setup_inspect_command(
        &self,
        locator: &RuntimeTargetLocator,
        target: &RuntimeTarget,
    ) -> Result<SetupInventoryResponse, RuntimeLauncherError> {
        let response: SetupInventoryResponse = self
            .run_setup(
                locator,
                &["_desktop", "setup", "inspect"],
                SETUP_INSPECT_TIMEOUT,
            )
            .await?;
        validate_setup_response_target(&response.target_id, target)?;
        Ok(response)
    }

    pub(super) async fn setup_execute_command(
        &self,
        locator: &RuntimeTargetLocator,
        target: &RuntimeTarget,
        step_id: &str,
    ) -> Result<SetupExecutionResponse, RuntimeLauncherError> {
        validate_setup_step_id(step_id)?;
        let response: SetupExecutionResponse = self
            .run_setup(
                locator,
                &[
                    "_desktop",
                    "setup",
                    "execute",
                    "--target-id",
                    target.target_id.as_str(),
                    "--step-id",
                    step_id,
                ],
                SETUP_EXECUTE_TIMEOUT,
            )
            .await?;
        validate_setup_response_target(&response.target_id, target)?;
        Ok(response)
    }

    pub(super) async fn setup_verify_command(
        &self,
        locator: &RuntimeTargetLocator,
        target: &RuntimeTarget,
        step_id: &str,
    ) -> Result<SetupVerificationResponse, RuntimeLauncherError> {
        validate_setup_step_id(step_id)?;
        let response: SetupVerificationResponse = self
            .run_setup(
                locator,
                &[
                    "_desktop",
                    "setup",
                    "verify",
                    "--target-id",
                    target.target_id.as_str(),
                    "--step-id",
                    step_id,
                ],
                SETUP_VERIFY_TIMEOUT,
            )
            .await?;
        validate_setup_response_target(&response.target_id, target)?;
        Ok(response)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn setup_step_identity_rejects_shell_metacharacters_reserved_argv_and_control_bytes() {
        for step in [
            "",
            " integration.rtk",
            "integration.rtk ",
            "integration/rtk",
            "integration_rtk",
            "integration\nrtk",
            "integration;rm -rf /",
            "A.B",
        ] {
            assert!(validate_setup_step_id(step).is_err(), "{step:?}");
        }
        for step in ["integration.rtk", "runtime-setup", "foo.12", "--target-id"] {
            assert!(validate_setup_step_id(step).is_ok(), "{step:?}");
        }
    }
}
