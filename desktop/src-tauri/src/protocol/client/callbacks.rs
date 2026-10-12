//! Bounded, runtime-bound native callback dispatch and rejection contract.
use super::*;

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

pub(super) fn dispatch_callback(
    request: Envelope,
    binding: SessionBinding,
    callbacks: Arc<dyn CallbackHandler>,
    control_tx: mpsc::Sender<WireFrame>,
    callback_limit: Arc<Semaphore>,
) {
    let permit = match callback_limit.try_acquire_owned() {
        Ok(permit) => permit,
        Err(_) => {
            let response = callback_error_response(
                &binding,
                &request,
                ProtocolError {
                    code: ErrorCode::Unavailable,
                    message: "desktop callback capacity reached".to_owned(),
                    retryable: true,
                    stale: false,
                },
            );
            let _ = control_tx.try_send(WireFrame::unauthenticated(response));
            return;
        }
    };
    let callback = callbacks.clone();
    let tx = control_tx.clone();
    let callback_binding = binding.clone();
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
            Err(error) => callback_error_response(&callback_binding, &request, error),
        };
        let _ = tx.send(WireFrame::unauthenticated(response)).await;
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    struct EchoCallback;

    #[async_trait]
    impl CallbackHandler for EchoCallback {
        async fn handle(
            &self,
            _name: &str,
            payload: Option<Value>,
        ) -> Result<Option<Value>, ProtocolError> {
            Ok(payload)
        }
    }

    #[tokio::test]
    async fn capacity_rejection_and_success_keep_callback_binding_and_request_id() {
        let binding = SessionBinding {
            version: VERSION,
            runtime_id: "inst_0123456789abcdef0123456789abcdef".to_owned(),
            run_id: "run_0123456789abcdef".to_owned(),
            target_id: "target_0123456789abcdef".to_owned(),
            session_id: "dsk_0123456789abcdef".to_owned(),
        };
        let (tx, mut rx) = mpsc::channel(4);
        let limiter = Arc::new(Semaphore::new(1));
        let held = limiter.clone().acquire_owned().await.unwrap();
        let mut request =
            Envelope::with_binding(MessageKind::CallbackRequest, ChannelRole::Control, &binding);
        request.request_id = "req_0123456789abcdef".to_owned();
        request.name = "surface.focus".to_owned();
        request
            .set_payload(&serde_json::json!({"surface":"main"}))
            .unwrap();

        dispatch_callback(
            request.clone(),
            binding.clone(),
            Arc::new(EchoCallback),
            tx.clone(),
            limiter.clone(),
        );
        let rejected = rx.recv().await.unwrap().envelope;
        rejected.validate_binding(&binding).unwrap();
        assert_eq!(rejected.request_id, request.request_id);
        assert_eq!(rejected.error.unwrap().code, ErrorCode::Unavailable);

        drop(held);
        dispatch_callback(
            request.clone(),
            binding.clone(),
            Arc::new(EchoCallback),
            tx,
            limiter,
        );
        let response = timeout(Duration::from_secs(1), rx.recv())
            .await
            .unwrap()
            .unwrap()
            .envelope;
        response.validate_binding(&binding).unwrap();
        assert_eq!(response.request_id, request.request_id);
        assert_eq!(response.payload_as::<Value>().unwrap()["surface"], "main");
        assert!(response.error.is_none());
    }
}
