//! The restrictions of a run beyond its scopes.

use codemcp_path_policy::{Options, PolicySpec, describe_layers};

/// Most tool names in a policy list.
const MAX_POLICY_TOOLS: usize = 64;
/// Longest tool name in a policy list.
const MAX_POLICY_TOOL_NAME: usize = 64;
/// Upstream servers one run can be delegated.
const MAX_POLICY_CAPABILITIES: usize = 16;
/// Most path layers of a policy.
const MAX_POLICY_LAYERS: usize = codemcp_path_policy::MAX_LAYERS;

/// What a run may do beyond its category scopes. Fixed when the run is admitted.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct RunPolicy {
    /// Only these tools may be called (`None`: every delegable tool of the scopes).
    pub tools_allow: Option<Vec<String>>,
    /// These tools are never callable; wins over `tools_allow`.
    pub tools_deny: Vec<String>,
    /// Path constraints; a path must satisfy EVERY layer (conjunction).
    pub path_layers: Vec<PolicySpec>,
    /// Upstream MCP servers (aliases) whose tools the run was delegated; none by default.
    pub capabilities: Vec<String>,
    /// Capability profiles of the workspace that all narrow what the run sees and may call.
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

impl RunPolicy {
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
    pub fn validate(&self) -> Result<(), String> {
        let invalid = |m: &str| m.to_string();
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
        describe_layers(&self.path_layers, &Options::default())
            .map(|_| ())
            .map_err(|e| format!("path policy: {e}"))
    }

    /// Whether the tool passes the allow and deny lists.
    pub fn permits_tool(&self, tool: &str) -> bool {
        if self.tools_deny.iter().any(|t| t == tool) {
            return false;
        }
        self.tools_allow
            .as_ref()
            .is_none_or(|a| a.iter().any(|t| t == tool))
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
        if self.has_paths() {
            let paths = describe_layers(&self.path_layers, &Options::default());
            lines.push(format!(
                "paths: {}",
                paths.as_deref().unwrap_or("<invalid>")
            ));
        }
        if lines.is_empty() {
            "no extra restrictions".to_string()
        } else {
            lines.join("\n")
        }
    }
}
