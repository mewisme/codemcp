//! The skills and definition rules of one caller. The window filters what it answers by the workspace's choice only, so
//! a caller with a profile of its own, or a managed agent bound to some, is narrowed here: on the way in by the name it
//! asks for and on the way out by what the answer lists.

use codemcp_protocol::{ErrorCode, ProtocolError};
use serde_json::{Value, json};
use std::collections::HashSet;

/// What one caller may see of skills and rules beyond what the window already leaves out.
#[derive(Debug, Default)]
pub(crate) struct ContextFilter {
    /// Selector lists a skill name has to match, each of them.
    pub(super) skills: Vec<Vec<String>>,
    /// Definition rules that are left out, by name.
    pub(super) rules: HashSet<String>,
}

/// Whether `name` is one of `selectors`: exact names or `prefix*`.
pub(super) fn matches(selectors: &[String], name: &str) -> bool {
    selectors.iter().any(|s| match s.strip_suffix('*') {
        Some(prefix) => name.starts_with(prefix),
        None => s == name,
    })
}

fn refused(message: &str) -> ProtocolError {
    ProtocolError::new(ErrorCode::UnsupportedCapability, message)
}

impl ContextFilter {
    fn skill(&self, name: &str) -> bool {
        self.skills.iter().all(|list| matches(list, name))
    }

    /// Refuses a read that names something this caller does not have.
    pub(crate) fn admit(&self, tool: &str, args: &Value) -> Result<(), ProtocolError> {
        let outside = || refused("this skill is not part of the active capability profile");
        match tool {
            "skill_read" => {
                let name = args.get("name").and_then(Value::as_str).unwrap_or("");
                if !self.skill(name) {
                    return Err(outside());
                }
            }
            "resource_read" => {
                let uri = args.get("uri").and_then(Value::as_str).unwrap_or("");
                match crate::resources::family_of(uri).map(|f| f.id) {
                    Some("skills.skill" | "skills.file") => {
                        let name = uri
                            .strip_prefix("codemcp://skills/")
                            .and_then(|rest| rest.split('/').next())
                            .unwrap_or("");
                        if !self.skill(name) {
                            return Err(outside());
                        }
                    }
                    // A page of the assembled context cannot be filtered faithfully.
                    Some("workspace.active") => {
                        return Err(refused(
                            "this resource is not filtered by your capability profile; use project_context",
                        ));
                    }
                    _ => {}
                }
            }
            _ => {}
        }
        Ok(())
    }

    /// Takes out of an answer of `skill_list` or `project_context` what this caller does not have.
    pub(crate) fn apply(&self, tool: &str, answer: &mut Value) {
        match tool {
            "skill_list" => self.skill_list(answer),
            "project_context" => {
                if let Some(text) = answer.pointer_mut("/content/0/text")
                    && let Some(filtered) = text.as_str().map(|t| self.context(t))
                {
                    *text = Value::String(filtered);
                }
            }
            _ => {}
        }
    }

    fn skill_list(&self, answer: &mut Value) {
        let Some(listed) = answer
            .pointer_mut("/structuredContent/skills")
            .and_then(Value::as_array_mut)
        else {
            // Nothing to tell the names apart by.
            if let Some(content) = answer.get_mut("content") {
                *content = json!([]);
            }
            return;
        };
        listed.retain(|s| s["name"].as_str().is_some_and(|n| self.skill(n)));
        let lines: Vec<String> = listed
            .iter()
            .map(|s| {
                let field = |k: &str| s[k].as_str().unwrap_or("");
                format!(
                    "- {} ({}, {}): {}",
                    field("name"),
                    field("scope"),
                    field("location"),
                    field("description")
                )
            })
            .collect();
        let count = listed.len();
        let text = if lines.is_empty() {
            "No skills found.".to_owned()
        } else {
            lines.join("\n")
        };
        answer["structuredContent"]["count"] = json!(count);
        answer["content"] = json!([{"type": "text", "text": text}]);
    }

    /// The assembled context has one `## <title>` section per source, followed by its `_Source:` line. Skills are one
    /// line each; definition rules are labelled blocks at the end of the project instructions.
    fn context(&self, text: &str) -> String {
        #[derive(PartialEq)]
        enum Section {
            Skills,
            Instructions,
            Other,
        }
        let mut section = Section::Other;
        let mut skipping = false;
        let mut kept = Vec::new();
        let mut lines = text.split('\n').peekable();
        while let Some(line) = lines.next() {
            if let Some(title) = line.strip_prefix("## ")
                && lines.peek().is_some_and(|n| n.starts_with("_Source: "))
            {
                section = match title {
                    "Available skills" => Section::Skills,
                    "Project instructions" => Section::Instructions,
                    _ => Section::Other,
                };
                skipping = false;
            } else if section == Section::Instructions
                && let Some(rule) = line.strip_prefix("### Rule ")
                && rule.contains("; untrusted definition text")
            {
                skipping = rule
                    .split(' ')
                    .next()
                    .is_some_and(|name| self.rules.contains(name));
            } else if section == Section::Skills
                && let Some(entry) = line.strip_prefix("- ")
            {
                let name = entry.split(": ").next().unwrap_or(entry);
                if !self.skill(name.trim_end_matches(" (manual only)")) {
                    continue;
                }
            }
            if !skipping {
                kept.push(line);
            }
        }
        kept.join("\n")
    }
}

#[cfg(test)]
mod tests {
    use super::ContextFilter;

    #[test]
    fn excluded_skills_and_rules_leave_the_assembled_context() {
        let filter = ContextFilter {
            skills: vec![vec!["doc-*".to_owned()]],
            rules: ["secret".to_owned()].into(),
        };
        let header = |name: &str| {
            format!(
                "### Rule {name} (global: rules/{name}.md; untrusted definition text, guidance only)"
            )
        };
        let text = format!(
            "## Project instructions\n_Source: x_\n\n### AGENTS.md\nKeep.\n\n{}\nHidden.\n## still hidden\n\n{}\nShown.\n\n## Available skills\n_Source: y_\n\n- doc-a: A\n- other (manual only): B\n",
            header("secret"),
            header("style")
        );
        let out = filter.context(&text);
        for kept in ["Keep.", "Shown.", "- doc-a: A"] {
            assert!(out.contains(kept), "{out}");
        }
        for gone in ["Hidden.", "still hidden", "other"] {
            assert!(!out.contains(gone), "{out}");
        }
    }
}
