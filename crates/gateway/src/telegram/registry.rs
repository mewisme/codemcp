//! The one typed registry of what a paired Telegram account may do and be told. Enforcement lives in Rust; the
//! Control Center only renders what [`features_view`] and [`catalog_view`] return.

use codemcp_telegram::store::{
    Account, AccountStatus, NotificationPrefs, NotifyLevel, NotifyMode, Role,
};
use serde_json::{Value, json};
use std::collections::BTreeMap;

/// How dangerous a capability is.
#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Risk {
    /// Static or bounded metadata.
    Safe,
    /// Metadata that can reveal working habits (needs a deliberate opt-in).
    Sensitive,
    /// Changes something.
    Effectful,
}

impl Risk {
    fn as_str(self) -> &'static str {
        match self {
            Self::Safe => "safe",
            Self::Sensitive => "sensitive",
            Self::Effectful => "effectful",
        }
    }
}

/// One capability of the registry.
pub struct Capability {
    /// Stable id.
    pub id: &'static str,
    /// The slash command that exercises it.
    pub command: Option<&'static str>,
    /// UI group.
    pub group: &'static str,
    /// Risk class.
    pub risk: Risk,
    /// Whether a real, safe implementation exists. Unsupported capabilities cannot be enabled.
    pub supported: bool,
    /// Why it is unsupported.
    pub unsupported_reason: Option<&'static str>,
    /// Default of the global switch.
    pub default_global: bool,
    /// Default of the per-account switch.
    pub default_account: bool,
    /// Lowest role that may hold it.
    pub min_role: Role,
}

