//! The `capabilities.*` window methods. Editor only; none of them is an MCP tool.

use super::connect::Watched;
use super::context::shown;
use super::route::{Route, Target};
use super::trust::{self, Seen};
use super::{
    Capabilities, Credential, Health, Inner, SyncPayload, WindowSnapshot, auth_ref, category,
    credential, destination, find, global_problem, invalid, launch, lock_blocks, oauth, origin_of,
    resolve, root_path, tool_digest, trust_key, window_snapshot,
};
use crate::hub::Hub;
use codemcp_capability_config::{
    Auth, LockEntry, LockPackage, Lockfile, Provenance, Resolved, ResolvedServer, Scope,
    ServerSpec, ServerState, Severity, Transport,
};
use codemcp_mcp::ToolDef;
use codemcp_protocol::{ErrorCode, ProtocolError};
use codemcp_upstream::oauth::Tokens;
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::sync::Arc;

/// Largest secret accepted (stored OAuth tokens are a JSON object).
const MAX_SECRET: usize = 32 * 1024;
const MAX_DEFINITIONS: usize = 1024;
const MAX_DIAGNOSTICS: usize = 200;
/// Room a page of `capabilities.tools` may use of an IPC frame.
const MAX_PAGE_BYTES: usize = 600 * 1024;

fn text<'a>(p: &'a Value, key: &str) -> Result<&'a str, ProtocolError> {
    p.get(key)
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| invalid(format!("{key} is required")))
}

/// What the trust dialog shows: rendered from exactly the definition that is digested, complete and unmasked (it cannot
/// hold a secret).
fn review(server: &ResolvedServer) -> Option<Value> {
    let spec = server.spec.as_ref()?;
    let (mut out, env, cwd) = match &spec.transport {
        Transport::Stdio {
            command,
            args,
            env,
            cwd,
        } => {
            let argv: Vec<&String> = std::iter::once(command).chain(args).collect();
            (
                json!({"argv": argv}),
                env.iter().map(|(k, v)| json!([k, v])).collect::<Vec<_>>(),
                cwd.as_deref(),
            )
        }
        Transport::StreamableHttp { url } => (json!({"url": url}), Vec::new(), None),
    };
    out["env"] = json!(env);
    out["auth"] = json!(spec.auth);
    out["toolCategories"] = json!(spec.tool_categories);
    out["cwd"] = json!(cwd);
    out["runOn"] = json!(spec.run_on);
    out["timeoutMs"] = json!(spec.timeout_ms);
    out["tools"] = json!(spec.tools);
    Some(out)
}

fn server_view(
    inner: &Inner,
    caps: &Capabilities,
    window: &str,
    workspace: &str,
    snap: &WindowSnapshot,
    server: &ResolvedServer,
) -> Value {
    let holder = inner.active.as_ref().is_some_and(|a| a.window == window);
    let running = inner.servers.get(&server.alias).filter(|_| holder);
    let (health, reason, checked) = match running {
        Some(s) => (s.health, s.reason.clone(), Some(s.checked_ms)),
        None => match holder
            .then(|| launch(inner, &caps.trust, server).err())
            .flatten()
        {
            Some((health, reason)) => (health, Some(reason), None),
            None => (Health::Stopped, None, None),
        },
    };
    let auth = server.spec.as_ref().map(|s| &s.auth);
    let (kind, held) = match auth.and_then(auth_ref) {
        Some((kind, _)) => (
            kind,
            if credential(inner, window, server).is_some() {
                "configured"
            } else {
                "missing"
            },
        ),
        None => ("none", "none"),
    };
    let (transport, target) = destination(server);
    let published = inner
        .routes
        .values()
        .filter(|r| {
            holder
                && matches!(&***r, super::Route::Upstream(u)
                    if u.alias == server.alias && u.target == super::route::Target::Tool)
        })
        .count();
    let session_disabled = inner
        .session
        .get(window)
        .is_some_and(|off| off.contains_key(&server.id));
    let mut view = json!({
        "id": server.id,
        "alias": server.alias,
        "sessionDisabled": session_disabled,
        "scope": server.source.scope,
        "state": server.state,
        "trust": caps.trust.status(&trust_key(snap, workspace, server), &server.digest).as_str(),
        "health": health.as_str(),
        "transport": transport,
        "target": target,
        "digest": server.digest,
        "source": server.source,
        "shadowed": server.shadowed,
        "auth": {"type": kind, "credential": held},
        "counts": {
            "tools": published,
            "resources": running.map_or(0, |s| s.listing.resources.len()),
            "prompts": running.map_or(0, |s| s.listing.prompts.len()),
        },
    });
    if let Some(review) = review(server) {
        view["review"] = review;
    }
    if let Some(root) = server.root {
        view["root"] = json!(root);
    }
    if let Some(reason) = reason {
        view["reason"] = json!(reason);
    }
    if let Some(at) = checked {
        view["checkedAtUnixMs"] = json!(at);
    }
    view
}

