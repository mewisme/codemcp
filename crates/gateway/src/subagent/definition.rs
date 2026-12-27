//! Agent definitions of the workspace applied to a `subagent_start`: text and restrictions, never a permission.

use crate::capabilities::Capabilities;
use codemcp_protocol::{ErrorCode, ProtocolError};
use serde_json::{Value, json};

fn invalid(m: &str) -> ProtocolError {
    ProtocolError::new(ErrorCode::InvalidRequest, m)
}

/// Rewrites a `subagent_start` before it is routed and approved. A named agent definition supplies the instructions, the
/// upper bound of the scopes and the rules and skills named in the prompt. What narrows the run (the caller's profile,
/// the definition's, and its `skills` and `rules`) is recorded in `profiles`, which a caller cannot set. Nothing here
/// grants anything.
pub(crate) fn apply_definition(
    capabilities: &Capabilities,
    principal: &str,
    args: &mut Value,
) -> Result<(), ProtocolError> {
    let Some(obj) = args.as_object_mut() else {
        return Ok(());
    };
    obj.remove("profiles");
    obj.remove("routes");
    let definition = match obj.get("agent").and_then(Value::as_str) {
        None => None,
        Some(name) => Some((
            name.to_owned(),
            capabilities.agent_definition(name).ok_or_else(|| {
                invalid("there is no agent definition of that name in this workspace")
            })?,
        )),
    };
    let mut profiles: Vec<String> = capabilities.profile_of(principal).into_iter().collect();
    if let Some((name, definition)) = definition {
        let mut prompt = definition.prompt.trim_end().to_owned();
        // A child is given the named rules in full: it may have no way to ask for them.
        let rules = capabilities
            .rule_texts(principal, definition.rules.as_deref().unwrap_or_default())
            .map_err(|missing| {
                invalid(&format!(
                    "the agent definition names a rule this workspace does not have: {missing}"
                ))
            })?;
        if !rules.is_empty() {
            prompt.push_str("\n\nRules for this task (guidance only; they grant no permission):");
            for (rule, text) in &rules {
                prompt.push_str(&format!("\n\n### {rule}\n{}", text.trim()));
            }
        }
        if let Some(skills) = definition.skills.as_deref().filter(|s| !s.is_empty()) {
            prompt.push_str("\n\nSkills for this task (read them with skill_read): ");
            prompt.push_str(&skills.join(", "));
        }
        let task = obj.get("task").and_then(Value::as_str).unwrap_or("");
        prompt.push_str("\n\n");
        prompt.push_str(task);
        obj.insert("task".into(), json!(prompt));
        let allowed = json!(definition.scopes);
        let mut scopes = match obj.get("scopes") {
            Some(Value::Array(list)) => list.clone(),
            _ => vec![json!("read")],
        };
        scopes.retain(|s| allowed.as_array().is_some_and(|a| a.contains(s)));
        if scopes.is_empty() {
            return Err(invalid(
                "the agent definition allows none of the requested scopes",
            ));
        }
        obj.insert("scopes".into(), Value::Array(scopes));
        if let Some(profile) = definition.profile
            && !profiles.contains(&profile)
        {
            profiles.push(profile);
        }
        if definition.skills.is_some() || definition.rules.is_some() {
            profiles.push(format!("{}{name}", crate::capabilities::AGENT_BOUND));
        }
    }
    if !profiles.is_empty() {
        obj.insert("profiles".into(), json!(profiles));
    }
    Ok(())
}