/// Every capability. The table in the contract is this array.
pub const CAPABILITIES: &[Capability] = &[
    Capability {
        id: "telegram.help",
        command: Some("/help"),
        group: "basic",
        risk: Risk::Safe,
        supported: true,
        unsupported_reason: None,
        default_global: true,
        default_account: true,
        min_role: Role::Viewer,
    },
    Capability {
        id: "monitoring.status",
        command: Some("/status"),
        group: "monitoring",
        risk: Risk::Safe,
        supported: true,
        unsupported_reason: None,
        default_global: true,
        default_account: true,
        min_role: Role::Viewer,
    },
    Capability {
        id: "monitoring.workspace",
        command: Some("/workspace"),
        group: "monitoring",
        risk: Risk::Safe,
        supported: true,
        unsupported_reason: None,
        default_global: true,
        default_account: true,
        min_role: Role::Viewer,
    },
    Capability {
        id: "monitoring.agents",
        command: Some("/agents"),
        group: "monitoring",
        risk: Risk::Safe,
        supported: true,
        unsupported_reason: None,
        default_global: true,
        default_account: true,
        min_role: Role::Viewer,
    },
    Capability {
        id: "monitoring.operations",
        command: Some("/operations"),
        group: "monitoring",
        risk: Risk::Safe,
        supported: true,
        unsupported_reason: None,
        default_global: true,
        default_account: true,
        min_role: Role::Viewer,
    },
    Capability {
        id: "monitoring.logs",
        command: Some("/logs"),
        group: "monitoring",
        risk: Risk::Sensitive,
        supported: true,
        unsupported_reason: None,
        default_global: false,
        default_account: false,
        min_role: Role::Owner,
    },
    Capability {
        id: "approvals.list",
        command: Some("/approvals"),
        group: "monitoring",
        risk: Risk::Sensitive,
        supported: true,
        unsupported_reason: None,
        default_global: false,
        default_account: false,
        min_role: Role::Operator,
    },
    Capability {
        id: "telegram.me",
        command: Some("/me"),
        group: "basic",
        risk: Risk::Safe,
        supported: true,
        unsupported_reason: None,
        default_global: true,
        default_account: true,
        min_role: Role::Viewer,
    },
    Capability {
        id: "telegram.ping",
        command: Some("/ping"),
        group: "basic",
        risk: Risk::Safe,
        supported: true,
        unsupported_reason: None,
        default_global: true,
        default_account: true,
        min_role: Role::Viewer,
    },
    Capability {
        id: "telegram.notify",
        command: Some("/notify"),
        group: "basic",
        risk: Risk::Safe,
        supported: true,
        unsupported_reason: None,
        default_global: true,
        default_account: true,
        min_role: Role::Viewer,
    },
    Capability {
        id: "monitoring.connections",
        command: Some("/connections"),
        group: "monitoring",
        risk: Risk::Sensitive,
        supported: true,
        unsupported_reason: None,
        default_global: false,
        default_account: false,
        min_role: Role::Operator,
    },
    Capability {
        id: "monitoring.recent",
        command: Some("/recent"),
        group: "monitoring",
        risk: Risk::Sensitive,
        supported: true,
        unsupported_reason: None,
        default_global: false,
        default_account: false,
        min_role: Role::Operator,
    },
    Capability {
        id: "monitoring.usage",
        command: Some("/usage"),
        group: "monitoring",
        risk: Risk::Sensitive,
        supported: true,
        unsupported_reason: None,
        default_global: false,
        default_account: false,
        min_role: Role::Operator,
    },
    Capability {
        id: "monitoring.health",
        command: Some("/health"),
        group: "monitoring",
        risk: Risk::Sensitive,
        supported: true,
        unsupported_reason: None,
        default_global: false,
        default_account: false,
        min_role: Role::Owner,
    },
    Capability {
        id: "monitoring.permissions",
        command: Some("/permissions"),
        group: "monitoring",
        risk: Risk::Sensitive,
        supported: true,
        unsupported_reason: None,
        default_global: false,
        default_account: false,
        min_role: Role::Operator,
    },
    Capability {
        id: "monitoring.browser",
        command: Some("/browser"),
        group: "monitoring",
        risk: Risk::Sensitive,
        supported: true,
        unsupported_reason: None,
        default_global: false,
        default_account: false,
        min_role: Role::Operator,
    },
    Capability {
        id: "monitoring.providers",
        command: Some("/providers"),
        group: "monitoring",
        risk: Risk::Sensitive,
        supported: true,
        unsupported_reason: None,
        default_global: false,
        default_account: false,
        min_role: Role::Operator,
    },
    Capability {
        id: "telegram.accounts",
        command: Some("/accounts"),
        group: "monitoring",
        risk: Risk::Sensitive,
        supported: true,
        unsupported_reason: None,
        default_global: false,
        default_account: false,
        min_role: Role::Owner,
    },
    Capability {
        id: "browser.control",
        command: None,
        group: "remote",
        risk: Risk::Effectful,
        supported: true,
        unsupported_reason: None,
        default_global: false,
        default_account: false,
        min_role: Role::Operator,
    },
    Capability {
        id: "providers.control",
        command: None,
        group: "remote",
        risk: Risk::Effectful,
        supported: true,
        unsupported_reason: None,
        default_global: false,
        default_account: false,
        min_role: Role::Owner,
    },
    Capability {
        id: "workspace.release",
        command: None,
        group: "remote",
        risk: Risk::Effectful,
        supported: true,
        unsupported_reason: None,
        default_global: false,
        default_account: false,
        min_role: Role::Owner,
    },
    Capability {
        id: "workspace.activate",
        command: None,
        group: "remote",
        risk: Risk::Effectful,
        supported: true,
        unsupported_reason: None,
        default_global: false,
        default_account: false,
        min_role: Role::Owner,
    },
    Capability {
        id: "agents.cancel",
        command: None,
        group: "remote",
        risk: Risk::Effectful,
        supported: true,
        unsupported_reason: None,
        default_global: false,
        default_account: false,
        min_role: Role::Operator,
    },
    Capability {
        id: "operations.stop",
        command: Some("/stop"),
        group: "remote",
        risk: Risk::Effectful,
        supported: true,
        unsupported_reason: None,
        default_global: false,
        default_account: false,
        min_role: Role::Operator,
    },
    Capability {
        id: "agents.start",
        command: None,
        group: "future",
        risk: Risk::Effectful,
        supported: false,
        unsupported_reason: Some(
            "Starting an agent from a chat message needs an agent adapter that CodeMCP does not have.",
        ),
        default_global: false,
        default_account: false,
        min_role: Role::Owner,
    },
    Capability {
        id: "tools.execute",
        command: Some("/execute"),
        group: "future",
        risk: Risk::Effectful,
        supported: false,
        unsupported_reason: Some(
            "Remote tool execution needs a full-subject review that a chat message cannot show.",
        ),
        default_global: false,
        default_account: false,
        min_role: Role::Owner,
    },
    Capability {
        id: "approvals.decide",
        command: None,
        group: "remote",
        risk: Risk::Effectful,
        supported: true,
        unsupported_reason: None,
        default_global: false,
        default_account: false,
        min_role: Role::Owner,
    },
];

