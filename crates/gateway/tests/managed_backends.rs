//! Managed agents are backend-neutral: the settings of the single-backend layout migrate to the first backend once,
//! `managed.configure` addresses one backend or the neutral settings, `managed.status` lists every backend, and an
//! unattended spawn on any backend is reviewed by the owner in full. Everything but the second backend is the real
//! gateway; that backend is a labelled test double of the backend trait.
#![allow(missing_docs, clippy::await_holding_lock)]

mod common;
mod managed_support;

use codemcp_agents::managed::{BackendInfo, BackendKind, ExitInfo};
use codemcp_gateway::managed::Seams;
use codemcp_gateway::managed::backends::{
    AttemptSpec, BoxFut, Descriptor, Kind, LiveAttempt, ManagedBackend, Progress, Readiness,
    SettingsError, Terms, TermsGrade, item,
};
use codemcp_gateway::run::{StartOptions, start_with};
use codemcp_protocol::Category;
use common::{Client, cfg, temp_state_dir};
use managed_support::*;
use serde_json::{Value, json};
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;
use tokio::sync::Notify;

/// TEST DOUBLE: a second unattended web backend that fails every attempt at once, so a test can look at what the
/// owner was asked and at how the agent ended.
#[derive(Default)]
struct Refusing {
    /// The readiness check reports that it started, then waits to be let go.
    probe: Option<Arc<Gate>>,
    /// Attempts never finish opening instead of failing.
    hang: bool,
    /// Attempts opened so far.
    opened: Arc<AtomicUsize>,
}

#[derive(Default)]
struct Gate {
    entered: Notify,
    go: Notify,
}

impl ManagedBackend for Refusing {
    fn id(&self) -> &str {
        "fake-web"
    }
    fn descriptor(&self) -> Descriptor {
        Descriptor {
            family: "fake",
            kind: Kind::Web,
            terms: Terms {
                grade: TermsGrade::Permitted,
                needs_acknowledge: false,
            },
            scope_ceiling: vec![Category::Read],
        }
    }
    fn config(&self) -> Value {
        json!({"enabled": true})
    }
    fn enabled(&self) -> bool {
        true
    }
    fn settings_patch(&self, _: &Value) -> Result<Value, SettingsError> {
        Err(SettingsError::Invalid(
            "the test double has no settings".to_owned(),
        ))
    }
    fn gate_items(&self) -> Vec<Value> {
        vec![item(
            "enabled",
            true,
            "test.on",
            serde_json::json!({}),
            "on",
        )]
    }
    fn unchecked_items(&self) -> Vec<Value> {
        Vec::new()
    }
    fn blockers(&self) -> Vec<&'static str> {
        Vec::new()
    }
    fn probe<'a>(&'a self, _: Option<&'a str>) -> BoxFut<'a, Readiness> {
        Box::pin(async {
            if let Some(g) = &self.probe {
                g.entered.notify_one();
                g.go.notified().await;
            }
            Readiness::default()
        })
    }
    fn capacity(&self) -> usize {
        1
    }
    fn backend_info(&self, verified_ms: Option<i64>) -> BackendInfo {
        BackendInfo {
            id: "fake-web".to_owned(),
            kind: BackendKind::ManagedBrowser,
            can_run_unattended: true,
            supports_tool_calls: true,
            supports_followup: false,
            requires_login: false,
            capacity: 1,
            last_verified_ms: verified_ms,
            failure_reason: None,
        }
    }
    fn review_lines(&self, _: &Value) -> Option<Vec<String>> {
        Some(vec!["Where it runs: the fake test double.".to_owned()])
    }
    fn run_summary(&self) -> String {
        "nowhere".to_owned()
    }
    fn no_completion_grace(&self) -> Duration {
        Duration::ZERO
    }
    fn settle_grace(&self) -> Duration {
        Duration::ZERO
    }
    fn open<'a>(
        &'a self,
        _: &'a AttemptSpec,
        _: Progress,
    ) -> BoxFut<'a, Result<Arc<dyn LiveAttempt>, ExitInfo>> {
        Box::pin(async {
            self.opened.fetch_add(1, Ordering::SeqCst);
            if self.hang {
                std::future::pending::<()>().await;
            }
            Err(ExitInfo {
                retryable: false,
                detail: Some("the test double runs nothing".to_owned()),
                reason: Some("test_double".to_owned()),
                ..ExitInfo::default()
            })
        })
    }
    fn reap<'a>(&'a self, _: &'a Value) -> BoxFut<'a, bool> {
        Box::pin(async { true })
    }
}

