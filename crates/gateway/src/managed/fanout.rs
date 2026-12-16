//! `agent_fanout`: advice on splitting work across managed children. Advisory only: it starts nothing, widens no scope
//! and never suggests a grandchild.

use super::backends::ManagedBackend;
use super::runtime::ManagedRuntime;
use super::tools::invalid;
use super::view::reply;
use codemcp_agents::managed::{FanoutMode, Limits, TaskSketch, advise};
use codemcp_mcp::CallCtx;
use codemcp_protocol::{ExecutionEnvelope, ProtocolError};
use serde_json::{Value, json};

impl ManagedRuntime {
    /// `agent_fanout`: the mode in force, the effective capacity and, for `tasks`, the advice. The override it can
    /// set is transient and private to (caller, workspace).
    pub(super) fn fanout(
        &self,
        ctx: &CallCtx,
        env: &ExecutionEnvelope,
    ) -> Result<Value, ProtocolError> {
        let a = &env.args;
        let workspace = env.workspace_identity.as_str();
        let sketches = parse_sketches(a.get("tasks"))?;
        match a.get("mode").and_then(Value::as_str) {
            None => {}
            Some("reset") => self.set_fanout_override(&ctx.caller, workspace, None),
            Some(text) => {
                let mode = FanoutMode::parse(text).ok_or_else(|| invalid("unknown fanout mode"))?;
                self.set_fanout_override(&ctx.caller, workspace, Some(mode));
            }
        }
        let cfg = self.config();
        let overridden = self.fanout_override(&ctx.caller, workspace);
        let mode = overridden.unwrap_or(cfg.fanout_mode);
        let limits = self
            .manager()
            .map(|m| m.limits().clone())
            .unwrap_or_default();
        let (running, queued) = self.occupancy();
        let mut why_not: Vec<&str> = Vec::new();
        if self.manager().is_none() {
            why_not.push("managed agent storage is unavailable");
        }
        // A backend is usable when its own configuration allows it and its last check did not fail; the capacity
        // is what the usable ones can run together.
        let mut usable = 0_usize;
        let mut backend_reasons: Vec<&str> = Vec::new();
        for b in self.registry.iter() {
            let mut reasons = b.blockers();
            if self.cached_readiness(b.id()).is_some_and(|(ok, _)| !ok) {
                reasons.push("the last readiness check failed");
            }
            if reasons.is_empty() {
                usable += b.capacity();
            }
            for r in reasons {
                if !backend_reasons.contains(&r) {
                    backend_reasons.push(r);
                }
            }
        }
        if self.registry.is_empty() {
            why_not.push("no managed agent backend is installed");
        } else if usable == 0 {
            why_not.extend(backend_reasons);
        }
        let available = why_not.is_empty();
        let capacity = Limits {
            max_total: limits.max_total.min(cfg.max_agents).min(if available {
                usable
            } else {
                usize::MAX
            }),
            ..limits.clone()
        };
        let parallel = capacity.max_total.min(capacity.max_children_per_parent);
        let free = capacity
            .max_total
            .saturating_sub(usize::try_from(running).unwrap_or(usize::MAX));
        let backend_entry = |b: &dyn ManagedBackend| {
            let cached = self.cached_readiness(b.id());
            let mut entry = json!({
                "id": b.id(),
                "enabled": b.enabled(),
                "readiness": match cached {
                    Some((true, _)) => "ready",
                    Some((false, _)) => "not_ready",
                    None => "unchecked",
                },
                "checkedMs": cached.map(|(_, at)| at),
                "maxAgents": b.capacity(),
            });
            // What a spawn on this backend may ask for as `model` and `effort` (the account's own picker).
            if let Some(c) = b.catalog() {
                entry["catalog"] = c;
            }
            entry
        };
        let entries: Vec<Value> = self
            .registry
            .iter()
            .map(|b| backend_entry(b.as_ref()))
            .collect();
        let mut out = json!({
            "mode": mode.as_str(),
            "source": if overridden.is_some() { "override" } else { "config" },
            "configuredMode": cfg.fanout_mode.as_str(),
            "override": overridden.map(FanoutMode::as_str),
            "proactiveGuidance": mode != FanoutMode::Off,
            "advisoryOnly": true,
            "capacity": {
                "available": available,
                "unavailableBecause": why_not,
                "backend": entries.first().cloned().unwrap_or(Value::Null),
                "backends": entries,
                "global": {"maxTotal": limits.max_total, "running": running, "queued": queued},
                "perParent": {"maxChildren": limits.max_children_per_parent},
                "depth": {
                    "max": limits.max_depth,
                    "childrenAllowed": limits.max_depth >= 1,
                    "grandchildrenAllowed": limits.max_depth >= 2,
                },
                "effectiveParallel": if available { parallel } else { 0 },
                "freeNow": if available { free.min(parallel) } else { 0 },
            },
        });
        let mut text_out = format!(
            "Fan-out mode: {} ({}). Advisory only: nothing is started.",
            mode.as_str(),
            if overridden.is_some() {
                "your transient override"
            } else {
                "configured"
            }
        );
        if !available {
            text_out.push_str(&format!(
                " Managed children are unavailable: {}.",
                why_not.join(", ")
            ));
        }
        if let Some(tasks) = sketches {
            let advice = advise(mode, &tasks, &capacity, available);
            text_out.push_str(&format!(
                "\nAdvice: {} - {}",
                if advice.should_split {
                    format!("split into batches {:?}", advice.batches)
                } else {
                    "do not split".to_owned()
                },
                advice.reasons.join("; ")
            ));
            out["advice"] = json!({
                "shouldSplit": advice.should_split,
                "maxChildren": advice.max_children,
                "batches": advice.batches,
                "conflicts": advice
                    .conflicts
                    .iter()
                    .map(|c| json!({"a": c.a, "b": c.b, "paths": c.paths}))
                    .collect::<Vec<_>>(),
                "reasons": advice.reasons,
                "routes": self.route_preview(a.get("tasks")),
            });
        }
        Ok(reply(text_out, out))
    }
}

