//! Single DesktopProtocolClient reconnect loop and atomic session cutover.
use super::*;

impl DesktopProtocolClient {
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

                    // OpenAI projections were invalidated on disconnect. Preserve
                    // cursors for event feeds, but force authoritative snapshots
                    // for the native agent and surface read models.
                    subscriptions::reset_openai_snapshot_cursors(&mut *self.desired.lock().await);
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

pub(super) fn reconnect_delay(attempt: u32) -> Duration {
    let exponent = attempt.saturating_sub(1).min(5);
    Duration::from_millis((250_u64 << exponent).min(5_000))
}
