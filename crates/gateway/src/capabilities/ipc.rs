//! The `capabilities.*` window methods. Editor only; none of them is an MCP tool.

use super::{
    Capabilities, Credential, Health, Inner, SyncPayload, WindowSnapshot, auth_ref, category,
    credential, destination, find, global_problem, invalid, launch, lock_blocks, oauth, origin_of,
    root_path, trust, trust_key, window_snapshot,
};
use crate::hub::Hub;
use codemcp_capability_config::{
    Auth, Provenance, Resolved, ResolvedServer, Scope, ServerState, Transport,
};
use codemcp_protocol::{ErrorCode, ProtocolError};
use serde_json::{Value, json};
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
    let mut view = json!({
        "id": server.id,
        "alias": server.alias,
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
    description: fn(&T) -> &str,
) -> impl Iterator<Item = Entry<'a>> {
    let mut taken = std::collections::HashSet::new();
    list.iter().map(move |r| Entry {
        kind,
        name: &r.name,
        exposed: prefix.map(|p| super::custom::exposed_name(p, &r.name, r.root, &mut taken)),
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
    entries("rule", None, &r.rules, |v| {
        v.description.as_deref().unwrap_or("")
    })
    .chain(entries("prompt", None, &r.prompts, |v| &v.description))
    .chain(entries("agent", None, &r.agents, |v| &v.description))
    .chain(entries("tool", Some("custom__"), &r.tools, |v| {
        &v.description
    }))
    .chain(entries("workflow", Some("workflow__"), &r.workflows, |v| {
        &v.description
    }))
    .chain(entries("profile", None, &r.profiles, |v| &v.description))
    .chain(entries("bundle", None, &r.bundles, |v| &v.description))
}

fn entry_key(
    snap: &WindowSnapshot,
    workspace: &str,
    source: Scope,
    root: Option<u32>,
    alias: &str,
) -> String {
    let path = root.and_then(|r| root_path(&snap.roots, r)).unwrap_or("");
    trust::key(source, workspace, path, alias)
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
        let mut profile = json!({"available": available});
        if let Some(active) = inner.profiles.get(window) {
            profile["active"] = json!(active);
        }
        json!({
            "revision": self.revision(&inner),
            "protocol": codemcp_upstream::PROTOCOL_VERSION,
            "servers": servers,
            "definitions": definitions,
            "diagnostics": diagnostics,
            "profile": profile,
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
        let next = window_snapshot(payload);
        let mut inner = self.lock();
        let old = inner.windows.get(window);
        if old.is_some_and(|o| o.seq >= seq) {
            return Ok(json!({"revision": self.revision(&inner)}));
        }
        let changed = old.is_none_or(|o| {
            o.trusted != next.trusted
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
        if let Some((generation, conn)) = running {
            self.changed(hub, alias, generation, &conn).await;
        }
        Ok(())
    }

    fn tools_page(&self, window: &str, p: &Value) -> Value {
        let alias = p.get("alias").and_then(Value::as_str);
        let after = p.get("cursor").and_then(Value::as_str).unwrap_or("");
        let inner = self.lock();
        let mut names: Vec<&String> = inner
            .routes
            .keys()
            .filter(|n| {
                n.as_str() > after && inner.active.as_ref().is_some_and(|a| a.window == window)
            })
            .collect();
        names.sort();
        let mut tools = Vec::new();
        let mut used = 0;
        let mut next = None;
        let mut last = "";
        for name in names {
            let Some(super::Route::Upstream(u)) = inner.routes.get(name).map(|r| &**r) else {
                continue;
            };
            if alias.is_some_and(|a| a != u.alias) {
                continue;
            }
            let Some(server) = inner
                .active_snapshot()
                .and_then(|s| find(&s.resolution, &u.alias))
            else {
                continue;
            };
            let Some(desc) = inner
                .servers
                .get(&u.alias)
                .filter(|_| u.target == super::route::Target::Tool)
                .and_then(|s| s.listing.tools.iter().find(|t| t.name == u.original))
            else {
                continue;
            };
            let entry = json!({
                "exposed": name,
                "original": u.original,
                "alias": u.alias,
                "description": desc.description,
                "category": category(server, &u.original).as_str(),
                "inputSchema": desc.input_schema,
                "annotations": desc.annotations,
            });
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
        let key = (window.to_owned(), reference.to_owned());
        if inner.credentials.get(&key).is_some_and(|c| {
            c.alias == alias && c.origin == origin && c.kind == kind && c.secret == secret
        }) {
            return Ok(json!({}));
        }
        let id = inner.next();
        inner.credentials.insert(
            key,
            Credential {
                alias: alias.to_owned(),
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
        let reference = text(p, "credentialRef")?;
        let mut inner = self.lock();
        Self::require_holder(&inner, window)?;
        if inner
            .credentials
            .remove(&(window.to_owned(), reference.to_owned()))
            .is_some()
        {
            self.reconcile(&mut inner);
            self.announce(hub, inner);
        }
        Ok(json!({}))
    }

    fn set_profile(&self, hub: &Hub, window: &str, p: &Value) -> Result<Value, ProtocolError> {
        let name = match p.get("name") {
            Some(Value::Null) => None,
            Some(Value::String(s)) => Some(s.as_str()),
            _ => return Err(invalid("name must be a profile name or null")),
        };
        let mut inner = self.lock();
        Self::require_holder(&inner, window)?;
        match name {
            None => {
                inner.profiles.remove(window);
            }
            Some(name) => {
                if !inner.active_snapshot().is_some_and(|s| {
                    s.resolution
                        .profiles
                        .iter()
                        .any(|p| p.name == name && p.state == ServerState::Effective)
                }) {
                    return Err(invalid("unknown profile"));
                }
                inner.profiles.insert(window.to_owned(), name.to_owned());
            }
        }
        self.republish(&mut inner);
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
            "capabilities.profile.set" => caps.set_profile(self, window, p),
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
