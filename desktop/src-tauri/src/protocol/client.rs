use std::{collections::HashMap, sync::Arc, time::Duration};

use async_trait::async_trait;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tokio::{
    io::{AsyncRead, AsyncWrite},
    sync::{broadcast, mpsc, oneshot, watch, Mutex, RwLock, Semaphore},
    time::{sleep, timeout},
};

use super::{
    contract::{
        new_request_id, new_subscription_id, read_wire_frame, write_wire_frame, ChannelRole,
        ClientError, Envelope, ErrorCode, Hello, HostCapabilities, MessageKind, ProtocolError,
        Secret, SessionBinding, WireFrame, CONTROL_QUEUE_CAPACITY, HANDSHAKE_TIMEOUT,
        HEARTBEAT_INTERVAL, HEARTBEAT_TIMEOUT, MAX_CALLBACKS, MAX_PENDING_REQUESTS,
        MAX_SUBSCRIPTIONS, REQUEST_TIMEOUT, STREAM_EVENT_CAPACITY, STREAM_QUEUE_CAPACITY, VERSION,
        WRITE_TIMEOUT,
    },
    transport::{BoxedDesktopStream, EndpointAddress},
};

#[derive(Clone)]
pub struct BootstrapSpec {
    pub endpoint: EndpointAddress,
    pub target_id: String,
    pub host: HostCapabilities,
    pub ticket: Secret,
}

