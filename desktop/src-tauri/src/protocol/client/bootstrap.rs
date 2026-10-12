//! Session bootstrap specification and bounded credential acquisition.
use super::*;

#[derive(Clone)]
pub struct BootstrapSpec {
    pub endpoint: EndpointAddress,
    pub target_id: String,
    pub host: HostCapabilities,
    pub ticket: Secret,
}

impl BootstrapSpec {
    pub fn validate(&self) -> Result<(), ClientError> {
        super::super::contract::validate_id("target_id", &self.target_id, "target", 8)?;
        self.host.validate()
    }
}

impl std::fmt::Debug for BootstrapSpec {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("BootstrapSpec")
            .field("endpoint", &self.endpoint)
            .field("target_id", &self.target_id)
            .field("host", &self.host)
            .field("ticket", &"<desktop-bootstrap-ticket>")
            .finish()
    }
}

#[async_trait]
pub trait BootstrapProvider: Send + Sync {
    async fn bootstrap(&self) -> Result<BootstrapSpec, ClientError>;
}

// Bound even a launcher that stalls outside its own subprocess timeout.
const PROVIDER_BOOTSTRAP_TIMEOUT: Duration = Duration::from_secs(150);

pub(super) async fn bounded_bootstrap(
    provider: &dyn BootstrapProvider,
) -> Result<BootstrapSpec, ClientError> {
    bounded_bootstrap_with_timeout(provider, PROVIDER_BOOTSTRAP_TIMEOUT).await
}

pub(super) async fn bounded_bootstrap_with_timeout(
    provider: &dyn BootstrapProvider,
    deadline: Duration,
) -> Result<BootstrapSpec, ClientError> {
    timeout(deadline, provider.bootstrap())
        .await
        .map_err(|_| ClientError::Timeout)?
}
