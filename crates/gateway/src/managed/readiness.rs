//! What the owner sees of the runtime and what they can change: readiness per backend (cached, never sending anything),
//! the settings, and the agent counts.
//!
//! The single-backend fields of `managed.status` (`enabled`, `config`, `ready`, `readiness`, `lastCheckedMs`) describe
//! the first registered backend, so views written before several backends existed keep working; `backends` lists all.

use super::backends::{ManagedBackend, SettingsError};
use super::runtime::{ManagedRuntime, Ready, lock, now_ms};
use codemcp_agents::managed::{Limits, ListFilter, RecoveryPolicy};
use codemcp_protocol::{ErrorCode, ProtocolError};
use serde_json::{Map, Value, json};
use std::sync::{Arc, PoisonError};
use std::time::{Duration, Instant};

/// How long a successful readiness check is reused.
const READY_TTL: Duration = Duration::from_secs(60);
/// How long a failed readiness check is reused (so a burst of spawns does not probe each time).
const READY_FAIL_TTL: Duration = Duration::from_secs(5);
/// The least time between two background probes of one backend, whatever changed in between (a settings write, the
/// account flipping): a probe starts a browser, so it must never run in a loop. Each failed probe doubles the wait.
const AUTO_PROBE_MIN_GAP: Duration = Duration::from_secs(60);
/// Background probes that may fail in a row before the backend is left alone until the person checks it or signs in
/// again (the first probe plus three retries).
const AUTO_PROBE_MAX_FAILURES: u32 = 4;

/// Whether the background check should probe a backend now. A backend is probed once when it first can be (gateway
/// start, the browser got installed, the account got verified) and again only after a probe that did not find it ready:
/// 1, 2, 4 minutes later, then not any more. A found-ready backend is never probed by itself again; the person's own
/// check, a spawn and a settings write keep the result up to date.
fn auto_probe_due(st: &super::runtime::AutoProbe, now: Instant) -> bool {
    if st.done || st.failures >= AUTO_PROBE_MAX_FAILURES {
        return false;
    }
    let wait = AUTO_PROBE_MIN_GAP * (1u32 << st.failures.saturating_sub(1).min(8));
    st.last.is_none_or(|t| now.duration_since(t) >= wait)
}

use super::backends::item;

fn is_running(state: &str) -> bool {
    matches!(
        state,
        "starting" | "working" | "completion_pending" | "fencing" | "backoff"
    )
}

/// Clears the single-flight mark of a background probe when it ends, however it ends.
struct AutoProbeDone<'a>(&'a Arc<ManagedRuntime>, String);

impl Drop for AutoProbeDone<'_> {
    fn drop(&mut self) {
        if let Some(s) = lock(&self.0.auto).get_mut(&self.1) {
            s.in_flight = false;
        }
    }
}

impl ManagedRuntime {
    fn storage_item(&self) -> Value {
        match &self.storage.error {
            Some(e) => item("storage", false, e.code, e.params.clone(), e.text.clone()),
            None => match &self.storage.reset {
                Some(r) => item("storage", true, r.code, r.params.clone(), r.text.clone()),
                None => item(
                    "storage",
                    true,
                    "storage.open",
                    json!({}),
                    "the managed agent database is open",
                ),
            },
        }
    }

    /// The checks that need no I/O: the backend's own, then the storage.
    fn gate_items(&self, b: &dyn ManagedBackend) -> Vec<Value> {
        let mut items = b.gate_items();
        items.push(self.storage_item());
        items
    }

    /// Runs (or reuses) the readiness check of a backend. `force` ignores the cache. `None`: no such backend.
    pub async fn readiness(
        &self,
        backend: &str,
        force: bool,
        window: Option<&str>,
    ) -> Option<(bool, Vec<Value>, Value, i64)> {
        let b = Arc::clone(self.registry.get(backend)?);
        if !force
            && let Some(r) = lock(&self.ready).get(backend)
            && !r.stale
            && r.at.elapsed() < if r.ok { READY_TTL } else { READY_FAIL_TTL }
        {
            return Some((r.ok, r.items.clone(), r.diagnostics.clone(), r.at_ms));
        }
        let mut items = self.gate_items(b.as_ref());
        let mut diagnostics = json!({});
        let mut ok = items.iter().all(|i| i["ok"] == true);
        if ok {
            let probed = b.probe(window).await;
            items.extend(probed.items);
            diagnostics = probed.diagnostics;
            ok = items.iter().all(|i| i["ok"] == true);
        }
        let at_ms = now_ms();
        lock(&self.ready).insert(
            backend.to_owned(),
            Ready {
                at: Instant::now(),
                at_ms,
                ok,
                stale: false,
                items: items.clone(),
                diagnostics: diagnostics.clone(),
            },
        );
        Some((ok, items, diagnostics, at_ms))
    }

