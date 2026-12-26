//! The shared, atomically swappable registry snapshot and the publication of dynamic (runtime-defined) tools into it.

use crate::registry::{RegisteredTool, Registry, ToolDef, is_dynamic_name};
use serde_json::Value;
use std::collections::BTreeMap;
use std::io;
use std::sync::{Arc, Mutex, PoisonError, RwLock};

/// Longest accepted tool name, in bytes.
pub const MAX_TOOL_NAME_BYTES: usize = 64;
/// Largest accepted serialized input schema of a dynamic tool.
pub const MAX_DYNAMIC_SCHEMA_BYTES: usize = 64 * 1024;
/// Deepest accepted nesting of a dynamic tool's input schema.
pub const MAX_DYNAMIC_SCHEMA_DEPTH: usize = 32;
/// Most dynamic tools one snapshot holds.
pub const MAX_DYNAMIC_TOOLS: usize = 2048;

/// What a publication did.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Publication {
    /// The revision of the snapshot now in effect.
    pub revision: u64,
    /// Definitions that were not published, with the reason. Everything else was.
    pub rejected: Vec<(String, String)>,
}

/// The one registry a server and its backend share. Readers [`load`](Self::load) an immutable snapshot and use it for a
/// whole request; publishing swaps the snapshot and never changes one that was already loaded. Clones share the state.
#[derive(Clone)]
pub struct RegistryHandle(Arc<Shared>);

struct Shared {
    current: RwLock<Arc<Registry>>,
    /// Serializes writers, so schemas are compiled without blocking readers.
    writer: Mutex<()>,
}

impl From<Registry> for RegistryHandle {
    fn from(registry: Registry) -> Self {
        Self(Arc::new(Shared {
            current: RwLock::new(Arc::new(registry)),
            writer: Mutex::new(()),
        }))
    }
}

impl RegistryHandle {
    /// The snapshot in effect.
    pub fn load(&self) -> Arc<Registry> {
        Arc::clone(
            &self
                .0
                .current
                .read()
                .unwrap_or_else(PoisonError::into_inner),
        )
    }

    fn store(&self, next: Registry) {
        *self
            .0
            .current
            .write()
            .unwrap_or_else(PoisonError::into_inner) = Arc::new(next);
    }

    /// Replaces the whole set of dynamic tools with `defs`; native tools are untouched. A definition that fails
    /// validation is rejected on its own. A definition identical to the one already published keeps its identity, so
    /// calls holding it stay current.
    pub fn publish(&self, defs: Vec<ToolDef>) -> Publication {
        let _writer = self.0.writer.lock().unwrap_or_else(PoisonError::into_inner);
        let old = self.load();
        let mut accepted: BTreeMap<String, Arc<RegisteredTool>> = BTreeMap::new();
        let mut rejected = Vec::new();
        for def in defs {
            let name = def.name.to_string();
            let entry = if accepted.contains_key(&name) {
                Err("duplicate name".to_owned())
            } else if accepted.len() >= MAX_DYNAMIC_TOOLS {
                Err(format!("more than {MAX_DYNAMIC_TOOLS} dynamic tools"))
            } else {
                match old.tool(&name).filter(|t| **t == def).and(old.entry(&name)) {
                    Some(same) => Ok(Arc::clone(same)),
                    None => compile_dynamic(def),
                }
            };
            match entry {
                Ok(e) => {
                    accepted.insert(name, e);
                }
                Err(reason) => rejected.push((name, reason)),
            }
        }
        let revision = old.revision() + 1;
        self.store(old.with_dynamic(accepted.into_values(), revision));
        Publication { revision, rejected }
    }

    /// Removes the named dynamic tools (native names are ignored) and returns the revision in effect.
    pub fn remove(&self, names: &[&str]) -> u64 {
        let _writer = self.0.writer.lock().unwrap_or_else(PoisonError::into_inner);
        let old = self.load();
        if !names
            .iter()
            .any(|n| is_dynamic_name(n) && old.entry(n).is_some())
        {
            return old.revision();
        }
        let keep = old
            .dynamic_entries()
            .iter()
            .filter(|e| !names.contains(&&*e.name))
            .cloned();
        let revision = old.revision() + 1;
        self.store(old.with_dynamic(keep, revision));
        revision
    }
}

fn compile_dynamic(def: ToolDef) -> Result<Arc<RegisteredTool>, String> {
    let name = &*def.name;
    if !is_dynamic_name(name) {
        return Err("a dynamic tool name starts with mcp__, custom__ or workflow__".into());
    }
    if name.len() > MAX_TOOL_NAME_BYTES
        || !name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
        || name.ends_with("__")
    {
        return Err(format!(
            "a tool name is at most {MAX_TOOL_NAME_BYTES} characters of A-Z, a-z, 0-9, _ and -, with a part after the prefix"
        ));
    }
    check_schema(&def.input_schema)?;
    let validator = jsonschema::options()
        .with_retriever(NoRetrieval)
        .build(&def.input_schema)
        .map_err(|e| format!("invalid schema: {}", clip(&e.to_string())))?;
    Ok(Arc::new(RegisteredTool::new(def, validator)))
}

fn clip(s: &str) -> &str {
    let mut end = s.len().min(200);
    while !s.is_char_boundary(end) {
        end -= 1;
    }
    &s[..end]
}

/// Untrusted schemas never make the gateway fetch anything.
struct NoRetrieval;

impl jsonschema::Retrieve for NoRetrieval {
    fn retrieve(
        &self,
        _uri: &jsonschema::Uri<String>,
    ) -> Result<Value, Box<dyn std::error::Error + Send + Sync>> {
        Err("references outside the schema are not allowed".into())
    }
}

/// A writer that fails once more than its budget was written.
struct Budget(usize);

impl io::Write for Budget {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        self.0 = self
            .0
            .checked_sub(buf.len())
            .ok_or_else(|| io::Error::other("over budget"))?;
        Ok(buf.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

/// An object schema within the depth and size bounds whose references all stay inside it.
fn check_schema(schema: &Value) -> Result<(), String> {
    fn walk(v: &Value, depth: usize) -> Result<(), String> {
        let children: &mut dyn Iterator<Item = &Value> = match v {
            Value::Object(o) => {
                for key in ["$ref", "$dynamicRef", "$recursiveRef"] {
                    if let Some(Value::String(r)) = o.get(key)
                        && !r.starts_with('#')
                    {
                        return Err(format!("schema has a non-local {key}"));
                    }
                }
                &mut o.values()
            }
            Value::Array(a) => &mut a.iter(),
            _ => return Ok(()),
        };
        if depth == MAX_DYNAMIC_SCHEMA_DEPTH {
            return Err(format!(
                "schema is nested deeper than {MAX_DYNAMIC_SCHEMA_DEPTH}"
            ));
        }
        for child in children {
            walk(child, depth + 1)?;
        }
        Ok(())
    }
    if schema.get("type").and_then(Value::as_str) != Some("object") {
        return Err("schema must be an object schema".into());
    }
    walk(schema, 0)?;
    serde_json::to_writer(Budget(MAX_DYNAMIC_SCHEMA_BYTES), schema)
        .map_err(|_| format!("schema is larger than {MAX_DYNAMIC_SCHEMA_BYTES} bytes"))
}
