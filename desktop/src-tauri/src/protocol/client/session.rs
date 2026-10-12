//! Single bound session: handshake, stream attachment and bounded request state.
//! Control/stream workers remain owned by the parent until their separate extraction.
use super::*;

pub(super) struct Session {
    pub(super) binding: SessionBinding,
    _credential: Secret,
    control_tx: mpsc::Sender<WireFrame>,
    stream_tx: mpsc::Sender<WireFrame>,
    pending: Arc<Mutex<HashMap<String, oneshot::Sender<Envelope>>>>,
    failure_rx: Mutex<mpsc::Receiver<ChannelFailure>>,
    shutdown_tx: watch::Sender<bool>,
}

impl Session {
    pub(super) async fn connect(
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

    pub(super) async fn request(
        &self,
        name: &str,
        payload: Option<Value>,
    ) -> Result<Option<Value>, ClientError> {
        let request_id = new_request_id();
        self.request_with_id(&request_id, name, payload).await
    }

    pub(super) async fn request_with_id(
        &self,
        request_id: &str,
        name: &str,
        payload: Option<Value>,
    ) -> Result<Option<Value>, ClientError> {
        self.request_with_id_and_timeout(request_id, name, payload, REQUEST_TIMEOUT)
            .await
    }

    pub(super) async fn request_with_id_and_timeout(
        &self,
        request_id: &str,
        name: &str,
        payload: Option<Value>,
        request_timeout: Duration,
    ) -> Result<Option<Value>, ClientError> {
        super::super::contract::validate_id("request_id", request_id, "req", 8)?;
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

    pub(super) async fn cancel(&self, request_id: &str) -> Result<(), ClientError> {
        super::super::contract::validate_id("request_id", request_id, "req", 8)?;
        self.pending.lock().await.remove(request_id);
        let mut envelope =
            Envelope::with_binding(MessageKind::Cancel, ChannelRole::Control, &self.binding);
        envelope.request_id = request_id.to_owned();
        self.control_tx
            .send(WireFrame::unauthenticated(envelope))
            .await
            .map_err(|_| ClientError::Disconnected)
    }

    pub(super) async fn subscribe(
        &self,
        subscription: &DesiredSubscription,
    ) -> Result<(), ClientError> {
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

    pub(super) async fn unsubscribe(&self, subscription_id: &str) -> Result<(), ClientError> {
        super::super::contract::validate_id("subscription_id", subscription_id, "sub", 8)?;
        let mut envelope =
            Envelope::with_binding(MessageKind::Unsubscribe, ChannelRole::Stream, &self.binding);
        envelope.subscription_id = subscription_id.to_owned();
        self.stream_tx
            .send(WireFrame::unauthenticated(envelope))
            .await
            .map_err(|_| ClientError::Disconnected)
    }

    pub(super) async fn resubscribe(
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

    pub(super) async fn wait_failure(&self) -> Option<ChannelFailure> {
        self.failure_rx.lock().await.recv().await
    }

    pub(super) async fn close(&self) {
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
