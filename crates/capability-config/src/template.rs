//! The two template forms. Both substitute once: inserted values are copied, never interpreted.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use crate::Prompt;

/// Largest rendered prompt or argument object, in bytes.
pub const MAX_RENDERED_BYTES: usize = 1024 * 1024;

/// Why a template could not be rendered. Never contains argument values.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum TemplateError {
    /// A required argument, or one used where it cannot be left out, was not given.
    #[error("missing argument `{0}`")]
    MissingArgument(String),
    /// An argument the prompt does not declare.
    #[error("unknown argument `{0}`")]
    UnknownArgument(String),
    /// A step result, or the value its pointer names, is not available.
    #[error("no value from step `{0}`")]
    MissingStepValue(String),
    /// The template is not of the accepted form.
    #[error("malformed template")]
    Malformed,
    /// The result would exceed [`MAX_RENDERED_BYTES`].
    #[error("rendered result is too large")]
    TooLarge,
}

/// The name inside a `{{name}}` placeholder starting at the beginning of `text`.
pub(crate) fn placeholder(text: &str) -> Option<&str> {
    let inner = text.strip_prefix("{{")?;
    let name = &inner[..inner.find("}}")?];
    is_argument_name(name).then_some(name)
}

pub(crate) fn is_argument_name(name: &str) -> bool {
    name.len() <= 48
        && name.starts_with(|c: char| c.is_ascii_alphabetic())
        && name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
}

/// All placeholders of a prompt body.
pub(crate) fn placeholders(body: &str) -> impl Iterator<Item = &str> {
    body.match_indices("{{")
        .filter_map(|(i, _)| placeholder(&body[i..]))
}

/// Fills `{{arg}}` placeholders of a prompt in a single pass. Omitted optional arguments are empty.
pub fn render_prompt(
    prompt: &Prompt,
    args: &BTreeMap<String, String>,
) -> Result<String, TemplateError> {
    for name in args.keys() {
        if !prompt.arguments.iter().any(|a| &a.name == name) {
            return Err(TemplateError::UnknownArgument(name.clone()));
        }
    }
    if let Some(a) = prompt
        .arguments
        .iter()
        .find(|a| a.required && !args.contains_key(&a.name))
    {
        return Err(TemplateError::MissingArgument(a.name.clone()));
    }
    let mut out = String::new();
    let mut rest = prompt.body.as_str();
    while let Some(start) = rest.find("{{") {
        out.push_str(&rest[..start]);
        rest = &rest[start..];
        match placeholder(rest).filter(|n| prompt.arguments.iter().any(|a| a.name == *n)) {
            Some(name) => {
                out.push_str(args.get(name).map_or("", String::as_str));
                rest = &rest[name.len() + 4..];
            }
            None => {
                out.push('{');
                rest = &rest[1..];
            }
        }
        if out.len() > MAX_RENDERED_BYTES {
            return Err(TemplateError::TooLarge);
        }
    }
    out.push_str(rest);
    if out.len() > MAX_RENDERED_BYTES {
        return Err(TemplateError::TooLarge);
    }
    Ok(out)
}

/// A reference node of an argument template.
pub(crate) enum Reference<'a> {
    Arg(&'a str),
    Step { step: &'a str, pointer: &'a str },
}

/// `None` for an ordinary value, an error for a reference with extra or wrong members.
pub(crate) fn reference(map: &Map<String, Value>) -> Option<Result<Reference<'_>, TemplateError>> {
    let found = match (map.get("$arg"), map.get("$step")) {
        (None, None) => return None,
        (Some(Value::String(name)), None) if map.len() == 1 => Ok(Reference::Arg(name)),
        (None, Some(Value::String(step))) => match map.get("pointer") {
            None if map.len() == 1 => Ok(Reference::Step { step, pointer: "" }),
            Some(Value::String(pointer))
                if map.len() == 2 && (pointer.is_empty() || pointer.starts_with('/')) =>
            {
                Ok(Reference::Step { step, pointer })
            }
            _ => Err(TemplateError::Malformed),
        },
        _ => Err(TemplateError::Malformed),
    };
    Some(found)
}

/// Arguments of a custom tool or workflow step: JSON in which `{"$arg":"x"}` and, in workflows,
/// `{"$step":"id","pointer":"/p"}` stand for typed values. Strings are never interpolated.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(transparent)]
pub struct Template(pub Value);

/// Builds the argument object of a call from a template.
///
/// An object member whose argument was not given is left out. `steps` holds the results of the
/// steps the template may name; it is empty for custom tools.
pub fn render_arguments(
    template: &Template,
    args: &Map<String, Value>,
    steps: &BTreeMap<String, Value>,
) -> Result<Map<String, Value>, TemplateError> {
    let mut renderer = Renderer {
        args,
        steps,
        budget: MAX_RENDERED_BYTES,
    };
    match renderer.render(&template.0)? {
        Value::Object(map) => Ok(map),
        _ => Err(TemplateError::Malformed),
    }
}

struct Renderer<'a> {
    args: &'a Map<String, Value>,
    steps: &'a BTreeMap<String, Value>,
    budget: usize,
}

impl Renderer<'_> {
    fn spend(&mut self, bytes: usize) -> Result<(), TemplateError> {
        self.budget = self
            .budget
            .checked_sub(bytes)
            .ok_or(TemplateError::TooLarge)?;
        Ok(())
    }

    /// Charges the size of a value before it is copied.
    fn charge(&mut self, value: &Value) -> Result<(), TemplateError> {
        match value {
            Value::String(s) => self.spend(s.len() + 2),
            Value::Array(items) => {
                self.spend(items.len() + 2)?;
                items.iter().try_for_each(|v| self.charge(v))
            }
            Value::Object(map) => {
                self.spend(2)?;
                map.iter().try_for_each(|(k, v)| {
                    self.spend(k.len() + 4)?;
                    self.charge(v)
                })
            }
            _ => self.spend(8),
        }
    }

    fn render(&mut self, node: &Value) -> Result<Value, TemplateError> {
        match node {
            Value::Array(items) => {
                self.spend(items.len() + 2)?;
                items.iter().map(|v| self.render(v)).collect()
            }
            Value::Object(map) => match reference(map).transpose()? {
                Some(Reference::Arg(name)) => {
                    let value = self
                        .args
                        .get(name)
                        .ok_or_else(|| TemplateError::MissingArgument(name.to_owned()))?;
                    self.charge(value)?;
                    Ok(value.clone())
                }
                Some(Reference::Step { step, pointer }) => {
                    let value = self
                        .steps
                        .get(step)
                        .and_then(|v| v.pointer(pointer))
                        .ok_or_else(|| TemplateError::MissingStepValue(step.to_owned()))?;
                    self.charge(value)?;
                    Ok(value.clone())
                }
                None => {
                    self.spend(2)?;
                    let mut out = Map::new();
                    for (key, value) in map {
                        let omitted = value.as_object().is_some_and(|m| {
                            matches!(reference(m), Some(Ok(Reference::Arg(n))) if !self.args.contains_key(n))
                        });
                        if !omitted {
                            self.spend(key.len() + 4)?;
                            out.insert(key.clone(), self.render(value)?);
                        }
                    }
                    Ok(Value::Object(out))
                }
            },
            scalar => {
                self.charge(scalar)?;
                Ok(scalar.clone())
            }
        }
    }
}