fn read_json(path: &std::path::Path) -> Value {
    serde_json::from_slice(&std::fs::read(path).unwrap()).unwrap()
}

async fn boot(dir: &std::path::Path) -> (codemcp_gateway::run::Running, Client) {
    let running = start_with(cfg(dir), StartOptions::default())
        .await
        .expect("gateway starts");
    let win = Client::connect(dir, "wa", Arc::new(|_| Some(Ok(json!({}))))).await;
    (running, win)
}

async fn status(win: &Client) -> Value {
    let r = win.request("managed.status", json!({})).await;
    assert!(r.error.is_none(), "{:?}", r.error);
    r.payload
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_single_backend_layout_migrates_once_and_keeps_the_acknowledgement() {
    let dir = temp_state_dir("mb-migrate");
    let managed = dir.join("managed");
    std::fs::create_dir_all(&managed).unwrap();
    let v1 = json!({
        "enabled": true, "termsAcknowledgedMs": 4242, "connectorName": "Legacy", "adapter": "integrated",
        "maxAgents": 3, "responseGraceMs": 8000, "noCompletionGraceMs": 30000, "fanoutMode": "conservative",
    });
    std::fs::write(managed.join("config.json"), v1.to_string()).unwrap();

    let (running, win) = boot(&dir).await;
    let s = status(&win).await;
    assert_eq!(s["enabled"], true, "the owner's acknowledgement survived");
    assert_eq!(s["config"]["termsAcknowledgedMs"], 4242);
    assert_eq!(s["config"]["connectorName"], "Legacy");
    assert_eq!(s["config"]["maxAgents"], 3);
    assert_eq!(s["config"]["fanoutMode"], "conservative");
    assert_eq!(s["backends"].as_array().unwrap().len(), 3);
    let b = &s["backends"][0];
    assert_eq!(b["id"], "chatgpt-web");
    assert_eq!(
        (b["family"].as_str(), b["kind"].as_str()),
        (Some("chatgpt"), Some("web"))
    );
    assert_eq!(b["enabled"], true);
    assert_eq!(b["capacity"], 3);
    assert_eq!(
        b["terms"],
        json!({"grade": "prohibited", "needsAcknowledge": true})
    );

    let core = read_json(&managed.join("config.json"));
    assert_eq!(core["version"], 2);
    assert_eq!(core["fanoutMode"], "conservative");
    assert!(
        core.get("connectorName").is_none(),
        "the core file keeps no backend settings"
    );
    let backend = read_json(&managed.join("backends").join("chatgpt-web.json"));
    assert_eq!(backend["termsAcknowledgedMs"], 4242);
    assert_eq!(backend["connectorName"], "Legacy");
    assert_eq!(
        read_json(&managed.join("config.json.v1")),
        v1,
        "the original is kept"
    );
    win.close();
    running.shutdown().await;

    // A second start changes nothing.
    let after = std::fs::read_to_string(managed.join("config.json")).unwrap();
    let (running, win) = boot(&dir).await;
    let again = status(&win).await;
    assert_eq!(again["config"], s["config"]);
    assert_eq!(
        std::fs::read_to_string(managed.join("config.json")).unwrap(),
        after
    );
    assert_eq!(read_json(&managed.join("config.json.v1")), v1);
    win.close();
    running.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn configure_routes_legacy_keys_to_the_first_backend_and_addresses_others_by_name() {
    let dir = temp_state_dir("mb-configure");
    let (running, win) = boot(&dir).await;
    let ok = |r: &codemcp_protocol::Envelope| assert!(r.error.is_none(), "{:?}", r.error);

    // Legacy flat keys: backend settings go to chatgpt-web, the fan-out mode to the core, in one patch.
    let r = win
        .request(
            "managed.configure",
            json!({"connectorName": "Legacy", "fanoutMode": "off", "enabled": true, "acknowledgeTerms": true}),
        )
        .await;
    ok(&r);
    let s = &r.payload;
    assert_eq!(s["config"]["connectorName"], "Legacy");
    assert_eq!(s["config"]["fanoutMode"], "off");
    assert_eq!(s["backends"][0]["config"]["connectorName"], "Legacy");
    assert!(s["backends"][0]["config"].get("fanoutMode").is_none());
    assert!(s["backends"][0]["config"]["termsAcknowledgedMs"].is_number());

    // A backend by name; a patch the backend refuses changes nothing, not even the core part.
    let r = win
        .request(
            "managed.configure",
            json!({"backend": "chatgpt-web", "patch": {"connectorName": "Named"}}),
        )
        .await;
    ok(&r);
    assert_eq!(r.payload["config"]["connectorName"], "Named");
    let r = win
        .request(
            "managed.configure",
            json!({"fanoutMode": "aggressive", "maxAgents": 9}),
        )
        .await;
    assert!(r.error.is_some());
    assert_eq!(status(&win).await["config"]["fanoutMode"], "off");
    for bad in [
        json!({"backend": "nope", "patch": {}}),
        json!({"backend": "chatgpt-web", "patch": {"fanoutMode": "off"}}),
        json!({"backend": "chatgpt-web", "patch": {"bogus": 1}}),
        json!({"patch": {"connectorName": "x"}}),
        json!({"backend": "chatgpt-web", "patch": {}, "extra": 1}),
    ] {
        assert!(
            win.request("managed.configure", bad.clone())
                .await
                .error
                .is_some(),
            "{bad}"
        );
    }

    // The neutral settings by themselves.
    let r = win
        .request("managed.configure", json!({"patch": {"maxAgents": 2}}))
        .await;
    ok(&r);
    assert_eq!(r.payload["limits"]["globalMaxAgents"], 2);
    let core = read_json(&dir.join("managed").join("config.json"));
    assert_eq!(
        (core["version"].as_i64(), core["maxAgents"].as_i64()),
        (Some(2), Some(2))
    );
    win.close();
    running.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_unattended_spawn_on_a_second_backend_asks_the_owner_with_the_autonomous_prompt() {
    let seam = ScriptedSeam::new();
    let mut seams: Seams = seam.seams(fast_policy());
    seams.extra.push(Arc::new(Refusing::default()));
    let h = harness(Opts::new("mb-second", seams)).await;
    let parent = h.local_mcp().init().await;

    let s = h.ipc("managed.status", json!({})).await;
    let ids: Vec<&str> = s["backends"]
        .as_array()
        .unwrap()
        .iter()
        .map(|b| b["id"].as_str().unwrap())
        .collect();
    assert_eq!(
        ids,
        ["chatgpt-web", "gemini-web", "model-api", "fake-web"],
        "the owner's order"
    );
    assert_eq!(
        s["config"]["connectorName"], "PC",
        "the single-backend fields describe the first backend"
    );

    let task = "Summarise the module and list its public items.";
    let r = parent
        .call(
            "agent_spawn",
            json!({"provider": "fake-web", "automation": "unattended", "prompt": task, "scopes": ["read"]}),
        )
        .await;
    assert!(!is_error(&r), "{}", text(&r));
    let prompt = h
        .log
        .prompts
        .lock()
        .unwrap()
        .last()
        .cloned()
        .expect("the owner was asked");
    let shown = prompt["summary"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(Value::as_str)
        .collect::<Vec<_>>()
        .join("\n");
    assert!(
        shown.contains("AUTONOMOUS managed agent on fake-web"),
        "{shown}"
    );
    assert!(shown.contains("Tool scopes: read"), "{shown}");
    assert!(shown.contains(task), "{shown}");
    assert!(
        shown.contains("Where it runs: the fake test double."),
        "{shown}"
    );
    assert!(
        prompt["sessionScope"].is_null(),
        "an unattended spawn is never covered by a session grant"
    );
    let id = structured(&r)["agentId"].as_str().unwrap().to_owned();
    assert_eq!(structured(&r)["provider"], "fake-web");
    let v = h.wait_state(&id, &["failed"]).await;
    assert_eq!(v["backend"], "fake-web");
    assert_eq!(v["statusReason"], "test_double");

    // The backend's own scope ceiling holds even though the caller may use more.
    let r = parent
        .call(
            "agent_spawn",
            json!({"provider": "fake-web", "automation": "unattended", "prompt": "x", "scopes": ["write"]}),
        )
        .await;
    assert!(is_error(&r), "{}", text(&r));
    // A task the prompt cannot show completely is refused before the owner is asked.
    let asked = h.log.prompts.lock().unwrap().len();
    let r = parent
        .call(
            "agent_spawn",
            json!({"provider": "fake-web", "automation": "unattended", "prompt": "p".repeat(4001)}),
        )
        .await;
    assert!(is_error(&r));
    assert!(text(&r).contains("4000"), "{}", text(&r));
    assert_eq!(h.log.prompts.lock().unwrap().len(), asked);
    h.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_token_revoked_during_the_readiness_check_starts_no_agent() {
    let gate = Arc::new(Gate::default());
    let opened = Arc::new(AtomicUsize::new(0));
    let mut seams: Seams = ScriptedSeam::new().seams(fast_policy());
    seams.extra.push(Arc::new(Refusing {
        probe: Some(gate.clone()),
        opened: opened.clone(),
        ..Refusing::default()
    }));
    let h = harness(Opts::new("mb-revoked", seams)).await;
    let t = h
        .ipc(
            "tokens.create",
            json!({"name": "a", "scopes": ["read", "control"]}),
        )
        .await;
    let url: Value = read_json(&h.dir.join("mcp-endpoint.json"));
    let client = Mcp::new(
        url["url"].as_str().unwrap(),
        Some(t["secret"].as_str().unwrap().to_owned()),
    )
    .init()
    .await;
    let call = tokio::spawn(async move {
        client
            .call(
                "agent_spawn",
                json!({"provider": "fake-web", "automation": "unattended", "prompt": "x", "scopes": ["read"]}),
            )
            .await
    });
    gate.entered.notified().await;
    h.ipc("tokens.revoke", json!({"id": t["token"]["id"]}))
        .await;
    gate.go.notify_one();
    let r = call.await.unwrap();
    assert!(is_error(&r), "{}", text(&r));
    assert_eq!(opened.load(Ordering::SeqCst), 0, "nothing was started");
    h.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn switching_the_system_token_off_ends_the_agents_it_controls() {
    let mut seams: Seams = ScriptedSeam::new().seams(fast_policy());
    seams.extra.push(Arc::new(Refusing {
        hang: true,
        ..Refusing::default()
    }));
    let h = harness(Opts::new("mb-legacy", seams)).await;
    let parent = h.local_mcp().init().await;
    let r = parent
        .call(
            "agent_spawn",
            json!({"provider": "fake-web", "automation": "unattended", "prompt": "x", "scopes": ["read"]}),
        )
        .await;
    assert!(!is_error(&r), "{}", text(&r));
    let id = structured(&r)["agentId"].as_str().unwrap().to_owned();
    h.wait_state(&id, &["starting"]).await;
    h.ipc(
        "tokens.legacy.configure",
        json!({"accepted": false, "confirm": true, "allowNoReplacement": true}),
    )
    .await;
    let v = h.managed_get(&id).await;
    assert!(
        ["fencing", "cancelled"].contains(&v["state"].as_str().unwrap()),
        "{v}"
    );
    h.shutdown().await;
}
