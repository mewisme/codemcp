use std::{collections::VecDeque, sync::Arc};

use async_trait::async_trait;
use serde::Deserialize;
use serde_json::{json, Value};
use tauri::AppHandle;
use tauri_plugin_notification::NotificationExt;
use tokio::sync::Mutex;

use crate::protocol::{CallbackHandler, ErrorCode, ProtocolError};

use super::navigation::NavigationIntent;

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
            return Err(error(ErrorCode::InvalidArgument, "invalid native notification"));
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
}

impl NotificationCallbacks {
    pub fn new(
        app: AppHandle,
        delegate: Arc<dyn CallbackHandler>,
        target_id: String,
    ) -> Self {
        Self {
            app,
            delegate,
            delivered: Mutex::new(VecDeque::new()),
            target_id,
        }
    }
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
        let message: GoNotification = serde_json::from_value(payload.unwrap_or(Value::Null))
            .map_err(|_| error(ErrorCode::InvalidArgument, "invalid native notification payload"))?;
        message.validate()?;
        // Native OS actions never mutate Go state: notification actions are
        // only represented by their canonical review/deep-link destinations.
        let mut seen = self.delivered.lock().await;
        if seen.iter().any(|id| id == &message.id) {
            return Ok(Some(json!({"delivered": true})));
        }
        let app = self.app.clone();
        let title = message.title.clone();
        let body = message.body.clone();
        // A failure remains a notification failure. It never executes a
        // request approval or changes runtime state.
        tokio::task::spawn_blocking(move || {
            app.notification().builder().title(title).body(body).show()
        })
        .await
        .map_err(|_| error(ErrorCode::Internal, "native notification delivery failed"))?
        .map_err(|_| error(ErrorCode::Unavailable, "native notification delivery unavailable"))?;
        // Retain the Go-authored destination for the next explicit user
        // navigation; do not automatically bring the app to the foreground.
        if let Some(link) = message.deep_link.and_then(|link| link.intent(Some(self.target_id.clone()))) {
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
}