impl ManagedRuntime {
    /// For each candidate task, the backend an unattended spawn of it would run on and where a failed attempt would
    /// go next, by the owner's routing order and the backends' scope ceilings (a task that writes needs a backend
    /// whose ceiling covers write). A task no backend can take is listed with the reason. Advice only.
    fn route_preview(&self, tasks: Option<&Value>) -> Vec<Value> {
        tasks
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .map(|t| {
                let writes = t["writes"].as_array().is_some_and(|w| !w.is_empty());
                let mut args = json!({
                    "automation": "unattended",
                    "scopes": if writes { json!(["read", "write"]) } else { json!(["read"]) },
                });
                if let Some(w) = t.get("workload") {
                    args["workload"] = w.clone();
                }
                match self.route_spawn(&mut args) {
                    Ok(()) => json!({
                        "id": t["id"],
                        "workload": t.get("workload").cloned().unwrap_or(Value::Null),
                        "backend": args["backend"],
                        "failover": args.get("failover").cloned().unwrap_or_else(|| json!([])),
                    }),
                    Err(e) => json!({"id": t["id"], "backend": Value::Null, "unavailableBecause": e.message}),
                }
            })
            .collect()
    }
}

/// The `tasks` of `agent_fanout`: ids must be unique.
fn parse_sketches(tasks: Option<&Value>) -> Result<Option<Vec<TaskSketch>>, ProtocolError> {
    let Some(list) = tasks.and_then(Value::as_array) else {
        return Ok(None);
    };
    let paths = |v: &Value, key: &str| -> Vec<String> {
        v[key]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|p| p.as_str().map(str::to_owned))
            .collect()
    };
    let mut out: Vec<TaskSketch> = Vec::new();
    for t in list {
        let id = t["id"].as_str().unwrap_or("").to_owned();
        if id.is_empty() || out.iter().any(|o| o.id == id) {
            return Err(invalid("task ids must be non-empty and unique"));
        }
        out.push(TaskSketch {
            title: t["title"].as_str().unwrap_or("").to_owned(),
            reads: paths(t, "reads"),
            writes: paths(t, "writes"),
            id,
        });
    }
    Ok(Some(out))
}
