//! What a request asks for (`model`, `effort`, `workload`, `budget`), the candidates it resolves to, and the
//! lines the owner reads before approving it.

use super::config::{BudgetDefaults, HARD};
use crate::model_api::endpoints::parse_workload;
use crate::model_api::state::ModelEndpoints;
use codemcp_agent_runtime::{Budget, CandidateSource, ModelRef, RouteRequest, Workload};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

/// The options of one run, with defaults applied.
#[derive(Debug, Clone)]
pub struct Options {
    /// The model the request named (`endpoint/model` or a model id found on exactly one endpoint).
    pub model: Option<String>,
    /// The effort the request asked for.
    pub effort: Option<String>,
    /// The workload class.
    pub workload: Workload,
    /// The budget the run is held to.
    pub budget: BudgetDefaults,
    /// Where the run may go: exactly what the owner could read when it was admitted.
    pub routes: Vec<Pinned>,
}

/// A destination fixed before the owner is asked. The gateway records it in the arguments as `routes`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Pinned {
    /// Endpoint id.
    pub endpoint: String,
    /// Host (and port).
    pub host: String,
    /// Model id.
    pub model: String,
    /// Effort, when one is set.
    pub effort: Option<String>,
}

/// Reads the options from a `subagent_start` argument object or the stored options (both have the same shape; they
/// were validated when the spawn was admitted). A budget value above the hard limit is clamped to it.
pub fn parse_options(v: Option<&Value>, defaults: BudgetDefaults) -> Options {
    let text = |k: &str| {
        v.and_then(|v| v.get(k))
            .and_then(Value::as_str)
            .map(str::to_owned)
    };
    let mut budget = defaults;
    if let Some(b) = v.and_then(|v| v.get("budget")).and_then(Value::as_object) {
        let num = |k: &str| b.get(k).and_then(Value::as_u64).filter(|n| *n >= 1);
        if let Some(n) = num("maxTurns") {
            budget.max_turns = u32::try_from(n).unwrap_or(u32::MAX).min(HARD.max_turns);
        }
        if let Some(n) = num("maxToolCalls") {
            budget.max_tool_calls = u32::try_from(n)
                .unwrap_or(u32::MAX)
                .min(HARD.max_tool_calls);
        }
        if let Some(n) = num("maxTokens") {
            budget.max_tokens = n.min(HARD.max_tokens);
        }
        if let Some(n) = num("maxWallSeconds") {
            budget.max_wall_seconds = n.min(HARD.max_wall_seconds);
        }
    }
    Options {
        model: text("model"),
        effort: text("effort"),
        workload: text("workload")
            .as_deref()
            .and_then(parse_workload)
            .unwrap_or(Workload::Coding),
        budget,
        routes: pinned(v),
    }
}

fn pinned(args: Option<&Value>) -> Vec<Pinned> {
    args.and_then(|v| v.get("routes"))
        .and_then(|r| Vec::deserialize(r).ok())
        .unwrap_or_default()
}

/// The host an endpoint has now; `None` when it is gone.
pub fn host_now(state: &ModelEndpoints, endpoint: &str) -> Option<String> {
    state.doc().endpoint(endpoint).map(|d| host_of(&d.base_url))
}

impl Options {
    /// The loop's budget.
    pub fn loop_budget(&self) -> Budget {
        self.budget.to_budget()
    }
}

/// One place a request may go, in the order it is tried.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Candidate {
    /// Endpoint id.
    pub endpoint: String,
    /// Host (and port) the request goes to.
    pub host: String,
    /// Model id.
    pub model: String,
    /// Effort, when one is set.
    pub effort: Option<String>,
    /// Largest output the model allows, when known.
    pub max_output: Option<u64>,
}

fn host_of(base_url: &str) -> String {
    url::Url::parse(base_url)
        .ok()
        .and_then(|u| {
            u.host_str().map(|h| match u.port() {
                Some(p) => format!("{h}:{p}"),
                None => h.to_owned(),
            })
        })
        .unwrap_or_else(|| "an unknown host".to_owned())
}

