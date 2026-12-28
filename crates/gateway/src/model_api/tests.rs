//! Profiles, keys, model lists and routing against a local provider fixture.

use super::cache::CACHE_TTL;
use super::endpoints::{EndpointDef, EndpointsDoc, PolicyDef, TemplateDef, revision};
use super::secrets::Destination;
use super::state::{EndpointError, ModelEndpoints, Write};
use codemcp_agent_runtime::{Health, ManualClock, RouteRequest, Workload};
use codemcp_llm_api::{ApiError, ErrorClass, Secret};
use serde_json::{Value, json};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use tokio::sync::watch;

/// A provider's model list: the answer depends on the key, and keys starting with `held` wait for the gate.
struct Provider {
    base: String,
    answers: Arc<Mutex<HashMap<String, (u16, String)>>>,
    hits: Arc<AtomicUsize>,
    gate: watch::Sender<bool>,
}

impl Provider {
    async fn start() -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}/v1", listener.local_addr().unwrap());
        let answers: Arc<Mutex<HashMap<String, (u16, String)>>> = Arc::default();
        let hits = Arc::new(AtomicUsize::new(0));
        let (gate, open) = watch::channel(false);
        let (a, h) = (answers.clone(), hits.clone());
        tokio::spawn(async move {
            while let Ok((mut sock, _)) = listener.accept().await {
                let (a, h, mut open) = (a.clone(), h.clone(), open.clone());
                tokio::spawn(async move {
                    let mut buf = Vec::new();
                    while !buf.windows(4).any(|w| w == b"\r\n\r\n") {
                        let mut tmp = [0u8; 2048];
                        match sock.read(&mut tmp).await {
                            Ok(0) | Err(_) => return,
                            Ok(n) => buf.extend_from_slice(&tmp[..n]),
                        }
                    }
                    let head = String::from_utf8_lossy(&buf).to_ascii_lowercase();
                    let key = head
                        .lines()
                        .find_map(|l| {
                            l.strip_prefix("authorization: bearer ")
                                .or_else(|| l.strip_prefix("x-api-key: "))
                        })
                        .unwrap_or_default()
                        .to_owned();
                    h.fetch_add(1, Ordering::SeqCst);
                    if key.starts_with("held") {
                        let _ = open.wait_for(|o| *o).await;
                    }
                    let (code, body) = a
                        .lock()
                        .unwrap()
                        .get(&key)
                        .cloned()
                        .unwrap_or((401, "{}".to_owned()));
                    let out = format!(
                        "HTTP/1.1 {code} T\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
                        body.len()
                    );
                    let _ = sock.write_all(out.as_bytes()).await;
                });
            }
        });
        Self {
            base,
            answers,
            hits,
            gate,
        }
    }

    fn answer(&self, key: &str, code: u16, data: Value) {
        self.answers
            .lock()
            .unwrap()
            .insert(key.to_owned(), (code, json!({"data": data}).to_string()));
    }

    fn models(&self, key: &str, ids: &[&str]) {
        self.answer(
            key,
            200,
            ids.iter().map(|id| json!({"id": id})).collect::<Value>(),
        );
    }

    fn hits(&self) -> usize {
        self.hits.load(Ordering::SeqCst)
    }

    fn release(&self) {
        self.gate.send_replace(true);
    }
}

struct Fx {
    s: ModelEndpoints,
    clock: Arc<ManualClock>,
    dir: PathBuf,
}

