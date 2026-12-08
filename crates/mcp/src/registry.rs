//! Canonical tool and resource registry. Tools are defined once here; arguments are validated against the schema
//! before any backend sees them.

use codemcp_protocol::Category;
use serde_json::{Value, json};

/// A tool definition.
#[derive(Debug, Clone)]
pub struct ToolDef {
    /// Unique tool name.
    pub name: &'static str,
    /// Short display title.
    pub title: &'static str,
    /// What the tool does and its limits.
    pub description: &'static str,
    /// JSON Schema (draft 2020-12) of the arguments; must be an object schema.
    pub input_schema: Value,
    /// Privilege category (drives policy, approvals and handoff behaviour).
    pub category: Category,
}

/// A readable resource.
#[derive(Debug, Clone)]
pub struct ResourceDef {
    /// Absolute URI.
    pub uri: &'static str,
    /// Name.
    pub name: &'static str,
    /// Description.
    pub description: &'static str,
    /// MIME type of the content.
    pub mime_type: &'static str,
}

struct Compiled {
    def: ToolDef,
    validator: jsonschema::Validator,
}

/// The registry. Built once; immutable afterwards.
pub struct Registry {
    tools: Vec<Compiled>,
    resources: Vec<ResourceDef>,
}

impl Registry {
    /// Builds a registry, rejecting duplicate names and invalid schemas up front.
    pub fn new(tools: Vec<ToolDef>, resources: Vec<ResourceDef>) -> Result<Self, String> {
        let mut seen = std::collections::BTreeSet::new();
        let mut out = Vec::with_capacity(tools.len());
        for def in tools {
            if !seen.insert(def.name) {
                return Err(format!("duplicate tool {}", def.name));
            }
            if def.input_schema.get("type") != Some(&json!("object")) {
                return Err(format!("tool {} schema must be an object schema", def.name));
            }
            let validator = jsonschema::validator_for(&def.input_schema)
                .map_err(|e| format!("tool {}: {e}", def.name))?;
            out.push(Compiled { def, validator });
        }
        Ok(Self {
            tools: out,
            resources,
        })
    }

    /// Tool definitions in registration order.
    pub fn tools(&self) -> impl Iterator<Item = &ToolDef> {
        self.tools.iter().map(|c| &c.def)
    }

    /// Looks a tool up.
    pub fn tool(&self, name: &str) -> Option<&ToolDef> {
        self.tools
            .iter()
            .find(|c| c.def.name == name)
            .map(|c| &c.def)
    }

    /// Validates arguments; returns a short message listing the first problems.
    pub fn validate(&self, name: &str, args: &Value) -> Result<(), String> {
        let c = self
            .tools
            .iter()
            .find(|c| c.def.name == name)
            .ok_or_else(|| "unknown tool".to_owned())?;
        let errors: Vec<String> = c
            .validator
            .iter_errors(args)
            .take(3)
            .map(|e| e.to_string())
            .collect();
        if errors.is_empty() {
            Ok(())
        } else {
            Err(errors.join("; "))
        }
    }

    /// Resource definitions.
    pub fn resources(&self) -> &[ResourceDef] {
        &self.resources
    }

    /// Whether any resources are registered.
    pub fn has_resources(&self) -> bool {
        !self.resources.is_empty()
    }

    /// Whether any tools are registered.
    pub fn has_tools(&self) -> bool {
        !self.tools.is_empty()
    }
}