/// Looks a capability up by id.
pub fn capability(id: &str) -> Option<&'static Capability> {
    CAPABILITIES.iter().find(|c| c.id == id)
}

/// The capability a command exercises.
pub fn capability_for_command(command: &str) -> Option<&'static Capability> {
    CAPABILITIES.iter().find(|c| c.command == Some(command))
}

fn rank(r: Role) -> u8 {
    match r {
        Role::Viewer => 0,
        Role::Operator => 1,
        Role::Owner => 2,
    }
}

/// Whether a role may hold the capability at all.
pub fn role_allows(role: Role, c: &Capability) -> bool {
    rank(role) >= rank(c.min_role)
}

/// The effective permission: global switch, supported, active account, role ceiling, override-or-default.
pub fn effective(c: &Capability, global: &BTreeMap<String, bool>, account: &Account) -> bool {
    c.supported
        && account.status == AccountStatus::Paired
        && global.get(c.id).copied().unwrap_or(c.default_global)
        && role_allows(account.role, c)
        && account
            .overrides
            .get(c.id)
            .copied()
            .unwrap_or(c.default_account)
}

/// All effective permissions of an account.
pub fn effective_map(global: &BTreeMap<String, bool>, account: &Account) -> BTreeMap<String, bool> {
    CAPABILITIES
        .iter()
        .map(|c| (c.id.to_owned(), effective(c, global, account)))
        .collect()
}

/// `telegram.features.get` payload.
pub fn features_view(global: &BTreeMap<String, bool>) -> Value {
    let features: Vec<Value> = CAPABILITIES
        .iter()
        .map(|c| {
            let mut v = json!({
                "id": c.id,
                "group": c.group,
                "risk": c.risk.as_str(),
                "supported": c.supported,
                "enabled": c.supported && global.get(c.id).copied().unwrap_or(c.default_global),
            });
            if let Some(cmd) = c.command {
                v["command"] = json!(cmd);
            }
            if let Some(r) = c.unsupported_reason {
                v["unsupportedReason"] = json!(r);
            }
            v
        })
        .collect();
    let roles = |role: Role| -> Vec<&'static str> {
        CAPABILITIES
            .iter()
            .filter(|c| c.supported && role_allows(role, c))
            .map(|c| c.id)
            .collect()
    };
    json!({
        "features": features,
        "roles": {
            "owner": roles(Role::Owner),
            "operator": roles(Role::Operator),
            "viewer": roles(Role::Viewer),
        },
    })
}

/// One notification source.
pub struct EventDef {
    /// Stable id.
    pub id: &'static str,
    /// Whether the gateway really emits it.
    pub supported: bool,
    /// Why not.
    pub unsupported_reason: Option<&'static str>,
    /// Security notice (may bypass quiet hours when subscribed).
    pub security: bool,
    /// Subscribed by default.
    pub default_on: bool,
}

