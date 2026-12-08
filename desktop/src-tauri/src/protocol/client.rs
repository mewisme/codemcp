use std::{collections::HashMap, sync::Arc, time::Duration};

mod bootstrap;
mod callbacks;
mod control;
mod heartbeat;
mod reconnect;
mod session;
mod snapshot;
mod stream;
mod subscriptions;
mod writer;

use bootstrap::bounded_bootstrap;
#[cfg(test)]
use bootstrap::bounded_bootstrap_with_timeout;
pub use bootstrap::{BootstrapProvider, BootstrapSpec};
use callbacks::dispatch_callback;
pub use callbacks::{CallbackHandler, RejectingCallbackHandler};
use control::{spawn_control_channel, ControlChannelState};
use heartbeat::spawn_heartbeat;
#[cfg(test)]
use reconnect::reconnect_delay;
use session::Session;
use snapshot::reason_for_error;
pub use snapshot::{
    ConnectionObserver, ConnectionPhase, ConnectionReason, ConnectionSnapshot,
    ConnectionStateStore, NoopConnectionObserver,
};
use stream::spawn_stream_channel;
use subscriptions::{resume_cursor_after_batch, DesiredSubscription};
pub use subscriptions::{EventBatchPayload, GapPayload, StreamMessage, SubscribePayload};
use writer::{spawn_writer, ChannelFailure};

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

    /// Like `request_with_timeout`, for callers that must cancel by id.
    pub async fn request_with_id_and_timeout(
        &self,
        request_id: &str,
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
        session
            .request_with_id_and_timeout(request_id, name, payload, request_timeout)
            .await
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
                        keyboard: true,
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

    #[tokio::test]
    async fn closing_during_stalled_bootstrap_cancels_the_only_reconnect_loop() {
        let observer = Arc::new(RecordingObserver::default());
        let client = DesktopProtocolClient::new(
            Arc::new(StalledBootstrap),
            Arc::new(RejectingCallbackHandler),
            observer.clone(),
        );
        let running = tokio::spawn(client.clone().run());
        timeout(Duration::from_secs(1), async {
            loop {
                if observer
                    .snapshots
                    .lock()
                    .unwrap()
                    .iter()
                    .any(|state| state.phase == ConnectionPhase::Connecting)
                {
                    break;
                }
                sleep(Duration::from_millis(5)).await;
            }
        })
        .await
        .unwrap();

        timeout(Duration::from_secs(1), client.close())
            .await
            .expect("shutdown must not wait on a stalled provider");
        timeout(Duration::from_secs(1), running)
            .await
            .expect("reconnect loop must stop when shutdown is signaled")
            .unwrap();

        assert!(client.current.read().await.is_none());
        let snapshots = observer.snapshots.lock().unwrap();
        assert_eq!(snapshots.last().unwrap().phase, ConnectionPhase::Closed);
        assert!(!snapshots
            .iter()
            .any(|state| state.phase == ConnectionPhase::Connected));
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
