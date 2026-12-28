//! Prompts and resources of the connected servers. They are offered under names and `codemcp://mcp/<alias>/…` URIs
//! built here, so a caller can only reach what the server listed (or filled into one of its listed templates). Getting
//! or reading one is a governed call like any tool call: its synthetic definition has a route of its own.

use super::ipc::MAX_PAGE_BYTES;
use super::route::{self, Route, Target, Upstream};
use super::{
    Capabilities, Health, Inner, MAX_DESCRIPTION, category, clip, find, printable, scope_label,
};
use codemcp_capability_config::{exposed_tool_name, sha256_digest};
use codemcp_mcp::ToolDef;
use codemcp_protocol::Category;
use serde_json::{Value, json};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::Arc;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Kind {
    Prompt,
    Resource,
    Template,
}

/// One published prompt, resource or template.
pub(super) struct Item {
    pub(super) kind: Kind,
    pub(super) alias: String,
    /// The definition its calls are decided with; its name is the key.
    pub(super) def: ToolDef,
    /// Prompt name, resource URI or URI template as callers see it.
    pub(super) exposed: String,
    /// The server's own name, URI or template.
    pub(super) original: String,
    pub(super) name: String,
    pub(super) description: String,
    mime_type: Option<String>,
    /// Prompt arguments (name, description, required).
    arguments: Vec<(String, String, bool)>,
    /// Template variables, in order.
    variables: Vec<String>,
}

impl Item {
    /// The shape of `prompts/list`, `resources/list` or `resources/templates/list`.
    fn listed(&self) -> Value {
        let mut v = json!({"name": self.name, "description": self.description});
        match self.kind {
            Kind::Prompt => {
                v["name"] = json!(self.exposed);
                v["title"] = json!(self.name);
                if !self.arguments.is_empty() {
                    v["arguments"] = self
                        .arguments
                        .iter()
                        .map(|(name, description, required)| {
                            json!({"name": name, "description": description, "required": required})
                        })
                        .collect();
                }
            }
            Kind::Resource => v["uri"] = json!(self.exposed),
            Kind::Template => v["uriTemplate"] = json!(self.exposed),
        }
        if let Some(m) = &self.mime_type {
            v["mimeType"] = json!(m);
        }
        v
    }
}

/// The variables of a template that can be offered: only plain `{name}` expressions, and only after a literal scheme
/// and authority, so that a caller's value cannot choose where the read goes.
fn variables(template: &str) -> Option<Vec<String>> {
    let first = template.find('{')?;
    let fixed = match template.find("://") {
        Some(at) => template[at + 3..].find('/').map(|slash| at + 3 + slash),
        None => template.find(':'),
    };
    if fixed.is_none_or(|end| end >= first) {
        return None;
    }
    let mut out = Vec::new();
    let mut rest = template;
    while let Some(open) = rest.find(['{', '}']) {
        let after = rest[open..].strip_prefix('{')?;
        let close = after.find('}')?;
        let name = &after[..close];
        if name.is_empty()
            || !name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_')
            || out.iter().any(|n| n == name)
        {
            return None;
        }
        out.push(name.to_owned());
        rest = &after[close + 1..];
    }
    (out.len() <= 8).then_some(out)
}

fn short(value: &str) -> String {
    sha256_digest(value.as_bytes())
        .trim_start_matches("sha256:")
        .chars()
        .take(12)
        .collect()
}