/// What a definition listing needs of one resolved entry.
struct Entry<'a> {
    kind: &'static str,
    name: &'a str,
    exposed: Option<String>,
    root: Option<u32>,
    state: ServerState,
    digest: &'a str,
    source: &'a Provenance,
    shadowed: &'a [Provenance],
    description: &'a str,
}

fn entries<'a, T>(
    kind: &'static str,
    prefix: Option<&'static str>,
    list: &'a [Resolved<T>],
    folders: &'a [String],
    description: fn(&T) -> &str,
) -> impl Iterator<Item = Entry<'a>> {
    list.iter().map(move |r| Entry {
        kind,
        name: &r.name,
        exposed: prefix.map(|p| super::custom::exposed_name(p, r, list, folders)),
        root: r.root,
        state: r.state,
        digest: &r.digest,
        source: &r.source,
        shadowed: &r.shadowed,
        description: r.value.as_ref().map_or("", description),
    })
}

fn definitions(snap: &WindowSnapshot) -> impl Iterator<Item = Entry<'_>> {
    let r = &snap.resolution;
    let f = &snap.folders;
    entries("rule", None, &r.rules, f, |v| {
        v.description.as_deref().unwrap_or("")
    })
    .chain(entries("prompt", None, &r.prompts, f, |v| &v.description))
    .chain(entries("agent", None, &r.agents, f, |v| &v.description))
    .chain(entries("tool", Some("custom__"), &r.tools, f, |v| {
        &v.description
    }))
    .chain(entries(
        "workflow",
        Some("workflow__"),
        &r.workflows,
        f,
        |v| &v.description,
    ))
    .chain(entries("profile", None, &r.profiles, f, |v| &v.description))
    .chain(entries("bundle", None, &r.bundles, f, |v| &v.description))
    .chain(entries("plugin", None, &r.plugins, f, |v| &v.description))
}

/// Tokens are the same whatever the order of their fields: the window stores them as its own JSON.
fn same_secret(kind: &str, a: &str, b: &str) -> bool {
    let tokens = |s: &str| serde_json::from_str::<Tokens>(s).ok();
    a == b || (kind == "oauth" && tokens(a).is_some_and(|t| Some(t) == tokens(b)))
}

/// The definition of a tool or workflow exactly as it was digested: what the owner reads before trusting it.
fn reviewed(snap: &WindowSnapshot, kind: &str, name: &str, root: Option<u32>) -> Option<Value> {
    fn value<T: serde::Serialize>(
        list: &[Resolved<T>],
        name: &str,
        root: Option<u32>,
    ) -> Option<Value> {
        let found = list.iter().find(|r| r.name == name && r.root == root)?;
        serde_json::to_value(found.value.as_ref()?).ok()
    }
    match kind {
        "tool" => value(&snap.resolution.tools, name, root),
        "workflow" => value(&snap.resolution.workflows, name, root),
        _ => None,
    }
}

/// The exactly versioned package a registry runner's command line names, when it names one.
fn launched_package(spec: &ServerSpec) -> Option<LockPackage> {
    let Transport::Stdio { command, args, .. } = &spec.transport else {
        return None;
    };
    let runner = std::path::Path::new(command)
        .file_stem()?
        .to_str()?
        .to_ascii_lowercase();
    // npm reads `name@1` as a range; only a full version is exact there.
    let (registry, parts) = match runner.as_str() {
        "npx" | "npm" | "pnpm" | "yarn" | "bunx" => ("npm", 3),
        "uvx" | "pipx" => ("pypi", 2),
        _ => return None,
    };
    let package = package_argument(&runner, args)?;
    let (name, version) = package.rsplit_once('@')?;
    (!name.is_empty()
        && version.starts_with(|c: char| c.is_ascii_digit())
        && version.split('.').count() >= parts)
        .then(|| LockPackage {
            integrity: None,
            name: name.to_owned(),
            registry: registry.to_owned(),
            version: version.to_owned(),
        })
}

/// The argument a registry runner reads as the package to run: the value of its package option, or else its first
/// operand. Anything after that belongs to the program.
fn package_argument<'a>(runner: &str, args: &'a [String]) -> Option<&'a str> {
    let subcommands: &[&str] = match runner {
        "npm" => &["exec", "x"],
        "pnpm" | "yarn" => &["dlx"],
        "pipx" => &["run"],
        _ => &[],
    };
    let options: &[&str] = match runner {
        "uvx" => &["--from"],
        "pipx" => &["--spec"],
        _ => &["-p", "--package"],
    };
    let mut args = args.iter().map(String::as_str).peekable();
    let mut in_subcommand = subcommands.is_empty();
    while let Some(arg) = args.next() {
        if options.contains(&arg) {
            return args.peek().copied();
        }
        if let Some((option, value)) = arg.split_once('=')
            && options.contains(&option)
        {
            return Some(value);
        }
        if arg.starts_with('-') {
            continue;
        }
        if in_subcommand {
            return Some(arg);
        }
        if !subcommands.contains(&arg) {
            return None;
        }
        in_subcommand = true;
    }
    None
}

