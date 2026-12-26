//! The skills and definition rules of one caller. The window filters what it answers by the workspace's choice; a caller
//! with a profile of its own, or a managed agent bound to some, is narrowed further by the filter sent with the call. A
//! read that names a skill is refused here already.

use codemcp_protocol::{ContextFilter, ErrorCode, ProtocolError};
use serde_json::Value;

/// Whether `name` is one of `selectors`: exact names or `prefix*`.
pub(super) fn matches(selectors: &[String], name: &str) -> bool {
    selectors.iter().any(|s| match s.strip_suffix('*') {
        Some(prefix) => name.starts_with(prefix),
        None => s == name,
    })
}

/// Refuses a read that names a skill this caller does not have.
pub(crate) fn admit(filter: &ContextFilter, tool: &str, args: &Value) -> Result<(), ProtocolError> {
    let arg = |key: &str| args.get(key).and_then(Value::as_str).unwrap_or("");
    let name = match tool {
        "skill_read" => arg("name"),
        "resource_read" => {
            let uri = arg("uri");
            match crate::resources::family_of(uri).map(|f| f.id) {
                Some("skills.skill" | "skills.file") => uri
                    .strip_prefix("codemcp://skills/")
                    .and_then(|rest| rest.split('/').next())
                    .unwrap_or(""),
                _ => return Ok(()),
            }
        }
        _ => return Ok(()),
    };
    if filter.skills.iter().all(|list| matches(list, name)) {
        return Ok(());
    }
    Err(ProtocolError::new(
        ErrorCode::UnsupportedCapability,
        "this skill is not part of the active capability profile",
    ))
}
