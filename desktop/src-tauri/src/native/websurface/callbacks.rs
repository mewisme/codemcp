//! Allowlisted runtime callback dispatcher. Never expose a generic
//! method name to Tauri or untrusted WebView content.
use super::*;
use std::sync::RwLock;

// A callback binding belongs to one Desktop protocol client, not merely to a
// runtime ID. Cutover revokes the old binding before activating its successor.
// Holding the guard through native I/O fences queued spawn_blocking workers.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum CallbackLeaseState {
    Pending,
    Active,
    Revoked,
}

pub struct RuntimeCallbackLease {
    state: RwLock<CallbackLeaseState>,
}

impl RuntimeCallbackLease {
    pub(super) fn new(active: bool) -> Arc<Self> {
        Arc::new(Self {
            state: RwLock::new(if active {
                CallbackLeaseState::Active
            } else {
                CallbackLeaseState::Pending
            }),
        })
    }

    pub fn activate(&self) {
        if let Ok(mut state) = self.state.write() {
            if *state == CallbackLeaseState::Pending {
                *state = CallbackLeaseState::Active;
            }
        }
    }

    pub fn deactivate(&self) {
        if let Ok(mut state) = self.state.write() {
            *state = CallbackLeaseState::Revoked;
        }
    }

    fn require_active(&self) -> Result<(), ProtocolError> {
        let state = self.state.read().map_err(|_| {
            callback_error(
                ErrorCode::Internal,
                "Desktop callback lease lock is unavailable",
                false,
            )
        })?;
        if *state != CallbackLeaseState::Active {
            return Err(callback_error(
                ErrorCode::Unavailable,
                "Desktop callback belongs to an inactive session",
                false,
            ));
        }
        Ok(())
    }

    fn dispatch<T>(
        &self,
        operation: impl FnOnce() -> Result<T, ProtocolError>,
    ) -> Result<T, ProtocolError> {
        let state = self.state.read().map_err(|_| {
            callback_error(
                ErrorCode::Internal,
                "Desktop callback lease lock is unavailable",
                false,
            )
        })?;
        if *state != CallbackLeaseState::Active {
            return Err(callback_error(
                ErrorCode::Unavailable,
                "Desktop callback belongs to an inactive session",
                false,
            ));
        }
        operation()
    }
}

pub(super) struct RuntimeSurfaceCallbacks {
    pub(super) host: Arc<DesktopSurfaceHost>,
    pub(super) runtime_id: String,
    pub(super) lease: Arc<RuntimeCallbackLease>,
    pub(super) workers: Arc<tokio::sync::Semaphore>,
}

impl RuntimeSurfaceCallbacks {
    async fn dispatch<T, F>(&self, operation: F) -> Result<T, ProtocolError>
    where
        T: Send + 'static,
        F: FnOnce() -> Result<T, ProtocolError> + Send + 'static,
    {
        // A callback submitted during candidate bootstrap must fail now,
        // not sit in spawn_blocking's queue and replay after cutover.
        // The worker checks the lease again to fence post-enqueue revocation.
        self.lease.require_active()?;
        let lease = self.lease.clone();
        run_native_callback(self.workers.clone(), move || lease.dispatch(operation)).await
    }
}