fn entry_key(
    snap: &WindowSnapshot,
    workspace: &str,
    source: Scope,
    root: Option<u32>,
    alias: &str,
) -> trust::Key {
    let path = root.and_then(|r| root_path(&snap.roots, r)).unwrap_or("");
    trust::key(source, workspace, path, alias)
}

/// Every server, tool and workflow of a snapshot with the source in force and those it hides: one that comes into
/// force because a definition of higher precedence went away is not started or offered again until the owner has looked
/// at it.
fn seen(workspace: &str, snap: &WindowSnapshot) -> BTreeMap<String, Seen> {
    let at = |p: &Provenance| {
        let root = p.root.and_then(|r| root_path(&snap.roots, r)).unwrap_or("");
        format!("{:?}\n{root}", p.scope)
    };
    let mut out: BTreeMap<String, Seen> = BTreeMap::new();
    // A rejected definition puts nothing in force, but what it hides stays recorded: a broken file never looks
    // like a removal, and removing it later still uncovers something.
    let mut note =
        |definition: String, in_force: Option<(&Provenance, _)>, shadowed: &[Provenance]| {
            let seen = out.entry(definition).or_default();
            if let Some((source, key)) = in_force {
                seen.in_force.insert(at(source), key);
            }
            seen.shadowed.extend(shadowed.iter().map(at));
        };
    for server in &snap.resolution.servers {
        let in_force = (server.state != ServerState::Invalid)
            .then(|| (&server.source, trust_key(snap, workspace, server)));
        note(format!("server\n{}", server.id), in_force, &server.shadowed);
    }
    for e in definitions(snap) {
        let Some(exposed) = &e.exposed else { continue };
        let in_force = (e.state != ServerState::Invalid).then(|| {
            let key = entry_key(snap, workspace, e.source.scope, e.root, exposed);
            (e.source, key)
        });
        note(format!("{}\n{}", e.kind, e.name), in_force, e.shadowed);
    }
    out
}

/// Whether every file of a snapshot resolved: only then is what it no longer mentions forgotten.
fn settled(snap: &WindowSnapshot) -> bool {
    !snap.broken
        && !snap
            .resolution
            .diagnostics
            .iter()
            .any(|d| d.severity == Severity::Error && d.path.ends_with("mcp.json"))
}

/// An upstream tool as `capabilities.tools` lists it for its server.
fn upstream_entry(inner: &Inner, name: &str) -> Option<Value> {
    let Route::Upstream(u) = &**inner.routes.get(name)? else {
        return None;
    };
    let server = find(&inner.active_snapshot()?.resolution, &u.alias)?;
    let desc = inner
        .servers
        .get(&u.alias)
        .filter(|_| u.target == Target::Tool)
        .and_then(|s| s.listing.tools.iter().find(|t| t.name == u.original))?;
    Some(json!({
        "exposed": name,
        "original": u.original,
        "alias": u.alias,
        "description": desc.description,
        "category": category(server, &u.original).as_str(),
        "inputSchema": desc.input_schema,
        "annotations": desc.annotations,
    }))
}

/// A tool of the whole catalogue with what `window`'s profile makes of it.
fn catalogue_entry(inner: &Inner, window: &str, tool: &ToolDef) -> Option<Value> {
    let name: &str = &tool.name;
    let mut entry = if !tool.is_dynamic() {
        json!({"origin": "native"})
    } else {
        // Dynamic tools are the lease holder's.
        inner.active.as_ref().filter(|a| a.window == window)?;
        match &**inner.routes.get(name)? {
            Route::Upstream(u) if u.target == Target::Tool => {
                json!({"origin": "upstream", "alias": u.alias, "original": u.original})
            }
            Route::Composite(_) if name.starts_with("workflow__") => json!({"origin": "workflow"}),
            Route::Composite(_) => json!({"origin": "custom"}),
            Route::Upstream(_) => return None,
        }
    };
    let visible = inner
        .windows
        .get(window)
        .is_none_or(|s| shown(s, inner.selected(&s.workspace, None), &[], name));
    entry["exposed"] = json!(name);
    entry["category"] = json!(tool.category.as_str());
    entry["description"] = json!(tool.description);
    entry["visible"] = json!(visible);
    if !visible {
        entry["hiddenBy"] = json!("profile");
    }
    Some(entry)
}

