use std::sync::{
    atomic::{AtomicU64, Ordering},
    Mutex,
};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager, Url};
use tauri_plugin_deep_link::DeepLinkExt;

use super::lifecycle::show_main;

pub const NAVIGATION_EVENT: &str = "desktop:navigate";

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct NavigationIntent {
    pub route: String,
    #[serde(default)]
    pub navigation_id: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workspace_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resource_id: Option<String>,
}

#[derive(Default)]
pub struct NavigationQueue {
    sequence: AtomicU64,
    pending: Mutex<Option<NavigationIntent>>,
    last_notification: Mutex<Option<NavigationIntent>>,
}

impl NavigationQueue {
    fn set(&self, mut intent: NavigationIntent) -> NavigationIntent {
        intent.navigation_id = self
            .sequence
            .fetch_add(1, Ordering::SeqCst)
            .saturating_add(1);
        if let Ok(mut pending) = self.pending.lock() {
            *pending = Some(intent.clone());
        }
        intent
    }

    fn take(&self) -> Option<NavigationIntent> {
        self.pending.lock().ok().and_then(|mut value| value.take())
    }
}

pub fn remember_notification(app: &AppHandle, intent: NavigationIntent) {
    if valid_intent(&intent) {
        if let Ok(mut previous) = app.state::<NavigationQueue>().last_notification.lock() {
            *previous = Some(intent);
        }
    }
}

pub fn open_last_notification(app: &AppHandle) {
    let intent = app
        .state::<NavigationQueue>()
        .last_notification
        .lock()
        .ok()
        .and_then(|value| value.clone());
    if let Some(intent) = intent {
        deliver(app, intent);
    }
}

fn valid_resource(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 128
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-' | b'.'))
}

fn valid_route(value: &str) -> bool {
    matches!(
        value,
        "/home"
            | "/runtime"
            | "/agents"
            | "/approvals"
            | "/workspaces"
            | "/activity"
            | "/settings"
            | "/upstream"
            | "/integrations"
            | "/openai-admin"
    )
}

fn valid_intent(intent: &NavigationIntent) -> bool {
    valid_route(&intent.route)
        && intent.target_id.as_deref().is_none_or(valid_resource)
        && intent.workspace_id.as_deref().is_none_or(valid_resource)
        && intent.resource_id.as_deref().is_none_or(valid_resource)
}

pub fn parse_url(url: &Url) -> Result<NavigationIntent, String> {
    if url.scheme() != "codemcp" || url.host_str() != Some("desktop") {
        return Err("unsupported Desktop navigation scheme or host".to_owned());
    }
    let path = url.path().trim_end_matches('/');
    // Setup is hosted as the Settings dashboard in the Desktop router.
    let route = if path == "/setup" { "/settings" } else { path };
    let mut intent = NavigationIntent {
        route: route.to_owned(),
        navigation_id: 0,
        target_id: None,
        workspace_id: None,
        resource_id: None,
    };
    for (key, value) in url.query_pairs() {
        let slot = match key.as_ref() {
            "target_id" => &mut intent.target_id,
            "workspace_id" => &mut intent.workspace_id,
            "resource_id" => &mut intent.resource_id,
            _ => return Err("unknown Desktop navigation parameter".to_owned()),
        };
        if slot.is_some() || !valid_resource(&value) {
            return Err("invalid or repeated Desktop navigation parameter".to_owned());
        }
        *slot = Some(value.into_owned());
    }
    if !valid_intent(&intent) {
        return Err("unsupported Desktop navigation resource".to_owned());
    }
    Ok(intent)
}

pub fn intent_from_args(args: &[String]) -> Option<NavigationIntent> {
    args.iter().skip(1).find_map(|argument| {
        Url::parse(argument)
            .ok()
            .and_then(|url| parse_url(&url).ok())
    })
}

pub fn deliver(app: &AppHandle, intent: NavigationIntent) {
    if !valid_intent(&intent) {
        return;
    }
    let intent = app.state::<NavigationQueue>().set(intent);
    show_main(app);
    let _ = app.emit_to("shell", NAVIGATION_EVENT, intent);
}

pub fn deliver_route(app: &AppHandle, route: &str) {
    deliver(
        app,
        NavigationIntent {
            route: route.to_owned(),
            navigation_id: 0,
            target_id: None,
            workspace_id: None,
            resource_id: None,
        },
    );
}