/// The router request of a run, or why the model it names cannot be resolved.
pub fn route_request(state: &ModelEndpoints, opts: &Options) -> Result<RouteRequest, String> {
    let explicit = match &opts.model {
        None => None,
        Some(m) => {
            let doc = state.doc();
            let named = m
                .split_once('/')
                .filter(|(ep, _)| doc.endpoint(ep).is_some());
            let (endpoint, model) = match named {
                Some((ep, model)) => (ep.to_owned(), model.to_owned()),
                None => {
                    let mut found: Vec<String> = Vec::new();
                    for def in &doc.endpoints {
                        let routed = doc
                            .policy
                            .workloads
                            .values()
                            .flatten()
                            .any(|r| r.endpoint == def.id && r.model == *m);
                        if routed || state.models(def).iter().any(|(mi, _)| mi.id == *m) {
                            found.push(def.id.clone());
                        }
                    }
                    match found.len() {
                        1 => (found.remove(0), m.clone()),
                        0 => {
                            return Err(format!(
                                "the model {m} is not known on any endpoint; name it as endpoint/model"
                            ));
                        }
                        _ => {
                            return Err(format!(
                                "the model {m} exists on several endpoints; name it as endpoint/model"
                            ));
                        }
                    }
                }
            };
            Some(ModelRef {
                endpoint,
                model,
                effort: None,
            })
        }
    };
    Ok(RouteRequest {
        explicit,
        workload: opts.workload,
        needs_tools: true,
        needs_images: false,
        effort: opts.effort.clone(),
    })
}

/// The candidates of a run in the order they are tried, or why there are none.
pub fn plan(state: &ModelEndpoints, opts: &Options) -> Result<Vec<Candidate>, String> {
    let req = route_request(state, opts)?;
    let doc = state.doc();
    let found = state.router().plan(&req).map_err(|e| e.to_string())?;
    Ok(found
        .into_iter()
        .map(|c| {
            let def = doc.endpoint(&c.endpoint);
            let max_output = def.and_then(|d| {
                state
                    .models(d)
                    .into_iter()
                    .find(|(m, _)| m.id == c.model)
                    .and_then(|(m, _)| m.max_output)
            });
            Candidate {
                host: def.map_or_else(String::new, |d| host_of(&d.base_url)),
                endpoint: c.endpoint,
                model: c.model,
                effort: c.effort,
                max_output,
            }
        })
        .collect())
}

/// The `routes` argument of a request: where it goes if it is admitted now.
pub fn pin(
    state: &ModelEndpoints,
    defaults: BudgetDefaults,
    args: &Value,
) -> Result<Value, String> {
    let to: Vec<Pinned> = plan(state, &parse_options(Some(args), defaults))?
        .into_iter()
        .map(|c| Pinned {
            endpoint: c.endpoint,
            host: c.host,
            model: c.model,
            effort: c.effort,
        })
        .collect();
    Ok(json!(to))
}

/// What a run uses when it leaves the queue: the candidates of now that it was admitted with. A key or a model list
/// that arrived meanwhile never adds a destination the owner was not shown.
pub fn held(
    state: &ModelEndpoints,
    opts: &Options,
) -> Result<(Option<u64>, CandidateSource), String> {
    let shown = |endpoint: &str, model: &str| {
        opts.routes.iter().any(|p| {
            p.endpoint == endpoint
                && p.model == model
                && host_now(state, endpoint).as_deref() == Some(p.host.as_str())
        })
    };
    let max_output = plan(state, opts)?
        .iter()
        .filter(|c| shown(&c.endpoint, &c.model))
        .filter_map(|c| c.max_output)
        .min();
    let mut found = state
        .router()
        .plan(&route_request(state, opts)?)
        .map_err(|e| e.to_string())?;
    found.retain(|c| shown(&c.endpoint, &c.model));
    if found.is_empty() {
        return Err("the models this run was started with are not available any more".to_owned());
    }
    Ok((max_output, CandidateSource::new(found)))
}

/// Why no route resolves for a request, in words for the caller; `None` when one does.
pub fn unrouted_reason(
    state: &ModelEndpoints,
    defaults: BudgetDefaults,
    args: &Value,
) -> Option<String> {
    if !state.has_credential() {
        return Some(
            "no endpoint with a credential is configured (add a model endpoint and its key in the Control Center)"
                .to_owned(),
        );
    }
    let opts = parse_options(Some(args), defaults);
    plan(state, &opts)
        .err()
        .map(|why| format!("no model can be routed: {why}"))
}