    pub(super) fn invalidate(&self) {
        // What was last found stays on screen (an unrelated write must not blank "ready" until the next probe); it is only
        // marked so that the next check, automatic or asked for, runs again.
        for r in lock(&self.ready).values_mut() {
            r.stale = true;
        }
        // The settings changed: the next tick may check again once the minimum gap since the last probe has passed.
    }

    /// The background readiness check, run by the watchdog tick: a backend that can be probed on its own (see
    /// [`ManagedBackend::auto_probe_ready`]) is probed once when it becomes probe-able (gateway start, the browser got
    /// installed, the account got verified), and again only while the probes fail (see [`auto_probe_due`]). At most
    /// one probe per backend runs at a time and `managed.status` never waits for it.
    pub(super) fn auto_probe(self: &Arc<Self>) {
        for b in self.registry.iter() {
            let id = b.id().to_owned();
            let eligible = b.auto_probe_ready();
            let cached_ok = lock(&self.ready).get(&id).is_some_and(|r| r.ok);
            let mut auto = lock(&self.auto);
            let st = auto.entry(id.clone()).or_default();
            let flipped = eligible && !st.eligible;
            st.eligible = eligible;
            if flipped && !cached_ok {
                // The account was just signed in (or the browser just got installed): a new chance.
                st.done = false;
                st.failures = 0;
            }
            if !eligible || st.in_flight || !auto_probe_due(st, Instant::now()) {
                continue;
            }
            st.in_flight = true;
            st.last = Some(Instant::now());
            drop(auto);
            let me = Arc::clone(self);
            tokio::spawn(async move {
                let _done = AutoProbeDone(&me, id.clone());
                let ready = me
                    .readiness(&id, true, None)
                    .await
                    .is_some_and(|(ok, ..)| ok);
                if let Some(s) = lock(&me.auto).get_mut(&id) {
                    if ready {
                        s.done = true;
                        s.failures = 0;
                    } else {
                        s.failures += 1;
                    }
                }
            });
        }
    }

    /// The result of the last readiness check of a backend (`ok`, when), without running one.
    pub fn cached_readiness(&self, backend: &str) -> Option<(bool, i64)> {
        lock(&self.ready).get(backend).map(|r| (r.ok, r.at_ms))
    }

    /// Agents running and queued right now.
    pub fn occupancy(&self) -> (u64, u64) {
        let c = self.counts();
        (
            c["running"].as_u64().unwrap_or(0),
            c["queued"].as_u64().unwrap_or(0),
        )
    }

    fn all_agents(&self) -> Vec<Value> {
        self.manager
            .as_ref()
            .map(|m| m.owner_list(&ListFilter::default()))
            .unwrap_or_default()
    }

    pub(super) fn counts(&self) -> Value {
        let list = self.all_agents();
        let state = |v: &Value| v["state"].as_str().unwrap_or("").to_owned();
        let running = list.iter().filter(|v| is_running(&state(v))).count();
        let queued = list.iter().filter(|v| state(v) == "queued").count();
        json!({"running": running, "queued": queued, "total": list.len()})
    }

    fn limits_json(&self) -> Value {
        let cfg = self.config();
        let (policy, limits) = match &self.manager {
            Some(m) => (m.policy().clone(), m.limits().clone()),
            None => (RecoveryPolicy::default(), Limits::default()),
        };
        let first = self.registry.first().map(|b| b.config());
        let from_first = |k: &str| first.as_ref().map_or(Value::Null, |c| c[k].clone());
        json!({
            "maxAgents": self.registry.first().map_or(cfg.max_agents, |b| b.capacity()),
            "globalMaxAgents": cfg.max_agents,
            "maxAgentsLimit": super::config::MAX_AGENTS_LIMIT,
            "maxQueue": limits.max_queue,
            "maxChildrenPerParent": limits.max_children_per_parent,
            "claimDeadlineMs": policy.claim_deadline.as_millis(),
            "inactivityMs": policy.inactivity.as_millis(),
            "absoluteCeilingMs": policy.absolute_ceiling.as_millis(),
            "maxAttempts": policy.max_attempts,
            "idleTtlMs": policy.idle_ttl.as_millis(),
            "responseGraceMs": from_first("responseGraceMs"),
            "noCompletionGraceMs": from_first("noCompletionGraceMs"),
        })
    }