impl Drop for Fx {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

fn fx(name: &str) -> Fx {
    let dir = std::env::temp_dir().join(format!("codemcp-profiles-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    open(dir)
}

fn open(dir: PathBuf) -> Fx {
    let clock = Arc::new(ManualClock::new());
    Fx {
        s: ModelEndpoints::with_clock(&dir, clock.clone()),
        clock,
        dir,
    }
}

fn def(id: &str, base: &str, accounts: &[&str], models: Value) -> EndpointDef {
    serde_json::from_value(json!({
        "id": id, "label": id, "family": "openai-chat", "baseUrl": base,
        "accounts": accounts.iter().map(|a| json!({"label": a, "maxConcurrent": 2})).collect::<Vec<_>>(),
        "models": models,
    }))
    .unwrap()
}

fn policy(v: Value) -> PolicyDef {
    serde_json::from_value(v).unwrap()
}

fn key(s: &ModelEndpoints, id: &str, account: &str, value: &str) {
    let at = Destination::of(&s.find(id).unwrap());
    s.set_credential(id, account, at, Secret::new(value))
        .unwrap();
}

/// Waits until no account of any profile is loading.
async fn settle(s: &ModelEndpoints) {
    tokio::time::timeout(Duration::from_secs(10), async {
        loop {
            let busy = s.endpoints_view().iter().any(|e| {
                e["accounts"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .any(|a| a["discovery"]["refreshing"] == true)
            });
            if !busy {
                return;
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    })
    .await
    .expect("the discovery did not finish");
}

fn view(s: &ModelEndpoints, id: &str) -> Value {
    s.endpoints_view()
        .into_iter()
        .find(|e| e["id"] == id)
        .unwrap()
}

fn model_ids(s: &ModelEndpoints, id: &str) -> Vec<String> {
    view(s, id)["models"]
        .as_array()
        .unwrap()
        .iter()
        .map(|m| m["id"].as_str().unwrap().to_owned())
        .collect()
}

fn candidates(s: &ModelEndpoints, workload: Workload) -> Vec<(String, Option<String>)> {
    s.router()
        .plan(&RouteRequest {
            explicit: None,
            workload,
            needs_tools: true,
            needs_images: false,
            effort: None,
        })
        .map(|c| {
            c.into_iter()
                .map(|c| (format!("{}/{}", c.endpoint, c.model), c.effort))
                .collect()
        })
        .unwrap_or_default()
}

#[tokio::test]
async fn a_list_is_refreshed_after_a_day_and_kept_only_through_transient_failures() {
    let api = Provider::start().await;
    api.models("k1", &["m1"]);
    let f = fx("expiry");
    f.s.put(def("p", &api.base, &["a"], json!([]))).unwrap();
    key(&f.s, "p", "a", "k1");
    settle(&f.s).await;
    let first = view(&f.s, "p")["accounts"][0]["discovery"].clone();
    assert_eq!(first["state"], "fresh");
    assert_eq!(
        first["expiresAt"].as_u64().unwrap() - first["fetchedAt"].as_u64().unwrap(),
        CACHE_TTL.as_millis() as u64
    );

    f.clock.advance(CACHE_TTL - Duration::from_secs(1));
    f.s.refresh_stale();
    settle(&f.s).await;
    assert_eq!(api.hits(), 1, "a current list is not asked for again");

    f.clock.advance(Duration::from_secs(2));
    for _ in 0..3 {
        super::ipc::owner(&f.s, "model.endpoint.list", &json!({}))
            .await
            .unwrap();
        let _ = (f.s.router(), f.s.routable());
    }
    settle(&f.s).await;
    assert_eq!(api.hits(), 1, "looking at the state asks nobody");
    api.answer("k1", 500, json!([]));
    f.s.refresh_stale();
    settle(&f.s).await;
    let stale = view(&f.s, "p")["accounts"][0]["discovery"].clone();
    assert_eq!(stale["state"], "stale");
    assert_eq!(stale["errorClass"], "server");
    assert_eq!(model_ids(&f.s, "p"), ["m1"]);

    f.clock.advance(Duration::from_secs(61));
    api.answer("k1", 401, json!([]));
    f.s.refresh_stale();
    settle(&f.s).await;
    let lost = view(&f.s, "p")["accounts"][0]["discovery"].clone();
    assert_eq!(lost["state"], "failed");
    assert_eq!(lost["errorClass"], "auth");
    assert!(model_ids(&f.s, "p").is_empty());
}

#[tokio::test]
async fn each_account_has_its_own_list_and_a_model_is_routed_only_where_it_is_listed() {
    let api = Provider::start().await;
    api.models("basic", &["small"]);
    api.models("pro", &["small", "big"]);
    let f = fx("isolation");
    f.s.put(def("p", &api.base, &["a", "b"], json!([])))
        .unwrap();
    key(&f.s, "p", "a", "basic");
    key(&f.s, "p", "b", "pro");
    settle(&f.s).await;
    let v = view(&f.s, "p");
    assert_eq!(v["accounts"][0]["discovery"]["modelCount"], 1);
    assert_eq!(v["accounts"][1]["discovery"]["modelCount"], 2);
    let big = v["models"]
        .as_array()
        .unwrap()
        .iter()
        .find(|m| m["id"] == "big");
    assert_eq!(big.unwrap()["accounts"], json!(["b"]));
    f.s.set_policy(
        policy(json!({"workloads": {"coding": [{"endpoint": "p", "model": "big"}]}})),
        None,
    )
    .unwrap();
    let router = f.s.router();
    let req = RouteRequest {
        explicit: None,
        workload: Workload::Coding,
        needs_tools: true,
        needs_images: false,
        effort: None,
    };
    assert_eq!(
        router.plan(&req).unwrap()[0].accounts,
        Some(vec!["b".to_owned()])
    );

    // The same key again is not a new credential.
    let hits = api.hits();
    key(&f.s, "p", "a", "basic");
    settle(&f.s).await;
    assert_eq!(api.hits(), hits);

    // The account that had the model gets a key without it: the route is stale, no other account takes it over.
    api.models("downgraded", &["small"]);
    key(&f.s, "p", "b", "downgraded");
    settle(&f.s).await;
    assert!(candidates(&f.s, Workload::Coding).is_empty());
    assert_eq!(
        f.s.routing_view()["workloads"]["coding"][0]["routeStatus"],
        "noAccess"
    );

    // Entering it by hand makes it routable again, and the entry survives a refresh.
    f.s.put(def(
        "p",
        &api.base,
        &["a", "b"],
        json!([{"id": "big", "contextWindow": 9000}]),
    ))
    .unwrap();
    assert_eq!(candidates(&f.s, Workload::Coding)[0].0, "p/big");
    assert_eq!(f.s.discover("p", None).await.unwrap().len(), 2);
    assert!(model_ids(&f.s, "p").contains(&"big".to_owned()));

    // Removing a key drops what it listed.
    f.s.clear_credential("p", "a").unwrap();
    f.s.clear_credential("p", "b").unwrap();
    assert_eq!(model_ids(&f.s, "p"), ["big"]);
}

#[tokio::test]
async fn the_models_as_stored_are_shown_beside_what_the_provider_says_of_them() {
    let api = Provider::start().await;
    api.answer(
        "k",
        200,
        json!([{"id": "m1", "context_length": 32_000}, {"id": "listed"}]),
    );
    let f = fx("stored-models");
    let stored = json!([{"id": "m1", "maxOutput": 4000, "capabilities": {}}, {"id": "listed", "capabilities": {}}]);
    f.s.put(def("p", &api.base, &["a"], stored.clone()))
        .unwrap();
    key(&f.s, "p", "a", "k");
    settle(&f.s).await;
    let v = view(&f.s, "p");
    assert_eq!(v["models"].as_array().unwrap().len(), 2);
    assert_eq!(v["storedModels"], stored);
    // Writing them back under another name changes nothing about them.
    let mut next = f.s.find("p").unwrap();
    next.label = "Renamed".to_owned();
    next.models = serde_json::from_value(v["storedModels"].clone()).unwrap();
    f.s.put(next).unwrap();
    assert_eq!(view(&f.s, "p")["storedModels"], stored);
}

#[tokio::test]
async fn concurrent_requests_share_one_fetch_and_a_replaced_key_discards_the_old_answer() {
    let api = Provider::start().await;
    api.models("held-old", &["old"]);
    api.models("new", &["new"]);
    let f = fx("coalesce");
    f.s.put(def("p", &api.base, &["a"], json!([]))).unwrap();
    key(&f.s, "p", "a", "held-old");
    let (x, y, ()) = tokio::join!(f.s.discover("p", None), f.s.discover("p", None), async {
        tokio::time::sleep(Duration::from_millis(100)).await;
        api.release();
    });
    assert_eq!(x.unwrap()[0].1, Ok(1));
    assert_eq!(y.unwrap()[0].1, Ok(1));
    assert_eq!(api.hits(), 1);

    api.gate.send_replace(false);
    api.models("held-slow", &["slow"]);
    key(&f.s, "p", "a", "held-slow");
    let waiting = f.s.discover("p", None);
    let (slow, ()) = tokio::join!(waiting, async {
        tokio::time::sleep(Duration::from_millis(100)).await;
        key(&f.s, "p", "a", "new");
        api.release();
    });
    assert!(
        slow.unwrap()[0].1.is_err(),
        "its answer is no longer wanted"
    );
    settle(&f.s).await;
    assert_eq!(model_ids(&f.s, "p"), ["new"]);
}

#[tokio::test]
async fn edits_during_discovery_and_a_new_destination_never_reuse_keys_or_answers() {
    let api = Provider::start().await;
    let other = Provider::start().await;
    api.models("held", &["from-old-place"]);
    let f = fx("edits");
    f.s.put(def("p", &api.base, &["a"], json!([]))).unwrap();
    key(&f.s, "p", "a", "held");
    // A label edit keeps the fetch; a new destination forgets the key and throws the answer away.
    let mut renamed = def("p", &api.base, &["a"], json!([]));
    renamed.label = "Renamed".into();
    f.s.put(renamed).unwrap();
    assert_eq!(
        view(&f.s, "p")["accounts"][0]["discovery"]["state"],
        "loading"
    );
    f.s.put(def("p", &other.base, &["a"], json!([]))).unwrap();
    api.release();
    tokio::time::sleep(Duration::from_millis(100)).await;
    let v = view(&f.s, "p");
    assert_eq!(v["accounts"][0]["hasKey"], false);
    assert_eq!(v["state"], "noKey");
    assert_eq!(v["models"], json!([]));
    f.s.refresh_stale();
    assert_eq!(
        other.hits(),
        0,
        "the key was never sent to the new destination"
    );
}

#[tokio::test]
async fn the_removal_preview_names_what_goes_and_what_each_workload_keeps() {
    let api = Provider::start().await;
    api.models("k1", &["m1"]);
    let f = fx("removal");
    for id in ["gone", "kept"] {
        f.s.upsert(
            def(id, &api.base, &["a"], json!([{"id": "hand"}])),
            Write::Create,
            None,
        )
        .unwrap();
    }
    key(&f.s, "gone", "a", "k1");
    settle(&f.s).await;
    f.s.set_policy(
        policy(json!({"workloads": {
            "coding": [{"endpoint": "kept", "model": "hand"}, {"endpoint": "gone", "model": "m1"}],
            "light": [{"endpoint": "gone", "model": "hand"}],
        }})),
        None,
    )
    .unwrap();
    let p = f.s.removal_preview("gone").unwrap();
    assert_eq!(p["accounts"], json!([{"label": "a", "hasKey": true}]));
    assert_eq!(p["manualModels"], json!(["hand"]));
    assert_eq!(p["cachedModels"], 1);
    assert_eq!(p["routing"][0]["workload"], "light");
    assert_eq!(p["routing"][0]["usesGatewaySelection"], true);
    assert_eq!(p["routing"][1]["position"], 1);
    assert_eq!(
        p["routing"][1]["remaining"],
        json!([{"endpoint": "kept", "model": "hand"}])
    );
    let before = p["revision"].as_u64().unwrap();
    // A preview that the routing has since left behind removes nothing.
    assert_eq!(
        f.s.remove("gone", None, Some(before - 1)),
        Err(EndpointError::Conflict)
    );
    assert!(f.s.endpoints_view().iter().any(|e| e["id"] == "gone"));
    f.s.remove("gone", None, Some(before)).unwrap();
    assert!(f.s.endpoints_view().iter().all(|e| e["id"] != "gone"));
    let routing = f.s.routing_view();
    assert_eq!(routing["revision"], before + 1);
    assert!(routing["workloads"].get("light").is_none());
    assert_eq!(routing["workloads"]["coding"][0]["routeStatus"], "noKey");
}

#[tokio::test]
async fn effort_comes_from_each_providers_own_metadata_or_the_owners_override() {
    let api = Provider::start().await;
    api.answer(
        "router",
        200,
        json!([
            {"id": "levels", "supported_parameters": ["tools", "reasoning"],
             "reasoning": {"supported_efforts": ["low", "high"]}},
            {"id": "none", "supported_parameters": ["tools"]},
            {"id": "flag-only", "capabilities": {"reasoning": true, "function_calling": true}},
        ]),
    );
    api.answer(
        "claude",
        200,
        json!([{"id": "c", "capabilities": {"effort": {"supported": true,
            "low": {"supported": true}, "max": {"supported": false}}}}]),
    );
    let f = fx("effort");
    f.s.put(def("p", &api.base, &["a"], json!([]))).unwrap();
    let mut anthropic = def("an", &api.base, &["a"], json!([]));
    anthropic.family = super::endpoints::FamilyId::Anthropic;
    f.s.put(anthropic).unwrap();
    key(&f.s, "p", "a", "router");
    key(&f.s, "an", "a", "claude");
    settle(&f.s).await;
    let effort = |id: &str, model: &str| {
        view(&f.s, id)["models"]
            .as_array()
            .unwrap()
            .iter()
            .find(|m| m["id"] == model)
            .unwrap()["effort"]
            .clone()
    };
    assert_eq!(
        effort("p", "levels"),
        json!({"support": "levels", "levels": ["low", "high"], "from": "provider"})
    );
    assert_eq!(effort("p", "none")["support"], "unsupported");
    assert_eq!(effort("p", "flag-only")["support"], "unknown");
    assert_eq!(effort("an", "c")["levels"], json!(["low"]));

    f.s.set_policy(
        policy(json!({"defaultEffort": "high", "workloads": {"coding": [
            {"endpoint": "p", "model": "levels"},
            {"endpoint": "p", "model": "none", "effort": "high"},
            {"endpoint": "p", "model": "flag-only", "effort": "low"},
            {"endpoint": "an", "model": "c"},
        ]}})),
        None,
    )
    .unwrap();
    let sent: Vec<_> = candidates(&f.s, Workload::Coding)
        .into_iter()
        .map(|c| c.1)
        .collect();
    assert_eq!(sent, [Some("high".to_owned()), None, None, None]);
    let routing = f.s.routing_view();
    let rows = &routing["workloads"]["coding"];
    assert_eq!(rows[0]["effortStatus"], "auto");
    assert_eq!(rows[1]["effortStatus"], "unsupported");
    assert_eq!(rows[2]["effortStatus"], "unverified");
    assert_eq!(
        rows[2]["effort"], "low",
        "the saved value is kept for review"
    );
    assert_eq!(
        routing["defaultEffortIncompatible"],
        json!([{"endpoint": "an", "model": "c"}])
    );

    f.s.put(def(
        "p",
        &api.base,
        &["a"],
        json!([{"id": "flag-only", "capabilities": {"effortLevels": ["low"]}}]),
    ))
    .unwrap();
    assert_eq!(effort("p", "flag-only")["from"], "override");
    assert_eq!(
        candidates(&f.s, Workload::Coding)[2].1.as_deref(),
        Some("low")
    );
}

#[tokio::test]
async fn an_empty_workload_is_chosen_by_the_gateway_from_models_it_can_vouch_for() {
    let api = Provider::start().await;
    api.answer(
        "k1",
        200,
        json!([{"id": "unknown"}, {"id": "tooled", "supported_parameters": ["tools"]}]),
    );
    let f = fx("selection");
    f.s.put(def("p", &api.base, &["a"], json!([{"id": "hand"}])))
        .unwrap();
    key(&f.s, "p", "a", "k1");
    settle(&f.s).await;
    let names = |w| -> Vec<String> { candidates(&f.s, w).into_iter().map(|c| c.0).collect() };
    assert_eq!(names(Workload::Light), ["p/hand", "p/tooled"]);
    f.s.set_policy(
        policy(json!({"workloads": {"coding": [{"endpoint": "p", "model": "unknown"}]}})),
        None,
    )
    .unwrap();
    assert_eq!(names(Workload::Coding), ["p/unknown"]);
    assert_eq!(names(Workload::Light), ["p/unknown", "p/hand", "p/tooled"]);
}

#[test]
fn templates_are_keyless_normalized_and_profiles_keep_their_copy() {
    let f = fx("templates");
    let t = |url: &str| -> TemplateDef {
        serde_json::from_value(
            json!({"id": "lab", "label": "Lab", "family": "openai-chat", "baseUrl": url}),
        )
        .unwrap()
    };
    for bad in [
        "https://user:pw@host/v1",
        "https://host/v1?api_key=abc",
        "http://host.example/v1",
    ] {
        assert!(f.s.upsert_template(t(bad), Write::Create).is_err(), "{bad}");
    }
    f.s.upsert_template(t("HTTPS://Gate.Example:443/v1/"), Write::Create)
        .unwrap();
    assert_eq!(f.s.doc().templates[0].base_url, "https://gate.example/v1");
    assert!(
        f.s.upsert_template(t("https://x.example"), Write::Create)
            .is_err()
    );
    let mut builtin = t("https://x.example");
    builtin.id = "openai".into();
    assert!(f.s.upsert_template(builtin, Write::Create).is_err());

    let profile = def("p", "https://gate.example/v1/", &["a"], json!([]));
    assert!(
        f.s.upsert(profile.clone(), Write::Create, Some("openai"))
            .is_err()
    );
    f.s.upsert(profile.clone(), Write::Create, Some("lab"))
        .unwrap();
    assert!(f.s.upsert(profile.clone(), Write::Create, None).is_err());
    let seen = revision(&f.s.doc().templates[0]);
    f.s.upsert_template(t("https://moved.example/v2"), Write::Replace(&seen))
        .unwrap();
    f.s.put(profile).unwrap();
    f.s.remove_template("lab", None).unwrap();
    let v = view(&f.s, "p");
    assert_eq!(v["baseUrl"], "https://gate.example/v1");
    assert_eq!(v["template"]["baseUrl"], "https://gate.example/v1");
    f.s.upsert_template(t("https://x.example"), Write::Create)
        .unwrap();
    f.s.remove("p", None, None).unwrap();
    assert!(f.s.templates_view().iter().any(|t| t["id"] == "lab"));
}

/// A state directory with the endpoint file of an earlier release.
fn earlier_release(name: &str, text: &str) -> PathBuf {
    let state = std::env::temp_dir().join(format!("codemcp-adopt-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&state);
    std::fs::create_dir_all(state.join("managed")).unwrap();
    std::fs::write(state.join("managed").join("endpoints.json"), text).unwrap();
    state
}

#[tokio::test]
async fn the_endpoints_of_an_earlier_release_keep_their_ids_and_accept_the_stored_keys() {
    use super::ModelApiService;
    let old = json!({
        "version": 1, "revision": 5,
        "endpoints": [
            {"id": "one", "label": "One", "family": "openai-chat", "baseUrl": "https://a.example.com/v1",
             "headers": [{"name": "x-org"}], "accounts": [{"label": "a"}, {"label": "b"}]},
            {"id": "two", "label": "Two", "family": "anthropic", "baseUrl": "https://b.example.com/v1",
             "accounts": [{"label": "a"}]},
        ],
        "policy": {"workloads": {"coding": [{"endpoint": "two", "model": "m"}]}},
    })
    .to_string();
    let state = earlier_release("keep", &old);
    for start in 0..2 {
        let s = ModelApiService::open(&state);
        assert_eq!(s.endpoints().fault(), None, "start {start}");
        let doc = s.endpoints().doc();
        assert_eq!(doc.revision, 5);
        assert_eq!(doc.policy.workloads["coding"][0].endpoint, "two");
        let ids: Vec<&str> = doc.endpoints.iter().map(|e| e.id.as_str()).collect();
        assert_eq!(ids, ["one", "two"]);
        // The editor sends the keys it holds for the same ids and destinations again after every start.
        let sent = |base: &str| json!({"endpoint": "one", "account": "b", "secret": "k", "family": "openai-chat", "baseUrl": base});
        let method = "model.endpoint.setCredential";
        assert!(
            s.owner(method, &sent("https://evil.example.com/v1"))
                .await
                .is_err()
        );
        let view = s
            .owner(method, &sent("https://a.example.com/v1"))
            .await
            .unwrap();
        assert_eq!(view["endpoints"][0]["accounts"][1]["hasKey"], true);
    }
    let kept = std::fs::read_to_string(state.join("managed").join("endpoints.json")).unwrap();
    assert_eq!(kept, old, "the old file is untouched");
    let _ = std::fs::remove_dir_all(&state);
}

#[tokio::test]
async fn unusable_settings_are_reported_and_never_overwritten() {
    use super::ModelApiService;
    for (name, text, code) in [
        ("damaged", "{", "malformed"),
        ("newer", r#"{"version": 9, "endpoints": []}"#, "newer"),
    ] {
        let state = earlier_release(name, text);
        let s = ModelApiService::open(&state);
        let list = s.owner("model.endpoint.list", &json!({})).await.unwrap();
        assert_eq!(list["fault"], code);
        let add = json!({"create": true, "endpoint": def("main", "https://a.example.com/v1", &["a"], json!([]))});
        assert!(s.owner("model.endpoint.upsert", &add).await.is_err());
        assert!(!state.join("model-api").join("endpoints.json").exists());
        let kept = std::fs::read_to_string(state.join("managed").join("endpoints.json")).unwrap();
        assert_eq!(kept, text);
        let _ = std::fs::remove_dir_all(&state);
    }
}

#[test]
fn a_file_from_before_templates_keeps_profiles_overrides_limits_and_routing() {
    let f = fx("migration");
    let old = json!({
        "version": 1,
        "endpoints": [{
            "id": "main", "label": "Main", "family": "openai-chat", "baseUrl": "https://api.example.com/v1/",
            "headers": [{"name": "x-org"}],
            "accounts": [{"label": "a", "maxConcurrent": 3}, {"label": "b"}],
            "models": [{"id": "m1", "contextWindow": 1000, "capabilities": {"tools": true}}],
            "timeoutMs": 30000,
        }],
        "policy": {"defaultEffort": "high", "workloads": {"coding": [
            {"endpoint": "main", "model": "m2", "effort": "low"},
            {"endpoint": "main", "model": "m1"},
            {"endpoint": "main", "model": "m2"},
        ]}},
    });
    std::fs::write(f.dir.join("endpoints.json"), old.to_string()).unwrap();
    let g = open(f.dir.clone());
    let doc = g.s.doc();
    let e = doc.endpoint("main").unwrap();
    assert_eq!(e.base_url, "https://api.example.com/v1");
    assert_eq!(
        (e.accounts[0].max_concurrent, e.accounts[1].max_concurrent),
        (3, 1)
    );
    assert_eq!(e.models[0].context_window, Some(1000));
    assert_eq!(e.timeout_ms, 30_000);
    assert_eq!(e.template, None);
    // Stored before creation ids: none is made up, so the revision is the same after every restart.
    assert_eq!(e.creation_id, "");
    assert_eq!(
        revision(e),
        revision(ModelEndpoints::open(&f.dir).doc().endpoint("main").unwrap())
    );
    let coding = &doc.policy.workloads["coding"];
    assert_eq!(coding.len(), 2, "the repeated pair is dropped");
    assert_eq!(coding[0].effort.as_deref(), Some("low"));
    assert_eq!(doc.policy.default_effort.as_deref(), Some("high"));

    // Keys the editor sends again land on the same ids, and a normalized save does not count as a new destination.
    key(&g.s, "main", "a", "k");
    g.s.put(e.clone()).unwrap();
    assert!(g.s.secrets.has_key(e, "a"));

    let stale = Some(doc.revision);
    g.s.set_policy(PolicyDef::default(), stale).unwrap();
    assert_eq!(
        g.s.set_policy(doc.policy.clone(), stale),
        Err(EndpointError::Conflict)
    );
    assert!(
        EndpointsDoc::read(&g.dir.join("endpoints.json"))
            .unwrap()
            .policy
            .workloads
            .is_empty()
    );
    std::mem::forget(g);
}

#[tokio::test]
async fn a_secret_is_only_stored_for_and_sent_to_the_destination_it_was_typed_for() {
    let api = Provider::start().await;
    let other = Provider::start().await;
    let f = fx("destination");
    let mut here = def("p", &api.base, &["a"], json!([]));
    here.headers = serde_json::from_value(json!([{"name": "x-org"}])).unwrap();
    let mut there = here.clone();
    there.base_url = other.base.clone();
    f.s.put(here.clone()).unwrap();
    let typed_for = Destination::of(&here);
    f.s.set_credential("p", "a", typed_for.clone(), Secret::new("k"))
        .unwrap();
    f.s.set_header("p", "x-org", typed_for.clone(), Secret::new("org"))
        .unwrap();
    f.s.put(there.clone()).unwrap();

    // Another window still shows the old address: what was typed there is refused.
    assert_eq!(
        f.s.set_credential("p", "a", typed_for.clone(), Secret::new("k")),
        Err(EndpointError::Moved)
    );
    assert_eq!(
        f.s.set_header("p", "x-org", typed_for, Secret::new("org")),
        Err(EndpointError::Moved)
    );
    let mut wrong_protocol = Destination::of(&there);
    wrong_protocol.family = super::endpoints::FamilyId::Anthropic;
    assert_eq!(
        f.s.set_credential("p", "a", wrong_protocol, Secret::new("k")),
        Err(EndpointError::Moved)
    );

    // A reader that still holds the definition from before the edit gets no key entered after it, and the reverse.
    f.s.set_credential("p", "a", Destination::of(&there), Secret::new("new"))
        .unwrap();
    f.s.set_header("p", "x-org", Destination::of(&there), Secret::new("org"))
        .unwrap();
    assert!(f.s.entry(&here).is_none());
    assert!(f.s.secrets.key(&here, "a").is_none());
    assert!(f.s.secrets.header_values(&here).is_empty());
    assert!(f.s.entry(&there).is_some());
}

#[tokio::test]
async fn a_model_stays_with_its_listing_account_after_that_account_loses_its_key_or_is_removed() {
    let api = Provider::start().await;
    api.models("basic", &["small"]);
    api.models("pro", &["small", "big"]);
    let f = fx("gone-lister");
    let both = def("p", &api.base, &["a", "b"], json!([]));
    f.s.put(both.clone()).unwrap();
    key(&f.s, "p", "a", "pro");
    key(&f.s, "p", "b", "basic");
    settle(&f.s).await;
    f.s.set_policy(
        policy(json!({"workloads": {"coding": [{"endpoint": "p", "model": "big"}]}})),
        None,
    )
    .unwrap();
    let status =
        |s: &ModelEndpoints| s.routing_view()["workloads"]["coding"][0]["routeStatus"].clone();

    f.s.clear_credential("p", "a").unwrap();
    assert!(candidates(&f.s, Workload::Coding).is_empty());
    assert_eq!(status(&f.s), "noAccess");

    f.s.put(def("p", &api.base, &["b"], json!([]))).unwrap();
    settle(&f.s).await;
    assert!(candidates(&f.s, Workload::Coding).is_empty());
    assert_eq!(status(&f.s), "noAccess");
}

#[tokio::test]
async fn a_replacement_key_that_may_not_list_keeps_its_access() {
    let api = Provider::start().await;
    api.models("full", &["m1"]);
    api.answer("restricted", 403, json!([]));
    let f = fx("restricted");
    f.s.put(def("p", &api.base, &["a"], json!([{"id": "hand"}])))
        .unwrap();
    key(&f.s, "p", "a", "full");
    settle(&f.s).await;
    key(&f.s, "p", "a", "restricted");
    settle(&f.s).await;
    assert_eq!(
        view(&f.s, "p")["accounts"][0]["discovery"]["errorClass"],
        "permission_denied"
    );
    assert_eq!(candidates(&f.s, Workload::Coding)[0].0, "p/hand");

    // The same key that had listed and is refused now has lost its access.
    key(&f.s, "p", "a", "full");
    settle(&f.s).await;
    api.answer("full", 403, json!([]));
    f.s.discover("p", None).await.unwrap();
    assert!(candidates(&f.s, Workload::Coding).is_empty());
}

#[tokio::test]
async fn a_successful_discovery_the_owner_asks_for_brings_a_refused_account_back() {
    let api = Provider::start().await;
    api.models("k1", &["m1"]);
    let f = fx("revive");
    f.s.put(def("p", &api.base, &["a"], json!([]))).unwrap();
    key(&f.s, "p", "a", "k1");
    settle(&f.s).await;
    let health = |s: &ModelEndpoints| s.pool("p").unwrap().statuses()[0].health.clone();
    let lease = f.s.pool("p").unwrap().acquire().await.unwrap();
    lease.failure(&ApiError::new(ErrorClass::Auth, "refused"));
    assert!(matches!(health(&f.s), Health::Disabled(_)));

    // The same key again is not a new credential; the discovery that follows proves it works.
    key(&f.s, "p", "a", "k1");
    f.s.discover("p", None).await.unwrap();
    assert_eq!(health(&f.s), Health::Healthy);
}