#[async_trait]
impl CallbackHandler for RuntimeSurfaceCallbacks {
    async fn handle(
        &self,
        name: &str,
        payload: Option<Value>,
    ) -> Result<Option<Value>, ProtocolError> {
        let payload = payload.unwrap_or(Value::Null);
        let response = match name {
            SURFACE_CREATE_CALLBACK => {
                let request = decode_callback_payload(payload)?;
                let host = self.host.clone();
                let runtime_id = self.runtime_id.clone();
                let response = self
                    .dispatch(move || host.create_surface(&runtime_id, request))
                    .await?;
                serde_json::to_value(response)
            }
            SURFACE_NAVIGATE_CALLBACK => {
                let request = decode_callback_payload(payload)?;
                let host = self.host.clone();
                let runtime_id = self.runtime_id.clone();
                self.dispatch(move || host.navigate_surface(&runtime_id, request))
                    .await?;
                Ok(json!({}))
            }
            SURFACE_EVALUATE_CALLBACK => {
                let request = decode_callback_payload(payload)?;
                let host = self.host.clone();
                let runtime_id = self.runtime_id.clone();
                let response = self
                    .dispatch(move || host.evaluate_surface(&runtime_id, request))
                    .await?;
                serde_json::to_value(response)
            }
            SURFACE_KEY_CALLBACK => {
                let request = decode_callback_payload(payload)?;
                let host = self.host.clone();
                let runtime_id = self.runtime_id.clone();
                self.dispatch(move || host.press_key_surface(&runtime_id, request))
                    .await?;
                Ok(json!({}))
            }
            SURFACE_INSERT_TEXT_CALLBACK => {
                let request = decode_callback_payload(payload)?;
                let host = self.host.clone();
                let runtime_id = self.runtime_id.clone();
                self.dispatch(move || host.insert_text_surface(&runtime_id, request))
                    .await?;
                Ok(json!({}))
            }
            SCREENSHOT_OPEN => {
                let request = decode_callback_payload(payload)?;
                let host = self.host.clone();
                let runtime_id = self.runtime_id.clone();
                let response = self
                    .dispatch(move || host.open_screenshot(&runtime_id, request))
                    .await?;
                Ok(response)
            }
            SCREENSHOT_CHUNK => {
                let request = decode_callback_payload(payload)?;
                let host = self.host.clone();
                let runtime_id = self.runtime_id.clone();
                let response = self
                    .dispatch(move || host.screenshot_chunk(&runtime_id, request))
                    .await?;
                Ok(response)
            }
            SCREENSHOT_CLOSE => {
                let request = decode_callback_payload(payload)?;
                let host = self.host.clone();
                let runtime_id = self.runtime_id.clone();
                self.dispatch(move || host.screenshot_close(&runtime_id, request))
                    .await?;
                Ok(json!({}))
            }
            SURFACE_CLOSE_CALLBACK => {
                let request = decode_callback_payload(payload)?;
                let host = self.host.clone();
                let runtime_id = self.runtime_id.clone();
                self.dispatch(move || host.close_surface(&runtime_id, request))
                    .await?;
                Ok(json!({}))
            }
            SURFACE_FOCUS_CALLBACK => {
                let request = decode_callback_payload(payload)?;
                let host = self.host.clone();
                let runtime_id = self.runtime_id.clone();
                self.dispatch(move || host.focus_surface(&runtime_id, request))
                    .await?;
                Ok(json!({}))
            }
            SURFACE_VISIBILITY_CALLBACK => {
                let request = decode_callback_payload(payload)?;
                let host = self.host.clone();
                let runtime_id = self.runtime_id.clone();
                self.dispatch(move || host.set_surface_visibility(&runtime_id, request))
                    .await?;
                Ok(json!({}))
            }
            PROFILE_LOGIN_PREPARE_CALLBACK => {
                let request = decode_callback_payload(payload)?;
                let host = self.host.clone();
                let runtime_id = self.runtime_id.clone();
                let response = self
                    .dispatch(move || host.prepare_login(&runtime_id, request))
                    .await?;
                serde_json::to_value(response)
            }
            PROFILE_LOGIN_VERIFY_CALLBACK => {
                let request = decode_callback_payload(payload)?;
                let host = self.host.clone();
                let runtime_id = self.runtime_id.clone();
                let response = self
                    .dispatch(move || host.verify_login(&runtime_id, request))
                    .await?;
                serde_json::to_value(response)
            }
            PROFILE_LOGOUT_CALLBACK => {
                let request = decode_callback_payload(payload)?;
                let host = self.host.clone();
                let response = self.dispatch(move || host.logout_profile(request)).await?;
                serde_json::to_value(response)
            }
            _ => {
                return Err(callback_error(
                    ErrorCode::Unsupported,
                    "desktop native callback is unsupported",
                    false,
                ))
            }
        }
        .map_err(|_| {
            callback_error(
                ErrorCode::Internal,
                "Desktop callback response could not be encoded",
                false,
            )
        })?;
        Ok(Some(response))
    }
}