/// Builds the items of every usable server and their routes.
pub(super) fn publish(
    inner: &Inner,
    routes: &mut HashMap<String, Arc<Route>>,
) -> BTreeMap<String, Item> {
    let mut items = BTreeMap::new();
    let (Some(active), Some(snap)) = (&inner.active, inner.active_snapshot()) else {
        return items;
    };
    if snap.broken {
        return items;
    }
    let schema = json!({"type": "object"});
    let mut prompt_names = HashSet::new();
    for (alias, s) in &inner.servers {
        let (Some(conn), Some(server)) = (&s.conn, find(&snap.resolution, alias)) else {
            continue;
        };
        if !matches!(s.health, Health::Ready | Health::Degraded) {
            continue;
        }
        let mut found = Vec::new();
        for p in s
            .listing
            .prompts
            .iter()
            .filter(|p| printable(&p.name) && p.arguments.iter().all(|a| printable(&a.name)))
        {
            let exposed = exposed_tool_name(alias, &p.name, &|n| prompt_names.contains(n));
            if !prompt_names.insert(exposed.clone()) {
                continue;
            }
            found.push(Item {
                kind: Kind::Prompt,
                alias: alias.clone(),
                def: definition(
                    format!("mcp__prompt/{exposed}"),
                    server,
                    "prompts/get",
                    &schema,
                ),
                exposed,
                original: p.name.clone(),
                name: clip(p.title.as_deref().unwrap_or(&p.name), 128),
                description: clip(p.description.as_deref().unwrap_or(""), MAX_DESCRIPTION),
                mime_type: None,
                arguments: p
                    .arguments
                    .iter()
                    .map(|a| {
                        (
                            a.name.clone(),
                            clip(a.description.as_deref().unwrap_or(""), 500),
                            a.required,
                        )
                    })
                    .collect(),
                variables: Vec::new(),
            });
        }
        for r in s.listing.resources.iter().filter(|r| printable(&r.uri)) {
            let exposed = format!("codemcp://mcp/{alias}/r{}", short(&r.uri));
            found.push(Item {
                kind: Kind::Resource,
                alias: alias.clone(),
                def: definition(
                    format!("mcp__resource/{exposed}"),
                    server,
                    "resources/read",
                    &schema,
                ),
                exposed,
                original: r.uri.clone(),
                name: clip(r.title.as_deref().unwrap_or(&r.name), 128),
                description: clip(r.description.as_deref().unwrap_or(""), MAX_DESCRIPTION),
                mime_type: r.mime_type.clone(),
                arguments: Vec::new(),
                variables: Vec::new(),
            });
        }
        for t in s
            .listing
            .templates
            .iter()
            .filter(|t| printable(&t.uri_template))
        {
            let Some(variables) = variables(&t.uri_template) else {
                continue;
            };
            let mut exposed = format!("codemcp://mcp/{alias}/t{}", short(&t.uri_template));
            for v in &variables {
                exposed.push_str("/{");
                exposed.push_str(v);
                exposed.push('}');
            }
            found.push(Item {
                kind: Kind::Template,
                alias: alias.clone(),
                def: definition(
                    format!("mcp__resource/{exposed}"),
                    server,
                    "resources/read",
                    &schema,
                ),
                exposed,
                original: t.uri_template.clone(),
                name: clip(t.title.as_deref().unwrap_or(&t.name), 128),
                description: clip(t.description.as_deref().unwrap_or(""), MAX_DESCRIPTION),
                mime_type: t.mime_type.clone(),
                arguments: Vec::new(),
                variables,
            });
        }
        for item in found {
            routes.insert(
                item.def.name.to_string(),
                Arc::new(Route::Upstream(Upstream {
                    alias: alias.clone(),
                    target: if item.kind == Kind::Prompt {
                        Target::Prompt
                    } else {
                        Target::Resource
                    },
                    original: item.original.clone(),
                    definition_digest: server.digest.clone(),
                    schema_digest: route::schema_digest(&item.def.input_schema),
                    destination: s.destination.clone(),
                    transport: super::destination(server).0,
                    scope: scope_label(server.source.scope),
                    generation: s.generation,
                    credential: s.identity.credential,
                    workspace: active.workspace.clone(),
                    lease_generation: active.generation,
                    timeout_ms: s.timeout_ms,
                    conn: Arc::clone(conn),
                    session: s.session.clone(),
                    slots: Arc::clone(&s.slots),
                    secrets: Arc::clone(&s.secrets),
                })),
            );
            items.insert(item.def.name.to_string(), item);
        }
    }
    items
}

/// The definition a call is decided with. ADR-6 applies under the keys `prompts/get` and `resources/read`.
fn definition(
    name: String,
    server: &codemcp_capability_config::ResolvedServer,
    method: &'static str,
    schema: &Value,
) -> ToolDef {
    ToolDef {
        name: name.into(),
        title: method.into(),
        description: method.into(),
        input_schema: schema.clone(),
        category: category(server, method),
    }
}

/// An item's key without the template variables a server chose, which are not needed to tell items apart.
fn page_key(key: &str) -> &str {
    key.split_once("/{").map_or(key, |(k, _)| k)
}

/// Fills a template with the segments of a requested URI.
fn expand(item: &Item, uri: &str) -> Option<String> {
    let prefix = item.exposed.split_once("/{")?.0;
    let values: Vec<&str> = uri
        .strip_prefix(prefix)?
        .strip_prefix('/')?
        .split('/')
        .collect();
    if values.len() != item.variables.len() {
        return None;
    }
    let mut out = item.original.clone();
    for (name, value) in item.variables.iter().zip(values) {
        // The URI grammar leaves only unreserved characters and `:`.
        out = out.replace(&format!("{{{name}}}"), &value.replace(':', "%3A"));
    }
    Some(out)
}

