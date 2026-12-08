mod client;
mod contract;
mod transport;

pub use client::{
    BootstrapProvider, BootstrapSpec, CallbackHandler, ConnectionObserver, ConnectionPhase,
    ConnectionReason, ConnectionSnapshot, ConnectionStateStore, DesktopProtocolClient,
    EventBatchPayload, GapPayload, NoopConnectionObserver, RejectingCallbackHandler, StreamMessage,
    SubscribePayload,
};
pub use contract::{
    new_request_id, validate_id, ChannelRole, ClientError, Envelope, ErrorCode, Hello,
    HostCapabilities, MessageKind, ProtocolError, Secret, SessionBinding, SurfaceCapabilities,
    WireFrame, MAX_CREDENTIAL_BYTES, MAX_FRAME_BYTES, MAX_PAYLOAD_BYTES, MAX_SURFACES, VERSION,
};
pub use transport::EndpointAddress;
