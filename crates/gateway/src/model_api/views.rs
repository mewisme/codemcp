//! What the owner is shown: profiles with their accounts and models, gateway templates, the routing with what each
//! saved choice really does, and what deleting a profile would take with it. Never a credential.

use super::cache::{CACHE_TTL, Snapshot};
use super::endpoints::{BUILTIN_TEMPLATES, EndpointDef, MAX_REFS, TemplateDef, revision};
use super::state::{EndpointError, ModelEndpoints, WORKLOADS, class_name};
use codemcp_agent_runtime::{Health, effective_effort};
use codemcp_llm_api::ModelInfo;
use serde_json::{Value, json};
use std::collections::HashMap;

/// `("levels", levels)`, `("unsupported", [])` or `("unknown", [])`.
fn effort_support(m: Option<&ModelInfo>) -> (&'static str, &[String]) {
    let Some(caps) = m.map(|m| &m.capabilities) else {
        return ("unknown", &[]);
    };
    match &caps.effort_levels {
        _ if caps.effort == Some(false) => ("unsupported", &[]),
        Some(l) if !l.is_empty() => ("levels", l),
        _ => ("unknown", &[]),
    }
}

fn discovery_json(s: &Snapshot) -> Value {
    let state = match &s.models {
        Some(_) if s.stale => "stale",
        Some(_) => "fresh",
        None if s.loading => "loading",
        None if s.error.is_some() => "failed",
        None => "never",
    };
    let ttl = u64::try_from(CACHE_TTL.as_millis()).unwrap_or(u64::MAX);
    let mut v = json!({
        "state": state,
        "fetchedAt": s.fetched_ms,
        "expiresAt": s.fetched_ms.map(|t| t.saturating_add(ttl)),
        "refreshing": s.loading,
        "modelCount": s.models.as_ref().map(|m| m.len()),
    });
    if let Some(e) = &s.error {
        v["errorClass"] = json!(class_name(&e.class));
        v["message"] = json!(e.message);
    }
    v
}

impl ModelEndpoints {
    fn health_view(&self, def: &EndpointDef) -> HashMap<String, Value> {
        let mut out = HashMap::new();
        let Some((pool, _)) = self.entry(def) else {
            return out;
        };
        let now = self.clock.now();
        let epoch = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_or(0, |d| u64::try_from(d.as_millis()).unwrap_or(0));
        for st in pool.statuses() {
            let v = match &st.health {
                Health::Healthy => json!({"state": "healthy", "inFlight": st.in_flight}),
                Health::Cooling { until } => {
                    let left = until.saturating_duration_since(now);
                    let ms = u64::try_from(left.as_millis()).unwrap_or(0);
                    json!({"state": "cooling", "until": epoch.saturating_add(ms), "inFlight": st.in_flight})
                }
                Health::Disabled(why) => {
                    json!({"state": "disabled", "reason": why, "inFlight": st.in_flight})
                }
            };
            out.insert(st.label, v);
        }
        out
    }