pub fn init(app: &tauri::App) {
    // Do not overwrite an installed Desktop URI handler with the transient
    // executable produced by Tauri dev on Windows/WSL or Linux. Packaged
    // release registration is finalized by the launcher installer in Phase 13.
    #[cfg(all(not(debug_assertions), any(target_os = "windows", target_os = "linux")))]
    {
        let _ = app.deep_link().register("codemcp");
    }
    let handle = app.handle().clone();
    app.deep_link().on_open_url(move |event| {
        for url in event.urls() {
            if let Ok(intent) = parse_url(&url) {
                deliver(&handle, intent);
                break;
            }
        }
    });
    if let Ok(Some(urls)) = app.deep_link().get_current() {
        for url in urls {
            if let Ok(intent) = parse_url(&url) {
                app.state::<NavigationQueue>().set(intent);
                break;
            }
        }
    }
}

#[tauri::command]
pub fn desktop_take_navigation(
    state: tauri::State<'_, NavigationQueue>,
) -> Option<NavigationIntent> {
    state.take()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn links_accept_only_known_routes_and_sanitized_resource_ids() {
        let valid = Url::parse("codemcp://desktop/approvals?target_id=target_abc123&workspace_id=ws_a&resource_id=req_1").unwrap();
        assert_eq!(parse_url(&valid).unwrap().route, "/approvals");
        assert_eq!(
            parse_url(&Url::parse("codemcp://desktop/integrations").unwrap())
                .unwrap()
                .route,
            "/integrations"
        );
        assert_eq!(
            parse_url(&Url::parse("codemcp://desktop/openai-admin").unwrap())
                .unwrap()
                .route,
            "/openai-admin"
        );
        assert_eq!(
            parse_url(&Url::parse("codemcp://desktop/upstream").unwrap())
                .unwrap()
                .route,
            "/upstream"
        );
        assert_eq!(
            parse_url(&Url::parse("codemcp://desktop/setup").unwrap())
                .unwrap()
                .route,
            "/settings"
        );
        for value in [
            "https://desktop/approvals",
            "codemcp://evil/approvals",
            "codemcp://desktop/private/settings",
            "codemcp://desktop/approvals?resource_id=one%2Ftwo",
            "codemcp://desktop/approvals?workspace_id=x&workspace_id=y",
            "codemcp://desktop/approvals?unknown=x",
            "codemcp://desktop/advanced",
        ] {
            assert!(parse_url(&Url::parse(value).unwrap()).is_err(), "{value}");
        }
    }

    #[test]
    fn pending_navigation_consumed_once() {
        let queue = NavigationQueue::default();
        queue.set(NavigationIntent {
            route: "/agents".to_owned(),
            navigation_id: 0,
            target_id: None,
            workspace_id: Some("ws_1".to_owned()),
            resource_id: None,
        });
        assert_eq!(queue.take().unwrap().route, "/agents");
        assert_eq!(queue.take(), None);
    }

    #[test]
    fn forwarded_second_instance_reuses_validated_deep_link_intent() {
        let args = vec![
            "CodeMCP Desktop.exe".to_owned(),
            "--unrelated".to_owned(),
            "codemcp://desktop/approvals?workspace_id=ws_a&resource_id=req_a".to_owned(),
        ];
        let parsed = intent_from_args(&args).unwrap();
        assert_eq!(parsed.route, "/approvals");
        assert_eq!(parsed.workspace_id.as_deref(), Some("ws_a"));
        assert_eq!(parsed.resource_id.as_deref(), Some("req_a"));
        assert!(intent_from_args(&[
            "CodeMCP Desktop.exe".to_owned(),
            "codemcp://invalid/approvals".to_owned(),
        ])
        .is_none());
    }

    #[test]
    fn native_navigation_event_and_pending_queue_share_unique_sequence() {
        let queue = NavigationQueue::default();
        let route = NavigationIntent {
            route: "/activity".to_owned(),
            navigation_id: 0,
            target_id: Some("target_a".to_owned()),
            workspace_id: None,
            resource_id: None,
        };
        let first = queue.set(route.clone());
        assert!(first.navigation_id > 0);
        assert_eq!(queue.take(), Some(first.clone()));
        let second = queue.set(route);
        assert!(second.navigation_id > first.navigation_id);
        assert_eq!(queue.take(), Some(second));
    }
}