async fn run_native_callback<T, F>(
    workers: Arc<tokio::sync::Semaphore>,
    operation: F,
) -> Result<T, ProtocolError>
where
    T: Send + 'static,
    F: FnOnce() -> Result<T, ProtocolError> + Send + 'static,
{
    // Native WebView2 may ignore async task cancellation. Hold the permit
    // within the blocking worker, so a cancelled callback cannot silently
    // spawn an unbounded number of concurrent native operations.
    let permit = workers.try_acquire_owned().map_err(|_| {
        callback_error(
            ErrorCode::Unavailable,
            "Desktop native callback workers are busy",
            true,
        )
    })?;
    tokio::task::spawn_blocking(move || {
        let _permit = permit;
        operation()
    })
    .await
    .map_err(|_| {
        callback_error(
            ErrorCode::Internal,
            "Desktop native callback worker failed",
            false,
        )
    })?
}

fn decode_callback_payload<T: DeserializeOwned>(payload: Value) -> Result<T, ProtocolError> {
    serde_json::from_value(payload).map_err(|_| {
        callback_error(
            ErrorCode::InvalidArgument,
            "Desktop callback payload is invalid",
            false,
        )
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn revoked_callback_lease_is_terminal_even_after_reactivation_attempt() {
        let lease = RuntimeCallbackLease::new(false);
        assert!(lease.dispatch(|| Ok(())).is_err());
        lease.activate();
        lease.dispatch(|| Ok(())).unwrap();
        lease.deactivate();
        assert!(lease.dispatch(|| Ok(())).is_err());
        lease.activate();
        assert!(lease.dispatch(|| Ok(())).is_err());
    }

    #[test]
    fn revocation_drains_a_running_native_callback_before_disabling_the_client() {
        let lease = RuntimeCallbackLease::new(true);
        let entered = Arc::new(std::sync::Barrier::new(2));
        let resume = Arc::new(std::sync::Barrier::new(2));
        let worker_lease = lease.clone();
        let on_enter = entered.clone();
        let on_resume = resume.clone();
        let worker = std::thread::spawn(move || {
            worker_lease.dispatch(|| {
                on_enter.wait();
                on_resume.wait();
                Ok(())
            })
        });
        entered.wait();
        assert!(
            lease.state.try_write().is_err(),
            "native callback did not hold its lease"
        );
        let revoker = lease.clone();
        let (completed_tx, completed_rx) = std::sync::mpsc::channel();
        let revoke = std::thread::spawn(move || {
            revoker.deactivate();
            completed_tx.send(()).unwrap();
        });
        assert!(
            completed_rx.try_recv().is_err(),
            "lease revoked while a native callback was active"
        );
        resume.wait();
        worker.join().unwrap().unwrap();
        revoke.join().unwrap();
        assert!(lease.dispatch(|| Ok(())).is_err());
    }

    #[tokio::test]
    async fn cancelled_native_callback_retains_its_worker_permit_until_it_exits() {
        let workers = Arc::new(tokio::sync::Semaphore::new(1));
        let (entered_tx, entered_rx) = tokio::sync::oneshot::channel();
        let (resume_tx, resume_rx) = std::sync::mpsc::channel();
        let running = workers.clone();
        let pending = tokio::spawn(async move {
            run_native_callback(running, move || {
                let _ = entered_tx.send(());
                let _ = resume_rx.recv();
                Ok(())
            })
            .await
        });
        entered_rx.await.unwrap();
        pending.abort();
        let err = run_native_callback(workers.clone(), || Ok(()))
            .await
            .unwrap_err();
        assert_eq!(err.code, ErrorCode::Unavailable);
        assert!(err.retryable);
        resume_tx.send(()).unwrap();
        tokio::time::timeout(Duration::from_secs(4), async {
            while workers.available_permits() == 0 {
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap();
        run_native_callback(workers, || Ok(())).await.unwrap();
    }
}
