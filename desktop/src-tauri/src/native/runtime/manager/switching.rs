//! User-target switching, retry and canonical Go lifecycle readiness.
use super::*;

const START_READY_TIMEOUT: Duration = Duration::from_secs(20);
const TARGET_RETRY_INTERVAL: Duration = Duration::from_millis(250);

impl RuntimeTargetManager {
    pub async fn switch(&self, target_id: &str) -> Result<RuntimeSwitchResult, String> {
        // UI requests must fail promptly instead of sitting behind a cold
        // bootstrap for minutes. The in-flight attach has a single owner.
        let _guard = self
            .attach_lock
            .try_lock()
            .map_err(|_| "Desktop runtime attachment is already in progress".to_owned())?;
        self.set_attachment_stage("inspecting", Some(target_id), None);
        let (locator, target) = self.resolve_target(target_id).await?;
        if target.state != RuntimeTargetState::Ready {
            return Err(format!(
                "runtime target is not ready; canonical state is {:?}",
                target.state
            ));
        }
        if let Some(result) = self.connected_target_result(&target).await {
            self.set_attachment_stage("connected", Some(target_id), None);
            return Ok(result);
        }
        let result = self.switch_to_target(locator, target).await;
        if let Err(error) = &result {
            self.attachment_failed(target_id, "connecting", error);
        }
        result
    }

    pub(super) async fn connected_target_result(
        &self,
        target: &RuntimeTarget,
    ) -> Option<RuntimeSwitchResult> {
        let active = self.active.lock().await;
        let active = active.as_ref()?;
        let connection = active.observer.snapshot();
        if !matches_active_target(&active.target, &connection, target) {
            return None;
        }
        Some(RuntimeSwitchResult {
            target: RuntimeTargetView::from_target(
                target,
                Some(&target.target_id),
                Some(&target.target_id),
            ),
            connection,
            workspace_selection_cleared: false,
            surface_rebind_required: false,
            switch_generation: self.switch_generation.load(Ordering::SeqCst),
        })
    }

    pub async fn retry(&self, target_id: &str) -> Result<RuntimeSwitchResult, String> {
        let _guard = self
            .attach_lock
            .try_lock()
            .map_err(|_| "Desktop runtime attachment is already in progress".to_owned())?;
        self.set_attachment_stage("inspecting", Some(target_id), None);
        let (locator, target) = self.resolve_target(target_id).await?;
        let target = match target.state {
            RuntimeTargetState::Ready => target,
            RuntimeTargetState::Starting | RuntimeTargetState::Upgrading => {
                self.wait_until_ready(&locator, target).await?
            }
            RuntimeTargetState::Unavailable
                if target.diagnostics.iter().any(|issue| issue.retryable) =>
            {
                self.wait_until_ready(&locator, target).await?
            }
            _ => {
                return Err(
                    "runtime target is not retryable; use canonical setup or update".to_owned(),
                )
            }
        };
        let result = self.switch_to_target(locator, target).await;
        if let Err(error) = &result {
            self.attachment_failed(target_id, "connecting", error);
        }
        result
    }

    pub async fn start(&self, target_id: &str) -> Result<RuntimeSwitchResult, String> {
        let _guard = self
            .attach_lock
            .try_lock()
            .map_err(|_| "Desktop runtime attachment is already in progress".to_owned())?;
        self.set_attachment_stage("inspecting", Some(target_id), None);
        let (locator, target) = self.resolve_target(target_id).await?;
        if target.state == RuntimeTargetState::Ready {
            let result = self.switch_to_target(locator, target).await;
            if let Err(error) = &result {
                self.attachment_failed(target_id, "connecting", error);
            }
            return result;
        }
        if !target.lifecycle_allowed(RuntimeLifecycleAction::Up.capability()) {
            return Err(
                "runtime target cannot be started through its canonical lifecycle".to_owned(),
            );
        }
        let started = self
            .launcher
            .lifecycle(&locator, &target, RuntimeLifecycleAction::Up)
            .await
            .map_err(|error| error.to_string())?;
        let ready = self.wait_until_ready(&locator, started).await?;
        let result = self.switch_to_target(locator, ready).await;
        if let Err(error) = &result {
            self.attachment_failed(target_id, "connecting", error);
        }
        result
    }

    pub(super) async fn wait_until_ready(
        &self,
        locator: &RuntimeTargetLocator,
        mut target: RuntimeTarget,
    ) -> Result<RuntimeTarget, String> {
        timeout(START_READY_TIMEOUT, async {
            loop {
                match target.state {
                    RuntimeTargetState::Ready => return Ok(target),
                    RuntimeTargetState::Incompatible => {
                        return Err(
                            "runtime target is incompatible with this Desktop protocol".to_owned()
                        )
                    }
                    RuntimeTargetState::Missing => {
                        return Err("runtime target requires setup before it can start".to_owned())
                    }
                    RuntimeTargetState::Unavailable
                        if target.diagnostics.iter().all(|item| !item.retryable) =>
                    {
                        return Err("runtime target is unavailable".to_owned())
                    }
                    _ => {}
                }
                sleep(TARGET_RETRY_INTERVAL).await;
                target = self
                    .launcher
                    .inspect(locator)
                    .await
                    .map_err(|error| error.to_string())?;
            }
        })
        .await
        .map_err(|_| "runtime target did not become ready in time".to_owned())?
    }
}
