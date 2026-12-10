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

/// One argument a prompt accepts. Values are always strings.
#[derive(Debug, Clone)]
pub struct PromptArgDef {
    /// Argument name (`[a-z][a-z0-9_]*`).
    pub name: &'static str,
    /// What the argument is for.
    pub description: &'static str,
    /// Whether the client must supply it.
    pub required: bool,
}

/// A prompt template the person can pick in their client. Rendering is text only and has no effect.
#[derive(Debug, Clone)]
pub struct PromptDef {
    /// Unique name (`[a-z][a-z0-9_]*`, at most 64 characters).
    pub name: &'static str,
    /// Short display title.
    pub title: &'static str,
    /// What the prompt asks the model to do.
    pub description: &'static str,
    /// Declared arguments; anything else is refused.
    pub arguments: Vec<PromptArgDef>,
}

/// Longest accepted value of one prompt argument, in bytes.
pub const MAX_PROMPT_ARG_BYTES: usize = 4096;
/// Longest accepted sum of all prompt argument values, in bytes.
pub const MAX_PROMPT_ARGS_TOTAL_BYTES: usize = 16 * 1024;

fn plain_name(s: &str) -> bool {
    let mut chars = s.chars();
    s.len() <= 64
        && chars.next().is_some_and(|c| c.is_ascii_lowercase())
        && chars.all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '_')
}

impl PromptDef {
    /// Checks the definition itself (names, duplicates).
    fn validate(&self) -> Result<(), String> {
        if !plain_name(self.name) {
            return Err(format!("prompt name {:?} is not a plain name", self.name));
        }
        let mut seen = std::collections::BTreeSet::new();
        for a in &self.arguments {
            if !plain_name(a.name) || !seen.insert(a.name) {
                return Err(format!(
                    "prompt {}: bad or duplicate argument {:?}",
                    self.name, a.name
                ));
            }
        }
        Ok(())
    }

    /// Checks a request's arguments: every key declared, every value a bounded string, every required one present.
    pub fn check_arguments(&self, args: &serde_json::Map<String, Value>) -> Result<(), String> {
        let mut total = 0usize;
        for (k, v) in args {
            if !self.arguments.iter().any(|a| a.name == k) {
                return Err(format!("unknown argument {k:?}"));
            }
            let Some(s) = v.as_str() else {
                return Err(format!("argument {k} must be a string"));
            };
            if s.len() > MAX_PROMPT_ARG_BYTES {
                return Err(format!(
                    "argument {k} is longer than {MAX_PROMPT_ARG_BYTES} bytes"
                ));
            }
            total += s.len();
        }
        if total > MAX_PROMPT_ARGS_TOTAL_BYTES {
            return Err(format!(
                "arguments are longer than {MAX_PROMPT_ARGS_TOTAL_BYTES} bytes together"
            ));
        }
        if let Some(a) = self
            .arguments
            .iter()
            .find(|a| a.required && !args.contains_key(a.name))
        {
            return Err(format!("missing required argument {}", a.name));
        }
        Ok(())
    }
}

struct Compiled {
    def: ToolDef,
    validator: jsonschema::Validator,
}

/// The registry. Built once; immutable afterwards.
pub struct Registry {
    tools: Vec<Compiled>,
    resources: Vec<ResourceDef>,
    prompts: Vec<PromptDef>,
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
            prompts: Vec::new(),
        })
    }

    /// Adds the prompt templates, rejecting duplicates and malformed definitions.
    pub fn with_prompts(mut self, prompts: Vec<PromptDef>) -> Result<Self, String> {
        let mut seen = std::collections::BTreeSet::new();
        for p in &prompts {
            p.validate()?;
            if !seen.insert(p.name) {
                return Err(format!("duplicate prompt {}", p.name));
            }
        }
        self.prompts = prompts;
        Ok(self)
    }

    /// Prompt definitions in registration order.
    pub fn prompts(&self) -> impl Iterator<Item = &PromptDef> {
        self.prompts.iter()
    }

    /// Looks a prompt up.
    pub fn prompt(&self, name: &str) -> Option<&PromptDef> {
        self.prompts.iter().find(|p| p.name == name)
    }

    /// Whether any prompts are registered.
    pub fn has_prompts(&self) -> bool {
        !self.prompts.is_empty()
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
