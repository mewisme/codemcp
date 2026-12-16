//! The structured plan ledger: schema, size limits, canonical hashing and lint.

use crate::PlanError;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};

/// Largest ledger JSON in bytes.
pub const MAX_LEDGER_BYTES: usize = 128 * 1024;
/// Longest string anywhere in a ledger, in characters.
pub const MAX_STRING: usize = 4000;
/// Most items in any ledger array.
pub const MAX_ARRAY: usize = 200;
/// Most steps in a ledger.
pub const MAX_STEPS: usize = 100;

/// Where a locked decision came from.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
pub enum DecisionSource {
    /// Locked by a person in the Control Center.
    #[serde(rename = "user")]
    User,
    /// Reported by an agent.
    #[serde(rename = "agent-reported")]
    #[default]
    AgentReported,
    /// Taken from documentation.
    #[serde(rename = "docs")]
    Docs,
}

/// Evidence tag: verified, web, docs, inferred, memory.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum Tag {
    /// Verified in source.
    V,
    /// Web.
    W,
    /// Documentation.
    D,
    /// Inferred.
    I,
    /// Memory.
    M,
}

/// How a step is verified (never executed by the store).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum VerifyType {
    /// A shell command a person or agent may run.
    Command,
    /// A manual check.
    Manual,
    /// A test to run.
    Test,
}

/// Goal and success criteria.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields, default)]
pub struct Goal {
    /// Goal text.
    pub text: String,
    /// Success criteria.
    pub success_criteria: Vec<String>,
}

/// Fixed and user-set constraints.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields, default)]
pub struct Constraints {
    /// Constraints that come from the environment.
    pub fixed: Vec<String>,
    /// Constraints chosen by the user.
    pub user_set: Vec<String>,
}

/// A locked decision.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Decision {
    /// Item id.
    pub id: String,
    /// The decision.
    pub decision: String,
    /// Why.
    #[serde(default)]
    pub why: String,
    /// Alternatives that were rejected.
    #[serde(default)]
    pub rejected_alternatives: Vec<String>,
    /// Origin.
    #[serde(default)]
    pub source: DecisionSource,
}

/// An open question.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct OpenItem {
    /// Item id.
    pub id: String,
    /// The question.
    pub text: String,
    /// Whether it blocks submission of the design.
    #[serde(default)]
    pub blocking: bool,
    /// Suggested default.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub recommended_default: Option<String>,
}

/// An assumption.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Assumption {
    /// Text.
    pub text: String,
    /// Evidence tag.
    pub tag: Tag,
}

/// A risk and its mitigation.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Risk {
    /// The risk.
    pub risk: String,
    /// Mitigation or reversal.
    #[serde(default)]
    pub mitigation: String,
}

/// A research source.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Source {
    /// URL or path.
    #[serde(default)]
    pub url: String,
    /// Date read, `YYYY-MM-DD`.
    #[serde(default)]
    pub read_on: String,
    /// What it supports.
    #[serde(default)]
    pub supports: String,
    /// Evidence tag.
    pub tag: Tag,
}

/// One verification entry of a step.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Verification {
    /// Kind.
    #[serde(rename = "type")]
    pub kind: VerifyType,
    /// Command, test name or manual instruction.
    pub value: String,
}

/// An implementation step.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Step {
    /// Step id.
    pub id: String,
    /// Title.
    pub title: String,
    /// Longer description.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    /// Ids of steps that must finish first.
    #[serde(default)]
    pub depends_on: Vec<String>,
    /// Whether it may run in parallel with unrelated steps.
    #[serde(default)]
    pub parallelizable: bool,
    /// Acceptance criteria.
    #[serde(default)]
    pub acceptance_criteria: Vec<String>,
    /// Verification entries.
    #[serde(default)]
    pub verification: Vec<Verification>,
}

