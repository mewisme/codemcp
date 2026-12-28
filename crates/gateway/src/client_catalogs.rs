//! Catalog freshness: which tool list each MCP client last fetched.
//!
//! Remote connectors keep a snapshot of `tools/list` until their user refreshes it and ignore `list_changed`, so after
//! the public tools or the server instructions change the owner is told which clients still hold an older list. The
//! records live in `<state dir>/client-catalogs.json`; a damaged file counts as empty.

use crate::endpoint::write_json_private;
use crate::hub::{Hub, now_ms};
use crate::tunnel::OPENAI_PRINCIPAL;
use codemcp_mcp::McpServer;
use codemcp_protocol::{ErrorCode, ProtocolError};
use codemcp_trace::CallFilter;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard, PoisonError};

/// What is known about one principal.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct Record {
    /// Fingerprint of the last list the client fetched; `None` when it never fetched one.
    fingerprint: Option<String>,
    /// The current fingerprint the owner acknowledged; a different one is reported again.
    dismissed: Option<String>,
}

/// When a client last asked for each thing it caches of this server, and the last such request that was refused. Kept
/// in memory only: it answers whether a refresh in the client reached the gateway at all.
#[derive(Debug, Clone, Default)]
struct Contact {
    discover_ms: Option<u64>,
    initialize_ms: Option<u64>,
    list_ms: Option<u64>,
    /// Method, error code and time.
    refused: Option<(String, i64, u64)>,
}

impl Contact {
    fn latest_ms(&self) -> u64 {
        [
            self.discover_ms,
            self.initialize_ms,
            self.list_ms,
            self.refused.as_ref().map(|r| r.2),
        ]
        .into_iter()
        .flatten()
        .max()
        .unwrap_or(0)
    }
}

/// Clients whose contacts are remembered; the one unheard of for longest makes room.
const MAX_CONTACTS: usize = 64;

/// Stands for the requests to the OAuth address that carried no valid token, so no client can be named.
pub(crate) const UNAUTHENTICATED: &str = "oauth-unauthenticated";

/// The persisted records, by principal.
pub(crate) struct ClientCatalogs {
    path: PathBuf,
    records: Mutex<BTreeMap<String, Record>>,
    /// Held while the file is written, and taken before `records`, so a slow disk holds up no call and an older state
    /// never replaces a newer one.
    saving: Mutex<()>,
    contacts: Mutex<BTreeMap<String, Contact>>,
}

impl ClientCatalogs {
    pub(crate) fn open(state_dir: &Path) -> Self {
        let path = state_dir.join("client-catalogs.json");
        let records = std::fs::read(&path)
            .ok()
            .and_then(|b| serde_json::from_slice(&b).ok())
            .unwrap_or_default();
        Self {
            path,
            records: Mutex::new(records),
            saving: Mutex::default(),
            contacts: Mutex::default(),
        }
    }

    fn contacts(&self) -> MutexGuard<'_, BTreeMap<String, Contact>> {
        self.contacts.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// The client asked for something it caches (`initialize`, `server/discover` or `tools/list`); `refused` is the
    /// error code it got instead.
    pub(crate) fn requested(&self, principal: &str, method: &str, refused: Option<i64>) {
        let now = now_ms();
        let mut contacts = self.contacts();
        if contacts.len() >= MAX_CONTACTS
            && !contacts.contains_key(principal)
            && let Some(oldest) = contacts
                .iter()
                .min_by_key(|(_, c)| c.latest_ms())
                .map(|(p, _)| p.clone())
        {
            contacts.remove(&oldest);
        }
        let c = contacts.entry(principal.to_owned()).or_default();
        match (refused, method) {
            (Some(code), _) => c.refused = Some((method.to_owned(), code, now)),
            (None, "server/discover") => c.discover_ms = Some(now),
            (None, "initialize") => c.initialize_ms = Some(now),
            (None, _) => c.list_ms = Some(now),
        }
    }

