use std::{fmt, io, sync::Arc, time::Duration};

use rand::RngCore;
use serde::{Deserialize, Serialize};
use serde_json::value::RawValue;
use thiserror::Error;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use zeroize::Zeroizing;

pub const VERSION: u32 = 1;
pub const MAX_FRAME_BYTES: usize = 64 * 1024;
pub const MAX_PAYLOAD_BYTES: usize = 48 * 1024;
pub const MAX_NAME_BYTES: usize = 256;
pub const MAX_ERROR_MESSAGE_BYTES: usize = 1024;
pub const MAX_CREDENTIAL_BYTES: usize = 256;
pub const MAX_ENGINE_BYTES: usize = 64;
pub const MAX_SURFACES: usize = 128;
pub const MAX_TRANSPORT_FRAME_BYTES: usize = MAX_FRAME_BYTES + MAX_CREDENTIAL_BYTES + 2048;

pub const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(10);
pub const REQUEST_TIMEOUT: Duration = Duration::from_secs(30);
pub const HEARTBEAT_INTERVAL: Duration = Duration::from_secs(15);
pub const HEARTBEAT_TIMEOUT: Duration = Duration::from_secs(45);
pub const WRITE_TIMEOUT: Duration = Duration::from_secs(5);

pub const MAX_PENDING_REQUESTS: usize = 128;
pub const MAX_CALLBACKS: usize = 64;
pub const MAX_SUBSCRIPTIONS: usize = 16;
pub const CONTROL_QUEUE_CAPACITY: usize = 128;
pub const STREAM_QUEUE_CAPACITY: usize = 64;
pub const STREAM_EVENT_CAPACITY: usize = 256;

#[derive(Clone)]
pub struct Secret(Arc<Zeroizing<String>>);

impl Secret {
    pub fn new(value: impl Into<String>) -> Result<Self, ClientError> {
        let value = value.into();
        if value.is_empty() || value.len() > MAX_CREDENTIAL_BYTES {
            return Err(ClientError::Protocol(
                "desktop credential is invalid".to_owned(),
            ));
        }
        Ok(Self(Arc::new(Zeroizing::new(value))))
    }

    pub fn expose(&self) -> &str {
        self.0.as_str()
    }
}

impl fmt::Debug for Secret {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str("<desktop-secret>")
    }
}

#[derive(Debug, Error)]
pub enum ClientError {
    #[error("desktop protocol: {0}")]
    Protocol(String),
    #[error("desktop transport: {0}")]
    Transport(String),
    #[error("desktop request timed out")]
    Timeout,
    #[error("desktop request was cancelled")]
    Cancelled,
    #[error("desktop client is disconnected")]
    Disconnected,
    #[error("desktop client is closed")]
    Closed,
    #[error("desktop request capacity reached")]
    Capacity,
    #[error("desktop runtime rejected request ({code:?}): {message}", code = .0.code, message = .0.message)]
    Remote(ProtocolError),
}

impl From<io::Error> for ClientError {
    fn from(value: io::Error) -> Self {
        Self::Transport(value.to_string())
    }
}

