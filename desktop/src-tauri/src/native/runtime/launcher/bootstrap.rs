//! Target-bound secret bootstrap and native session handshake preparation.
use super::*;

#[derive(Debug, Clone)]
pub(crate) struct BootstrapMaterial {
    pub target_id: String,
    pub runtime_id: String,
    pub run_id: String,
    pub ticket: Secret,
}

pub(crate) struct TargetBootstrapProvider {
    launcher: Arc<dyn RuntimeLauncher>,
    locator: RuntimeTargetLocator,
    expected_target_id: String,
    host: Arc<dyn Fn() -> HostCapabilities + Send + Sync>,
}

impl TargetBootstrapProvider {
    pub fn new(
        launcher: Arc<dyn RuntimeLauncher>,
        locator: RuntimeTargetLocator,
        expected_target_id: String,
        host: Arc<dyn Fn() -> HostCapabilities + Send + Sync>,
    ) -> Self {
        Self {
            launcher,
            locator,
            expected_target_id,
            host,
        }
    }
}

#[async_trait]
impl BootstrapProvider for TargetBootstrapProvider {
    async fn bootstrap(&self) -> Result<BootstrapSpec, ClientError> {
        let target = self
            .launcher
            .inspect(&self.locator)
            .await
            .map_err(|error| ClientError::Transport(error.to_string()))?;
        if target.target_id != self.expected_target_id {
            return Err(ClientError::Protocol(
                "selected runtime target identity changed".to_owned(),
            ));
        }
        if target.state != RuntimeTargetState::Ready
            || target.protocol_version != VERSION
            || !target.running
        {
            return Err(ClientError::Disconnected);
        }
        let endpoint = target.desktop_endpoint().map_err(ClientError::Protocol)?;
        let bootstrap = self
            .launcher
            .bootstrap(&self.locator, &target)
            .await
            .map_err(|error| ClientError::Transport(error.to_string()))?;
        if bootstrap.target_id != target.target_id
            || bootstrap.runtime_id != target.runtime_id
            || bootstrap.run_id != target.run_id
        {
            return Err(ClientError::Protocol(
                "runtime bootstrap no longer matches inspected target".to_owned(),
            ));
        }
        Ok(BootstrapSpec {
            endpoint,
            target_id: target.target_id,
            host: (self.host)(),
            ticket: bootstrap.ticket,
        })
    }
}

impl CommandRuntimeLauncher {
    pub(super) async fn bootstrap_command(
        &self,
        locator: &RuntimeTargetLocator,
        target: &RuntimeTarget,
    ) -> Result<BootstrapMaterial, RuntimeLauncherError> {
        let output = self
            .run_desktop(
                locator,
                &[
                    "_desktop",
                    "bootstrap",
                    "--target-id",
                    target.target_id.as_str(),
                ],
                BOOTSTRAP_TIMEOUT,
            )
            .await?;
        parse_bootstrap_response(
            &output.stdout,
            &target.target_id,
            &target.runtime_id,
            &target.run_id,
        )
    }
}

fn parse_bootstrap_response(
    bytes: &[u8],
    expected_target_id: &str,
    expected_runtime_id: &str,
    expected_run_id: &str,
) -> Result<BootstrapMaterial, RuntimeLauncherError> {
    #[derive(Deserialize)]
    struct BootstrapEnvelope {
        target_id: String,
        runtime_id: String,
        run_id: String,
        ticket: String,
        expires_at: String,
    }
    let response: BootstrapEnvelope =
        serde_json::from_slice(bytes).map_err(|_| RuntimeLauncherError::InvalidOutput)?;
    if response.target_id != expected_target_id
        || response.runtime_id != expected_runtime_id
        || response.run_id != expected_run_id
        || response.expires_at.trim().is_empty()
    {
        return Err(RuntimeLauncherError::Contract(
            "runtime bootstrap identity changed".to_owned(),
        ));
    }
    validate_id("target_id", &response.target_id, "target", 8)
        .map_err(|error| RuntimeLauncherError::Contract(error.to_string()))?;
    validate_id("runtime_id", &response.runtime_id, "inst", 16)
        .map_err(|error| RuntimeLauncherError::Contract(error.to_string()))?;
    validate_id("run_id", &response.run_id, "run", 8)
        .map_err(|error| RuntimeLauncherError::Contract(error.to_string()))?;
    let ticket = Secret::new(response.ticket)
        .map_err(|error| RuntimeLauncherError::Contract(error.to_string()))?;
    Ok(BootstrapMaterial {
        target_id: response.target_id,
        runtime_id: response.runtime_id,
        run_id: response.run_id,
        ticket,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn response() -> serde_json::Value {
        serde_json::json!({
            "target_id": "target_0123456789abcdef",
            "runtime_id": "inst_0123456789abcdef0123456789abcdef",
            "run_id": "run_0123456789abcdef",
            "expires_at": "2030-01-01T00:00:00Z",
            "ticket": "credential_should_not_appear_in_debug"
        })
    }

    fn parse(value: &serde_json::Value) -> Result<BootstrapMaterial, RuntimeLauncherError> {
        parse_bootstrap_response(
            &serde_json::to_vec(value).unwrap(),
            "target_0123456789abcdef",
            "inst_0123456789abcdef0123456789abcdef",
            "run_0123456789abcdef",
        )
    }

    #[test]
    fn bootstrap_ticket_and_binding_remain_validated_and_redacted() {
        let valid = parse(&response()).unwrap();
        assert_eq!(valid.target_id, "target_0123456789abcdef");
        assert_eq!(valid.run_id, "run_0123456789abcdef");
        assert!(!format!("{valid:?}").contains("credential_should_not_appear"));
        for field in ["target_id", "runtime_id", "run_id", "expires_at"] {
            let mut value = response();
            value[field] = serde_json::json!("");
            assert!(parse(&value).is_err(), "accepted empty {field}");
        }
        let mut invalid = response();
        invalid["ticket"] = serde_json::json!("");
        assert!(parse(&invalid).is_err());
        assert!(matches!(
            parse_bootstrap_response(
                b"{}",
                "target_0123456789abcdef",
                "inst_0123456789abcdef0123456789abcdef",
                "run_0123456789abcdef"
            ),
            Err(RuntimeLauncherError::InvalidOutput)
        ));
    }
}