/// The full ledger.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields, default)]
pub struct Ledger {
    /// Goal.
    pub goal: Goal,
    /// Constraints.
    pub constraints: Constraints,
    /// Locked decisions.
    pub locked_decisions: Vec<Decision>,
    /// Open items.
    pub open_items: Vec<OpenItem>,
    /// Assumptions.
    pub assumptions: Vec<Assumption>,
    /// Risks.
    pub risks: Vec<Risk>,
    /// Sources.
    pub sources: Vec<Source>,
    /// Steps.
    pub steps: Vec<Step>,
}

fn walk(v: &Value) -> Result<(), PlanError> {
    match v {
        Value::String(s) if s.chars().count() > MAX_STRING => Err(PlanError::Invalid(format!(
            "ledger strings are limited to {MAX_STRING} characters"
        ))),
        Value::Array(a) => {
            if a.len() > MAX_ARRAY {
                return Err(PlanError::Invalid(format!(
                    "ledger arrays are limited to {MAX_ARRAY} items"
                )));
            }
            a.iter().try_for_each(walk)
        }
        Value::Object(o) => o.values().try_for_each(walk),
        _ => Ok(()),
    }
}

impl Ledger {
    /// Parses and size-checks a ledger given as JSON. Structural graph problems are not refused here (they are lint
    /// findings), only schema and limit violations.
    pub fn from_value(v: &Value) -> Result<Self, PlanError> {
        if !v.is_object() {
            return Err(PlanError::Invalid("ledger must be an object".into()));
        }
        if v.to_string().len() > MAX_LEDGER_BYTES {
            return Err(PlanError::Invalid(format!(
                "ledger is limited to {} KiB",
                MAX_LEDGER_BYTES / 1024
            )));
        }
        walk(v)?;
        let l: Ledger = serde_json::from_value(v.clone())
            .map_err(|e| PlanError::Invalid(format!("ledger is invalid: {e}")))?;
        if l.steps.len() > MAX_STEPS {
            return Err(PlanError::Invalid(format!(
                "a ledger holds at most {MAX_STEPS} steps"
            )));
        }
        Ok(l)
    }

    /// Normalized JSON (defaults filled in).
    pub fn to_value(&self) -> Value {
        serde_json::to_value(self).unwrap_or(Value::Null)
    }

    /// `sha256:` hash of the canonical form.
    pub fn hash(&self) -> String {
        let mut out = String::new();
        canonical(&self.to_value(), &mut out);
        sha256_hex(out.as_bytes())
    }
}

/// Appends the canonical JSON of `v` (sorted keys, no whitespace).
pub fn canonical(v: &Value, out: &mut String) {
    match v {
        Value::Object(o) => {
            let mut keys: Vec<&String> = o.keys().collect();
            keys.sort();
            out.push('{');
            for (i, k) in keys.into_iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                out.push_str(&Value::String(k.clone()).to_string());
                out.push(':');
                canonical(&o[k], out);
            }
            out.push('}');
        }
        Value::Array(a) => {
            out.push('[');
            for (i, x) in a.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                canonical(x, out);
            }
            out.push(']');
        }
        other => out.push_str(&other.to_string()),
    }
}

/// `"sha256:" + hex(sha256(bytes))`.
pub fn sha256_hex(bytes: &[u8]) -> String {
    use std::fmt::Write as _;
    let d = Sha256::digest(bytes);
    let mut s = String::with_capacity(71);
    s.push_str("sha256:");
    for b in d.iter() {
        let _ = write!(s, "{b:02x}");
    }
    s
}

/// One lint result.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Finding {
    /// Stable code.
    pub code: String,
    /// Human text (never plan body text).
    pub message: String,
    /// Where, when there is a specific item.
    #[serde(rename = "where", skip_serializing_if = "Option::is_none")]
    pub location: Option<String>,
}

fn f(code: &str, message: impl Into<String>, location: Option<String>) -> Finding {
    Finding {
        code: code.into(),
        message: message.into(),
        location,
    }
}

