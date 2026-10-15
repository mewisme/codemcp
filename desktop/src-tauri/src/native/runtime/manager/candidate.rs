//! Candidate bootstrap, preparation validation and atomic runtime cutover.
use super::*;

pub(super) struct ActiveRuntime {
    pub(super) openai: OpenaiReadModel,
    pub(super) openai_task: JoinHandle<()>,
    pub(super) operator: OperatorReadModel,
    pub(super) operator_task: JoinHandle<()>,
    pub(super) target: RuntimeTarget,
    pub(super) client: Arc<DesktopProtocolClient>,
    pub(super) observer: Arc<PublishableConnectionObserver>,
    pub(super) task: JoinHandle<()>,
}

struct CandidateRuntime {
    openai: OpenaiReadModel,
    openai_task: JoinHandle<()>,
    operator: OperatorReadModel,
    operator_task: JoinHandle<()>,
    target: RuntimeTarget,
    client: Arc<DesktopProtocolClient>,
    observer: Arc<PublishableConnectionObserver>,
    task: JoinHandle<()>,
}

impl RuntimeTargetManager {
    pub(super) async fn switch_to_target(
        &self,
        locator: RuntimeTargetLocator,
        inspected: RuntimeTarget,
    ) -> Result<RuntimeSwitchResult, String> {
        let old_client = self
            .active
            .lock()
            .await
            .as_ref()
            .map(|active| active.client.clone());

        let openai = OpenaiReadModel::default();
        let operator = OperatorReadModel::default();
        let (surface_callbacks, callback_lease) = self
            .surface_host
            .staged_callback_handler(inspected.runtime_id.clone())?;
        let candidate_observer = PublishableConnectionObserver::for_runtime(
            self.connection_state.clone(),
            callback_lease,
            openai.clone(),
        );
        let surface_host = self.surface_host.clone();
        let host_engine = self.host_engine.clone();
        let host = Arc::new(move || surface_host.host_capabilities(&host_engine));
        let provider = Arc::new(TargetBootstrapProvider::new(
            self.launcher.clone(),
            locator.clone(),
            inspected.target_id.clone(),
            host,
        ));
        let callbacks = surface_callbacks;
        let callbacks: Arc<dyn crate::protocol::CallbackHandler> =
            if let Some(app) = &self.notification_app {
                Arc::new(NotificationCallbacks::new(
                    app.clone(),
                    callbacks,
                    inspected.target_id.clone(),
                    inspected.runtime_id.clone(),
                    inspected.run_id.clone(),
                ))
            } else {
                callbacks
            };
        let candidate_client =
            DesktopProtocolClient::new(provider, callbacks, candidate_observer.clone());
        for name in ["runtime.managed_agents", "runtime.agent_surfaces"] {
            candidate_client
                .subscribe(
                    name,
                    crate::protocol::SubscribePayload {
                        cursor: 0,
                        snapshot_limit: 256,
                        workspace_id: String::new(),
                    },
                )
                .await
                .map_err(|error| error.to_string())?;
        }
        for name in OPERATOR_STREAMS {
            candidate_client
                .subscribe(
                    *name,
                    crate::protocol::SubscribePayload {
                        cursor: 0,
                        snapshot_limit: 160,
                        workspace_id: String::new(),
                    },
                )
                .await
                .map_err(|error| error.to_string())?;
        }
        // Target cutover resets workspace selection and runtime cursors.
        // All safe Desktop streams were installed above with cursor zero;
        // copying old desired subscriptions would duplicate every stream
        // on each switch and eventually exhaust the Go subscription limit.
        let _ = old_client;
        let openai_task = openai.follow(candidate_client.clone());
        let operator_task = operator.follow(candidate_client.clone());
        let task = tokio::spawn(candidate_client.clone().run());

        let candidate_result = timeout(self.launcher.attachment_timeout(&locator), async {
            let connection = wait_for_candidate(
                &candidate_observer,
                &inspected,
                self.launcher.attachment_timeout(&locator),
            )
            .await?;
            let response = candidate_client
                .request(
                    "desktop.target.prepare",
                    Some(json!({
                        "target_id": inspected.target_id,
                        "run_id": connection.run_id,
                    })),
                )
                .await
                .map_err(|error| error.to_string())?
                .ok_or_else(|| "runtime returned no target switch preparation".to_owned())?;
            let preparation: SwitchPreparation = serde_json::from_value(response)
                .map_err(|_| "runtime returned invalid target switch preparation".to_owned())?;
            preparation.validate_policy()?;
            validate_prepared_destination(&inspected, &connection, &preparation.destination)?;
            Ok::<_, String>((connection, preparation.destination))
        })
        .await
        .map_err(|_| "Desktop target attachment timed out".to_owned())
        .and_then(|result| result);

        let (connection, destination) = match candidate_result {
            Ok(value) => value,
            Err(error) => {
                openai_task.abort();
                operator_task.abort();
                candidate_client.close().await;
                task.abort();
                return Err(error);
            }
        };

        // The switch lock is held only for the atomic target cutover, never
        // during candidate bootstrap, protocol handshakes or prepare IPC.
        let _cutover_guard = self.switch_lock.lock().await;
        let selected = SelectedRuntimeTarget::from_target(&destination);
        if let Err(error) = self.preferences.save_selected(selected) {
            openai_task.abort();
            operator_task.abort();
            candidate_client.close().await;
            task.abort();
            return Err(error);
        }

        let candidate = CandidateRuntime {
            openai,
            openai_task,
            operator,
            operator_task,
            target: destination.clone(),
            client: candidate_client,
            observer: candidate_observer,
            task,
        };

        let (old, surface_rebind_required) = {
            let mut active = self.active.lock().await;
            let old = active.take();
            if let Some(old) = &old {
                old.observer.deactivate();
            }
            let surface_rebind_required = match reconcile_native_cutover(
                &self.surface_host,
                old.as_ref().map(|old| &old.target),
                &candidate.target,
            ) {
                Ok(changed) => changed,
                Err(error) => {
                    // A native controller that failed to close cannot be
                    // adopted by another run. Both sessions lose authority
                    // until a fresh attach retries the quarantined cleanup.
                    drop(active);
                    self.connection_state.replace(ConnectionSnapshot::default());
                    *self.workspace_selection.write().await = None;
                    self.switch_generation.fetch_add(1, Ordering::SeqCst);
                    drop(_cutover_guard);
                    if let Some(old) = old {
                        old.openai_task.abort();
                        old.operator_task.abort();
                        old.client.close().await;
                        old.task.abort();
                    }
                    candidate.openai_task.abort();
                    candidate.operator_task.abort();
                    candidate.client.close().await;
                    candidate.task.abort();
                    return Err(error);
                }
            };
            candidate.observer.activate();
            *active = Some(ActiveRuntime {
                openai: candidate.openai.clone(),
                openai_task: candidate.openai_task,
                operator: candidate.operator.clone(),
                operator_task: candidate.operator_task,
                target: candidate.target.clone(),
                client: candidate.client.clone(),
                observer: candidate.observer.clone(),
                task: candidate.task,
            });
            (old, surface_rebind_required)
        };
        let preserve_workspace = old.is_some() && !surface_rebind_required;
        if !preserve_workspace {
            *self.workspace_selection.write().await = None;
        }
        let generation = self.switch_generation.fetch_add(1, Ordering::SeqCst) + 1;
        drop(_cutover_guard);
        if let Some(old) = old {
            // The old observer is deactivated and browser release was
            // decided under the switch lock. Closing the previous client
            // must not retire surfaces now owned by a newer cutover.
            old.openai_task.abort();
            old.operator_task.abort();
            old.client.close().await;
            old.task.abort();
        }
        *self.last_session_recovery.lock().await = None;
        if let Ok(mut last) = self.last_attach_failure.lock() {
            *last = None;
        }
        if let Ok(mut progress) = self.attachment.lock() {
            *progress = AttachmentProgress::default();
        }

        let target = RuntimeTargetView::from_target(
            &destination,
            Some(destination.target_id.as_str()),
            Some(destination.target_id.as_str()),
        );
        Ok(RuntimeSwitchResult {
            target,
            connection,
            workspace_selection_cleared: !preserve_workspace,
            surface_rebind_required,
            switch_generation: generation,
        })
    }
}

