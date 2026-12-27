//! The non-secret description of model endpoints and of the owner's routing policy (`model-api/endpoints.json`).
//! Everything is validated strictly: unknown keys are refused, counts and lengths are capped.

use super::store::{StoreFault, read_json, write_json_atomic};
use codemcp_agent_runtime::{ModelPolicy, ModelRef, Workload};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::fmt::Write as _;
use std::path::Path;

/// Most endpoints.
pub const MAX_ENDPOINTS: usize = 16;
/// Most accounts of one endpoint.
pub const MAX_ACCOUNTS: usize = 8;
/// Most extra headers of one endpoint.
pub const MAX_HEADERS: usize = 8;
/// Most manually entered models of one endpoint.
pub const MAX_MODELS: usize = 64;
/// Most models of one workload in the routing policy.
pub const MAX_REFS: usize = 8;
/// Longest model id.
pub const MAX_MODEL_ID: usize = 128;
/// Most requests one account runs at once.
pub const MAX_CONCURRENT: usize = 8;
/// Version of the file shape.
pub const FILE_VERSION: u32 = 1;
/// Most gateway templates the owner saves.
pub const MAX_TEMPLATES: usize = 32;
/// Most effort levels an owner states for a model.
pub const MAX_EFFORT_LEVELS: usize = 8;

/// The provider presets: id, label, wire protocol, base URL. Profiles keep a copy of the one they came from.
pub const BUILTIN_TEMPLATES: &[(&str, &str, FamilyId, &str)] = &[
    (
        "anthropic",
        "Anthropic",
        FamilyId::Anthropic,
        "https://api.anthropic.com/v1",
    ),
    (
        "openai",
        "OpenAI",
        FamilyId::OpenAiResponses,
        "https://api.openai.com/v1",
    ),
    (
        "openrouter",
        "OpenRouter",
        FamilyId::OpenAiChat,
        "https://openrouter.ai/api/v1",
    ),
    // Its Chat Completions refuses a tool turn whose reasoning is not sent back; its Messages API replays it.
    (
        "deepseek",
        "DeepSeek",
        FamilyId::Anthropic,
        "https://api.deepseek.com/anthropic",
    ),
    (
        "gemini",
        "Google Gemini",
        FamilyId::OpenAiChat,
        "https://generativelanguage.googleapis.com/v1beta/openai",
    ),
    (
        "mistral",
        "Mistral",
        FamilyId::OpenAiChat,
        "https://api.mistral.ai/v1",
    ),
    (
        "xai",
        "xAI (Grok)",
        FamilyId::OpenAiChat,
        "https://api.x.ai/v1",
    ),
    (
        "groq",
        "Groq",
        FamilyId::OpenAiChat,
        "https://api.groq.com/openai/v1",
    ),
];

/// The digest of a stored definition. A writer sends back the one it read, so a change made meanwhile is not lost.
pub fn revision<T: Serialize>(definition: &T) -> String {
    let bytes = serde_json::to_vec(definition).expect("a stored definition serializes");
    hex(&Sha256::digest(&bytes))
}

fn hex(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        let _ = write!(out, "{byte:02x}");
    }
    out
}

/// A random id given to a definition when it is made. It is part of the revision, so a definition that is deleted and
/// made again with the same fields is not taken for the one a writer read. Definitions stored before there were such
/// ids have none, which keeps their revision as it was.
pub fn creation_id() -> Option<String> {
    let mut bytes = [0u8; 16];
    getrandom::fill(&mut bytes).ok()?;
    Some(hex(&bytes))
}

/// A reusable provider address and protocol. It never holds a credential.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TemplateDef {
    /// Slug.
    pub id: String,
    /// Display label.
    pub label: String,
    /// Wire protocol.
    pub family: FamilyId,
    /// Normalized base URL.
    pub base_url: String,
    /// Set by the gateway when the gateway template is saved as new; empty for a built-in preset.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub creation_id: String,
}

impl TemplateDef {
    /// The preset with this id.
    pub fn builtin(id: &str) -> Option<Self> {
        BUILTIN_TEMPLATES
            .iter()
            .find(|(i, ..)| *i == id)
            .map(|&(id, label, family, base_url)| Self {
                id: id.to_owned(),
                label: label.to_owned(),
                family,
                base_url: base_url.to_owned(),
                creation_id: String::new(),
            })
    }