    fn records(&self) -> MutexGuard<'_, BTreeMap<String, Record>> {
        self.records.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Writes the records as they are now. The caller must not hold `records`.
    fn save(&self) {
        let _turn = self.saving.lock().unwrap_or_else(PoisonError::into_inner);
        let records = self.records().clone();
        // Best effort: the records in memory stay in force, and a lost file only repeats or misses a warning.
        let _ = write_json_private(&self.path, &records);
    }

    /// The client just fetched the list with this fingerprint.
    pub(crate) fn listed(&self, principal: &str, fingerprint: &str) {
        if self.holds(principal, [fingerprint; 2]) {
            return;
        }
        self.records()
            .entry(principal.to_owned())
            .or_default()
            .fingerprint = Some(fingerprint.to_owned());
        self.save();
    }

    /// Whether the last list this client fetched is one of `current`.
    pub(crate) fn holds(&self, principal: &str, current: [&str; 2]) -> bool {
        self.records()
            .get(principal)
            .and_then(|r| r.fingerprint.as_deref())
            .is_some_and(|f| current.contains(&f))
    }

    /// Every client that ever fetched a list.
    pub(crate) fn principals(&self) -> Vec<String> {
        self.records().keys().cloned().collect()
    }

    fn dismiss(&self, principal: &str, fingerprint: &str) {
        self.records()
            .entry(principal.to_owned())
            .or_default()
            .dismissed = Some(fingerprint.to_owned());
        self.save();
    }

    /// Drops every principal starting with `prefix`.
    pub(crate) fn forget(&self, prefix: &str) {
        self.contacts().retain(|p, _| !p.starts_with(prefix));
        let mut records = self.records();
        let before = records.len();
        records.retain(|p, _| !p.starts_with(prefix));
        let changed = records.len() != before;
        drop(records);
        if changed {
            self.save();
        }
    }
}

/// Principals authenticated by Cloudflare Access on the Named Tunnel.
const ACCESS_PREFIX: &str = "access:";

fn label(principal: &str) -> &str {
    match principal {
        OPENAI_PRINCIPAL => "OpenAI tunnel",
        UNAUTHENTICATED => "OAuth request without a valid token",
        crate::http::LOCAL_PRINCIPAL => "Local client",
        crate::http::LOCAL_NONE_PRINCIPAL => "Local client without a token",
        p if p.starts_with("oauth:") => "OAuth client",
        p if p.starts_with(crate::tokens::PRINCIPAL_PREFIX) => "Bearer token client",
        crate::tokens::QUICK_PRINCIPAL => "Cloudflare Quick Tunnel",
        p if p.starts_with(ACCESS_PREFIX) => "Cloudflare Access client",
        p => p,
    }
}

impl Hub {
    /// Whether the OpenAI tunnel has ever carried a tool call, going by the call history. Without a history to ask, a
    /// configured tunnel counts as used.
    pub(crate) fn tunnel_used_before(&self) -> bool {
        let Some(store) = &self.trace.store else {
            return true;
        };
        store
            .list(&CallFilter {
                principal: Some(OPENAI_PRINCIPAL.to_owned()),
                limit: 1,
                ..CallFilter::default()
            })
            .map_or(true, |v| {
                v["calls"].as_array().is_some_and(|c| !c.is_empty())
            })
    }

    /// What each client asked for since the gateway started, newest contact first: times and refusal codes only.
    pub(crate) fn client_contacts(&self) -> Vec<Value> {
        let names: BTreeMap<String, String> = self
            .oauth_manager()
            .map(|o| o.grant_clients())
            .unwrap_or_default()
            .into_iter()
            .map(|(principal, name, _)| (principal, name))
            .collect();
        let mut contacts: Vec<(String, Contact)> =
            self.catalogs.contacts().clone().into_iter().collect();
        contacts.sort_by_key(|(_, c)| std::cmp::Reverse(c.latest_ms()));
        contacts
            .into_iter()
            .map(|(principal, c)| {
                let name = names
                    .get(&principal)
                    .map(String::as_str)
                    .filter(|n| !n.is_empty())
                    .unwrap_or_else(|| label(&principal));
                json!({
                    "principal": principal,
                    "label": name,
                    "discoverMs": c.discover_ms,
                    "initializeMs": c.initialize_ms,
                    "listMs": c.list_ms,
                    "refused": c.refused.map(|(method, code, at)| json!({"method": method, "code": code, "atMs": at})),
                })
            })
            .collect()
    }

