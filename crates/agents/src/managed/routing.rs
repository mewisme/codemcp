//! What a managed agent is routed to and what it may do beyond its scopes: the per-attempt
//! route and usage, the live capacity hook, and the immutable per-agent policy.

use super::error::ManagedError;
use codemcp_path_policy::{Compiled, Options, PolicySpec};
use serde::{Deserialize, Serialize};
use std::sync::Arc;

/// Live capacity of a backend, looked up by backend id. `None` means "use the capacity stored
/// with the agent". A resolver lets the runtime change capacity (a backend disabled, a key
/// pool shrinking) without rewriting agents that are already queued.
pub type CapacityFn = Arc<dyn Fn(&str) -> Option<u32> + Send + Sync>;

/// Longest label of a route field.
pub const MAX_ROUTE_FIELD: usize = 128;
/// Most tool names in a policy list.
pub const MAX_POLICY_TOOLS: usize = 64;
/// Longest tool name in a policy list.
pub const MAX_POLICY_TOOL_NAME: usize = 64;
/// Upstream servers one agent can be delegated.
pub const MAX_POLICY_CAPABILITIES: usize = 16;
/// Most path layers of a policy (a policy of a child adds one to its parent's).
pub const MAX_POLICY_LAYERS: usize = codemcp_path_policy::MAX_LAYERS;

/// Where an attempt actually ran. Labels only: never a URL, key or header.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Route {
    /// Model endpoint (an owner-chosen label).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub endpoint: Option<String>,
    /// Account or key label of the endpoint.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub account: Option<String>,
    /// Model id as the provider reports it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    /// Reasoning effort requested.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effort: Option<String>,
}

impl Route {
    /// Clip every field to [`MAX_ROUTE_FIELD`] characters and drop control characters.
    pub fn sanitized(&self) -> Route {
        let clean = |v: &Option<String>| {
            v.as_ref()
                .map(|s| {
                    s.chars()
                        .filter(|c| !c.is_control())
                        .take(MAX_ROUTE_FIELD)
                        .collect::<String>()
                })
                .filter(|s| !s.is_empty())
        };
        Route {
            endpoint: clean(&self.endpoint),
            account: clean(&self.account),
            model: clean(&self.model),
            effort: clean(&self.effort),
        }
    }
}

/// Usage of one attempt, accumulated from the runtime's reports. No prices, no content.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AttemptUsage {
    /// Provider requests made.
    #[serde(default)]
    pub requests: u64,
    /// Input tokens.
    #[serde(default)]
    pub input_tokens: u64,
    /// Output tokens.
    #[serde(default)]
    pub output_tokens: u64,
    /// Input tokens served from a cache.
    #[serde(default)]
    pub cache_read_tokens: u64,
    /// Input tokens written to a cache.
    #[serde(default)]
    pub cache_write_tokens: u64,
    /// Reasoning tokens.
    #[serde(default)]
    pub reasoning_tokens: u64,
    /// Tool calls the model made.
    #[serde(default)]
    pub tool_calls: u64,
    /// Time spent waiting for the provider, in milliseconds.
    #[serde(default)]
    pub latency_ms: u64,
}

impl AttemptUsage {
    /// Add another report, saturating.
    pub fn add(&mut self, o: &AttemptUsage) {
        self.requests = self.requests.saturating_add(o.requests);
        self.input_tokens = self.input_tokens.saturating_add(o.input_tokens);
        self.output_tokens = self.output_tokens.saturating_add(o.output_tokens);
        self.cache_read_tokens = self.cache_read_tokens.saturating_add(o.cache_read_tokens);
        self.cache_write_tokens = self.cache_write_tokens.saturating_add(o.cache_write_tokens);
        self.reasoning_tokens = self.reasoning_tokens.saturating_add(o.reasoning_tokens);
        self.tool_calls = self.tool_calls.saturating_add(o.tool_calls);
        self.latency_ms = self.latency_ms.saturating_add(o.latency_ms);
    }
}

/// What an agent may do beyond its category scopes. Fixed at spawn, never changed, never
/// readable by the child. The effective policy of a child is its parent's policy narrowed by its
/// own request, so a child is never wider than its parent.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AgentPolicy {
    /// Only these tools may be called (`None`: every delegable tool of the scopes).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tools_allow: Option<Vec<String>>,
    /// These tools are never callable; wins over `tools_allow`.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub tools_deny: Vec<String>,
    /// Path constraints; a path must satisfy EVERY layer (conjunction).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub path_layers: Vec<PolicySpec>,
    /// Upstream MCP servers (aliases) whose tools the agent was delegated; none by default.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub capabilities: Vec<String>,
    /// Capability profiles of the workspace that all narrow what the agent sees and may call.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub profiles: Vec<String>,
}

fn tool_name_ok(name: &str) -> bool {
    // Upstream tool names keep the server's letters and may hold `-`.
    let upstream = name.starts_with("mcp__");
    !name.is_empty()
        && name.len() <= MAX_POLICY_TOOL_NAME
        && name.bytes().all(|b| {
            b.is_ascii_lowercase()
                || b.is_ascii_digit()
                || b == b'_'
                || (upstream && (b.is_ascii_uppercase() || b == b'-'))
        })
}