    /// Normalizes the URL and validates.
    pub fn validated(mut self) -> Result<Self, String> {
        if !slug_ok(&self.id) {
            return Err(
                "a gateway id is 1-32 characters: lowercase letters, digits and dashes".to_owned(),
            );
        }
        if !text_ok(&self.label, 64) {
            return Err("the gateway name must be text of at most 64 characters".to_owned());
        }
        self.base_url = normalized_url(&self.base_url)?;
        Ok(self)
    }
}

fn normalized_url(raw: &str) -> Result<String, String> {
    if raw.len() > 512 || raw.chars().any(char::is_control) {
        return Err("the base URL is not valid".to_owned());
    }
    codemcp_llm_api::normalize_base_url(raw).map_err(|e| e.message)
}

/// The wire protocol of an endpoint.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum FamilyId {
    /// OpenAI Chat Completions (and compatible servers).
    #[serde(rename = "openai-chat")]
    OpenAiChat,
    /// OpenAI Responses.
    #[serde(rename = "openai-responses")]
    OpenAiResponses,
    /// Anthropic Messages.
    #[serde(rename = "anthropic")]
    Anthropic,
}

/// An extra request header; its value is a secret held in memory.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct HeaderDef {
    /// Header name.
    pub name: String,
}

/// One account (credential) of an endpoint.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AccountDef {
    /// Owner-chosen label.
    pub label: String,
    /// Requests this account runs at once.
    #[serde(default = "one")]
    pub max_concurrent: usize,
}

fn one() -> usize {
    1
}

/// Capabilities the owner states for a model; they win over what the endpoint reports.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CapOverrides {
    /// Accepts tools.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tools: Option<bool>,
    /// Accepts images.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub images: Option<bool>,
    /// Supports thinking.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thinking: Option<bool>,
    /// Effort levels the owner verified the model accepts; empty means it takes no effort.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effort_levels: Option<Vec<String>>,
}

/// A model the owner entered by hand.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ManualModel {
    /// Model id as the endpoint accepts it.
    pub id: String,
    /// Context window in tokens.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub context_window: Option<u64>,
    /// Largest output in tokens.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_output: Option<u64>,
    /// Stated capabilities.
    #[serde(default)]
    pub capabilities: CapOverrides,
}

fn default_timeout() -> u64 {
    60_000
}

/// A model endpoint.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct EndpointDef {
    /// Slug, the endpoint's name in routing.
    pub id: String,
    /// Display label.
    pub label: String,
    /// Wire protocol.
    pub family: FamilyId,
    /// Base URL (`https`, or `http` for a loopback host).
    pub base_url: String,
    /// Extra headers (names only).
    #[serde(default)]
    pub headers: Vec<HeaderDef>,
    /// Accounts.
    pub accounts: Vec<AccountDef>,
    /// Models entered by hand or overridden.
    #[serde(default)]
    pub models: Vec<ManualModel>,
    /// Request timeout.
    #[serde(default = "default_timeout")]
    pub timeout_ms: u64,
    /// Anthropic only: the `anthropic-version` header.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub anthropic_version: Option<String>,
    /// The template the profile was created from, as it was then.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub template: Option<TemplateDef>,
    /// Set by the gateway when the endpoint is made; what a writer sends is ignored.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub creation_id: String,
}

fn slug_ok(s: &str) -> bool {
    let b = s.as_bytes();
    (1..=32).contains(&b.len())
        && b[0].is_ascii_alphanumeric()
        && b.iter()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || *c == b'-')
}

fn text_ok(s: &str, max: usize) -> bool {
    !s.trim().is_empty() && s.chars().count() <= max && !s.chars().any(char::is_control)
}

fn header_name_ok(s: &str) -> bool {
    (1..=64).contains(&s.len())
        && s.bytes()
            .all(|c| c.is_ascii_alphanumeric() || c == b'-' || c == b'_')
}