impl Capabilities {
    fn view(&self, hub: &Hub, window: &str) -> Value {
        let workspace = hub.window_workspace(window).unwrap_or_default();
        let inner = self.lock();
        let Some(snap) = inner.windows.get(window) else {
            return json!({
                "revision": self.revision(&inner),
                "protocol": codemcp_upstream::PROTOCOL_VERSION,
                "servers": [], "definitions": [], "diagnostics": [],
                "profile": {"available": []},
            });
        };
        let servers: Vec<Value> = snap
            .resolution
            .servers
            .iter()
            .map(|s| server_view(&inner, self, window, &workspace, snap, s))
            .collect();
        let definitions: Vec<Value> = definitions(snap)
            .take(MAX_DEFINITIONS)
            .map(|e| {
                let mut v = json!({
                    "kind": e.kind,
                    "name": e.name,
                    "scope": e.source.scope,
                    "state": e.state,
                    "digest": e.digest,
                    "source": e.source,
                    "shadowed": e.shadowed,
                    "description": e.description,
                });
                if let Some(root) = e.root {
                    v["root"] = json!(root);
                }
                if let Some(exposed) = &e.exposed {
                    let key = entry_key(snap, &workspace, e.source.scope, e.root, exposed);
                    v["trust"] = json!(self.trust.status(&key, e.digest).as_str());
                    v["exposed"] = json!(exposed);
                }
                if let Some(review) = reviewed(snap, e.kind, e.name, e.root) {
                    v["review"] = review;
                }
                v
            })
            .collect();
        let problems = snap.problems.iter().map(
            |p| json!({"severity": "error", "code": p.code, "message": p.message, "path": p.path}),
        );
        let holder = inner.active.as_ref().is_some_and(|a| a.window == window);
        let locked = snap
            .resolution
            .servers
            .iter()
            .filter(|s| lock_blocks(snap, s))
            .map(|s| {
                json!({"severity": "error", "code": "lockMismatch", "path": s.source.path,
                    "message": format!("`{}` does not match the lockfile; it is not started", s.alias)})
            });
        let rejected = inner
            .rejected
            .iter()
            .filter(|_| holder)
            .map(|(alias, n)| {
                json!({"severity": "warning", "code": "toolRejected", "path": "",
                    "message": format!("{n} tools of `{alias}` have a name or schema that cannot be offered")})
            });
        let unusable = snap.resolution.servers.iter().filter_map(|s| {
            global_problem(s).map(|m| {
                json!({"severity": "error", "code": "invalidValue", "path": s.source.path,
                    "pointer": s.source.pointer, "message": format!("`{}`: {m}", s.alias)})
            })
        });
        let diagnostics: Vec<Value> = problems
            .chain(unusable)
            .chain(locked)
            .chain(rejected)
            .chain(inner.unoffered.iter().filter(|_| holder).cloned())
            .chain(snap.resolution.diagnostics.iter().map(|d| json!(d)))
            .take(MAX_DIAGNOSTICS)
            .collect();
        let available: Vec<&str> = snap
            .resolution
            .profiles
            .iter()
            .filter(|p| p.state == ServerState::Effective)
            .map(|p| p.name.as_str())
            .collect();
        let mut profile = json!({"available": available, "principals": inner.principals});
        let selection = inner.profiles.get(&workspace);
        if let Some(active) = selection.and_then(|s| s.workspace.as_ref()) {
            profile["active"] = json!(active);
        }
        profile["byPrincipal"] = match selection {
            Some(s) => json!(s.principals),
            None => json!({}),
        };
        json!({
            "revision": self.revision(&inner),
            "protocol": codemcp_upstream::PROTOCOL_VERSION,
            "servers": servers,
            "definitions": definitions,
            "diagnostics": diagnostics,
            "profile": profile,
            // The folders the `root` indices above refer to: the window may have changed its folders since.
            "roots": snap.roots.iter().map(|r| json!({"index": r.index, "path": r.path})).collect::<Vec<_>>(),
        })
    }

