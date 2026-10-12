//! Safe connection state projection, observer contracts and error classification.
use super::*;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ConnectionPhase {
    Disconnected,
    Connecting,
    Connected,
    Reconnecting,
    Degraded,
    Closed,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ConnectionSnapshot {
    pub phase: ConnectionPhase,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub runtime_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub run_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub target_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    pub control_connected: bool,
    pub stream_connected: bool,
    pub reconnect_attempt: u32,
    pub runtime_replacements: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<ConnectionReason>,
}

impl Default for ConnectionSnapshot {
    fn default() -> Self {
        Self {
            phase: ConnectionPhase::Disconnected,
            runtime_id: None,
            run_id: None,
            target_id: None,
            session_id: None,
            control_connected: false,
            stream_connected: false,
            reconnect_attempt: 0,
            runtime_replacements: 0,
            reason: None,
        }
    }
}

impl ConnectionSnapshot {
    pub(super) fn from_binding(
        phase: ConnectionPhase,
        binding: &SessionBinding,
        attempt: u32,
        replacements: u64,
    ) -> Self {
        Self {
            phase,
            runtime_id: Some(binding.runtime_id.clone()),
            run_id: Some(binding.run_id.clone()),
            target_id: Some(binding.target_id.clone()),
            session_id: Some(binding.session_id.clone()),
            control_connected: phase == ConnectionPhase::Connected,
            stream_connected: phase == ConnectionPhase::Connected,
            reconnect_attempt: attempt,
            runtime_replacements: replacements,
            reason: None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ConnectionReason {
    TransportLost,
    RuntimeReplaced,
    IncompatibleProtocol,
    AuthenticationRejected,
    Capacity,
    ProtocolError,
}

pub trait ConnectionObserver: Send + Sync {
    fn update(&self, snapshot: ConnectionSnapshot);
}

#[derive(Debug, Default)]
pub struct NoopConnectionObserver;

impl ConnectionObserver for NoopConnectionObserver {
    fn update(&self, _snapshot: ConnectionSnapshot) {}
}

#[derive(Debug, Clone, Default)]
pub struct ConnectionStateStore {
    inner: Arc<std::sync::RwLock<ConnectionSnapshot>>,
}

impl ConnectionStateStore {
    pub fn snapshot(&self) -> ConnectionSnapshot {
        self.inner
            .read()
            .map(|value| value.clone())
            .unwrap_or_default()
    }

    pub fn replace(&self, snapshot: ConnectionSnapshot) {
        if let Ok(mut value) = self.inner.write() {
            *value = snapshot;
        }
    }
}

impl ConnectionObserver for ConnectionStateStore {
    fn update(&self, snapshot: ConnectionSnapshot) {
        self.replace(snapshot);
    }
}

pub(super) fn reason_for_error(error: &ClientError) -> ConnectionReason {
    match error {
        ClientError::Remote(remote) => match remote.code {
            ErrorCode::UnsupportedVersion => ConnectionReason::IncompatibleProtocol,
            ErrorCode::Unauthenticated => ConnectionReason::AuthenticationRejected,
            ErrorCode::StaleSession => ConnectionReason::RuntimeReplaced,
            ErrorCode::Unavailable => ConnectionReason::Capacity,
            _ => ConnectionReason::ProtocolError,
        },
        ClientError::Capacity => ConnectionReason::Capacity,
        ClientError::Transport(_) | ClientError::Disconnected | ClientError::Timeout => {
            ConnectionReason::TransportLost
        }
        ClientError::Protocol(message) if message.contains("unsupported desktop protocol") => {
            ConnectionReason::IncompatibleProtocol
        }
        _ => ConnectionReason::ProtocolError,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn snapshot_and_disconnect_reason_remain_serializable_and_credential_free() {
        let snapshot = ConnectionSnapshot {
            phase: ConnectionPhase::Reconnecting,
            reconnect_attempt: 2,
            reason: Some(reason_for_error(&ClientError::Timeout)),
            ..ConnectionSnapshot::default()
        };
        let value = serde_json::to_value(&snapshot).unwrap();
        assert_eq!(value["phase"], "reconnecting");
        assert_eq!(value["reason"], "transport_lost");
        assert_eq!(value["reconnect_attempt"], 2);
        for field in [
            "runtime_id",
            "run_id",
            "target_id",
            "session_id",
            "secret",
            "token",
        ] {
            assert!(value.get(field).is_none());
        }
        assert_eq!(
            serde_json::from_value::<ConnectionSnapshot>(value).unwrap(),
            snapshot
        );
    }

    #[test]
    fn remote_protocol_rejection_retains_distinct_safe_connection_reason() {
        let remote = |code| {
            ClientError::Remote(ProtocolError {
                code,
                message: "untrusted remote detail".to_owned(),
                retryable: false,
                stale: false,
            })
        };
        assert_eq!(
            reason_for_error(&remote(ErrorCode::UnsupportedVersion)),
            ConnectionReason::IncompatibleProtocol
        );
        assert_eq!(
            reason_for_error(&remote(ErrorCode::Unauthenticated)),
            ConnectionReason::AuthenticationRejected
        );
        assert_eq!(
            reason_for_error(&remote(ErrorCode::StaleSession)),
            ConnectionReason::RuntimeReplaced
        );
        assert_eq!(
            reason_for_error(&remote(ErrorCode::Unavailable)),
            ConnectionReason::Capacity
        );
    }
}