/// Every event the gateway can really report. There is no CI or release source.
pub const EVENTS: &[EventDef] = &[
    EventDef {
        id: "approval.pending",
        supported: true,
        unsupported_reason: None,
        security: false,
        default_on: true,
    },
    EventDef {
        id: "operation.failed",
        supported: true,
        unsupported_reason: None,
        security: false,
        default_on: true,
    },
    EventDef {
        id: "workspace.changed",
        supported: true,
        unsupported_reason: None,
        security: false,
        default_on: false,
    },
    EventDef {
        id: "gateway.connection",
        supported: true,
        unsupported_reason: None,
        security: false,
        default_on: false,
    },
    EventDef {
        id: "agent.task",
        supported: true,
        unsupported_reason: None,
        security: false,
        default_on: true,
    },
    EventDef {
        id: "security.notice",
        supported: true,
        unsupported_reason: None,
        security: true,
        default_on: true,
    },
    EventDef {
        id: "ci.result",
        supported: false,
        unsupported_reason: Some("CodeMCP has no CI event source."),
        security: false,
        default_on: false,
    },
];

/// Looks an event up by id.
pub fn event(id: &str) -> Option<&'static EventDef> {
    EVENTS.iter().find(|e| e.id == id)
}

/// Preferences of a freshly paired account: a short summary that names what happened, immediate.
pub fn default_prefs() -> NotificationPrefs {
    NotificationPrefs {
        events: EVENTS
            .iter()
            .filter(|e| e.supported)
            .map(|e| (e.id.to_owned(), e.default_on))
            .collect(),
        level: NotifyLevel::Standard,
        mode: NotifyMode::Immediate,
        quiet_hours: None,
        snoozed_until_ms: None,
    }
}

/// Catalog part of `telegram.notifications.get`.
pub fn catalog_view() -> Value {
    Value::Array(
        EVENTS
            .iter()
            .map(|e| {
                let mut v = json!({"id": e.id, "supported": e.supported, "security": e.security});
                if let Some(r) = e.unsupported_reason {
                    v["unsupportedReason"] = json!(r);
                }
                v
            })
            .collect(),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn account(role: Role) -> Account {
        Account {
            bot_id: 1,
            user_id: 2,
            chat_id: 2,
            username: None,
            first_name: "A".into(),
            last_name: None,
            language_code: None,
            role,
            status: AccountStatus::Paired,
            paired_at_ms: 0,
            last_seen_at_ms: None,
            overrides: BTreeMap::new(),
        }
    }

    #[test]
    fn defaults_allow_only_safe_monitoring() {
        let g = BTreeMap::new();
        let a = account(Role::Viewer);
        let m = effective_map(&g, &a);
        assert!(m["monitoring.status"] && m["telegram.help"]);
        assert!(!m["approvals.list"] && !m["operations.stop"] && !m["tools.execute"]);
    }

    #[test]
    fn unsupported_capabilities_never_become_effective() {
        let mut g = BTreeMap::new();
        let mut a = account(Role::Owner);
        for c in CAPABILITIES {
            g.insert(c.id.to_owned(), true);
            a.overrides.insert(c.id.to_owned(), true);
        }
        for c in CAPABILITIES.iter().filter(|c| !c.supported) {
            assert!(!effective(c, &g, &a), "{}", c.id);
        }
    }

    #[test]
    fn role_ceiling_beats_override_and_global() {
        let mut g = BTreeMap::new();
        g.insert("operations.stop".to_owned(), true);
        let mut a = account(Role::Viewer);
        a.overrides.insert("operations.stop".to_owned(), true);
        let c = capability("operations.stop").unwrap();
        assert!(!effective(c, &g, &a));
        a.role = Role::Operator;
        assert!(effective(c, &g, &a));
        a.status = AccountStatus::Disabled;
        assert!(!effective(c, &g, &a));
    }

    #[test]
    fn every_command_maps_to_one_capability() {
        let mut seen = std::collections::HashSet::new();
        for c in CAPABILITIES {
            if let Some(cmd) = c.command {
                assert!(seen.insert(cmd), "{cmd}");
            }
        }
    }
}