impl EndpointDef {
    /// Normalizes (lowercase header names) and validates. The URL, header names and the version are checked by
    /// building a client the way a request would, so the rules are the client's own.
    pub fn validated(mut self) -> Result<Self, String> {
        if !slug_ok(&self.id) {
            return Err(
                "an endpoint id is 1-32 characters: lowercase letters, digits and dashes"
                    .to_owned(),
            );
        }
        if !text_ok(&self.label, 64) {
            return Err("the endpoint label must be text of at most 64 characters".to_owned());
        }
        self.base_url = normalized_url(&self.base_url)?;
        if self.headers.len() > MAX_HEADERS {
            return Err(format!(
                "an endpoint has at most {MAX_HEADERS} extra headers"
            ));
        }
        for h in &mut self.headers {
            if !header_name_ok(&h.name) {
                return Err("a header name is not valid".to_owned());
            }
            h.name.make_ascii_lowercase();
        }
        let mut names: Vec<&str> = self.headers.iter().map(|h| h.name.as_str()).collect();
        names.sort_unstable();
        if names.windows(2).any(|w| w[0] == w[1]) {
            return Err("a header is listed twice".to_owned());
        }
        if self.accounts.is_empty() || self.accounts.len() > MAX_ACCOUNTS {
            return Err(format!("an endpoint has 1 to {MAX_ACCOUNTS} accounts"));
        }
        for a in &self.accounts {
            if !text_ok(&a.label, 32) {
                return Err("an account label must be text of at most 32 characters".to_owned());
            }
            if !(1..=MAX_CONCURRENT).contains(&a.max_concurrent) {
                return Err(format!(
                    "maxConcurrent must be between 1 and {MAX_CONCURRENT}"
                ));
            }
        }
        let mut labels: Vec<&str> = self.accounts.iter().map(|a| a.label.as_str()).collect();
        labels.sort_unstable();
        if labels.windows(2).any(|w| w[0] == w[1]) {
            return Err("an account label is used twice".to_owned());
        }
        if self.models.len() > MAX_MODELS {
            return Err(format!("an endpoint has at most {MAX_MODELS} models"));
        }
        for m in &self.models {
            if !text_ok(&m.id, MAX_MODEL_ID) {
                return Err("a model id must be text of at most 128 characters".to_owned());
            }
            if m.capabilities
                .effort_levels
                .as_ref()
                .is_some_and(|l| l.len() > MAX_EFFORT_LEVELS || l.iter().any(|e| !text_ok(e, 32)))
            {
                return Err("effort levels are at most 8 short names".to_owned());
            }
            if m.context_window == Some(0) || m.max_output == Some(0) {
                return Err(
                    "a model's context window and output limit must be above zero".to_owned(),
                );
            }
        }
        let mut ids: Vec<&str> = self.models.iter().map(|m| m.id.as_str()).collect();
        ids.sort_unstable();
        if ids.windows(2).any(|w| w[0] == w[1]) {
            return Err("a model is listed twice".to_owned());
        }
        if !(1_000..=600_000).contains(&self.timeout_ms) {
            return Err("timeoutMs must be between 1000 and 600000".to_owned());
        }
        match (&self.anthropic_version, self.family) {
            (None, _) => {}
            (Some(v), FamilyId::Anthropic) if text_ok(v, 32) => {}
            (Some(_), FamilyId::Anthropic) => {
                return Err("anthropicVersion is not valid".to_owned());
            }
            (Some(_), _) => {
                return Err("anthropicVersion applies to anthropic endpoints only".to_owned());
            }
        }
        // The client's own rules for the URL and the headers (https or loopback, no user info, no managed headers).
        let probe: BTreeMap<String, codemcp_llm_api::Secret> = self
            .headers
            .iter()
            .map(|h| (h.name.clone(), codemcp_llm_api::Secret::new("x")))
            .collect();
        super::state::build_client(&self, codemcp_llm_api::Secret::new(""), probe)
            .map_err(|e| e.message)?;
        Ok(self)
    }
}

/// One routed model.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RefDef {
    /// Endpoint id.
    pub endpoint: String,
    /// Model id.
    pub model: String,
    /// Reasoning effort.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effort: Option<String>,
}

/// The owner's routing policy: preference lists per workload.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PolicyDef {
    /// `light`, `coding`, `reasoning`, `multimodal` -> ordered models.
    #[serde(default)]
    pub workloads: BTreeMap<String, Vec<RefDef>>,
    /// Effort for a model without one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_effort: Option<String>,
}

/// The workload named by `s`.
pub fn parse_workload(s: &str) -> Option<Workload> {
    match s {
        "light" => Some(Workload::Light),
        "coding" => Some(Workload::Coding),
        "reasoning" => Some(Workload::Reasoning),
        "multimodal" => Some(Workload::Multimodal),
        _ => None,
    }
}

