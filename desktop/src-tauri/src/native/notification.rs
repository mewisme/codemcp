use std::{collections::VecDeque, sync::Arc};

use async_trait::async_trait;
use serde::Deserialize;
use serde_json::{json, Value};
use tauri::{AppHandle, Manager};
use tauri_plugin_notification::NotificationExt;
use tokio::sync::Mutex;

use crate::protocol::{
    CallbackHandler, ConnectionPhase, ConnectionSnapshot, ErrorCode, ProtocolError,
};

use super::{navigation::NavigationIntent, state::NativeState};

const NOTIFICATION_SHOW: &str = "notification.show";
const MAX_DELIVERED: usize = 256;

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct GoNotification {
    id: String,
    kind: String,
    title: String,
    body: String,
    #[serde(default)]
    timestamp: String,
    #[serde(default)]
    deep_link: Option<GoNotificationLink>,
    #[serde(default)]
    actions: Vec<Value>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct GoNotificationLink {
    view: String,
    #[serde(default)]
    workspace_id: String,
    #[serde(default)]
    resource_id: String,
}

impl GoNotification {
    fn validate(&self) -> Result<(), ProtocolError> {
        if self.id.trim().is_empty()
            || self.id.len() > 160
            || self.kind.len() > 80
            || self.title.trim().is_empty()
            || self.title.len() > 256
            || self.body.len() > 2048
            || self.timestamp.len() > 64
            || self.actions.len() > 4
            || self
                .deep_link
                .as_ref()
                .is_some_and(|link| link.intent(None).is_none())
        {
            return Err(error(
                ErrorCode::InvalidArgument,
                "invalid native notification",
            ));
        }
        Ok(())
    }
}

impl GoNotificationLink {
    fn intent(&self, target_id: Option<String>) -> Option<NavigationIntent> {
        let route = match self.view.as_str() {
            "approvals" => "/approvals",
            "completions" | "processes" => "/activity",
            _ => return None,
        };
        let intent = NavigationIntent {
            route: route.to_owned(),
            navigation_id: 0,
            target_id,
            workspace_id: (!self.workspace_id.is_empty()).then(|| self.workspace_id.clone()),
            resource_id: (!self.resource_id.is_empty()).then(|| self.resource_id.clone()),
        };
        (self.workspace_id.len() <= 128
            && self.resource_id.len() <= 128
            && self
                .workspace_id
                .bytes()
                .chain(self.resource_id.bytes())
                .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-' | b'.')))
        .then_some(intent)
    }
}

fn error(code: ErrorCode, message: &'static str) -> ProtocolError {
    ProtocolError {
        code,
        message: message.to_owned(),
        retryable: false,
        stale: false,
    }
}

pub struct NotificationCallbacks {
    app: AppHandle,
    delegate: Arc<dyn CallbackHandler>,
    delivered: Mutex<VecDeque<String>>,
    target_id: String,
    runtime_id: String,
    run_id: String,
}

impl NotificationCallbacks {
    pub fn new(
        app: AppHandle,
        delegate: Arc<dyn CallbackHandler>,
        target_id: String,
        runtime_id: String,
        run_id: String,
    ) -> Self {
        Self {
            app,
            delegate,
            delivered: Mutex::new(VecDeque::new()),
            target_id,
            runtime_id,
            run_id,
        }
    }
}

fn is_current_notification_session(
    connection: &ConnectionSnapshot,
    target_id: &str,
    runtime_id: &str,
    run_id: &str,
) -> bool {
    connection.phase == ConnectionPhase::Connected
        && connection.target_id.as_deref() == Some(target_id)
        && connection.runtime_id.as_deref() == Some(runtime_id)
        && connection.run_id.as_deref() == Some(run_id)
}

#[async_trait]
impl CallbackHandler for NotificationCallbacks {
    async fn handle(
        &self,
        name: &str,
        payload: Option<Value>,
    ) -> Result<Option<Value>, ProtocolError> {
        if name != NOTIFICATION_SHOW {
            return self.delegate.handle(name, payload).await;
        }
        let connection = self.app.state::<NativeState>().connection_snapshot();
        if !is_current_notification_session(
            &connection,
            &self.target_id,
            &self.runtime_id,
            &self.run_id,
        ) {
            return Err(ProtocolError {
                code: ErrorCode::StaleSession,
                message: "stale Desktop notification session".to_owned(),
                retryable: false,
                stale: true,
            });
        }
        let message: GoNotification = serde_json::from_value(payload.unwrap_or(Value::Null))
            .map_err(|_| {
                error(
                    ErrorCode::InvalidArgument,
                    "invalid native notification payload",
                )
            })?;
        message.validate()?;
        if !super::notification_preferences::allows(&self.app, &message.kind)
            .map_err(|_| error(ErrorCode::Internal, "notification preferences unavailable"))?
        {
            return Ok(Some(json!({"delivered": false, "suppressed": true})));
        }
        // Native OS actions never mutate Go state: notification actions are
        // only represented by their canonical review/deep-link destinations.
        let mut seen = self.delivered.lock().await;
        if seen.iter().any(|id| id == &message.id) {
            return Ok(Some(json!({"delivered": true})));
        }
        // Recheck after waiting for another notification delivery, because
        // the selected target or run may have changed in the meantime.
        let current = self.app.state::<NativeState>().connection_snapshot();
        if !is_current_notification_session(
            &current,
            &self.target_id,
            &self.runtime_id,
            &self.run_id,
        ) {
            return Err(ProtocolError {
                code: ErrorCode::StaleSession,
                message: "stale Desktop notification session".to_owned(),
                retryable: false,
                stale: true,
            });
        }
        // Recheck the local preference after waiting for the delivery lock;
        // the user may have disabled a category while another toast was queued.
        if !super::notification_preferences::allows(&self.app, &message.kind)
            .map_err(|_| error(ErrorCode::Internal, "notification preferences unavailable"))?
        {
            return Ok(Some(json!({"delivered": false, "suppressed": true})));
        }
        let app = self.app.clone();
        let kind = message.kind.clone();
        let title = message.title.clone();
        let body = message.body.clone();
        // A failure remains a notification failure. It never executes a
        // request approval or changes runtime state.
        let delivered = tokio::task::spawn_blocking(move || -> Result<bool, String> {
            // The executor may start later than this callback's policy check.
            // Recheck directly before touching the host notification API.
            if !super::notification_preferences::allows(&app, &kind)? {
                return Ok(false);
            }
            app.notification()
                .builder()
                .title(title)
                .body(body)
                .show()
                .map_err(|error| error.to_string())?;
            Ok(true)
        })
        .await
        .map_err(|_| error(ErrorCode::Internal, "native notification delivery failed"))?
        .map_err(|_| {
            error(
                ErrorCode::Unavailable,
                "native notification delivery unavailable",
            )
        })?;
        if !delivered {
            return Ok(Some(json!({"delivered": false, "suppressed": true})));
        }
        // Retain the Go-authored destination for the next explicit user
        // navigation; do not automatically bring the app to the foreground.
        if let Some(link) = message
            .deep_link
            .and_then(|link| link.intent(Some(self.target_id.clone())))
        {
            super::navigation::remember_notification(&self.app, link);
        }
        if seen.len() >= MAX_DELIVERED {
            seen.pop_front();
        }
        seen.push_back(message.id);
        Ok(Some(json!({"delivered": true})))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn native_notifications_reject_previous_runtime_run_or_target() {
        let mut connection = ConnectionSnapshot {
            phase: ConnectionPhase::Connected,
            target_id: Some("target_one".to_owned()),
            runtime_id: Some("inst_one".to_owned()),
            run_id: Some("run_one".to_owned()),
            ..ConnectionSnapshot::default()
        };
        assert!(is_current_notification_session(
            &connection,
            "target_one",
            "inst_one",
            "run_one"
        ));
        assert!(!is_current_notification_session(
            &connection,
            "target_two",
            "inst_one",
            "run_one"
        ));
        assert!(!is_current_notification_session(
            &connection,
            "target_one",
            "inst_two",
            "run_one"
        ));
        assert!(!is_current_notification_session(
            &connection,
            "target_one",
            "inst_one",
            "run_two"
        ));
        connection.phase = ConnectionPhase::Reconnecting;
        assert!(!is_current_notification_session(
            &connection,
            "target_one",
            "inst_one",
            "run_one"
        ));
    }

    #[test]
    fn maps_go_owned_notification_destinations_without_executing_actions() {
        for (view, route) in [
            ("approvals", "/approvals"),
            ("processes", "/activity"),
            ("completions", "/activity"),
        ] {
            let link = GoNotificationLink {
                view: view.to_owned(),
                workspace_id: "ws_a".to_owned(),
                resource_id: "req_a".to_owned(),
            };
            let intent = link.intent(Some("target_a".to_owned())).unwrap();
            assert_eq!(intent.route, route);
            assert_eq!(intent.target_id.as_deref(), Some("target_a"));
        }
        assert!(GoNotificationLink {
            view: "bogus".to_owned(),
            workspace_id: String::new(),
            resource_id: String::new(),
        }
        .intent(None)
        .is_none());
    }

    #[test]
    fn rejects_oversized_or_malformed_go_notifications() {
        let mut message = GoNotification {
            id: "pending:approval".into(),
            kind: "approval.pending".into(),
            title: "Review requested".into(),
            body: "Approval required".into(),
            timestamp: String::new(),
            deep_link: None,
            actions: vec![],
        };
        assert!(message.validate().is_ok());
        message.body = "x".repeat(2049);
        assert!(message.validate().is_err());
        message.body.clear();
        message.deep_link = Some(GoNotificationLink {
            view: "approvals".into(),
            workspace_id: "../../unsafe".into(),
            resource_id: String::new(),
        });
        assert!(message.validate().is_err());
    }

    #[test]
    fn decodes_go_launcher_notification_with_approval_actions_without_executing_them() {
        // This is the public Go notification.LauncherNotification JSON schema.
        // Action payloads must never be converted into WebView commands or
        // executed by the Rust native notification callback.
        let message: GoNotification = serde_json::from_value(json!({
            "id": "request:req_a",
            "kind": "approval.pending",
            "title": "Approval required",
            "body": "A tool requires review",
            "timestamp": "2026-10-09T00:00:00Z",
            "deep_link": {
                "view": "approvals",
                "workspace_id": "ws_1",
                "resource_id": "req_a"
            },
            "actions": [
                {"id": "view", "label": "View request", "operation": "request.view", "input": {"ID": "req_a"}},
                {"id": "approve", "label": "Approve", "operation": "request.approve", "input": {"ID": "req_a"}}
            ]
        })).unwrap();
        assert!(message.validate().is_ok());
        assert_eq!(message.actions.len(), 2);
        let destination = message
            .deep_link
            .unwrap()
            .intent(Some("target_1".into()))
            .unwrap();
        assert_eq!(destination.route, "/approvals");
        assert_eq!(destination.target_id.as_deref(), Some("target_1"));
        assert_eq!(destination.resource_id.as_deref(), Some("req_a"));
    }
}