impl BootstrapSpec {
    pub fn validate(&self) -> Result<(), ClientError> {
        super::contract::validate_id("target_id", &self.target_id, "target", 8)?;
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

async fn bounded_bootstrap(provider: &dyn BootstrapProvider) -> Result<BootstrapSpec, ClientError> {
    bounded_bootstrap_with_timeout(provider, PROVIDER_BOOTSTRAP_TIMEOUT).await
}

async fn bounded_bootstrap_with_timeout(
    provider: &dyn BootstrapProvider,
    deadline: Duration,
) -> Result<BootstrapSpec, ClientError> {
    timeout(deadline, provider.bootstrap())
        .await
        .map_err(|_| ClientError::Timeout)?
}

#[async_trait]
pub trait CallbackHandler: Send + Sync {
    async fn handle(
        &self,
        name: &str,
        payload: Option<Value>,
    ) -> Result<Option<Value>, ProtocolError>;
}

#[derive(Debug, Default)]
pub struct RejectingCallbackHandler;

#[async_trait]
impl CallbackHandler for RejectingCallbackHandler {
    async fn handle(
        &self,
        _name: &str,
        _payload: Option<Value>,
    ) -> Result<Option<Value>, ProtocolError> {
        Err(ProtocolError {
            code: ErrorCode::Unsupported,
            message: "desktop native callback is unsupported".to_owned(),
            retryable: false,
            stale: false,
        })
    }
}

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
    fn from_binding(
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

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SubscribePayload {
    #[serde(default, skip_serializing_if = "is_zero_u64")]
    pub cursor: u64,
    #[serde(default, skip_serializing_if = "is_zero_usize")]
    pub snapshot_limit: usize,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub workspace_id: String,
}

fn is_zero_u64(value: &u64) -> bool {
    *value == 0
}

fn is_zero_usize(value: &usize) -> bool {
    *value == 0
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct EventBatchPayload {
    #[serde(default)]
    pub snapshot: bool,
    #[serde(default)]
    pub resync: bool,
    #[serde(default)]
    pub first_sequence: u64,
    #[serde(default)]
    pub last_sequence: u64,
    pub latest_sequence: u64,
    pub events: Vec<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub state: Option<Value>,
    #[serde(default)]
    pub state_truncated: bool,
}

fn resume_cursor_after_batch(current: u64, payload: &EventBatchPayload) -> u64 {
    // The stream head can be ahead of the delivered chunk. Resume from the
    // last delivered event, except for empty authoritative snapshots.
    let delivered = if payload.events.is_empty() && (payload.snapshot || payload.resync) {
        payload.latest_sequence
    } else {
        payload.last_sequence
    };
    current.max(delivered)
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct GapPayload {
    pub reason: String,
    #[serde(default)]
    pub requested_sequence: u64,
    #[serde(default)]
    pub dropped_sequence: u64,
    #[serde(default)]
    pub oldest_available_sequence: u64,
    pub latest_sequence: u64,
    pub resync_required: bool,
}

#[derive(Debug, Clone, PartialEq)]
pub enum StreamMessage {
    Batch {
        subscription_id: String,
        name: String,
        payload: EventBatchPayload,
    },
    Gap {
        subscription_id: String,
        name: String,
        payload: GapPayload,
        error: Option<ProtocolError>,
    },
}

#[derive(Debug, Clone)]
struct DesiredSubscription {
    id: String,
    name: String,
    payload: SubscribePayload,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ChannelFailure {
    Control,
    Stream,
}

struct ControlChannelState {
    binding: SessionBinding,
    control_tx: mpsc::Sender<WireFrame>,
    pending: Arc<Mutex<HashMap<String, oneshot::Sender<Envelope>>>>,
    callbacks: Arc<dyn CallbackHandler>,
    failure_tx: mpsc::Sender<ChannelFailure>,
    shutdown_rx: watch::Receiver<bool>,
}

struct Session {
    binding: SessionBinding,
    _credential: Secret,
    control_tx: mpsc::Sender<WireFrame>,
    stream_tx: mpsc::Sender<WireFrame>,
    pending: Arc<Mutex<HashMap<String, oneshot::Sender<Envelope>>>>,
    failure_rx: Mutex<mpsc::Receiver<ChannelFailure>>,
    shutdown_tx: watch::Sender<bool>,
}

impl Session {
    async fn connect(
        bootstrap: BootstrapSpec,
        callbacks: Arc<dyn CallbackHandler>,
        events: broadcast::Sender<StreamMessage>,
        desired: Arc<Mutex<HashMap<String, DesiredSubscription>>>,
    ) -> Result<Arc<Self>, ClientError> {
        bootstrap.validate()?;

        let mut control = timeout(HANDSHAKE_TIMEOUT, bootstrap.endpoint.connect())
            .await
            .map_err(|_| ClientError::Timeout)??;

        let hello = Hello {
            supported_versions: vec![VERSION],
            target_id: bootstrap.target_id.clone(),
            host: bootstrap.host,
        };
        hello.validate()?;

        let mut hello_envelope = Envelope::bare(MessageKind::Hello, ChannelRole::Control);
        hello_envelope.target_id.clone_from(&hello.target_id);
        hello_envelope.set_payload(&hello)?;
        let hello_frame = WireFrame::authenticated(&bootstrap.ticket, hello_envelope);

        timeout(
            HANDSHAKE_TIMEOUT,
            write_wire_frame(&mut control, &hello_frame),
        )
        .await
        .map_err(|_| ClientError::Timeout)??;
        let handshake = timeout(HANDSHAKE_TIMEOUT, read_wire_frame(&mut control))
            .await
            .map_err(|_| ClientError::Timeout)??;

        // The server may reject a correctly authenticated bootstrap without
        // issuing any session credential (e.g. capacity or runtime cutover).
        // Preserve the structured reason rather than treating it as a
        // malformed handshake and hiding the backend failure.
        if let Some(error) = handshake.envelope.error.clone() {
            return Err(ClientError::Remote(error));
        }

        if handshake.envelope.kind != MessageKind::Handshake
            || handshake.envelope.channel != ChannelRole::Control
            || handshake.auth().is_empty()
        {
            return Err(ClientError::Protocol(
                "desktop handshake response is invalid".to_owned(),
            ));
        }
        let binding = SessionBinding::from_envelope(&handshake.envelope)?;
        if binding.target_id != bootstrap.target_id {
            return Err(ClientError::Protocol(
                "desktop handshake target changed during connection".to_owned(),
            ));
        }
        let credential = Secret::new(handshake.auth().to_owned())?;

        let mut stream = timeout(HANDSHAKE_TIMEOUT, bootstrap.endpoint.connect())
            .await
            .map_err(|_| ClientError::Timeout)??;
        attach_stream_channel(&mut stream, &binding, &credential).await?;

        Self::from_streams(
            binding, credential, control, stream, callbacks, events, desired,
        )
        .await
    }

    async fn from_streams(
        binding: SessionBinding,
        credential: Secret,
        control: BoxedDesktopStream,
        stream: BoxedDesktopStream,
        callbacks: Arc<dyn CallbackHandler>,
        events: broadcast::Sender<StreamMessage>,
        desired: Arc<Mutex<HashMap<String, DesiredSubscription>>>,
    ) -> Result<Arc<Self>, ClientError> {
        let (control_tx, control_rx) = mpsc::channel(CONTROL_QUEUE_CAPACITY);
        let (stream_tx, stream_rx) = mpsc::channel(STREAM_QUEUE_CAPACITY);
        let (failure_tx, failure_rx) = mpsc::channel(4);
        let (shutdown_tx, shutdown_rx) = watch::channel(false);
        let pending = Arc::new(Mutex::new(HashMap::new()));

        let session = Arc::new(Self {
            binding,
            _credential: credential,
            control_tx,
            stream_tx,
            pending: pending.clone(),
            failure_rx: Mutex::new(failure_rx),
            shutdown_tx,
        });

        spawn_control_channel(
            control,
            control_rx,
            ControlChannelState {
                binding: session.binding.clone(),
                control_tx: session.control_tx.clone(),
                pending,
                callbacks,
                failure_tx: failure_tx.clone(),
                shutdown_rx: shutdown_rx.clone(),
            },
        );
        spawn_stream_channel(
            stream,
            session.binding.clone(),
            stream_rx,
            events,
            desired,
            failure_tx,
            shutdown_rx.clone(),
        );

        spawn_heartbeat(
            session.binding.clone(),
            ChannelRole::Control,
            session.control_tx.clone(),
            shutdown_rx.clone(),
        );
        spawn_heartbeat(
            session.binding.clone(),
            ChannelRole::Stream,
            session.stream_tx.clone(),
            shutdown_rx,
        );

        Ok(session)
    }

    async fn request(
        &self,
        name: &str,
        payload: Option<Value>,
    ) -> Result<Option<Value>, ClientError> {
        let request_id = new_request_id();
        self.request_with_id(&request_id, name, payload).await
    }

    async fn request_with_id(
        &self,
        request_id: &str,
        name: &str,
        payload: Option<Value>,
    ) -> Result<Option<Value>, ClientError> {
        self.request_with_id_and_timeout(request_id, name, payload, REQUEST_TIMEOUT)
            .await
    }

    async fn request_with_id_and_timeout(
        &self,
        request_id: &str,
        name: &str,
        payload: Option<Value>,
        request_timeout: Duration,
    ) -> Result<Option<Value>, ClientError> {
        super::contract::validate_id("request_id", request_id, "req", 8)?;
        if name.trim().is_empty() {
            return Err(ClientError::Protocol(
                "desktop request name is required".to_owned(),
            ));
        }

        let (sender, receiver) = oneshot::channel();
        {
            let mut pending = self.pending.lock().await;
            if pending.len() >= MAX_PENDING_REQUESTS {
                return Err(ClientError::Capacity);
            }
            if pending.insert(request_id.to_owned(), sender).is_some() {
                return Err(ClientError::Protocol(
                    "desktop request is already pending".to_owned(),
                ));
            }
        }

        let mut envelope =
            Envelope::with_binding(MessageKind::Request, ChannelRole::Control, &self.binding);
        envelope.request_id = request_id.to_owned();
        envelope.name = name.to_owned();
        if let Some(payload) = payload {
            envelope.set_payload(&payload)?;
        }

        if self
            .control_tx
            .send(WireFrame::unauthenticated(envelope))
            .await
            .is_err()
        {
            self.pending.lock().await.remove(request_id);
            return Err(ClientError::Disconnected);
        }

        match timeout(request_timeout, receiver).await {
            Ok(Ok(response)) => response_payload(response),
            Ok(Err(_)) => Err(ClientError::Disconnected),
            Err(_) => {
                self.pending.lock().await.remove(request_id);
                let _ = self.cancel(request_id).await;
                Err(ClientError::Timeout)
            }
        }
    }

    async fn cancel(&self, request_id: &str) -> Result<(), ClientError> {
        super::contract::validate_id("request_id", request_id, "req", 8)?;
        self.pending.lock().await.remove(request_id);
        let mut envelope =
            Envelope::with_binding(MessageKind::Cancel, ChannelRole::Control, &self.binding);
        envelope.request_id = request_id.to_owned();
        self.control_tx
            .send(WireFrame::unauthenticated(envelope))
            .await
            .map_err(|_| ClientError::Disconnected)
    }

    async fn subscribe(&self, subscription: &DesiredSubscription) -> Result<(), ClientError> {
        let mut envelope =
            Envelope::with_binding(MessageKind::Subscribe, ChannelRole::Stream, &self.binding);
        envelope.subscription_id.clone_from(&subscription.id);
        envelope.name.clone_from(&subscription.name);
        envelope.set_payload(&subscription.payload)?;
        self.stream_tx
            .send(WireFrame::unauthenticated(envelope))
            .await
            .map_err(|_| ClientError::Disconnected)
    }

    async fn unsubscribe(&self, subscription_id: &str) -> Result<(), ClientError> {
        super::contract::validate_id("subscription_id", subscription_id, "sub", 8)?;
        let mut envelope =
            Envelope::with_binding(MessageKind::Unsubscribe, ChannelRole::Stream, &self.binding);
        envelope.subscription_id = subscription_id.to_owned();
        self.stream_tx
            .send(WireFrame::unauthenticated(envelope))
            .await
            .map_err(|_| ClientError::Disconnected)
    }

    async fn resubscribe(
        &self,
        desired: &Arc<Mutex<HashMap<String, DesiredSubscription>>>,
    ) -> Result<(), ClientError> {
        let values = desired.lock().await.values().cloned().collect::<Vec<_>>();
        if values.len() > MAX_SUBSCRIPTIONS {
            return Err(ClientError::Capacity);
        }
        for subscription in values {
            self.subscribe(&subscription).await?;
        }
        Ok(())
    }

    async fn wait_failure(&self) -> Option<ChannelFailure> {
        self.failure_rx.lock().await.recv().await
    }

    async fn close(&self) {
        let envelope =
            Envelope::with_binding(MessageKind::Close, ChannelRole::Control, &self.binding);
        let _ = self
            .control_tx
            .send(WireFrame::unauthenticated(envelope))
            .await;
        let _ = self.shutdown_tx.send(true);

        let mut pending = self.pending.lock().await;
        for (_, sender) in pending.drain() {
            drop(sender);
        }
    }
}

fn response_payload(response: Envelope) -> Result<Option<Value>, ClientError> {
    if let Some(error) = response.error {
        return Err(ClientError::Remote(error));
    }
    response
        .payload
        .map(|raw| serde_json::from_str(raw.get()).map_err(ClientError::from))
        .transpose()
}

async fn attach_stream_channel<S>(
    stream: &mut S,
    binding: &SessionBinding,
    credential: &Secret,
) -> Result<(), ClientError>
where
    S: AsyncRead + AsyncWrite + Unpin,
{
    let heartbeat = Envelope::with_binding(MessageKind::Heartbeat, ChannelRole::Stream, binding);
    timeout(
        HANDSHAKE_TIMEOUT,
        write_wire_frame(stream, &WireFrame::authenticated(credential, heartbeat)),
    )
    .await
    .map_err(|_| ClientError::Timeout)??;

    let response = timeout(HANDSHAKE_TIMEOUT, read_wire_frame(stream))
        .await
        .map_err(|_| ClientError::Timeout)??;
    if !response.auth().is_empty()
        || response.envelope.kind != MessageKind::Heartbeat
        || response.envelope.channel != ChannelRole::Stream
    {
        return Err(ClientError::Protocol(
            "desktop stream attachment response is invalid".to_owned(),
        ));
    }
    response.envelope.validate_binding(binding)
}

fn spawn_control_channel(
    stream: BoxedDesktopStream,
    outgoing: mpsc::Receiver<WireFrame>,
    state: ControlChannelState,
) {
    let (reader, writer) = tokio::io::split(stream);

    spawn_writer(
        writer,
        outgoing,
        ChannelFailure::Control,
        state.failure_tx.clone(),
        state.shutdown_rx.clone(),
    );

    tokio::spawn(async move {
        let mut reader = reader;
        let mut shutdown_rx = state.shutdown_rx;
        let callback_limit = Arc::new(Semaphore::new(MAX_CALLBACKS));

        loop {
            tokio::select! {
                changed = shutdown_rx.changed() => {
                    if changed.is_err() || *shutdown_rx.borrow() {
                        return;
                    }
                }
                incoming = timeout(HEARTBEAT_TIMEOUT, read_wire_frame(&mut reader)) => {
                    let frame = match incoming {
                        Ok(Ok(frame)) => frame,
                        _ => {
                            let _ = state.failure_tx.try_send(ChannelFailure::Control);
                            return;
                        }
                    };
                    if !frame.auth().is_empty()
                        || frame.envelope.channel != ChannelRole::Control
                        || frame.envelope.validate_binding(&state.binding).is_err()
                    {
                        let _ = state.failure_tx.try_send(ChannelFailure::Control);
                        return;
                    }

                    match frame.envelope.kind {
                        MessageKind::Heartbeat => {}
                        MessageKind::Response => {
                            if let Some(sender) = state.pending.lock().await.remove(&frame.envelope.request_id) {
                                let _ = sender.send(frame.envelope);
                            }
                        }
                        MessageKind::CallbackRequest => {
                            let permit = match callback_limit.clone().try_acquire_owned() {
                                Ok(permit) => permit,
                                Err(_) => {
                                    let response = callback_error_response(
                                        &state.binding,
                                        &frame.envelope,
                                        ProtocolError {
                                            code: ErrorCode::Unavailable,
                                            message: "desktop callback capacity reached".to_owned(),
                                            retryable: true,
                                            stale: false,
                                        },
                                    );
                                    let _ = state.control_tx.try_send(WireFrame::unauthenticated(response));
                                    continue;
                                }
                            };
                            let callback = state.callbacks.clone();
                            let tx = state.control_tx.clone();
                            let request = frame.envelope;
                            let callback_binding = state.binding.clone();
                            tokio::spawn(async move {
                                let _permit = permit;
                                let payload = request
                                    .payload
                                    .as_ref()
                                    .and_then(|raw| serde_json::from_str(raw.get()).ok());
                                let result = callback.handle(&request.name, payload).await;
                                let response = match result {
                                    Ok(payload) => {
                                        let mut response = Envelope::with_binding(
                                            MessageKind::CallbackResponse,
                                            ChannelRole::Control,
                                            &callback_binding,
                                        );
                                        response.request_id.clone_from(&request.request_id);
                                        if let Some(payload) = payload {
                                            if let Err(error) = response.set_payload(&payload) {
                                                response.error = Some(ProtocolError {
                                                    code: ErrorCode::TooLarge,
                                                    message: error.to_string(),
                                                    retryable: false,
                                                    stale: false,
                                                });
                                            }
                                        }
                                        response
                                    }
                                    Err(error) => callback_error_response(
                                        &callback_binding,
                                        &request,
                                        error,
                                    ),
                                };
                                let _ = tx.send(WireFrame::unauthenticated(response)).await;
                            });
                        }
                        MessageKind::Cancel => {
                            if let Some(sender) = state.pending.lock().await.remove(&frame.envelope.request_id) {
                                drop(sender);
                            }
                        }
                        MessageKind::Close => {
                            let _ = state.failure_tx.try_send(ChannelFailure::Control);
                            return;
                        }
                        _ => {
                            let _ = state.failure_tx.try_send(ChannelFailure::Control);
                            return;
                        }
                    }
                }
            }
        }
    });
}

fn callback_error_response(
    binding: &SessionBinding,
    request: &Envelope,
    error: ProtocolError,
) -> Envelope {
    let mut response =
        Envelope::with_binding(MessageKind::CallbackResponse, ChannelRole::Control, binding);
    response.request_id.clone_from(&request.request_id);
    response.error = Some(error);
    response
}

fn spawn_stream_channel(
    stream: BoxedDesktopStream,
    binding: SessionBinding,
    outgoing: mpsc::Receiver<WireFrame>,
    events: broadcast::Sender<StreamMessage>,
    desired: Arc<Mutex<HashMap<String, DesiredSubscription>>>,
    failure_tx: mpsc::Sender<ChannelFailure>,
    shutdown_rx: watch::Receiver<bool>,
) {
    let (reader, writer) = tokio::io::split(stream);

    spawn_writer(
        writer,
        outgoing,
        ChannelFailure::Stream,
        failure_tx.clone(),
        shutdown_rx.clone(),
    );

    tokio::spawn(async move {
        let mut reader = reader;
        let mut shutdown_rx = shutdown_rx;

        loop {
            tokio::select! {
                changed = shutdown_rx.changed() => {
                    if changed.is_err() || *shutdown_rx.borrow() {
                        return;
                    }
                }
                incoming = timeout(HEARTBEAT_TIMEOUT, read_wire_frame(&mut reader)) => {
                    let frame = match incoming {
                        Ok(Ok(frame)) => frame,
                        _ => {
                            let _ = failure_tx.try_send(ChannelFailure::Stream);
                            return;
                        }
                    };
                    if !frame.auth().is_empty()
                        || frame.envelope.channel != ChannelRole::Stream
                        || frame.envelope.validate_binding(&binding).is_err()
                    {
                        let _ = failure_tx.try_send(ChannelFailure::Stream);
                        return;
                    }

                    match frame.envelope.kind {
                        MessageKind::Heartbeat => {}
                        MessageKind::EventBatch => {
                            let payload: EventBatchPayload = match frame.envelope.payload_as() {
                                Ok(payload) => payload,
                                Err(_) => {
                                    let _ = failure_tx.try_send(ChannelFailure::Stream);
                                    return;
                                }
                            };
                            if let Some(subscription) =
                                desired.lock().await.get_mut(&frame.envelope.subscription_id)
                            {
                                subscription.payload.cursor =
                                    resume_cursor_after_batch(subscription.payload.cursor, &payload);
                            }
                            let _ = events.send(StreamMessage::Batch {
                                subscription_id: frame.envelope.subscription_id,
                                name: frame.envelope.name,
                                payload,
                            });
                        }
                        MessageKind::Gap => {
                            let payload = if let Some(raw) = &frame.envelope.payload {
                                match serde_json::from_str(raw.get()) {
                                    Ok(payload) => payload,
                                    Err(_) => {
                                        let _ = failure_tx.try_send(ChannelFailure::Stream);
                                        return;
                                    }
                                }
                            } else {
                                GapPayload {
                                    reason: "protocol_error".to_owned(),
                                    requested_sequence: 0,
                                    dropped_sequence: 0,
                                    oldest_available_sequence: 0,
                                    latest_sequence: 0,
                                    resync_required: true,
                                }
                            };
                            let _ = events.send(StreamMessage::Gap {
                                subscription_id: frame.envelope.subscription_id,
                                name: frame.envelope.name,
                                payload,
                                error: frame.envelope.error,
                            });
                        }
                        _ => {
                            let _ = failure_tx.try_send(ChannelFailure::Stream);
                            return;
                        }
                    }
                }
            }
        }
    });
}

fn spawn_writer<W>(
    mut writer: W,
    mut outgoing: mpsc::Receiver<WireFrame>,
    failure: ChannelFailure,
    failure_tx: mpsc::Sender<ChannelFailure>,
    mut shutdown_rx: watch::Receiver<bool>,
) where
    W: AsyncWrite + Unpin + Send + 'static,
{
    tokio::spawn(async move {
        loop {
            tokio::select! {
                changed = shutdown_rx.changed() => {
                    if changed.is_err() || *shutdown_rx.borrow() {
                        return;
                    }
                }
                frame = outgoing.recv() => {
                    let Some(frame) = frame else {
                        return;
                    };
                    match timeout(WRITE_TIMEOUT, write_wire_frame(&mut writer, &frame)).await {
                        Ok(Ok(())) => {}
                        _ => {
                            let _ = failure_tx.try_send(failure);
                            return;
                        }
                    }
                }
            }
        }
    });
}

fn spawn_heartbeat(
    binding: SessionBinding,
    channel: ChannelRole,
    sender: mpsc::Sender<WireFrame>,
    mut shutdown_rx: watch::Receiver<bool>,
) {
    tokio::spawn(async move {
        loop {
            tokio::select! {
                changed = shutdown_rx.changed() => {
                    if changed.is_err() || *shutdown_rx.borrow() {
                        return;
                    }
                }
                _ = sleep(HEARTBEAT_INTERVAL) => {
                    let envelope = Envelope::with_binding(MessageKind::Heartbeat, channel, &binding);
                    if sender.send(WireFrame::unauthenticated(envelope)).await.is_err() {
                        return;
                    }
                }
            }
        }
    });
}

pub struct DesktopProtocolClient {
    provider: Arc<dyn BootstrapProvider>,
    callbacks: Arc<dyn CallbackHandler>,
    observer: Arc<dyn ConnectionObserver>,
    current: RwLock<Option<Arc<Session>>>,
    desired: Arc<Mutex<HashMap<String, DesiredSubscription>>>,
    events: broadcast::Sender<StreamMessage>,
    shutdown_tx: watch::Sender<bool>,
}

impl DesktopProtocolClient {
    pub fn new(
        provider: Arc<dyn BootstrapProvider>,
        callbacks: Arc<dyn CallbackHandler>,
        observer: Arc<dyn ConnectionObserver>,
    ) -> Arc<Self> {
        let (events, _) = broadcast::channel(STREAM_EVENT_CAPACITY);
        let (shutdown_tx, _) = watch::channel(false);
        Arc::new(Self {
            provider,
            callbacks,
            observer,
            current: RwLock::new(None),
            desired: Arc::new(Mutex::new(HashMap::new())),
            events,
            shutdown_tx,
        })
    }

    pub fn stream_messages(&self) -> broadcast::Receiver<StreamMessage> {
        self.events.subscribe()
    }

    pub async fn copy_subscriptions_from(
        &self,
        source: &DesktopProtocolClient,
    ) -> Result<(), ClientError> {
        let subscriptions = source.desired.lock().await.clone();
        if subscriptions.len() > MAX_SUBSCRIPTIONS {
            return Err(ClientError::Capacity);
        }
        *self.desired.lock().await = subscriptions;
        Ok(())
    }

    pub async fn request(
        &self,
        name: &str,
        payload: Option<Value>,
    ) -> Result<Option<Value>, ClientError> {
        let session = self
            .current
            .read()
            .await
            .clone()
            .ok_or(ClientError::Disconnected)?;
        session.request(name, payload).await
    }

    /// Only trusted native callers may grant an interactive operation a
    /// longer deadline; ordinary Desktop requests continue using 30 seconds.
    pub async fn request_with_timeout(
        &self,
        name: &str,
        payload: Option<Value>,
        request_timeout: Duration,
    ) -> Result<Option<Value>, ClientError> {
        let session = self
            .current
            .read()
            .await
            .clone()
            .ok_or(ClientError::Disconnected)?;
        let request_id = new_request_id();
        session
            .request_with_id_and_timeout(&request_id, name, payload, request_timeout)
            .await
    }

    pub async fn request_with_id(
        &self,
        request_id: &str,
        name: &str,
        payload: Option<Value>,
    ) -> Result<Option<Value>, ClientError> {
        let session = self
            .current
            .read()
            .await
            .clone()
            .ok_or(ClientError::Disconnected)?;
        session.request_with_id(request_id, name, payload).await
    }

    pub async fn cancel(&self, request_id: &str) -> Result<(), ClientError> {
        let session = self
            .current
            .read()
            .await
            .clone()
            .ok_or(ClientError::Disconnected)?;
        session.cancel(request_id).await
    }

    pub async fn subscribe(
        &self,
        name: impl Into<String>,
        payload: SubscribePayload,
    ) -> Result<String, ClientError> {
        let name = name.into();
        if name.trim().is_empty() {
            return Err(ClientError::Protocol(
                "desktop subscription name is required".to_owned(),
            ));
        }

        let subscription = DesiredSubscription {
            id: new_subscription_id(),
            name,
            payload,
        };
        {
            let mut desired = self.desired.lock().await;
            if desired.len() >= MAX_SUBSCRIPTIONS {
                return Err(ClientError::Capacity);
            }
            desired.insert(subscription.id.clone(), subscription.clone());
        }

        if let Some(session) = self.current.read().await.clone() {
            if let Err(error) = session.subscribe(&subscription).await {
                self.desired.lock().await.remove(&subscription.id);
                return Err(error);
            }
        }
        Ok(subscription.id)
    }

    pub async fn unsubscribe(&self, subscription_id: &str) -> Result<(), ClientError> {
        let existed = self.desired.lock().await.remove(subscription_id).is_some();
        if !existed {
            return Ok(());
        }
        if let Some(session) = self.current.read().await.clone() {
            session.unsubscribe(subscription_id).await?;
        }
        Ok(())
    }

    pub async fn run(self: Arc<Self>) {
        let mut shutdown_rx = self.shutdown_tx.subscribe();
        let mut attempt = 0_u32;
        let mut replacements = 0_u64;
        let mut previous_binding: Option<SessionBinding> = None;

        loop {
            if *shutdown_rx.borrow() {
                self.observer.update(ConnectionSnapshot {
                    phase: ConnectionPhase::Closed,
                    ..ConnectionSnapshot::default()
                });
                return;
            }

            let phase = if attempt == 0 && previous_binding.is_none() {
                ConnectionPhase::Connecting
            } else {
                ConnectionPhase::Reconnecting
            };
            self.observer.update(ConnectionSnapshot {
                phase,
                reconnect_attempt: attempt,
                runtime_replacements: replacements,
                ..ConnectionSnapshot::default()
            });

            let bootstrap = tokio::select! {
                changed = shutdown_rx.changed() => {
                    if changed.is_err() || *shutdown_rx.borrow() {
                        continue;
                    }
                    continue;
                }
                result = bounded_bootstrap(self.provider.as_ref()) => result,
            };

            let session = match bootstrap {
                Ok(spec) => {
                    Session::connect(
                        spec,
                        self.callbacks.clone(),
                        self.events.clone(),
                        self.desired.clone(),
                    )
                    .await
                }
                Err(error) => Err(error),
            };

            match session {
                Ok(session) => {
                    if let Some(previous) = &previous_binding {
                        if previous.runtime_id != session.binding.runtime_id
                            || previous.run_id != session.binding.run_id
                            || previous.target_id != session.binding.target_id
                        {
                            replacements += 1;
                        }
                    }
                    previous_binding = Some(session.binding.clone());

                    if let Err(error) = session.resubscribe(&self.desired).await {
                        session.close().await;
                        self.observer.update(ConnectionSnapshot {
                            phase: ConnectionPhase::Degraded,
                            reconnect_attempt: attempt,
                            runtime_replacements: replacements,
                            reason: Some(reason_for_error(&error)),
                            ..ConnectionSnapshot::default()
                        });
                    } else {
                        *self.current.write().await = Some(session.clone());
                        attempt = 0;
                        self.observer.update(ConnectionSnapshot::from_binding(
                            ConnectionPhase::Connected,
                            &session.binding,
                            attempt,
                            replacements,
                        ));

                        let failure = tokio::select! {
                            changed = shutdown_rx.changed() => {
                                if changed.is_err() || *shutdown_rx.borrow() {
                                    session.close().await;
                                    *self.current.write().await = None;
                                    continue;
                                }
                                None
                            }
                            failure = session.wait_failure() => failure,
                        };

                        *self.current.write().await = None;
                        session.close().await;
                        if failure.is_some() {
                            self.observer.update(ConnectionSnapshot {
                                phase: ConnectionPhase::Reconnecting,
                                reconnect_attempt: 1,
                                runtime_replacements: replacements,
                                reason: Some(ConnectionReason::TransportLost),
                                ..ConnectionSnapshot::default()
                            });
                        }
                    }
                }
                Err(error) => {
                    self.observer.update(ConnectionSnapshot {
                        phase: ConnectionPhase::Reconnecting,
                        reconnect_attempt: attempt.saturating_add(1),
                        runtime_replacements: replacements,
                        reason: Some(reason_for_error(&error)),
                        ..ConnectionSnapshot::default()
                    });
                }
            }

            attempt = attempt.saturating_add(1);
            let delay = reconnect_delay(attempt);
            tokio::select! {
                _ = sleep(delay) => {}
                changed = shutdown_rx.changed() => {
                    if changed.is_err() || *shutdown_rx.borrow() {
                        continue;
                    }
                }
            }
        }
    }

    pub async fn close(&self) {
        let _ = self.shutdown_tx.send(true);
        if let Some(session) = self.current.write().await.take() {
            session.close().await;
        }
        self.observer.update(ConnectionSnapshot {
            phase: ConnectionPhase::Closed,
            ..ConnectionSnapshot::default()
        });
    }
}

fn reconnect_delay(attempt: u32) -> Duration {
    let exponent = attempt.saturating_sub(1).min(5);
    Duration::from_millis((250_u64 << exponent).min(5_000))
}

fn reason_for_error(error: &ClientError) -> ConnectionReason {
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
    use std::sync::atomic::{AtomicUsize, Ordering};

    use tokio::net::TcpListener;

    use super::*;
    use crate::protocol::contract::{raw_payload, SurfaceCapabilities};

    const RUNTIME_ONE: &str = "inst_0123456789abcdef0123456789abcdef";
    const RUNTIME_TWO: &str = "inst_fedcba9876543210fedcba9876543210";
    const RUN_ONE: &str = "run_0123456789abcdef";
    const RUN_TWO: &str = "run_fedcba9876543210";
    const TARGET: &str = "target_0123456789abcdef";
    const SESSION_ONE: &str = "dsk_0123456789abcdef";
    const SESSION_TWO: &str = "dsk_fedcba9876543210";
    const PROFILE: &str = "profile_0123456789abcdef";

    #[test]
    fn reconnect_cursor_keeps_undelivered_batch_chunks_replayable() {
        let mut batch = EventBatchPayload {
            snapshot: true,
            resync: false,
            first_sequence: 1,
            last_sequence: 32,
            latest_sequence: 96,
            events: vec![serde_json::json!({"sequence": 32})],
            state: None,
            state_truncated: false,
        };
        assert_eq!(resume_cursor_after_batch(0, &batch), 32);
        batch.snapshot = false;
        batch.first_sequence = 33;
        batch.last_sequence = 64;
        assert_eq!(resume_cursor_after_batch(32, &batch), 64);
        batch.events.clear();
        batch.last_sequence = 0;
        assert_eq!(resume_cursor_after_batch(64, &batch), 64);
        batch.snapshot = true;
        assert_eq!(resume_cursor_after_batch(64, &batch), 96);
    }

    #[derive(Clone)]
    struct TestProvider {
        endpoint: EndpointAddress,
        calls: Arc<AtomicUsize>,
    }

    #[async_trait]
    impl BootstrapProvider for TestProvider {
        async fn bootstrap(&self) -> Result<BootstrapSpec, ClientError> {
            let call = self.calls.fetch_add(1, Ordering::SeqCst);
            Ok(BootstrapSpec {
                endpoint: self.endpoint.clone(),
                target_id: TARGET.to_owned(),
                host: HostCapabilities {
                    engine: "test".to_owned(),
                    profile_id: PROFILE.to_owned(),
                    profile_ready: true,
                    native_notifications: false,
                    max_surfaces: 4,
                    surface: SurfaceCapabilities {
                        navigate: true,
                        evaluate: true,
                        close: true,
                        focus: true,
                        visibility: true,
                        liveness: true,
                    },
                },
                ticket: Secret::new(format!("desktop_bootstrap_test_{call}"))?,
            })
        }
    }

    struct StalledBootstrap;

    #[async_trait]
    impl BootstrapProvider for StalledBootstrap {
        async fn bootstrap(&self) -> Result<BootstrapSpec, ClientError> {
            std::future::pending().await
        }
    }

    #[tokio::test]
    async fn stalled_bootstrap_expires_and_allows_reconnect_loop_to_retry() {
        let result =
            bounded_bootstrap_with_timeout(&StalledBootstrap, Duration::from_millis(10)).await;
        assert!(matches!(result, Err(ClientError::Timeout)));
    }

    struct EchoCallback;

    #[async_trait]
    impl CallbackHandler for EchoCallback {
        async fn handle(
            &self,
            name: &str,
            payload: Option<Value>,
        ) -> Result<Option<Value>, ProtocolError> {
            assert_eq!(name, "surface.focus");
            Ok(payload)
        }
    }

    #[derive(Default)]
    struct RecordingObserver {
        snapshots: std::sync::Mutex<Vec<ConnectionSnapshot>>,
    }

    impl ConnectionObserver for RecordingObserver {
        fn update(&self, snapshot: ConnectionSnapshot) {
            self.snapshots.lock().unwrap().push(snapshot);
        }
    }

    fn binding(runtime: &str, run: &str, session: &str) -> SessionBinding {
        SessionBinding {
            version: VERSION,
            runtime_id: runtime.to_owned(),
            run_id: run.to_owned(),
            target_id: TARGET.to_owned(),
            session_id: session.to_owned(),
        }
    }

    async fn accept_handshake(
        listener: &TcpListener,
        binding: &SessionBinding,
        expected_ticket: &str,
    ) -> (BoxedDesktopStream, BoxedDesktopStream) {
        let (mut control, _) = listener.accept().await.unwrap();
        let hello = read_wire_frame(&mut control).await.unwrap();
        assert_eq!(hello.envelope.kind, MessageKind::Hello);
        assert_eq!(hello.auth(), expected_ticket);
        let parsed: Hello = hello.envelope.payload_as().unwrap();
        assert!(parsed.supported_versions.contains(&VERSION));

        let response =
            Envelope::with_binding(MessageKind::Handshake, ChannelRole::Control, binding);
        response.validate().unwrap();
        write_wire_frame(
            &mut control,
            &WireFrame::authenticated(
                &Secret::new("desktop_session_test_secret").unwrap(),
                response,
            ),
        )
        .await
        .unwrap();

        let (mut stream, _) = listener.accept().await.unwrap();
        let attach = read_wire_frame(&mut stream).await.unwrap();
        assert_eq!(attach.auth(), "desktop_session_test_secret");
        assert_eq!(attach.envelope.kind, MessageKind::Heartbeat);
        attach.envelope.validate_binding(binding).unwrap();
        write_wire_frame(
            &mut stream,
            &WireFrame::unauthenticated(Envelope::with_binding(
                MessageKind::Heartbeat,
                ChannelRole::Stream,
                binding,
            )),
        )
        .await
        .unwrap();

        (Box::pin(control), Box::pin(stream))
    }

    #[tokio::test]
    async fn request_callback_and_stream_use_independent_channels() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server_binding = binding(RUNTIME_ONE, RUN_ONE, SESSION_ONE);

        let server = tokio::spawn({
            let server_binding = server_binding.clone();
            async move {
                let (mut control, mut stream) =
                    accept_handshake(&listener, &server_binding, "desktop_bootstrap_test_0").await;

                let request = read_wire_frame(&mut control).await.unwrap();
                assert_eq!(request.envelope.kind, MessageKind::Request);

                let mut callback = Envelope::with_binding(
                    MessageKind::CallbackRequest,
                    ChannelRole::Control,
                    &server_binding,
                );
                callback.request_id = "req_fedcba9876543210".to_owned();
                callback.name = "surface.focus".to_owned();
                callback.payload =
                    Some(raw_payload(&serde_json::json!({"surface":"main"})).unwrap());
                write_wire_frame(&mut control, &WireFrame::unauthenticated(callback))
                    .await
                    .unwrap();

                for sequence in 1..=300_u64 {
                    let mut batch = Envelope::with_binding(
                        MessageKind::EventBatch,
                        ChannelRole::Stream,
                        &server_binding,
                    );
                    batch.subscription_id = "sub_0123456789abcdef".to_owned();
                    batch.name = "runtime.events".to_owned();
                    batch.payload = Some(
                        raw_payload(&EventBatchPayload {
                            snapshot: false,
                            resync: false,
                            first_sequence: sequence,
                            last_sequence: sequence,
                            latest_sequence: sequence,
                            events: vec![serde_json::json!({"sequence":sequence})],
                            state: None,
                            state_truncated: false,
                        })
                        .unwrap(),
                    );
                    write_wire_frame(&mut stream, &WireFrame::unauthenticated(batch))
                        .await
                        .unwrap();
                }

                let callback_response = read_wire_frame(&mut control).await.unwrap();
                assert_eq!(
                    callback_response.envelope.kind,
                    MessageKind::CallbackResponse
                );

                let mut response = Envelope::with_binding(
                    MessageKind::Response,
                    ChannelRole::Control,
                    &server_binding,
                );
                response.request_id = request.envelope.request_id;
                response.payload = Some(raw_payload(&serde_json::json!({"ready":true})).unwrap());
                write_wire_frame(&mut control, &WireFrame::unauthenticated(response))
                    .await
                    .unwrap();

                sleep(Duration::from_millis(100)).await;
            }
        });

        let provider = Arc::new(TestProvider {
            endpoint: EndpointAddress::WslTcp(address.to_string()),
            calls: Arc::new(AtomicUsize::new(0)),
        });
        let observer = Arc::new(RecordingObserver::default());
        let client = DesktopProtocolClient::new(provider, Arc::new(EchoCallback), observer);
        let run = tokio::spawn(client.clone().run());

        timeout(Duration::from_secs(2), async {
            loop {
                if client.current.read().await.is_some() {
                    break;
                }
                sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap();

        client.desired.lock().await.insert(
            "sub_0123456789abcdef".to_owned(),
            DesiredSubscription {
                id: "sub_0123456789abcdef".to_owned(),
                name: "runtime.events".to_owned(),
                payload: SubscribePayload {
                    cursor: 0,
                    snapshot_limit: 64,
                    workspace_id: String::new(),
                },
            },
        );

        let response = client
            .request(
                "status.overview",
                Some(serde_json::json!({"scope":"runtime"})),
            )
            .await
            .unwrap();
        assert_eq!(response, Some(serde_json::json!({"ready":true})));

        client.close().await;
        run.abort();
        server.await.unwrap();
    }

    #[tokio::test]
    async fn runtime_replacement_rehandshakes_with_backoff() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let first = binding(RUNTIME_ONE, RUN_ONE, SESSION_ONE);
            let (control, stream) =
                accept_handshake(&listener, &first, "desktop_bootstrap_test_0").await;
            drop(control);
            drop(stream);

            let second = binding(RUNTIME_TWO, RUN_TWO, SESSION_TWO);
            let (_control, _stream) =
                accept_handshake(&listener, &second, "desktop_bootstrap_test_1").await;
            sleep(Duration::from_secs(1)).await;
        });

        let calls = Arc::new(AtomicUsize::new(0));
        let observer = Arc::new(RecordingObserver::default());
        let client = DesktopProtocolClient::new(
            Arc::new(TestProvider {
                endpoint: EndpointAddress::WslTcp(address.to_string()),
                calls: calls.clone(),
            }),
            Arc::new(RejectingCallbackHandler),
            observer.clone(),
        );
        let run = tokio::spawn(client.clone().run());

        timeout(Duration::from_secs(4), async {
            loop {
                if observer.snapshots.lock().unwrap().iter().any(|snapshot| {
                    snapshot.phase == ConnectionPhase::Connected
                        && snapshot.runtime_id.as_deref() == Some(RUNTIME_TWO)
                        && snapshot.runtime_replacements == 1
                }) {
                    break;
                }
                sleep(Duration::from_millis(20)).await;
            }
        })
        .await
        .unwrap();

        assert!(calls.load(Ordering::SeqCst) >= 2);
        client.close().await;
        run.abort();
        server.await.unwrap();
    }

    #[test]
    fn backoff_is_bounded() {
        assert_eq!(reconnect_delay(1), Duration::from_millis(250));
        assert_eq!(reconnect_delay(2), Duration::from_millis(500));
        assert_eq!(reconnect_delay(20), Duration::from_secs(5));
    }

    #[test]
    fn connection_snapshot_projection_contains_no_credentials() {
        let snapshot = ConnectionSnapshot::from_binding(
            ConnectionPhase::Connected,
            &binding(RUNTIME_ONE, RUN_ONE, SESSION_ONE),
            0,
            0,
        );
        let encoded = serde_json::to_string(&snapshot).unwrap();
        for forbidden in ["auth", "bootstrap", "credential", "secret", "token"] {
            assert!(
                !encoded.contains(forbidden),
                "safe connection snapshot leaked forbidden field {forbidden}"
            );
        }
    }
}