/// Whether `s` is a valid item id.
pub fn valid_id(s: &str) -> bool {
    (1..=40).contains(&s.len())
        && s.chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '.' || c == '_' || c == '-')
}

const SECTIONS: [&str; 9] = [
    "goal",
    "decisions",
    "design",
    "impact map",
    "implementation steps",
    "verification",
    "risks",
    "unknowns",
    "sources",
];

fn heading_name(line: &str) -> Option<String> {
    let rest = line.strip_prefix("##")?;
    if rest.starts_with('#') {
        return None;
    }
    let rest = rest.trim_start();
    let digits = rest.chars().take_while(char::is_ascii_digit).count();
    let rest = if digits > 0 {
        let after = &rest[digits..];
        match after.strip_prefix('.').or_else(|| after.strip_prefix(')')) {
            Some(r) => r.trim_start(),
            None => rest,
        }
    } else {
        rest
    };
    Some(rest.to_lowercase())
}

fn has_cycle(steps: &[Step]) -> Option<String> {
    let mut index: HashMap<&str, usize> = HashMap::new();
    for (i, s) in steps.iter().enumerate() {
        index.entry(s.id.as_str()).or_insert(i);
    }
    // 0 = new, 1 = on stack, 2 = done
    let mut color = vec![0u8; steps.len()];
    fn visit(i: usize, steps: &[Step], index: &HashMap<&str, usize>, color: &mut [u8]) -> bool {
        color[i] = 1;
        for d in &steps[i].depends_on {
            if let Some(&j) = index.get(d.as_str())
                && (color[j] == 1 || (color[j] == 0 && visit(j, steps, index, color)))
            {
                return true;
            }
        }
        color[i] = 2;
        false
    }
    for i in 0..steps.len() {
        if color[i] == 0 && visit(i, steps, &index, &mut color) {
            let on_stack = color.iter().position(|c| *c == 1).unwrap_or(i);
            return Some(steps[on_stack].id.clone());
        }
    }
    None
}