impl From<serde_json::Error> for ClientError {
    fn from(value: serde_json::Error) -> Self {
        Self::Protocol(value.to_string())
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MessageKind {
    Hello,
    Handshake,
    Request,
    Response,
    CallbackRequest,
    CallbackResponse,
    Subscribe,
    Unsubscribe,
    EventBatch,
    Gap,
    Heartbeat,
    Cancel,
    Close,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ChannelRole {
    Control,
    Stream,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ErrorCode {
    Malformed,
    TooLarge,
    UnsupportedVersion,
    Unauthenticated,
    StaleSession,
    InvalidRequest,
    InvalidArgument,
    NotFound,
    Conflict,
    Unavailable,
    Unsupported,
    Timeout,
    Cancelled,
    Internal,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ProtocolError {
    pub code: ErrorCode,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub message: String,
    #[serde(default, skip_serializing_if = "is_false")]
    pub retryable: bool,
    #[serde(default, skip_serializing_if = "is_false")]
    pub stale: bool,
}

fn is_false(value: &bool) -> bool {
    !*value
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Envelope {
    pub version: u32,
    pub kind: MessageKind,
    pub channel: ChannelRole,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub runtime_id: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub run_id: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub target_id: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub session_id: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub request_id: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub subscription_id: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub payload: Option<Box<RawValue>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<ProtocolError>,
}

impl Envelope {
    pub fn bare(kind: MessageKind, channel: ChannelRole) -> Self {
        Self {
            version: VERSION,
            kind,
            channel,
            runtime_id: String::new(),
            run_id: String::new(),
            target_id: String::new(),
            session_id: String::new(),
            request_id: String::new(),
            subscription_id: String::new(),
            name: String::new(),
            payload: None,
            error: None,
        }
    }

    pub fn with_binding(kind: MessageKind, channel: ChannelRole, binding: &SessionBinding) -> Self {
        let mut value = Self::bare(kind, channel);
        value.runtime_id.clone_from(&binding.runtime_id);
        value.run_id.clone_from(&binding.run_id);
        value.target_id.clone_from(&binding.target_id);
        value.session_id.clone_from(&binding.session_id);
        value
    }

    pub fn set_payload<T: Serialize>(&mut self, value: &T) -> Result<(), ClientError> {
        let encoded = serde_json::to_string(value)?;
        if encoded.len() > MAX_PAYLOAD_BYTES {
            return Err(ClientError::Protocol(format!(
                "payload exceeds {MAX_PAYLOAD_BYTES}-byte limit"
            )));
        }
        self.payload = Some(RawValue::from_string(encoded)?);
        Ok(())
    }

    pub fn payload_as<T: for<'de> Deserialize<'de>>(&self) -> Result<T, ClientError> {
        let raw = self
            .payload
            .as_ref()
            .ok_or_else(|| ClientError::Protocol("payload is required".to_owned()))?;
        Ok(serde_json::from_str(raw.get())?)
    }

    pub fn validate(&self) -> Result<(), ClientError> {
        if self.version != VERSION {
            return Err(ClientError::Protocol(format!(
                "unsupported desktop protocol version {}",
                self.version
            )));
        }
        if !kind_allows_channel(self.kind, self.channel) {
            return Err(ClientError::Protocol(format!(
                "{:?} messages cannot use {:?} channel",
                self.kind, self.channel
            )));
        }

        validate_optional_id("runtime_id", &self.runtime_id, "inst", 16)?;
        validate_optional_id("run_id", &self.run_id, "run", 8)?;
        validate_optional_id("target_id", &self.target_id, "target", 8)?;
        validate_optional_id("session_id", &self.session_id, "dsk", 8)?;
        validate_optional_id("request_id", &self.request_id, "req", 8)?;
        validate_optional_id("subscription_id", &self.subscription_id, "sub", 8)?;

        if self.name.len() > MAX_NAME_BYTES {
            return Err(ClientError::Protocol(format!(
                "name exceeds {MAX_NAME_BYTES}-byte limit"
            )));
        }
        if let Some(payload) = &self.payload {
            if payload.get().len() > MAX_PAYLOAD_BYTES {
                return Err(ClientError::Protocol(format!(
                    "payload exceeds {MAX_PAYLOAD_BYTES}-byte limit"
                )));
            }
        }
        if let Some(error) = &self.error {
            if error.message.len() > MAX_ERROR_MESSAGE_BYTES {
                return Err(ClientError::Protocol(format!(
                    "error message exceeds {MAX_ERROR_MESSAGE_BYTES}-byte limit"
                )));
            }
        }
        if requires_binding(self.kind)
            && (self.runtime_id.is_empty()
                || self.run_id.is_empty()
                || self.target_id.is_empty()
                || self.session_id.is_empty())
        {
            return Err(ClientError::Protocol(
                "authenticated desktop message is missing runtime/session binding".to_owned(),
            ));
        }

        match self.kind {
            MessageKind::Request | MessageKind::CallbackRequest => {
                if self.request_id.is_empty() || self.name.trim().is_empty() {
                    return Err(ClientError::Protocol(
                        "request messages require request_id and name".to_owned(),
                    ));
                }
            }
            MessageKind::Response | MessageKind::CallbackResponse | MessageKind::Cancel => {
                if self.request_id.is_empty() {
                    return Err(ClientError::Protocol(
                        "response/cancel messages require request_id".to_owned(),
                    ));
                }
            }
            MessageKind::Subscribe => {
                if self.subscription_id.is_empty() || self.name.trim().is_empty() {
                    return Err(ClientError::Protocol(
                        "subscribe messages require subscription_id and name".to_owned(),
                    ));
                }
            }
            MessageKind::Unsubscribe | MessageKind::EventBatch | MessageKind::Gap
                if self.subscription_id.is_empty() =>
            {
                return Err(ClientError::Protocol(
                    "stream messages require subscription_id".to_owned(),
                ));
            }
            _ => {}
        }
        Ok(())
    }

    pub fn validate_binding(&self, binding: &SessionBinding) -> Result<(), ClientError> {
        self.validate()?;
        binding.validate()?;
        if !requires_binding(self.kind) {
            return Ok(());
        }
        if self.version != binding.version
            || self.runtime_id != binding.runtime_id
            || self.run_id != binding.run_id
            || self.target_id != binding.target_id
            || self.session_id != binding.session_id
        {
            return Err(ClientError::Protocol(
                "desktop session binding no longer matches the active runtime".to_owned(),
            ));
        }
        Ok(())
    }
}

fn kind_allows_channel(kind: MessageKind, channel: ChannelRole) -> bool {
    match kind {
        MessageKind::Hello
        | MessageKind::Handshake
        | MessageKind::Request
        | MessageKind::Response
        | MessageKind::CallbackRequest
        | MessageKind::CallbackResponse
        | MessageKind::Cancel
        | MessageKind::Close => channel == ChannelRole::Control,
        MessageKind::Subscribe
        | MessageKind::Unsubscribe
        | MessageKind::EventBatch
        | MessageKind::Gap => channel == ChannelRole::Stream,
        MessageKind::Heartbeat => true,
    }
}

fn requires_binding(kind: MessageKind) -> bool {
    !matches!(kind, MessageKind::Hello | MessageKind::Handshake)
}

fn validate_optional_id(
    field: &str,
    value: &str,
    prefix: &str,
    bytes: usize,
) -> Result<(), ClientError> {
    if value.is_empty() {
        return Ok(());
    }
    validate_id(field, value, prefix, bytes)
}

pub fn validate_id(
    field: &str,
    value: &str,
    prefix: &str,
    bytes: usize,
) -> Result<(), ClientError> {
    let expected_prefix = format!("{prefix}_");
    let expected_hex_len = bytes * 2;
    let Some(hex) = value.strip_prefix(&expected_prefix) else {
        return Err(ClientError::Protocol(format!(
            "{field} must use {expected_prefix}<{expected_hex_len} lowercase hex characters>"
        )));
    };
    if hex.len() != expected_hex_len
        || !hex
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
    {
        return Err(ClientError::Protocol(format!(
            "{field} must use {expected_prefix}<{expected_hex_len} lowercase hex characters>"
        )));
    }
    Ok(())
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SessionBinding {
    pub version: u32,
    pub runtime_id: String,
    pub run_id: String,
    pub target_id: String,
    pub session_id: String,
}

impl SessionBinding {
    pub fn validate(&self) -> Result<(), ClientError> {
        if self.version != VERSION {
            return Err(ClientError::Protocol(format!(
                "unsupported desktop protocol version {}",
                self.version
            )));
        }
        validate_id("runtime_id", &self.runtime_id, "inst", 16)?;
        validate_id("run_id", &self.run_id, "run", 8)?;
        validate_id("target_id", &self.target_id, "target", 8)?;
        validate_id("session_id", &self.session_id, "dsk", 8)?;
        Ok(())
    }

    pub fn from_envelope(value: &Envelope) -> Result<Self, ClientError> {
        let binding = Self {
            version: value.version,
            runtime_id: value.runtime_id.clone(),
            run_id: value.run_id.clone(),
            target_id: value.target_id.clone(),
            session_id: value.session_id.clone(),
        };
        binding.validate()?;
        Ok(binding)
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SurfaceCapabilities {
    pub navigate: bool,
    pub evaluate: bool,
    pub close: bool,
    #[serde(default)]
    pub focus: bool,
    #[serde(default)]
    pub keyboard: bool,
    #[serde(default)]
    pub visibility: bool,
    #[serde(default)]
    pub liveness: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct HostCapabilities {
    pub engine: String,
    pub profile_id: String,
    pub profile_ready: bool,
    #[serde(default)]
    pub native_notifications: bool,
    pub max_surfaces: usize,
    pub surface: SurfaceCapabilities,
}

impl HostCapabilities {
    pub fn validate(&self) -> Result<(), ClientError> {
        if self.engine.trim().is_empty() || self.engine.len() > MAX_ENGINE_BYTES {
            return Err(ClientError::Protocol(format!(
                "engine must be non-empty and within {MAX_ENGINE_BYTES} bytes"
            )));
        }
        validate_id("profile_id", &self.profile_id, "profile", 8)?;
        if !(1..=MAX_SURFACES).contains(&self.max_surfaces) {
            return Err(ClientError::Protocol(format!(
                "max_surfaces must be between 1 and {MAX_SURFACES}"
            )));
        }
        Ok(())
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Hello {
    pub supported_versions: Vec<u32>,
    pub target_id: String,
    pub host: HostCapabilities,
}

impl Hello {
    pub fn validate(&self) -> Result<(), ClientError> {
        if self.supported_versions.is_empty() {
            return Err(ClientError::Protocol(
                "at least one desktop protocol version is required".to_owned(),
            ));
        }
        validate_id("target_id", &self.target_id, "target", 8)?;
        self.host.validate()
    }
}

#[derive(Clone, Serialize, Deserialize)]
pub struct WireFrame {
    #[serde(default, skip_serializing_if = "auth_is_empty")]
    auth: Zeroizing<String>,
    pub envelope: Envelope,
}

fn auth_is_empty(value: &Zeroizing<String>) -> bool {
    value.is_empty()
}

impl fmt::Debug for WireFrame {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("WireFrame")
            .field(
                "auth",
                &if self.auth.is_empty() {
                    "<empty>"
                } else {
                    "<redacted>"
                },
            )
            .field("envelope", &self.envelope)
            .finish()
    }
}

impl WireFrame {
    pub fn unauthenticated(envelope: Envelope) -> Self {
        Self {
            auth: Zeroizing::new(String::new()),
            envelope,
        }
    }

    pub fn authenticated(auth: &Secret, envelope: Envelope) -> Self {
        Self {
            auth: Zeroizing::new(auth.expose().to_owned()),
            envelope,
        }
    }

    pub fn auth(&self) -> &str {
        &self.auth
    }

    pub fn validate(&self) -> Result<(), ClientError> {
        if self.auth.len() > MAX_CREDENTIAL_BYTES {
            return Err(ClientError::Protocol(
                "desktop transport credential is oversized".to_owned(),
            ));
        }
        self.envelope.validate()
    }
}

pub async fn read_wire_frame<R>(reader: &mut R) -> Result<WireFrame, ClientError>
where
    R: AsyncRead + Unpin,
{
    let length = reader.read_u32().await? as usize;
    if length == 0 || length > MAX_TRANSPORT_FRAME_BYTES {
        return Err(ClientError::Protocol(format!(
            "desktop transport frame exceeds {MAX_TRANSPORT_FRAME_BYTES}-byte limit"
        )));
    }
    let mut data = vec![0_u8; length];
    reader.read_exact(&mut data).await?;

    let frame: WireFrame = serde_json::from_slice(&data)
        .map_err(|_| ClientError::Protocol("desktop transport frame is malformed".to_owned()))?;
    frame.validate()?;

    let envelope = serde_json::to_vec(&frame.envelope)?;
    if envelope.len() > MAX_FRAME_BYTES {
        return Err(ClientError::Protocol(format!(
            "frame exceeds {MAX_FRAME_BYTES}-byte limit"
        )));
    }
    Ok(frame)
}

pub async fn write_wire_frame<W>(writer: &mut W, frame: &WireFrame) -> Result<(), ClientError>
where
    W: AsyncWrite + Unpin,
{
    frame.validate()?;
    let envelope = serde_json::to_vec(&frame.envelope)?;
    if envelope.len() > MAX_FRAME_BYTES {
        return Err(ClientError::Protocol(format!(
            "frame exceeds {MAX_FRAME_BYTES}-byte limit"
        )));
    }

    let data = serde_json::to_vec(frame)?;
    if data.is_empty() || data.len() > MAX_TRANSPORT_FRAME_BYTES {
        return Err(ClientError::Protocol(format!(
            "desktop transport frame exceeds {MAX_TRANSPORT_FRAME_BYTES}-byte limit"
        )));
    }

    writer.write_u32(data.len() as u32).await?;
    writer.write_all(&data).await?;
    writer.flush().await?;
    Ok(())
}

#[cfg(test)]
pub fn raw_payload<T: Serialize>(value: &T) -> Result<Box<RawValue>, ClientError> {
    let encoded = serde_json::to_string(value)?;
    if encoded.len() > MAX_PAYLOAD_BYTES {
        return Err(ClientError::Protocol(format!(
            "payload exceeds {MAX_PAYLOAD_BYTES}-byte limit"
        )));
    }
    Ok(RawValue::from_string(encoded)?)
}

pub fn new_request_id() -> String {
    new_id("req")
}

pub fn new_subscription_id() -> String {
    new_id("sub")
}

fn new_id(prefix: &str) -> String {
    let mut bytes = [0_u8; 8];
    rand::rng().fill_bytes(&mut bytes);
    let mut value = String::with_capacity(prefix.len() + 1 + bytes.len() * 2);
    value.push_str(prefix);
    value.push('_');
    for byte in bytes {
        use fmt::Write as _;
        let _ = write!(value, "{byte:02x}");
    }
    value
}

#[cfg(test)]
mod tests {
    use super::*;

    #[derive(Deserialize)]
    struct ConformanceFixture {
        version: u32,
        frames: Vec<ConformanceFrame>,
    }

    #[derive(Deserialize)]
    struct ConformanceFrame {
        name: String,
        wire: WireFrame,
    }

    const BINDING: SessionBinding = SessionBinding {
        version: VERSION,
        runtime_id: String::new(),
        run_id: String::new(),
        target_id: String::new(),
        session_id: String::new(),
    };

    #[test]
    fn secret_is_never_debuggable() {
        let secret = Secret::new("desktop_session_secret_value").unwrap();
        let rendered = format!("{secret:?}");
        assert!(!rendered.contains("desktop_session_secret_value"));
        assert_eq!(rendered, "<desktop-secret>");
    }

    #[test]
    fn ids_match_go_contract() {
        validate_id(
            "runtime_id",
            "inst_0123456789abcdef0123456789abcdef",
            "inst",
            16,
        )
        .unwrap();
        validate_id("request_id", "req_0123456789abcdef", "req", 8).unwrap();
        assert!(validate_id("request_id", "req_ABCDEF0123456789", "req", 8).is_err());
        assert!(validate_id("request_id", "req_deadbeef", "req", 8).is_err());
    }

    #[test]
    fn authenticated_messages_require_complete_binding() {
        let envelope =
            Envelope::with_binding(MessageKind::Heartbeat, ChannelRole::Control, &BINDING);
        assert!(envelope.validate().is_err());
    }

    #[tokio::test]
    async fn framing_rejects_oversized_length_before_allocation() {
        let mut input = Vec::new();
        input.extend_from_slice(&((MAX_TRANSPORT_FRAME_BYTES + 1) as u32).to_be_bytes());
        let mut cursor = std::io::Cursor::new(input);
        let error = read_wire_frame(&mut cursor).await.unwrap_err();
        assert!(error.to_string().contains("exceeds"));
    }

    #[tokio::test]
    async fn framing_rejects_malformed_json() {
        let malformed = b"{";
        let mut input = Vec::with_capacity(4 + malformed.len());
        input.extend_from_slice(&(malformed.len() as u32).to_be_bytes());
        input.extend_from_slice(malformed);
        let mut cursor = std::io::Cursor::new(input);
        let error = read_wire_frame(&mut cursor).await.unwrap_err();
        assert!(error.to_string().contains("malformed"));
    }

    #[tokio::test]
    async fn shared_go_client_fixture_round_trips_in_rust() {
        let fixture: ConformanceFixture = serde_json::from_str(include_str!(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../internal/runtime/desktoptransport/testdata/client-conformance-v1.json"
        )))
        .unwrap();
        assert_eq!(fixture.version, VERSION);
        assert!(!fixture.frames.is_empty());

        for sample in fixture.frames {
            sample
                .wire
                .validate()
                .unwrap_or_else(|error| panic!("{} fixture invalid: {error}", sample.name));

            let (mut writer, mut reader) = tokio::io::duplex(MAX_TRANSPORT_FRAME_BYTES + 4);
            let write = write_wire_frame(&mut writer, &sample.wire);
            let read = read_wire_frame(&mut reader);
            let (write_result, read_result) = tokio::join!(write, read);
            write_result.unwrap();
            let decoded = read_result.unwrap_or_else(|error| {
                panic!("{} fixture failed to decode: {error}", sample.name)
            });

            assert_eq!(decoded.auth(), sample.wire.auth(), "{}", sample.name);
            assert_eq!(decoded.envelope.version, sample.wire.envelope.version);
            assert_eq!(decoded.envelope.kind, sample.wire.envelope.kind);
            assert_eq!(decoded.envelope.channel, sample.wire.envelope.channel);
            assert_eq!(decoded.envelope.runtime_id, sample.wire.envelope.runtime_id);
            assert_eq!(decoded.envelope.run_id, sample.wire.envelope.run_id);
            assert_eq!(decoded.envelope.target_id, sample.wire.envelope.target_id);
            assert_eq!(decoded.envelope.session_id, sample.wire.envelope.session_id);
            assert_eq!(decoded.envelope.request_id, sample.wire.envelope.request_id);
            assert_eq!(
                decoded.envelope.subscription_id,
                sample.wire.envelope.subscription_id
            );
            assert_eq!(decoded.envelope.name, sample.wire.envelope.name);
        }
    }
}