    /// The clients not known to hold the current tool list, as `{principal, label, fingerprint}`.
    pub(crate) fn stale_clients(&self, mcp: &McpServer) -> Vec<Value> {
        let current = mcp.catalog_fingerprint(mcp.mode());
        let records = self.catalogs.records().clone();
        let tunnel = self
            .tunnel_manager()
            .is_some_and(|t| t.status()["configured"] == json!(true));
        let (named, quick) = self
            .cloudflare_manager()
            .map_or((false, false), |c| c.present());
        let grants: BTreeMap<String, (String, bool)> = self
            .oauth_manager()
            .map(|o| o.grant_clients())
            .unwrap_or_default()
            .into_iter()
            .map(|(principal, name, live)| (principal, (name, live)))
            .collect();
        let mut principals: BTreeSet<&str> = records.keys().map(String::as_str).collect();
        principals.extend(
            grants
                .iter()
                .filter(|(_, (_, live))| *live)
                .map(|(p, _)| p.as_str()),
        );
        if tunnel {
            principals.insert(OPENAI_PRINCIPAL);
        }
        principals
            .into_iter()
            .filter_map(|principal| {
                let grant = grants.get(principal);
                // A client whose connection is gone has nothing to refresh. While OAuth is not running there are no
                // grants.
                let connected = match principal {
                    OPENAI_PRINCIPAL => tunnel,
                    crate::tokens::QUICK_PRINCIPAL => quick,
                    p if p.starts_with(ACCESS_PREFIX) => named,
                    p if p.starts_with("oauth:") => grant.is_some_and(|(_, live)| *live),
                    _ => true,
                };
                if !connected {
                    return None;
                }
                let record = records.get(principal);
                if record.is_some_and(|r| r.dismissed.as_deref() == Some(current)) {
                    return None;
                }
                let stale = match record.and_then(|r| r.fingerprint.as_deref()) {
                    Some(listed) => listed != current,
                    // Never listed: only a remote connection that is configured and was used holds an old snapshot.
                    None => {
                        grant.is_some()
                            || (principal == OPENAI_PRINCIPAL && self.tunnel_used_before())
                    }
                };
                stale.then(|| {
                    let name = grant
                        .map(|(name, _)| name.as_str())
                        .filter(|n| !n.is_empty())
                        .unwrap_or_else(|| label(principal));
                    json!({"principal": principal, "label": name, "fingerprint": current})
                })
            })
            .collect()
    }

    /// `mcp.client.dismiss {principal, fingerprint}`: the owner acknowledges a reported client. Ignored unless that
    /// client is reported for that fingerprint right now. Returns the MCP status.
    pub(crate) fn mcp_client_dismiss(&self, p: &Value) -> Result<Value, ProtocolError> {
        let text = |k: &str| {
            p.get(k).and_then(Value::as_str).ok_or_else(|| {
                ProtocolError::new(
                    ErrorCode::InvalidRequest,
                    "principal and fingerprint are required",
                )
            })
        };
        let (principal, fingerprint) = (text("principal")?, text("fingerprint")?);
        let mcp = self.mcp_server()?;
        if self
            .stale_clients(&mcp)
            .iter()
            .any(|c| c["principal"] == principal && c["fingerprint"] == fingerprint)
        {
            self.catalogs.dismiss(principal, fingerprint);
        }
        Ok(self.mcp_status().unwrap_or_default())
    }
}