    fn sync(&self, hub: &Hub, window: &str, p: &Value) -> Result<Value, ProtocolError> {
        let payload: SyncPayload =
            serde_json::from_value(p.clone()).map_err(|_| invalid("invalid capability sources"))?;
        if payload.roots.len() > 64 || payload.files.len() > 2048 || payload.problems.len() > 512 {
            return Err(invalid("too many capability sources"));
        }
        // Resolved outside the lock.
        let seq = payload.seq;
        let mut next = window_snapshot(payload);
        let workspace = hub.window_workspace(window).unwrap_or_default();
        next.workspace.clone_from(&workspace);
        let mut inner = self.lock();
        let off = inner.session.get(window).filter(|o| !o.is_empty());
        if next.enabled && off.is_some() {
            next.resolution = resolve(&mut next.files, &next.folders, off);
        }
        let old = inner.windows.get(window);
        if old.is_some_and(|o| o.seq >= seq) {
            return Ok(json!({"revision": self.revision(&inner)}));
        }
        let changed = old.is_none_or(|o| {
            o.trusted != next.trusted
                || o.enabled != next.enabled
                || o.resolution.revision != next.resolution.revision
                || o.broken != next.broken
                || o.problems.len() != next.problems.len()
                || o.locks != next.locks
                || o.roots.len() != next.roots.len()
                || o.roots
                    .iter()
                    .zip(&next.roots)
                    .any(|(a, b)| (a.index, &a.path) != (b.index, &b.path))
        });
        let unsaved = |_| {
            ProtocolError::new(
                ErrorCode::Internal,
                "the capability state could not be saved",
            )
        };
        // Off, or not trusted, nothing of it can run: it is compared with what was last in force once it can.
        if next.enabled && next.trusted && !workspace.is_empty() {
            self.trust
                .observe(&workspace, seen(&workspace, &next), settled(&next))
                .map_err(unsaved)?;
        }
        // Remembered so that the gap before a window's next sync refuses instead of widening. An unreadable file is left
        // as it is: it already narrows every caller to the fixed tools.
        if next.enabled && !inner.profiles.unreadable() {
            let defaults = &next.resolution.settings.default_profiles;
            // Unreadable settings may name a default profile.
            let defaulted = next.settings_broken || !defaults.is_empty();
            if !workspace.is_empty() {
                inner
                    .profiles
                    .update(&workspace, |s| s.defaulted = defaulted)
                    .map_err(unsaved)?;
            }
            if !next.settings_broken {
                let global = defaults
                    .iter()
                    .any(|d| !matches!(d.source.scope, Scope::Project | Scope::ProjectLocal));
                inner.profiles.set_global_default(global).map_err(unsaved)?;
            }
        }
        inner.windows.insert(window.to_owned(), next);
        if Self::refresh_active(hub, &mut inner) || changed {
            self.reconcile(&mut inner);
            self.announce(hub, inner);
            inner = self.lock();
        }
        Ok(json!({"revision": self.revision(&inner)}))
    }

    fn set_trust(&self, hub: &Hub, window: &str, p: &Value) -> Result<Value, ProtocolError> {
        let (alias, digest) = (text(p, "alias")?, text(p, "digest")?);
        let trusted = p
            .get("trust")
            .and_then(Value::as_bool)
            .ok_or_else(|| invalid("trust is required"))?;
        let mut inner = self.lock();
        let active = Self::require_holder(&inner, window)?;
        let snap = inner
            .windows
            .get(window)
            .ok_or_else(|| invalid("nothing was synced"))?;
        let (key, current) = if let Some(server) = find(&snap.resolution, alias) {
            (
                trust_key(snap, &active.workspace, server),
                server.digest.clone(),
            )
        } else {
            let e = definitions(snap)
                .find(|e| e.exposed.as_deref() == Some(alias))
                .ok_or_else(|| invalid("unknown definition"))?;
            (
                entry_key(snap, &active.workspace, e.source.scope, e.root, alias),
                e.digest.to_owned(),
            )
        };
        // Revoking needs no match: it can only take authority away.
        if trusted && (current != digest || current.is_empty()) {
            return Err(ProtocolError::new(
                ErrorCode::Conflict,
                "the definition changed since it was shown; review it again",
            ));
        }
        self.trust
            .set(key, trusted.then_some(digest))
            .map_err(|_| {
                ProtocolError::new(ErrorCode::Internal, "the trust decision could not be saved")
            })?;
        self.reconcile(&mut inner);
        self.announce(hub, inner);
        Ok(json!({}))
    }

    fn server_reply(&self, hub: &Hub, window: &str, alias: &str) -> Value {
        let workspace = hub.window_workspace(window).unwrap_or_default();
        let inner = self.lock();
        inner
            .windows
            .get(window)
            .and_then(|snap| {
                find(&snap.resolution, alias)
                    .map(|s| server_view(&inner, self, window, &workspace, snap, s))
            })
            .unwrap_or_else(|| json!({}))
    }

    fn disconnect(&self, hub: &Hub, window: &str, alias: &str) -> Result<(), ProtocolError> {
        let mut inner = self.lock();
        let active = Self::require_holder(&inner, window)?;
        // Stays disconnected until the owner connects it again.
        inner.held_back.insert((active.workspace, alias.to_owned()));
        if inner.servers.remove(alias).is_some() {
            self.republish(&mut inner);
            self.announce(hub, inner);
        }
        Ok(())
    }

