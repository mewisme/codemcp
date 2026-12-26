//! Catalog freshness: which tool list each MCP client last fetched.
//!
//! Remote connectors keep a snapshot of `tools/list` until their user refreshes it and ignore `list_changed`, so after
//! the public tools or the server instructions change the owner is told which clients still hold an older list. The
//! records live in `<state dir>/client-catalogs.json`; a damaged file counts as empty.

use crate::endpoint::write_json_private;
use crate::hub::{Hub, now_ms};
use crate::tunnel::OPENAI_PRINCIPAL;
use codemcp_mcp::{McpMode, McpServer};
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
    /// Mode of that list.
    mode: Option<String>,
    /// When it was fetched.
    listed_ms: u64,
    /// The current fingerprint the owner acknowledged; a different one is reported again.
    dismissed: Option<String>,
}

/// The persisted records, by principal.
pub(crate) struct ClientCatalogs {
    path: PathBuf,
    records: Mutex<BTreeMap<String, Record>>,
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
        }
    }

    fn records(&self) -> MutexGuard<'_, BTreeMap<String, Record>> {
        self.records.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn save(&self, records: &BTreeMap<String, Record>) {
        // Best effort: the records in memory stay in force, and a lost file only repeats or misses a warning.
        let _ = write_json_private(&self.path, records);
    }

    /// The client just fetched the list with this fingerprint.
    pub(crate) fn listed(&self, principal: &str, fingerprint: &str, mode: McpMode) {
        let mut records = self.records();
        let r = records.entry(principal.to_owned()).or_default();
        r.fingerprint = Some(fingerprint.to_owned());
        r.mode = Some(mode.as_str().to_owned());
        r.listed_ms = now_ms();
        self.save(&records);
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
        let mut records = self.records();
        records.entry(principal.to_owned()).or_default().dismissed = Some(fingerprint.to_owned());
        self.save(&records);
    }

    /// Drops every principal starting with `prefix`.
    pub(crate) fn forget(&self, prefix: &str) {
        let mut records = self.records();
        let before = records.len();
        records.retain(|p, _| !p.starts_with(prefix));
        if records.len() != before {
            self.save(&records);
        }
    }
}

fn label(principal: &str) -> &str {
    match principal {
        OPENAI_PRINCIPAL => "OpenAI tunnel",
        crate::http::LOCAL_PRINCIPAL => "Local client",
        crate::http::LOCAL_NONE_PRINCIPAL => "Local client without a token",
        p if p.starts_with("oauth:") => "OAuth client",
        p if p.starts_with(crate::tokens::PRINCIPAL_PREFIX) => "Bearer token client",
        p if p.starts_with("cloudflare") => "Cloudflare client",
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

    /// The clients holding a tool list other than the current one, as `{principal, label, fingerprint}`.
    pub(crate) fn stale_clients(&self, mcp: &McpServer) -> Vec<Value> {
        let current = mcp.catalog_fingerprint(mcp.mode());
        let records = self.catalogs.records().clone();
        let tunnel = self
            .tunnel_manager()
            .is_some_and(|t| t.status()["configured"] == json!(true));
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
                if (principal == OPENAI_PRINCIPAL && !tunnel)
                    || grant.is_some_and(|(_, live)| !live)
                {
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