impl PolicyDef {
    /// Validates the shape; `known` says whether an endpoint id exists.
    pub fn validated(self, known: impl Fn(&str) -> bool) -> Result<Self, String> {
        for (w, refs) in &self.workloads {
            if parse_workload(w).is_none() {
                return Err("workloads are light, coding, reasoning and multimodal".to_owned());
            }
            if refs.len() > MAX_REFS {
                return Err(format!("a workload lists at most {MAX_REFS} models"));
            }
            for (i, r) in refs.iter().enumerate() {
                if refs[..i]
                    .iter()
                    .any(|o| o.endpoint == r.endpoint && o.model == r.model)
                {
                    return Err("a workload lists a model twice".to_owned());
                }
                if !known(&r.endpoint) {
                    return Err("a routed model names an endpoint that does not exist".to_owned());
                }
                if !text_ok(&r.model, MAX_MODEL_ID) {
                    return Err("a routed model id is not valid".to_owned());
                }
                if r.effort.as_deref().is_some_and(|e| !text_ok(e, 32)) {
                    return Err("an effort must be short text".to_owned());
                }
            }
        }
        if self
            .default_effort
            .as_deref()
            .is_some_and(|e| !text_ok(e, 32))
        {
            return Err("the default effort must be short text".to_owned());
        }
        Ok(self)
    }

    /// The router's form.
    pub fn to_policy(&self) -> ModelPolicy {
        let mut p = ModelPolicy {
            default_effort: self.default_effort.clone(),
            ..ModelPolicy::default()
        };
        for (w, refs) in &self.workloads {
            if let Some(w) = parse_workload(w) {
                p.workloads.insert(
                    w,
                    refs.iter()
                        .map(|r| ModelRef {
                            endpoint: r.endpoint.clone(),
                            model: r.model.clone(),
                            effort: r.effort.clone(),
                        })
                        .collect(),
                );
            }
        }
        p
    }
}

/// The file: endpoints and policy.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct EndpointsDoc {
    /// File version.
    #[serde(default)]
    pub version: u32,
    /// The endpoints.
    #[serde(default)]
    pub endpoints: Vec<EndpointDef>,
    /// The routing policy.
    #[serde(default)]
    pub policy: PolicyDef,
    /// Changes with every change of the policy, so that an editor cannot overwrite what it has not seen.
    #[serde(default)]
    pub revision: u64,
    /// Gateway templates the owner saved.
    #[serde(default)]
    pub templates: Vec<TemplateDef>,
}

impl EndpointsDoc {
    /// Reads and validates the file. A missing file is an empty document; anything that cannot be kept whole is a
    /// fault, so a change never drops what the owner had.
    pub fn read(path: &Path) -> Result<Self, StoreFault> {
        read_json(path, u64::from(FILE_VERSION))?.map_or_else(|| Ok(Self::default()), Self::parse)
    }

    /// Validates the document of a file.
    pub fn parse(v: serde_json::Value) -> Result<Self, StoreFault> {
        let bad = |why: &str| StoreFault::Malformed(why.to_owned());
        let doc: EndpointsDoc =
            serde_json::from_value(v).map_err(|_| bad("it does not have the expected fields"))?;
        if doc.endpoints.len() > MAX_ENDPOINTS || doc.templates.len() > MAX_TEMPLATES {
            return Err(bad("it holds too many entries"));
        }
        let mut out = EndpointsDoc {
            version: FILE_VERSION,
            ..Self::default()
        };
        for e in doc.endpoints {
            let e = e.validated().map_err(StoreFault::Malformed)?;
            if out.endpoints.iter().any(|o| o.id == e.id) {
                return Err(bad("two profiles have the same id"));
            }
            out.endpoints.push(e);
        }
        out.revision = doc.revision;
        for t in doc.templates {
            let t = t.validated().map_err(StoreFault::Malformed)?;
            // An id that became a built-in provider since: profiles keep their own copy of the address.
            if TemplateDef::builtin(&t.id).is_some() {
                continue;
            }
            if out.templates.iter().any(|o| o.id == t.id) {
                return Err(bad("two gateways have the same id"));
            }
            out.templates.push(t);
        }
        let ids: Vec<String> = out.endpoints.iter().map(|e| e.id.clone()).collect();
        let mut policy = doc.policy;
        // Files written before a pair had to be unique keep their order, without the repeats.
        for refs in policy.workloads.values_mut() {
            let mut seen: Vec<(String, String)> = Vec::new();
            refs.retain(|r| {
                let pair = (r.endpoint.clone(), r.model.clone());
                let new = !seen.contains(&pair);
                if new {
                    seen.push(pair);
                }
                new
            });
        }
        out.policy = policy
            .validated(|id| ids.iter().any(|i| i == id))
            .map_err(StoreFault::Malformed)?;
        Ok(out)
    }