    async fn refresh(&self, hub: &Hub, window: &str, alias: &str) -> Result<(), ProtocolError> {
        let running = {
            let inner = self.lock();
            Self::require_holder(&inner, window)?;
            inner
                .servers
                .get(alias)
                .and_then(|s| Some((s.generation, Arc::clone(s.conn.as_ref()?))))
        };
        if let Some((generation, conn)) = running
            && self.changed(hub, alias, generation, &conn).await == Watched::Failing
        {
            // Its watcher keeps trying from here on.
            conn.recheck();
        }
        Ok(())
    }

    fn tools_page(&self, window: &str, p: &Value) -> Value {
        let alias = p.get("alias").and_then(Value::as_str);
        let after = p.get("cursor").and_then(Value::as_str).unwrap_or("");
        let catalogue = (p.get("origin").and_then(Value::as_str) == Some("all"))
            .then(|| self.registry.get().map(|r| r.load()))
            .flatten();
        let inner = self.lock();
        // What the session switched off is no longer published; it is listed as it was.
        let off: BTreeMap<&str, &Value> = inner
            .session
            .get(window)
            .filter(|_| catalogue.is_some())
            .into_iter()
            .flat_map(|o| o.values().flatten())
            .map(|(name, entry)| (name.as_str(), entry))
            .collect();
        let mut names: Vec<&str> = match &catalogue {
            Some(c) => c
                .tools()
                .map(|t| &*t.name)
                .chain(off.keys().copied())
                .collect(),
            None if inner.active.as_ref().is_some_and(|a| a.window == window) => {
                inner.routes.keys().map(String::as_str).collect()
            }
            None => Vec::new(),
        };
        names.retain(|n| *n > after);
        names.sort_unstable();
        names.dedup();
        let mut tools = Vec::new();
        let mut used = 0;
        let mut next = None;
        let mut last = "";
        for name in names {
            let entry = match &catalogue {
                Some(c) => match off.get(name) {
                    Some(entry) => Some((*entry).clone()),
                    None => c
                        .tool(name)
                        .and_then(|t| catalogue_entry(&inner, window, t)),
                },
                None => upstream_entry(&inner, name),
            };
            let Some(entry) =
                entry.filter(|e| alias.is_none_or(|a| e["alias"].as_str() == Some(a)))
            else {
                continue;
            };
            used += serde_json::to_vec(&entry).map_or(0, |v| v.len());
            if used > MAX_PAGE_BYTES && !tools.is_empty() {
                next = Some(last.to_owned());
                break;
            }
            last = name;
            tools.push(entry);
        }
        let mut out = json!({"tools": tools});
        if let Some(next) = next {
            out["nextCursor"] = json!(next);
        }
        out
    }

    fn set_credential(&self, hub: &Hub, window: &str, p: &Value) -> Result<Value, ProtocolError> {
        let reference = text(p, "credentialRef")?;
        let (alias, origin) = (text(p, "alias")?, text(p, "origin")?);
        let (kind, secret) = (text(p, "kind")?, text(p, "secret")?);
        if secret.len() > MAX_SECRET || secret.chars().any(char::is_control) {
            return Err(invalid("the secret is not usable"));
        }
        let mut inner = self.lock();
        Self::require_holder(&inner, window)?;
        let server = inner
            .active_snapshot()
            .and_then(|s| find(&s.resolution, alias))
            .ok_or_else(|| invalid("unknown server"))?;
        if kind == "oauth"
            && !matches!(server.spec.as_ref().map(|s| &s.transport),
                Some(Transport::StreamableHttp { url }) if oauth::parse_tokens(secret, url).is_some())
        {
            return Err(invalid("these tokens were not issued for this server"));
        }
        let auth: Option<&Auth> = server.spec.as_ref().map(|s| &s.auth);
        if auth.and_then(auth_ref) != Some((kind, reference))
            || origin_of(server).as_deref() != Some(origin)
        {
            return Err(invalid(
                "the credential does not belong to the server as it is now defined",
            ));
        }
        let key = (window.to_owned(), alias.to_owned(), reference.to_owned());
        if inner.credentials.get(&key).is_some_and(|c| {
            c.origin == origin && c.kind == kind && same_secret(kind, &c.secret, secret)
        }) {
            return Ok(json!({}));
        }
        let id = inner.next();
        inner.credentials.insert(
            key,
            Credential {
                origin: origin.to_owned(),
                kind: kind.to_owned(),
                secret: secret.to_owned(),
                id,
            },
        );
        self.reconcile(&mut inner);
        self.announce(hub, inner);
        Ok(json!({}))
    }

