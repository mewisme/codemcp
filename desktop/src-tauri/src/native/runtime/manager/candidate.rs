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
        self.set_attachment_stage("bootstrapping", Some(&inspected.target_id), None);
        let old_client = self
            .active
            .lock()
            .await
            .as_ref()
            .map(|active| active.client.clone());

        let openai = OpenaiReadModel::default();
        let operator = OperatorReadModel::default();
        let candidate_observer = PublishableConnectionObserver::for_runtime(
            self.connection_state.clone(),
            self.surface_host.clone(),
            inspected.runtime_id.clone(),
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
        let callbacks = self
            .surface_host
            .callback_handler(inspected.runtime_id.clone())?;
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
            self.set_attachment_stage("preparing", Some(&inspected.target_id), None);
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

        let old = {
            let mut active = self.active.lock().await;
            let old = active.take();
            if let Some(old) = &old {
                old.observer.deactivate();
            }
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
            old
        };
        *self.workspace_selection.write().await = None;
        let generation = self.switch_generation.fetch_add(1, Ordering::SeqCst) + 1;
        let surface_rebind_required = old.is_some();
        drop(_cutover_guard);
        if let Some(old) = old {
            self.surface_host.release_runtime(&old.target.runtime_id);
            old.openai_task.abort();
            old.operator_task.abort();
            old.client.close().await;
            old.task.abort();
        }
        *self.last_session_recovery.lock().await = None;
        if let Ok(mut last) = self.last_attach_failure.lock() {
            *last = None;
        }
        self.set_attachment_stage("connected", Some(&destination.target_id), None);

        let target = RuntimeTargetView::from_target(
            &destination,
            Some(destination.target_id.as_str()),
            Some(destination.target_id.as_str()),
        );
        Ok(RuntimeSwitchResult {
            target,
            connection,
            workspace_selection_cleared: true,
            surface_rebind_required,
            switch_generation: generation,
        })
    }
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
