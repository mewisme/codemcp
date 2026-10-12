//! Authenticated control channel reader and pending-response correlation.
use super::*;

pub(super) struct ControlChannelState {
    pub(super) binding: SessionBinding,
    pub(super) control_tx: mpsc::Sender<WireFrame>,
    pub(super) pending: Arc<Mutex<HashMap<String, oneshot::Sender<Envelope>>>>,
    pub(super) callbacks: Arc<dyn CallbackHandler>,
    pub(super) failure_tx: mpsc::Sender<ChannelFailure>,
    pub(super) shutdown_rx: watch::Receiver<bool>,
}

pub(super) fn spawn_control_channel(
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
                            dispatch_callback(
                                frame.envelope,
                                state.binding.clone(),
                                state.callbacks.clone(),
                                state.control_tx.clone(),
                                callback_limit.clone(),
                            );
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