/// The owner's lines about where a task goes. `None` when no route resolves: the request is refused rather than shown
/// with a guess.
pub fn review_lines(defaults: BudgetDefaults, args: &Value) -> Option<Vec<String>> {
    let opts = parse_options(Some(args), defaults);
    let candidates = &opts.routes;
    if candidates.is_empty() {
        return None;
    }
    let mut hosts: Vec<&str> = Vec::new();
    for c in candidates {
        if !hosts.contains(&c.host.as_str()) {
            hosts.push(&c.host);
        }
    }
    let tried: Vec<String> = candidates
        .iter()
        .map(|c| {
            format!(
                "{} / {} (effort: {}, host: {})",
                c.endpoint,
                c.model,
                c.effort.as_deref().unwrap_or("the provider's default"),
                c.host
            )
        })
        .collect();
    let b = opts.budget;
    Some(vec![
        format!(
            "Runs on a model API: the task and every tool result the subagent reads are sent to {}.",
            hosts.join(", ")
        ),
        format!("Models, in the order they are tried: {}.", tried.join("; ")),
        format!(
            "Budget: at most {} model requests, {} tool calls, {} tokens (as the provider reports them) and {} minutes.",
            b.max_turns,
            b.max_tool_calls,
            b.max_tokens,
            b.max_wall_seconds.div_ceil(60)
        ),
        "File contents the subagent reads leave this machine for those hosts. Its tool calls follow the permission mode of the workspace, like the calls of the client that starts it.".to_owned(),
    ])
}

/// The name of a workload.
pub fn workload_name(w: Workload) -> &'static str {
    match w {
        Workload::Light => "light",
        Workload::Coding => "coding",
        Workload::Reasoning => "reasoning",
        Workload::Multimodal => "multimodal",
    }
}

/// Where each kind of work goes now, for callers: only the workloads a model takes.
pub fn routes(state: &ModelEndpoints, defaults: BudgetDefaults) -> Vec<Value> {
    ["light", "coding", "reasoning", "multimodal"]
        .iter()
        .filter_map(|w| {
            let opts = parse_options(Some(&json!({"workload": w})), defaults);
            let models: Vec<Value> = plan(state, &opts)
                .ok()?
                .iter()
                .map(|c| json!({"endpoint": c.endpoint, "model": c.model, "effort": c.effort}))
                .collect();
            Some(json!({"workload": w, "models": models}))
        })
        .collect()
}

/// What every run is told, from the guide callers can read too.
pub fn instructions() -> String {
    let Some(g) = codemcp_prompts::guide("subagent/model") else {
        return String::new();
    };
    let body = g.body.replace("\r\n", "\n");
    let Some((_, rest)) = body.split_once("## Instructions\n") else {
        return String::new();
    };
    rest.split("\n## ")
        .next()
        .unwrap_or_default()
        .trim()
        .to_owned()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn options_take_defaults_and_clamp_to_the_hard_limits() {
        let d = BudgetDefaults::default();
        let o = parse_options(None, d);
        assert_eq!(o.workload, Workload::Coding);
        assert_eq!(o.budget, d);
        let o = parse_options(
            Some(
                &json!({"model": "m", "effort": "high", "workload": "light", "budget": {"maxTurns": 3, "maxTokens": 999_999_999_999u64}}),
            ),
            d,
        );
        assert_eq!(o.model.as_deref(), Some("m"));
        assert_eq!(o.workload, Workload::Light);
        assert_eq!(o.budget.max_turns, 3);
        assert_eq!(o.budget.max_tokens, HARD.max_tokens);
        assert_eq!(o.budget.max_tool_calls, d.max_tool_calls);
    }

    #[test]
    fn the_instructions_come_from_the_guide_and_name_the_ending_tool() {
        assert!(instructions().contains(crate::subagent::RESULT_TOOL));
    }

    #[test]
    fn host_keeps_the_port_and_never_the_path_or_user_info() {
        assert_eq!(host_of("https://api.example.com/v1"), "api.example.com");
        assert_eq!(host_of("http://127.0.0.1:8080/v1"), "127.0.0.1:8080");
    }
}
