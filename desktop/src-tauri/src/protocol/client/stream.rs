//! Bound stream reader, ordered event forwarding and replay cursor progression.
use super::*;

pub(super) fn spawn_stream_channel(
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

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn ordered_batch_gap_and_resync_preserve_cursor_and_reject_foreign_binding() {
        let binding = SessionBinding {
            version: VERSION,
            runtime_id: "inst_0123456789abcdef0123456789abcdef".to_owned(),
            run_id: "run_0123456789abcdef".to_owned(),
            target_id: "target_0123456789abcdef".to_owned(),
            session_id: "dsk_0123456789abcdef".to_owned(),
        };
        let subscription_id = "sub_0123456789abcdef";
        let (client, mut server) = tokio::io::duplex(16384);
        let (outgoing_tx, outgoing_rx) = mpsc::channel(4);
        let (failure_tx, mut failure_rx) = mpsc::channel(4);
        let (events, mut receiver) = broadcast::channel(8);
        let (shutdown_tx, shutdown_rx) = watch::channel(false);
        let desired = Arc::new(Mutex::new(HashMap::from([(
            subscription_id.to_owned(),
            DesiredSubscription {
                id: subscription_id.to_owned(),
                name: "runtime.events".to_owned(),
                payload: SubscribePayload {
                    cursor: 0,
                    snapshot_limit: 64,
                    workspace_id: String::new(),
                },
            },
        )])));
        spawn_stream_channel(
            Box::pin(client),
            binding.clone(),
            outgoing_rx,
            events,
            desired.clone(),
            failure_tx,
            shutdown_rx,
        );

        let mut batch =
            Envelope::with_binding(MessageKind::EventBatch, ChannelRole::Stream, &binding);
        batch.subscription_id = subscription_id.to_owned();
        batch.name = "runtime.events".to_owned();
        batch
            .set_payload(&EventBatchPayload {
                snapshot: true,
                resync: false,
                first_sequence: 1,
                last_sequence: 4,
                latest_sequence: 20,
                events: vec![serde_json::json!({"sequence":4})],
                state: None,
                state_truncated: false,
            })
            .unwrap();
        write_wire_frame(&mut server, &WireFrame::unauthenticated(batch))
            .await
            .unwrap();
        assert!(matches!(
            timeout(Duration::from_secs(1), receiver.recv())
                .await
                .unwrap()
                .unwrap(),
            StreamMessage::Batch { .. }
        ));
        assert_eq!(desired.lock().await[subscription_id].payload.cursor, 4);

        let mut gap = Envelope::with_binding(MessageKind::Gap, ChannelRole::Stream, &binding);
        gap.subscription_id = subscription_id.to_owned();
        gap.name = "runtime.events".to_owned();
        gap.set_payload(&GapPayload {
            reason: "overflow".to_owned(),
            requested_sequence: 4,
            dropped_sequence: 5,
            oldest_available_sequence: 10,
            latest_sequence: 20,
            resync_required: true,
        })
        .unwrap();
        write_wire_frame(&mut server, &WireFrame::unauthenticated(gap))
            .await
            .unwrap();
        assert!(matches!(
            timeout(Duration::from_secs(1), receiver.recv())
                .await
                .unwrap()
                .unwrap(),
            StreamMessage::Gap { .. }
        ));
        assert_eq!(desired.lock().await[subscription_id].payload.cursor, 4);

        let mut resync =
            Envelope::with_binding(MessageKind::EventBatch, ChannelRole::Stream, &binding);
        resync.subscription_id = subscription_id.to_owned();
        resync.name = "runtime.events".to_owned();
        resync
            .set_payload(&EventBatchPayload {
                snapshot: true,
                resync: true,
                first_sequence: 0,
                last_sequence: 0,
                latest_sequence: 20,
                events: vec![],
                state: None,
                state_truncated: false,
            })
            .unwrap();
        write_wire_frame(&mut server, &WireFrame::unauthenticated(resync))
            .await
            .unwrap();
        assert!(matches!(
            timeout(Duration::from_secs(1), receiver.recv())
                .await
                .unwrap()
                .unwrap(),
            StreamMessage::Batch { .. }
        ));
        assert_eq!(desired.lock().await[subscription_id].payload.cursor, 20);

        let mut foreign =
            Envelope::with_binding(MessageKind::Heartbeat, ChannelRole::Stream, &binding);
        foreign.run_id = "run_fedcba9876543210".to_owned();
        write_wire_frame(&mut server, &WireFrame::unauthenticated(foreign))
            .await
            .unwrap();
        assert_eq!(
            timeout(Duration::from_secs(1), failure_rx.recv())
                .await
                .unwrap(),
            Some(ChannelFailure::Stream)
        );
        let _ = shutdown_tx.send(true);
        drop(outgoing_tx);
    }
}