/// The name a tool has now, for a list stored before `eval` became `execute`: a stored deny must keep denying.
fn current_name(tool: &str) -> &str {
    match tool {
        "eval" => "execute",
        "eval_sessions" => "execute_sessions",
        "eval_status" => "execute_status",
        "eval_interrupt" => "execute_interrupt",
        "eval_reset" => "execute_reset",
        other => other,
    }
}

impl AgentPolicy {
    /// Nothing restricted.
    pub fn is_empty(&self) -> bool {
        self.tools_allow.is_none()
            && self.tools_deny.is_empty()
            && self.path_layers.is_empty()
            && self.capabilities.is_empty()
            && self.profiles.is_empty()
    }

    /// There is at least one path constraint (every tool must then be path-aware).
    pub fn has_paths(&self) -> bool {
        !self.path_layers.is_empty()
    }

    /// Check names, caps and that every path layer compiles.
    pub fn validate(&self) -> Result<(), ManagedError> {
        let invalid = |m: &str| ManagedError::Invalid(m.to_string());
        for list in [self.tools_allow.as_deref().unwrap_or(&[]), &self.tools_deny] {
            if list.len() > MAX_POLICY_TOOLS {
                return Err(invalid("policy lists too many tools"));
            }
            if list.iter().any(|t| !tool_name_ok(t)) {
                return Err(invalid("policy tool names must be snake_case tool names"));
            }
        }
        if self.capabilities.len() > MAX_POLICY_CAPABILITIES
            || self.capabilities.iter().any(|a| {
                a.is_empty()
                    || a.len() > MAX_POLICY_TOOL_NAME
                    || !a
                        .bytes()
                        .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
            })
        {
            return Err(invalid("policy capabilities must be a few MCP server ids"));
        }
        if self.path_layers.len() > MAX_POLICY_LAYERS {
            return Err(invalid("policy has too many path layers"));
        }
        self.compile_paths(&Options::default())
            .map(|_| ())
            .map_err(|e| ManagedError::Invalid(format!("path policy: {e}")))
    }

    /// The compiled path matcher (`None` when the policy has no path constraint).
    pub fn compile_paths(
        &self,
        options: &Options,
    ) -> Result<Option<Compiled>, codemcp_path_policy::PolicyError> {
        if self.path_layers.is_empty() {
            return Ok(None);
        }
        Compiled::layered(self.path_layers.clone(), options).map(Some)
    }

    /// Whether the tool passes the allow and deny lists.
    pub fn permits_tool(&self, tool: &str) -> bool {
        if self.tools_deny.iter().any(|t| current_name(t) == tool) {
            return false;
        }
        self.tools_allow
            .as_ref()
            .is_none_or(|a| a.iter().any(|t| current_name(t) == tool))
    }

    /// This policy narrowed by `parent`: the allow lists intersect, the deny lists unite and the
    /// path layers stack. The result is never wider than either.
    pub fn within(&self, parent: &AgentPolicy) -> AgentPolicy {
        let tools_allow = match (&self.tools_allow, &parent.tools_allow) {
            (Some(a), Some(b)) => Some(a.iter().filter(|t| b.contains(t)).cloned().collect()),
            (Some(a), None) => Some(a.clone()),
            (None, Some(b)) => Some(b.clone()),
            (None, None) => None,
        };
        let mut tools_deny = parent.tools_deny.clone();
        for t in &self.tools_deny {
            if !tools_deny.contains(t) {
                tools_deny.push(t.clone());
            }
        }
        let mut path_layers = parent.path_layers.clone();
        path_layers.extend(self.path_layers.iter().cloned());
        let capabilities = self
            .capabilities
            .iter()
            .filter(|c| parent.capabilities.contains(c))
            .cloned()
            .collect();
        let mut profiles = parent.profiles.clone();
        for p in &self.profiles {
            if !profiles.contains(p) {
                profiles.push(p.clone());
            }
        }
        AgentPolicy {
            tools_allow,
            tools_deny,
            path_layers,
            capabilities,
            profiles,
        }
    }

    /// Deterministic text of the policy for an approval prompt or an owner view.
    pub fn summary(&self) -> String {
        let mut lines = Vec::new();
        if let Some(a) = &self.tools_allow {
            lines.push(format!("tools allowed: {}", a.join(", ")));
        }
        if !self.tools_deny.is_empty() {
            lines.push(format!("tools denied: {}", self.tools_deny.join(", ")));
        }
        if !self.capabilities.is_empty() {
            lines.push(format!(
                "MCP servers delegated (their tools act with your rights): {}",
                self.capabilities.join(", ")
            ));
        }
        if let Ok(Some(c)) = self.compile_paths(&Options::default()) {
            lines.push(format!("paths: {}", c.to_summary()));
        } else if self.has_paths() {
            lines.push("paths: <invalid>".to_string());
        }
        if lines.is_empty() {
            "no extra restrictions".to_string()
        } else {
            lines.join("\n")
        }
    }
}