    fn clear_credential(&self, hub: &Hub, window: &str, p: &Value) -> Result<Value, ProtocolError> {
        let (reference, alias) = (text(p, "credentialRef")?, text(p, "alias")?);
        let mut inner = self.lock();
        Self::require_holder(&inner, window)?;
        if inner
            .credentials
            .remove(&(window.to_owned(), alias.to_owned(), reference.to_owned()))
            .is_some()
        {
            self.reconcile(&mut inner);
            self.announce(hub, inner);
        }
        Ok(json!({}))
    }

    /// The lockfile entry that pins the server `alias` as it is now; the window writes it after the owner confirms.
    /// Recording a definition grants it nothing.
    fn lock_entry(&self, window: &str, alias: &str) -> Result<Value, ProtocolError> {
        let inner = self.lock();
        Self::require_holder(&inner, window)?;
        let server = inner
            .active_snapshot()
            .and_then(|s| find(&s.resolution, alias))
            .ok_or_else(|| invalid("unknown server"))?;
        let spec = server
            .spec
            .as_ref()
            .filter(|_| server.state == ServerState::Effective)
            .ok_or_else(|| invalid("the definition is disabled or invalid"))?;
        let scope = server.source.scope;
        let path = match scope {
            Scope::Global => "capabilities.lock.json",
            Scope::Project => ".agents/capabilities.lock.json",
            Scope::ProjectLocal => ".cm/capabilities.lock.json",
            Scope::Builtin | Scope::Session => {
                return Err(invalid("this definition cannot be locked"));
            }
        };
        // Pinned only as far as the running connection of this very definition lists them.
        let tools: BTreeMap<String, String> = inner
            .servers
            .get(alias)
            .filter(|s| s.identity.definition == server.digest)
            .into_iter()
            .flat_map(|s| &s.listing.tools)
            .filter(|t| !t.name.is_empty() && t.name.len() <= 128)
            .map(|t| (t.name.clone(), tool_digest(t)))
            .collect();
        let key = Lockfile::server_key(&server.id);
        let entry = LockEntry {
            definition_digest: server.digest.clone(),
            package: launched_package(spec),
            source: scope,
            tools: (!tools.is_empty()).then_some(tools),
            files: None,
        };
        // Held to the rules the file is read back with.
        let mut lock = Lockfile::default();
        lock.entries.insert(key.clone(), entry);
        lock.serialize().map_err(|e| invalid(e.to_string()))?;
        let mut out =
            json!({"scope": scope, "path": path, "key": key, "entry": lock.entries.get(&key)});
        if let Some(root) = server.root {
            out["root"] = json!(root);
        }
        Ok(out)
    }

    fn set_profile(&self, hub: &Hub, window: &str, p: &Value) -> Result<Value, ProtocolError> {
        let name = match p.get("name") {
            Some(Value::Null) => None,
            Some(Value::String(s)) => Some(s.as_str()),
            _ => return Err(invalid("name must be a profile name or null")),
        };
        let principal = p.get("principal").and_then(Value::as_str);
        if principal.is_some_and(|p| p.is_empty() || p.len() > 256) {
            return Err(invalid("principal is not usable"));
        }
        let mut inner = self.lock();
        let workspace = Self::require_holder(&inner, window)?.workspace;
        if let Some(name) = name
            && !inner.active_snapshot().is_some_and(|s| {
                s.resolution
                    .profiles
                    .iter()
                    .any(|p| p.name == name && p.state == ServerState::Effective)
            })
        {
            return Err(invalid("unknown profile"));
        }
        if let (Some(p), Some(_), Some(selection)) =
            (principal, name, inner.profiles.get(&workspace))
            && selection.principals.len() >= super::MAX_PRINCIPALS
            && !selection.principals.contains_key(p)
        {
            return Err(invalid("too many callers have a profile of their own"));
        }
        inner
            .profiles
            .update(&workspace, |selection| match (principal, name) {
                (None, name) => selection.workspace = name.map(str::to_owned),
                (Some(p), None) => {
                    selection.principals.remove(p);
                }
                (Some(p), Some(name)) => {
                    selection.principals.insert(p.to_owned(), name.to_owned());
                }
            })
            .map_err(|_| {
                ProtocolError::new(ErrorCode::Internal, "the profile choice could not be saved")
            })?;
        self.announce(hub, inner);
        Ok(json!({}))
    }