    /// Writes the file atomically.
    pub fn save(&self, path: &Path) -> std::io::Result<()> {
        let mut doc = self.clone();
        doc.version = FILE_VERSION;
        write_json_atomic(path, &serde_json::to_value(&doc)?)
    }

    /// The endpoint with this id.
    pub fn endpoint(&self, id: &str) -> Option<&EndpointDef> {
        self.endpoints.iter().find(|e| e.id == id)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn def(v: serde_json::Value) -> Result<EndpointDef, String> {
        serde_json::from_value::<EndpointDef>(v)
            .map_err(|e| e.to_string())?
            .validated()
    }

    fn base() -> serde_json::Value {
        json!({"id": "main", "label": "Main", "family": "openai-chat", "baseUrl": "https://api.example.com/v1",
               "accounts": [{"label": "a", "maxConcurrent": 2}]})
    }

    #[test]
    fn a_valid_endpoint_is_normalized() {
        let mut v = base();
        v["headers"] = json!([{"name": "OpenAI-Organization"}]);
        let e = def(v).unwrap();
        assert_eq!(e.headers[0].name, "openai-organization");
        assert_eq!(e.timeout_ms, 60_000);
    }

    #[test]
    fn urls_follow_the_client_rules() {
        for ok in [
            "https://h/v1",
            "http://127.0.0.1:8080/v1",
            "http://localhost/v1",
        ] {
            let mut v = base();
            v["baseUrl"] = json!(ok);
            assert!(def(v).is_ok(), "{ok}");
        }
        for bad in [
            "http://example.com/v1",
            "https://u:p@h/v1",
            "ftp://h",
            "nope",
        ] {
            let mut v = base();
            v["baseUrl"] = json!(bad);
            assert!(def(v).is_err(), "{bad}");
        }
    }

    #[test]
    fn unknown_keys_bad_counts_and_managed_headers_are_refused() {
        let mut v = base();
        v["extra"] = json!(1);
        assert!(def(v).is_err());
        let mut v = base();
        v["accounts"] = json!([]);
        assert!(def(v).is_err());
        let mut v = base();
        v["accounts"] = json!([{"label": "a"}, {"label": "a"}]);
        assert!(def(v).is_err());
        let mut v = base();
        v["headers"] = json!([{"name": "Authorization"}]);
        assert!(def(v).is_err());
        let mut v = base();
        v["id"] = json!("Bad Id");
        assert!(def(v).is_err());
        let mut v = base();
        v["models"] = json!([{"id": "m"}, {"id": "m"}]);
        assert!(def(v).is_err());
        let mut v = base();
        v["anthropicVersion"] = json!("2023-06-01");
        assert!(
            def(v).is_err(),
            "a version only applies to anthropic endpoints"
        );
    }

    #[test]
    fn the_policy_refuses_unknown_endpoints_and_workloads() {
        let p: PolicyDef = serde_json::from_value(
            json!({"workloads": {"coding": [{"endpoint": "main", "model": "m"}]}}),
        )
        .unwrap();
        assert!(p.clone().validated(|id| id == "main").is_ok());
        assert!(p.validated(|_| false).is_err());
        let p: PolicyDef = serde_json::from_value(json!({"workloads": {"heavy": []}})).unwrap();
        assert!(p.validated(|_| true).is_err());
        assert!(serde_json::from_value::<PolicyDef>(json!({"other": 1})).is_err());
    }

    #[test]
    fn the_file_round_trips_and_one_that_cannot_be_kept_whole_is_a_fault() {
        let dir = std::env::temp_dir().join(format!("codemcp-endpoints-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("endpoints.json");
        let doc = EndpointsDoc {
            endpoints: vec![def(base()).unwrap()],
            ..EndpointsDoc::default()
        };
        doc.save(&path).unwrap();
        let back = EndpointsDoc::read(&path).unwrap();
        assert_eq!(back.endpoints, doc.endpoints);
        let mut broken = base();
        broken["baseUrl"] = json!("ftp://x");
        for bad in [
            json!({"version": 1, "endpoints": [base(), base()]}),
            json!({"version": 1, "endpoints": [base(), broken]}),
            json!({"version": 1, "surprise": true}),
            json!({"version": 1, "policy": {"workloads": {"coding": [{"endpoint": "gone", "model": "m"}]}}}),
        ] {
            std::fs::write(&path, bad.to_string()).unwrap();
            assert_eq!(
                EndpointsDoc::read(&path).unwrap_err().code(),
                "malformed",
                "{bad}"
            );
        }
        let _ = std::fs::remove_dir_all(&dir);
    }
}