impl Capabilities {
    /// The published items of `kind` a caller may see, as the MCP list shows them.
    pub(crate) fn listed_prompts(&self, visible: impl Fn(&str, &ToolDef) -> bool) -> Vec<Value> {
        self.listed(Kind::Prompt, visible)
    }

    pub(crate) fn listed_resources(&self, visible: impl Fn(&str, &ToolDef) -> bool) -> Vec<Value> {
        self.listed(Kind::Resource, visible)
    }

    pub(crate) fn listed_templates(&self, visible: impl Fn(&str, &ToolDef) -> bool) -> Vec<Value> {
        self.listed(Kind::Template, visible)
    }

    fn listed(&self, kind: Kind, visible: impl Fn(&str, &ToolDef) -> bool) -> Vec<Value> {
        // Collected first: deciding visibility takes other locks.
        let found: Vec<(String, ToolDef, Value)> = self
            .lock()
            .items
            .values()
            .filter(|i| i.kind == kind)
            .map(|i| (i.alias.clone(), i.def.clone(), i.listed()))
            .collect();
        found
            .into_iter()
            .filter(|(alias, def, _)| visible(alias, def))
            .map(|(.., v)| v)
            .collect()
    }

    /// The governed call behind `prompts/get` of an upstream prompt.
    pub(crate) fn prompt_call(&self, name: &str) -> Option<ToolDef> {
        self.lock()
            .items
            .get(&format!("mcp__prompt/{name}"))
            .map(|i| i.def.clone())
    }

    /// The governed call behind `resources/read` of an upstream resource, with the upstream URI it reads.
    pub(crate) fn resource_call(&self, uri: &str) -> Option<(ToolDef, Value)> {
        codemcp_mcp::parse_resource_uri(uri)?;
        let inner = self.lock();
        inner.items.values().find_map(|i| match i.kind {
            Kind::Resource if i.exposed == uri => Some((i.def.clone(), json!({"uri": i.original}))),
            Kind::Template => expand(i, uri).map(|u| (i.def.clone(), json!({"uri": u}))),
            _ => None,
        })
    }

    /// `capabilities.items`: what the holder's servers list, as the editor shows it. One page of it, after the item
    /// `after` names; `nextCursor` says that there is more.
    pub(super) fn items_view(
        &self,
        window: &str,
        alias: Option<&str>,
        after: Option<&str>,
    ) -> Value {
        let inner = self.lock();
        let holder = inner.active.as_ref().is_some_and(|a| a.window == window);
        let (mut prompts, mut resources, mut templates) = (Vec::new(), Vec::new(), Vec::new());
        let mut used = 0;
        let mut last = "";
        let mut next = None;
        for (key, i) in inner.items.iter().filter(|(key, i)| {
            holder && alias.is_none_or(|a| a == i.alias) && after.is_none_or(|a| page_key(key) > a)
        }) {
            let mut v = i.listed();
            v["alias"] = json!(i.alias);
            v["original"] = json!(i.original);
            v["category"] = json!(Category::as_str(i.def.category));
            if i.kind == Kind::Prompt {
                v["exposed"] = json!(i.exposed);
                v["name"] = json!(i.name);
            }
            used += serde_json::to_vec(&v).map_or(0, |v| v.len());
            if used > MAX_PAGE_BYTES && !last.is_empty() {
                next = Some(last);
                break;
            }
            last = page_key(key);
            match i.kind {
                Kind::Prompt => prompts.push(v),
                Kind::Resource => resources.push(v),
                Kind::Template => templates.push(v),
            }
        }
        let mut out = json!({"prompts": prompts, "resources": resources, "templates": templates});
        if let Some(next) = next {
            out["nextCursor"] = json!(next);
        }
        out
    }
}

#[cfg(test)]
mod tests {
    use super::variables;

    #[test]
    fn a_template_never_lets_a_value_choose_the_destination() {
        assert_eq!(
            variables("file:///{dir}/{name}"),
            Some(vec!["dir".into(), "name".into()])
        );
        assert_eq!(variables("db:row/{id}"), Some(vec!["id".into()]));
        for refused in [
            "https://{host}/x",
            "{scheme}://a/b",
            "https://a.example{port}/x",
            "file:///{+path}",
            "file:///a{?q}",
            "file:///{a}/{a}",
            "file:///static",
        ] {
            assert_eq!(variables(refused), None, "{refused}");
        }
    }
}