    /// What is known of one backend without running a check: its readiness items (cached results included), whether
    /// it is ready, and when it was checked.
    fn backend_readiness(&self, b: &dyn ManagedBackend) -> (bool, Vec<Value>, Option<i64>) {
        let mut items = self.gate_items(b);
        let fresh: Vec<String> = items
            .iter()
            .filter_map(|i| i["id"].as_str().map(str::to_owned))
            .collect();
        match lock(&self.ready).get(b.id()) {
            Some(r) => {
                items.extend(
                    r.items
                        .iter()
                        .filter(|i| !fresh.iter().any(|f| Some(f.as_str()) == i["id"].as_str()))
                        .cloned(),
                );
                (
                    r.ok && items.iter().all(|i| i["ok"] == true),
                    items,
                    Some(r.at_ms),
                )
            }
            None => {
                items.extend(b.unchecked_items());
                (false, items, None)
            }
        }
    }

    fn backend_view(&self, b: &dyn ManagedBackend, agents: &[Value]) -> Value {
        let d = b.descriptor();
        let (ready, readiness, last) = self.backend_readiness(b);
        let of = |states: &dyn Fn(&str) -> bool| {
            agents
                .iter()
                .filter(|v| {
                    v["backend"].as_str() == Some(b.id())
                        && states(v["state"].as_str().unwrap_or(""))
                })
                .count()
        };
        json!({
            "id": b.id(),
            "family": d.family,
            "kind": d.kind.as_str(),
            "terms": {"grade": d.terms.grade.as_str(), "needsAcknowledge": d.terms.needs_acknowledge},
            "scopeCeiling": d.scope_ceiling.iter().map(|c| c.as_str()).collect::<Vec<_>>(),
            "enabled": b.enabled(),
            "ready": ready,
            "readiness": readiness,
            "lastCheckedMs": last,
            "capacity": b.capacity(),
            "running": of(&is_running),
            "queued": of(&|s| s == "queued"),
            "config": b.config(),
        })
    }

    /// The settings view of earlier releases: the first backend's settings with the fan-out mode.
    fn legacy_config(&self) -> Value {
        let cfg = self.config();
        match self.registry.first() {
            Some(b) => {
                let mut v = b.config();
                // The backend-neutral keys are added next to the backend's own (the fan-out mode is neutral; a key
                // both define, such as `maxAgents`, keeps the backend's value: the global cap is `limits`).
                if let (Some(out), Value::Object(core)) = (v.as_object_mut(), cfg.to_json()) {
                    for (k, val) in core {
                        if k == "fanoutMode" || (k != "version" && !out.contains_key(&k)) {
                            out.insert(k, val);
                        }
                    }
                }
                v
            }
            None => cfg.to_json(),
        }
    }

    /// `managed.status`: configuration, the last readiness results (never runs a probe) and the agent counts.
    pub fn status(&self) -> Value {
        let agents = self.all_agents();
        let (enabled, ready, readiness, last) = match self.registry.first() {
            Some(b) => {
                let (ready, items, last) = self.backend_readiness(b.as_ref());
                (b.enabled(), ready, items, last)
            }
            None => (false, false, vec![self.storage_item()], None),
        };
        let backends: Vec<Value> = self
            .registry
            .iter()
            .map(|b| self.backend_view(b.as_ref(), &agents))
            .collect();
        let mut v = json!({
            "enabled": enabled,
            "config": self.legacy_config(),
            "ready": ready,
            "readiness": readiness,
            "lastCheckedMs": last,
            "agents": self.counts(),
            "limits": self.limits_json(),
            "backends": backends,
        });
        if let Some(r) = &self.storage.reset {
            v["storageReset"] = json!(r.text);
            v["storageResetKey"] = json!(r.code);
            v["storageResetParams"] = r.params.clone();
        }
        if let Some(e) = &self.storage.error {
            v["storageError"] = json!(e.text);
            v["storageErrorKey"] = json!(e.code);
            v["storageErrorParams"] = e.params.clone();
        }
        v
    }