/// Lints a plan; returns `(errors, warnings)`.
pub fn lint(title: &str, body: &str, l: &Ledger) -> (Vec<Finding>, Vec<Finding>) {
    let mut e: Vec<Finding> = Vec::new();
    let mut w: Vec<Finding> = Vec::new();
    if title.trim().is_empty() {
        e.push(f("title_missing", "the plan has no title", None));
    }
    if body.trim().is_empty() {
        e.push(f("body_empty", "the plan body is empty", None));
    }
    // Ids: format everywhere, uniqueness (steps have their own code).
    let bad = |what: &str, ids: Vec<&str>, dup_code: &str, e: &mut Vec<Finding>| {
        let mut seen = HashSet::new();
        for id in ids {
            if !valid_id(id) {
                e.push(f(
                    "ledger_invalid",
                    format!("{what} id must be 1-40 characters of A-Z a-z 0-9 . _ -"),
                    Some(id.chars().take(40).collect()),
                ));
            }
            if !seen.insert(id) {
                e.push(f(
                    dup_code,
                    format!("duplicate {what} id"),
                    Some(id.chars().take(40).collect()),
                ));
            }
        }
    };
    bad(
        "decision",
        l.locked_decisions.iter().map(|d| d.id.as_str()).collect(),
        "ledger_invalid",
        &mut e,
    );
    bad(
        "open item",
        l.open_items.iter().map(|d| d.id.as_str()).collect(),
        "ledger_invalid",
        &mut e,
    );
    bad(
        "step",
        l.steps.iter().map(|d| d.id.as_str()).collect(),
        "step_id_duplicate",
        &mut e,
    );
    let ids: HashSet<&str> = l.steps.iter().map(|s| s.id.as_str()).collect();
    for s in &l.steps {
        for d in &s.depends_on {
            if !ids.contains(d.as_str()) {
                e.push(f(
                    "step_dependency_missing",
                    format!(
                        "step depends on unknown step {}",
                        d.chars().take(40).collect::<String>()
                    ),
                    Some(s.id.clone()),
                ));
            }
            if d == &s.id {
                e.push(f(
                    "step_cycle",
                    "step depends on itself",
                    Some(s.id.clone()),
                ));
            }
        }
    }
    if !e.iter().any(|x| x.code == "step_cycle")
        && let Some(id) = has_cycle(&l.steps)
    {
        e.push(f("step_cycle", "step dependencies form a cycle", Some(id)));
    }

    if l.steps.is_empty() {
        w.push(f("no_steps", "the ledger has no steps", None));
    }
    if l.goal.text.trim().is_empty() {
        w.push(f("goal_empty", "the ledger goal is empty", None));
    }
    let mut in_fence = false;
    let mut found: HashSet<usize> = HashSet::new();
    for line in body.lines() {
        if line.trim_start().starts_with("```") {
            in_fence = !in_fence;
        }
        if in_fence {
            continue;
        }
        if let Some(name) = heading_name(line) {
            for (i, s) in SECTIONS.iter().enumerate() {
                if name.starts_with(s) {
                    found.insert(i);
                }
            }
        }
    }
    for (i, s) in SECTIONS.iter().enumerate() {
        if !found.contains(&i) {
            w.push(f(
                "section_missing",
                format!("the body has no \"{s}\" section"),
                Some((*s).to_string()),
            ));
        }
    }
    let blocking = l.open_items.iter().filter(|o| o.blocking).count();
    if blocking > 0 {
        w.push(f(
            "open_blocking",
            format!("{blocking} blocking open item(s) remain"),
            None,
        ));
    }
    for d in &l.locked_decisions {
        if d.why.trim().is_empty() {
            w.push(f(
                "decision_no_why",
                "decision has no why",
                Some(d.id.clone()),
            ));
        }
        if d.rejected_alternatives.is_empty() {
            w.push(f(
                "decision_no_alternatives",
                "decision lists no rejected alternatives",
                Some(d.id.clone()),
            ));
        }
    }
    for (i, r) in l.risks.iter().enumerate() {
        if r.mitigation.trim().is_empty() {
            w.push(f(
                "risk_no_mitigation",
                "risk has no mitigation",
                Some(format!("risks[{i}]")),
            ));
        }
    }
    for s in &l.steps {
        if s.verification.is_empty() {
            w.push(f(
                "step_no_verification",
                "step has no verification",
                Some(s.id.clone()),
            ));
        }
        if s.acceptance_criteria.is_empty() {
            w.push(f(
                "step_no_acceptance",
                "step has no acceptance criteria",
                Some(s.id.clone()),
            ));
        }
        if valid_id(&s.id) && !body.contains(&s.id) {
            w.push(f(
                "step_not_in_body",
                "step id does not appear in the body",
                Some(s.id.clone()),
            ));
        }
    }
    for (i, s) in l.sources.iter().enumerate() {
        if s.url.trim().is_empty() || s.read_on.trim().is_empty() {
            w.push(f(
                "source_no_url_or_date",
                "source has no URL or date",
                Some(format!("sources[{i}]")),
            ));
        }
    }
    let strong = l
        .sources
        .iter()
        .any(|s| matches!(s.tag, Tag::V | Tag::W | Tag::D));
    if !strong {
        for (i, a) in l.assumptions.iter().enumerate() {
            if matches!(a.tag, Tag::I | Tag::M) {
                w.push(f(
                    "claim_only_inferred",
                    "assumption is only inferred or remembered and no verified, web or docs source exists",
                    Some(format!("assumptions[{i}]")),
                ));
            }
        }
        for (i, s) in l.sources.iter().enumerate() {
            if matches!(s.tag, Tag::I | Tag::M) {
                w.push(f(
                    "claim_only_inferred",
                    "source is only inferred or remembered and no verified, web or docs source exists",
                    Some(format!("sources[{i}]")),
                ));
            }
        }
    }
    (e, w)
}