// Call only after revoking the previous client callback lease and while the
// target manager owns the cutover lock. Closing a replaced client afterwards
// must not release its successor's WebView generation.
pub(super) fn reconcile_native_cutover(
    host: &DesktopSurfaceHost,
    previous: Option<&RuntimeTarget>,
    destination: &RuntimeTarget,
) -> Result<bool, String> {
    let changed_incarnation =
        previous.is_some_and(|old| !same_runtime_incarnation(old, destination));
    if let Some(old) = previous.filter(|_| changed_incarnation) {
        let released = if old.runtime_id == destination.runtime_id {
            host.replace_runtime_incarnation(&old.runtime_id)
        } else {
            host.release_runtime(&old.runtime_id)
        };
        if !released {
            return Err(
                "Desktop native controller shutdown is incomplete; retry after cleanup".to_owned(),
            );
        }
    }
    if !host.activate_runtime(&destination.runtime_id) {
        return Err("Desktop runtime still has an unreleased native controller".to_owned());
    }
    Ok(changed_incarnation)
}

pub(super) async fn wait_for_candidate(
    observer: &PublishableConnectionObserver,
    inspected: &RuntimeTarget,
    attach_timeout: Duration,
) -> Result<ConnectionSnapshot, String> {
    timeout(attach_timeout, async {
        loop {
            let snapshot = observer.snapshot();
            if snapshot.phase == ConnectionPhase::Connected {
                if snapshot.target_id.as_deref() != Some(inspected.target_id.as_str())
                    || snapshot.runtime_id.as_deref() != Some(inspected.runtime_id.as_str())
                    || snapshot.run_id.as_deref() != Some(inspected.run_id.as_str())
                {
                    return Err(
                        "Desktop session binding does not match inspected target".to_owned()
                    );
                }
                return Ok(snapshot);
            }
            if matches!(
                snapshot.reason,
                Some(ConnectionReason::IncompatibleProtocol)
                    | Some(ConnectionReason::AuthenticationRejected)
            ) {
                return Err("Desktop target attachment was rejected".to_owned());
            }
            if snapshot.phase == ConnectionPhase::Closed {
                return Err("Desktop target attachment closed unexpectedly".to_owned());
            }
            sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .map_err(|_| "Desktop target attachment timed out".to_owned())?
}

pub(super) fn validate_prepared_destination(
    inspected: &RuntimeTarget,
    connection: &ConnectionSnapshot,
    destination: &RuntimeTarget,
) -> Result<(), String> {
    if destination.target_id != inspected.target_id
        || destination.runtime_id != connection.runtime_id.clone().unwrap_or_default()
        || destination.run_id != connection.run_id.clone().unwrap_or_default()
        || destination.state != RuntimeTargetState::Ready
        || destination.protocol_version != VERSION
    {
        return Err("runtime target changed before Desktop cutover".to_owned());
    }
    Ok(())
}