    fn endpoint_view(&self, def: &EndpointDef) -> Value {
        let health = self.health_view(def);
        let models = self.models(def);
        let access = self.access(def);
        let keyed: Vec<&str> = self
            .keyed(def)
            .into_iter()
            .map(|a| a.label.as_str())
            .collect();
        let mut listed = false;
        let accounts: Vec<Value> = def
            .accounts
            .iter()
            .map(|a| {
                let has_key = self.secrets.has_key(def, &a.label);
                let h = health.get(&a.label).cloned().unwrap_or_else(
                    || json!({"state": if has_key { "healthy" } else { "nokey" }, "inFlight": 0}),
                );
                let found = self.snapshot(def, &a.label);
                listed |= found.models.is_some();
                json!({
                    "label": a.label,
                    "maxConcurrent": a.max_concurrent,
                    "hasKey": has_key,
                    "health": h,
                    "discovery": discovery_json(&found),
                })
            })
            .collect();
        let mut routable = false;
        let models: Vec<Value> = models
            .iter()
            .map(|(m, source)| {
                let may: Vec<String> = access(&m.id)
                    .unwrap_or_else(|| keyed.iter().map(|l| (*l).to_owned()).collect());
                routable |= !may.is_empty() && m.capabilities.tools != Some(false);
                let (support, levels) = effort_support(Some(m));
                let from = if support == "unknown" {
                    None
                } else if def
                    .models
                    .iter()
                    .any(|x| x.id == m.id && x.capabilities.effort_levels.is_some())
                {
                    Some("override")
                } else {
                    Some("provider")
                };
                json!({
                    "id": m.id,
                    "source": source,
                    "contextWindow": m.context_window,
                    "maxOutput": m.max_output,
                    "capabilities": {
                        "tools": m.capabilities.tools,
                        "images": m.capabilities.vision,
                        "thinking": m.capabilities.thinking,
                    },
                    "effort": {"support": support, "levels": levels, "from": from},
                    "accounts": may,
                })
            })
            .collect();
        let state = if keyed.is_empty() {
            "noKey"
        } else if routable {
            "ready"
        } else if listed {
            "discovered"
        } else {
            "delivered"
        };
        json!({
            "id": def.id,
            "revision": revision(def),
            "creationId": def.creation_id,
            "label": def.label,
            "family": def.family,
            "baseUrl": def.base_url,
            "anthropicVersion": def.anthropic_version,
            "template": def.template,
            "state": state,
            "headers": def.headers.iter().map(|h| json!({
                "name": h.name,
                "hasSecret": self.secrets.has_header(def, &h.name),
            })).collect::<Vec<_>>(),
            "accounts": accounts,
            "models": models,
            // What a writer sends back: the facts above mix in what the provider says today.
            "storedModels": def.models,
            "timeoutMs": def.timeout_ms,
        })
    }

    /// `managed.endpoint.list`'s endpoints: never a credential, only whether there is one.
    pub fn endpoints_view(&self) -> Vec<Value> {
        self.doc()
            .endpoints
            .iter()
            .map(|def| self.endpoint_view(def))
            .collect()
    }

    /// The built-in and saved gateway templates, each with the profiles made from it.
    pub fn templates_view(&self) -> Vec<Value> {
        let doc = self.doc();
        BUILTIN_TEMPLATES
            .iter()
            .filter_map(|(id, ..)| TemplateDef::builtin(id).map(|t| (t, true)))
            .chain(doc.templates.iter().map(|t| (t.clone(), false)))
            .map(|(t, built_in)| {
                let profiles: Vec<&str> = doc
                    .endpoints
                    .iter()
                    .filter(|e| e.template.as_ref().is_some_and(|x| x.id == t.id))
                    .map(|e| e.id.as_str())
                    .collect();
                json!({
                    "id": t.id,
                    "revision": revision(&t),
                    "creationId": t.creation_id,
                    "label": t.label,
                    "family": t.family,
                    "baseUrl": t.base_url,
                    "builtIn": built_in,
                    "profiles": profiles,
                })
            })
            .collect()
    }