    /// `capabilities.session.set`: switches a server off (or on again) for this window's session only.
    fn set_session(&self, hub: &Hub, window: &str, p: &Value) -> Result<Value, ProtocolError> {
        let alias = text(p, "alias")?;
        let disabled = p
            .get("disabled")
            .and_then(Value::as_bool)
            .ok_or_else(|| invalid("disabled is required"))?;
        let catalogue = self.registry.get().map(|r| r.load());
        let mut inner = self.lock();
        Self::require_holder(&inner, window)?;
        let snap = inner.windows.get(window).filter(|s| s.enabled);
        let id = snap
            .and_then(|s| find(&s.resolution, alias))
            .map(|s| s.id.clone())
            .ok_or_else(|| invalid("unknown server"))?;
        let already = inner
            .session
            .get(window)
            .is_some_and(|o| o.contains_key(&id));
        if already == disabled {
            return Ok(json!({}));
        }
        if disabled {
            // Every alias the id has (one per root that defines it) goes off together.
            let entries: Vec<(String, Value)> = catalogue
                .iter()
                .flat_map(|c| c.tools())
                .filter_map(|t| {
                    let Route::Upstream(u) = &**inner.routes.get(&*t.name)? else {
                        return None;
                    };
                    let server = find(&inner.active_snapshot()?.resolution, &u.alias)?;
                    if server.id != id {
                        return None;
                    }
                    let mut entry = catalogue_entry(&inner, window, t)?;
                    entry["visible"] = json!(false);
                    entry["hiddenBy"] = json!("sessionDisabled");
                    Some((t.name.to_string(), entry))
                })
                .collect();
            inner
                .session
                .entry(window.to_owned())
                .or_default()
                .insert(id, entries);
        } else if let Some(off) = inner.session.get_mut(window) {
            off.remove(&id);
        }
        let Inner {
            windows, session, ..
        } = &mut *inner;
        if let Some(snap) = windows.get_mut(window) {
            snap.resolution = resolve(&mut snap.files, &snap.folders, session.get(window));
        }
        self.reconcile(&mut inner);
        self.announce(hub, inner);
        Ok(json!({}))
    }
}

impl Hub {
    pub(crate) async fn capabilities_call(
        self: &Arc<Self>,
        window: &str,
        method: &str,
        p: &Value,
    ) -> Result<Value, ProtocolError> {
        let caps = &self.capabilities;
        match method {
            "capabilities.sync" => caps.sync(self, window, p),
            "capabilities.snapshot" => Ok(caps.view(self, window)),
            "capabilities.trust" => caps.set_trust(self, window, p),
            "capabilities.connect" => {
                let alias = text(p, "alias")?;
                caps.connect(self, window, alias).await?;
                Ok(caps.server_reply(self, window, alias))
            }
            "capabilities.disconnect" => {
                let alias = text(p, "alias")?;
                caps.disconnect(self, window, alias)?;
                Ok(caps.server_reply(self, window, alias))
            }
            "capabilities.refresh" => {
                let alias = text(p, "alias")?;
                caps.refresh(self, window, alias).await?;
                Ok(caps.server_reply(self, window, alias))
            }
            "capabilities.tools" => Ok(caps.tools_page(window, p)),
            "capabilities.credential.set" => caps.set_credential(self, window, p),
            "capabilities.credential.clear" => caps.clear_credential(self, window, p),
            "capabilities.lock" => caps.lock_entry(window, text(p, "alias")?),
            "capabilities.profile.set" => caps.set_profile(self, window, p),
            "capabilities.session.set" => caps.set_session(self, window, p),
            "capabilities.items" => {
                Ok(caps.items_view(window, p.get("alias").and_then(Value::as_str)))
            }
            "capabilities.effective" => Ok(caps.effective(window)),
            "capabilities.oauth.begin" => {
                let redirect = p.get("redirectUri").and_then(Value::as_str);
                caps.oauth_begin(window, text(p, "alias")?, redirect).await
            }
            "capabilities.oauth.complete" => {
                let (state, code) = (text(p, "state")?, text(p, "code")?);
                let iss = p.get("iss").and_then(Value::as_str);
                caps.oauth_complete(self, window, state, code, iss).await
            }
            "capabilities.oauth.revoke" => caps.oauth_revoke(self, window, text(p, "alias")?).await,
            _ => Err(ProtocolError::new(
                ErrorCode::UnknownMethod,
                "unknown method",
            )),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::package_argument;

    #[test]
    fn only_the_runners_package_position_names_the_package() {
        let read = |runner: &str, line: &str| {
            let args: Vec<String> = line.split(' ').map(str::to_owned).collect();
            package_argument(runner, &args).map(str::to_owned)
        };
        for (runner, line, package) in [
            ("npx", "-y shadcn@4.0.0 mcp", "shadcn@4.0.0"),
            ("npx", "some-server admin@10.0.0.1", "some-server"),
            ("npx", "-p tool@1.2.3 tool-bin", "tool@1.2.3"),
            ("pnpm", "dlx tool@1.2.3", "tool@1.2.3"),
            ("uvx", "--from pkg@1.2 cmd", "pkg@1.2"),
            ("pipx", "run pkg@1.2", "pkg@1.2"),
        ] {
            assert_eq!(read(runner, line).as_deref(), Some(package), "{line}");
        }
        assert_eq!(read("npm", "start admin@10.0.0.1"), None);
    }
}