    /// `managed.configure`. Three shapes: `{backend: id, patch}` changes one backend, `{patch}` the backend-neutral
    /// settings, and a flat patch of earlier releases (its `fanoutMode` is a neutral setting, every other key goes to
    /// the first backend). A patch is checked as a whole and applied or refused as a whole.
    pub fn configure(&self, patch: &Value) -> Result<Value, ProtocolError> {
        let invalid = |m: &str| ProtocolError::new(ErrorCode::InvalidRequest, m);
        let Some(obj) = patch.as_object() else {
            return Err(invalid("the settings must be an object"));
        };
        let (target, core, rest) = if obj.contains_key("backend") || obj.contains_key("patch") {
            if obj.keys().any(|k| k != "backend" && k != "patch") {
                return Err(invalid("unknown setting"));
            }
            let inner = obj.get("patch").cloned().unwrap_or_else(|| json!({}));
            match obj.get("backend") {
                None | Some(Value::Null) => (None, Some(inner), None),
                Some(Value::String(id)) => (Some(id.clone()), None, Some(inner)),
                Some(_) => return Err(invalid("backend must be a backend id")),
            }
        } else {
            let mut core = Map::new();
            let mut rest = obj.clone();
            if let Some(m) = rest.remove("fanoutMode") {
                core.insert("fanoutMode".to_owned(), m);
            }
            let first = self.registry.first().map(|b| b.id().to_owned());
            let core = (!core.is_empty()).then_some(Value::Object(core));
            let rest = (!rest.is_empty()).then_some(Value::Object(rest));
            if rest.is_some() && first.is_none() {
                return Err(invalid(
                    "no managed agent backend is installed to take these settings",
                ));
            }
            (first, core, rest)
        };
        let next_core = match &core {
            Some(p) => Some(
                self.config()
                    .apply(p)
                    .map_err(|e| ProtocolError::new(ErrorCode::InvalidRequest, e.0))?,
            ),
            None => None,
        };
        if let (Some(id), Some(p)) = (&target, &rest) {
            let b = self
                .registry
                .get(id)
                .ok_or_else(|| invalid("no such managed agent backend"))?;
            b.settings_patch(p).map_err(|e| match e {
                SettingsError::Invalid(m) => ProtocolError::new(ErrorCode::InvalidRequest, m),
                SettingsError::Storage => storage_error(),
            })?;
        }
        if let Some(next) = next_core {
            next.save(&self.dir.join("config.json"))
                .map_err(|_| storage_error())?;
            *self.cfg.write().unwrap_or_else(PoisonError::into_inner) = next;
        }
        self.invalidate();
        Ok(self.status())
    }

    /// `managed.check`: runs the readiness probe of a backend now (the first one when none is named).
    pub async fn check(
        &self,
        backend: Option<&str>,
        window: Option<&str>,
    ) -> Result<Value, ProtocolError> {
        let id = match (backend, self.registry.first()) {
            (Some(id), _) => id.to_owned(),
            (None, Some(b)) => b.id().to_owned(),
            (None, None) => {
                return Ok(json!({
                    "ready": false,
                    "readiness": [self.storage_item()],
                    "diagnostics": {},
                    "lastCheckedMs": null,
                }));
            }
        };
        let (ok, items, diagnostics, at) =
            self.readiness(&id, true, window).await.ok_or_else(|| {
                ProtocolError::new(ErrorCode::InvalidRequest, "no such managed agent backend")
            })?;
        Ok(
            json!({"ready": ok, "readiness": items, "diagnostics": diagnostics, "lastCheckedMs": at}),
        )
    }
}

fn storage_error() -> ProtocolError {
    ProtocolError::new(
        ErrorCode::Internal,
        "the managed agent settings could not be saved",
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::managed::runtime::AutoProbe;

    fn after_failures(failures: u32, ago: Duration) -> (AutoProbe, Instant) {
        let now = Instant::now();
        let st = AutoProbe {
            last: Some(now),
            failures,
            ..AutoProbe::default()
        };
        (st, now + ago)
    }

    #[test]
    fn a_backend_is_probed_once_and_a_found_ready_one_never_again() {
        let now = Instant::now();
        assert!(
            auto_probe_due(&AutoProbe::default(), now),
            "the first probe"
        );
        let done = AutoProbe {
            done: true,
            last: Some(now),
            ..AutoProbe::default()
        };
        assert!(!auto_probe_due(&done, now + Duration::from_secs(86_400)));
    }

    #[test]
    fn failed_probes_are_retried_with_a_growing_wait_and_then_given_up() {
        for (failures, wait) in [(1, 60), (2, 120), (3, 240)] {
            let (st, early) = after_failures(failures, Duration::from_secs(wait - 1));
            assert!(!auto_probe_due(&st, early), "{failures} failures, too soon");
            let (st, late) = after_failures(failures, Duration::from_secs(wait));
            assert!(auto_probe_due(&st, late), "{failures} failures, retry due");
        }
        let (st, late) = after_failures(AUTO_PROBE_MAX_FAILURES, Duration::from_secs(86_400));
        assert!(!auto_probe_due(&st, late), "no retries without end");
    }
}