    /// For each saved route: what is sent and whether it can be used.
    pub fn routing_view(&self) -> Value {
        let doc = self.doc();
        let default = doc.policy.default_effort.as_deref();
        let mut workloads = serde_json::Map::new();
        let mut incompatible: Vec<Value> = Vec::new();
        for (name, _) in WORKLOADS {
            let Some(refs) = doc.policy.workloads.get(name) else {
                continue;
            };
            let rows: Vec<Value> = refs
                .iter()
                .map(|r| {
                    let def = doc.endpoint(&r.endpoint);
                    let info = def.and_then(|d| {
                        self.models(d)
                            .into_iter()
                            .map(|(m, _)| m)
                            .find(|m| m.id == r.model)
                    });
                    let saved = r.effort.as_deref();
                    let effective = effective_effort(info.as_ref(), saved.or(default));
                    let effort_status = match saved {
                        None => "auto",
                        Some(_) if effective.is_some() => "ok",
                        Some(_) if effort_support(info.as_ref()).0 == "unknown" => "unverified",
                        Some(_) => "unsupported",
                    };
                    if saved.is_none() && default.is_some() && effective.is_none() {
                        let pair = json!({"endpoint": r.endpoint, "model": r.model});
                        if !incompatible.contains(&pair) {
                            incompatible.push(pair);
                        }
                    }
                    let route_status = match def {
                        Some(d) if !self.keyed(d).is_empty() => {
                            if self.access(d)(&r.model).is_some_and(|a| a.is_empty()) {
                                "noAccess"
                            } else if self.entry(d).is_some_and(|(p, _)| p.is_fully_disabled()) {
                                "disabled"
                            } else if info.as_ref().and_then(|m| m.capabilities.tools)
                                == Some(false)
                            {
                                "noTools"
                            } else {
                                "ok"
                            }
                        }
                        _ => "noKey",
                    };
                    json!({
                        "endpoint": r.endpoint,
                        "model": r.model,
                        "effort": saved,
                        "effectiveEffort": effective,
                        "effortStatus": effort_status,
                        "routeStatus": route_status,
                    })
                })
                .collect();
            workloads.insert(name.to_owned(), rows.into());
        }
        json!({
            "revision": doc.revision,
            "maxRefs": MAX_REFS,
            "workloads": workloads,
            "defaultEffortIncompatible": incompatible,
        })
    }

    /// Everything removing a profile would take with it, and what each kind of work would fall back to.
    pub fn removal_preview(&self, id: &str) -> Result<Value, EndpointError> {
        let def = self.find(id)?;
        let doc = self.doc();
        let mut routing = Vec::new();
        for (name, _) in WORKLOADS {
            let Some(refs) = doc.policy.workloads.get(name) else {
                continue;
            };
            let remaining: Vec<Value> = refs
                .iter()
                .filter(|r| r.endpoint != id)
                .map(|r| json!({"endpoint": r.endpoint, "model": r.model}))
                .collect();
            for (position, r) in refs.iter().enumerate().filter(|(_, r)| r.endpoint == id) {
                routing.push(json!({
                    "workload": name,
                    "position": position,
                    "model": r.model,
                    "effort": r.effort,
                    "remaining": remaining,
                    "usesGatewaySelection": remaining.is_empty(),
                }));
            }
        }
        let cached = self
            .models(&def)
            .iter()
            .filter(|(_, source)| *source != "manual")
            .count();
        Ok(json!({
            "id": def.id,
            "label": def.label,
            "accounts": def.accounts.iter().map(|a| json!({
                "label": a.label,
                "hasKey": self.secrets.has_key(&def, &a.label),
            })).collect::<Vec<_>>(),
            "headers": def.headers.iter().map(|h| json!({
                "name": h.name,
                "hasSecret": self.secrets.has_header(&def, &h.name),
            })).collect::<Vec<_>>(),
            "manualModels": def.models.iter().map(|m| &m.id).collect::<Vec<_>>(),
            "cachedModels": cached,
            "routing": routing,
            "template": def.template.as_ref().map(|t| json!({"id": t.id, "label": t.label})),
            "revision": doc.revision,
        }))
    }

    /// A summary for `managed.status`: per endpoint how many accounts are usable, cooling, disabled or without a key.
    pub fn health_summary(&self) -> Vec<Value> {
        self.doc()
            .endpoints
            .iter()
            .map(|def| {
                let health = self.health_view(def);
                let count = |state: &str| health.values().filter(|h| h["state"] == state).count();
                json!({
                    "id": def.id,
                    "label": def.label,
                    "healthy": count("healthy"),
                    "cooling": count("cooling"),
                    "disabled": count("disabled"),
                    "noKey": def.accounts.len() - self.keyed(def).len(),
                })
            })
            .collect()
    }
}
