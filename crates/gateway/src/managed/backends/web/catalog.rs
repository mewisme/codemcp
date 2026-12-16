//! What the signed-in account's own picker offers: its models and reasoning-effort levels. The readiness probe reads
//! it from the page (read-only), the gateway keeps the last reading next to the backend's settings, and a spawn that
//! names a model or an effort is checked against it before the owner is asked. The page stays the authority: the
//! driver still verifies every selection on the page, so a stale reading can only refuse or defer, never select.

use codemcp_web_agent::Catalog;
use serde_json::{Value, json};
use std::path::{Path, PathBuf};
use std::sync::{PoisonError, RwLock};

/// The name a model or an effort is asked for by: lower case, letters and digits, single dashes.
pub fn slug(s: &str) -> String {
    let mut out = String::new();
    let mut dash = false;
    for c in s.trim().chars() {
        if c.is_alphanumeric() {
            if dash && !out.is_empty() {
                out.push('-');
            }
            dash = false;
            out.extend(c.to_lowercase());
        } else {
            dash = true;
        }
    }
    out
}

#[derive(Clone)]
struct Stored {
    observed_ms: i64,
    catalog: Catalog,
}

/// The last reading of one backend's picker.
pub struct CatalogStore {
    path: PathBuf,
    state: RwLock<Option<Stored>>,
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| i64::try_from(d.as_millis()).unwrap_or(0))
}

impl CatalogStore {
    /// Loads the stored reading, if there is a usable one.
    pub fn open(path: PathBuf) -> Self {
        let stored = std::fs::read(&path).ok().and_then(|b| {
            let v: Value = serde_json::from_slice(&b).ok()?;
            let catalog: Catalog = serde_json::from_value(v.clone()).ok()?;
            Some(Stored {
                observed_ms: v.get("observedMs")?.as_i64()?,
                catalog,
            })
        });
        Self {
            path,
            state: RwLock::new(stored),
        }
    }

    /// Keeps a new reading. An empty one is a reading too: the page offers this account no picker (a free plan), which
    /// must replace what an earlier account showed. A picker that could not be read at all never reaches here.
    pub fn set(&self, catalog: Catalog) {
        let stored = Stored {
            observed_ms: now_ms(),
            catalog,
        };
        // Stored as read: the ceilings are the owner's setting of the moment and are applied when the list is shown.
        write_atomic(
            &self.path,
            &json!({
                "observedMs": stored.observed_ms,
                "models": stored.catalog.models,
                "efforts": stored.catalog.efforts,
            }),
        );
        *self.state.write().unwrap_or_else(PoisonError::into_inner) = Some(stored);
    }

    /// The reading for the caller of `agent_fanout`: what may be asked for and what is locked.
    pub fn view(&self, limits: Limits<'_>) -> Option<Value> {
        self.state
            .read()
            .unwrap_or_else(PoisonError::into_inner)
            .as_ref()
            .map(|s| view(s, limits))
    }

    /// Why a spawn naming this `model` and `effort` cannot run, from the last reading; `None` when it can or when
    /// nothing is known (the driver then verifies the selection on the page itself).
    pub fn blocker(&self, model: &str, effort: &str, limits: Limits<'_>) -> Option<String> {
        let guard = self.state.read().unwrap_or_else(PoisonError::into_inner);
        let cat = &guard.as_ref()?.catalog;
        if cat.models.is_empty() {
            return (!model.trim().is_empty() || !effort.trim().is_empty())
                .then(|| "the page offers this account no model or effort picker".to_owned());
        }
        let ids = |v: Vec<&str>| v.join(", ");
        let mut chosen_is_selected = true;
        if !model.trim().is_empty() {
            let want = slug(model);
            let hit = cat.models.iter().find(|m| {
                slug(&m.id) == want
                    || slug(&m.label) == want
                    || m.aliases.iter().any(|a| slug(a) == want)
            });
            let Some(m) = hit else {
                return Some(format!(
                    "model \"{}\" is not offered by this account; its picker lists: {}",
                    model.trim(),
                    ids(cat.models.iter().map(|m| m.id.as_str()).collect())
                ));
            };
            if m.locked {
                return Some(format!(
                    "model \"{}\" is shown locked for this account (it needs a higher plan)",
                    m.id
                ));
            }
            if m.tier > limits.max_model_tier {
                return Some(format!(
                    "model \"{}\" is a flagship (tier {}) above the owner's ceiling of {}; the owner can raise maxModelTier in the backend settings",
                    m.id, m.tier, limits.max_model_tier
                ));
            }
            chosen_is_selected = m.selected;
        }
        // The effort list is the one of the model the page has selected now; for another model, or when the picker
        // shows its effort levels only after a model is chosen (an empty list), the page decides.
        if !effort.trim().is_empty() && chosen_is_selected && !cat.efforts.is_empty() {
            let want = slug(effort);
            let Some(e) = cat
                .efforts
                .iter()
                .find(|e| slug(&e.id) == want || slug(&e.label) == want)
            else {
                return Some(format!(
                    "effort \"{}\" is not offered by this account; its picker lists: {}",
                    effort.trim(),
                    ids(cat.efforts.iter().map(|e| e.id.as_str()).collect())
                ));
            };
            if e.locked {
                return Some(format!(
                    "effort \"{}\" is shown locked for this account (it needs a higher plan)",
                    e.id
                ));
            }
            if e.rank > codemcp_web_agent::effort_rank(limits.max_effort) {
                return Some(format!(
                    "effort \"{}\" is above the owner's ceiling of \"{}\"; the owner can raise maxEffort in the backend settings",
                    e.id, limits.max_effort
                ));
            }
        }
        None
    }
}

/// The owner's ceilings: what a spawn may pick however much the account offers.
#[derive(Debug, Clone, Copy)]
pub struct Limits<'a> {
    /// Highest model tier (1..=4).
    pub max_model_tier: u8,
    /// Highest reasoning effort, by its common name.
    pub max_effort: &'a str,
}

fn view(s: &Stored, limits: Limits<'_>) -> Value {
    let max_rank = codemcp_web_agent::effort_rank(limits.max_effort);
    let models: Vec<Value> = s
        .catalog
        .models
        .iter()
        .map(|m| {
            let mut v = json!(m);
            v["allowed"] = json!(!m.locked && m.tier <= limits.max_model_tier);
            v
        })
        .collect();
    let efforts: Vec<Value> = s
        .catalog
        .efforts
        .iter()
        .map(|e| {
            let mut v = json!(e);
            v["allowed"] = json!(!e.locked && e.rank <= max_rank);
            v
        })
        .collect();
    json!({
        "observedMs": s.observed_ms,
        "models": models,
        "efforts": efforts,
        "limits": {"maxModelTier": limits.max_model_tier, "maxEffort": limits.max_effort},
        "use": "pass a model id (or alias) and an effort id to agent_spawn as model and effort; only entries with allowed:true can be picked (locked ones need a higher plan, the rest are above the owner's ceilings). tier: 1 small, 2 everyday, 3 balanced, 4 flagship (0 unknown); a subagent seldom needs more than tier 3 and effort high",
    })
}

fn write_atomic(path: &Path, value: &Value) {
    let Ok(bytes) = serde_json::to_vec_pretty(value) else {
        return;
    };
    if let Some(dir) = path.parent() {
        let _ = std::fs::create_dir_all(dir);
    }
    let tmp = path.with_extension("tmp");
    if std::fs::write(&tmp, bytes).is_ok() && std::fs::rename(&tmp, path).is_err() {
        let _ = std::fs::remove_file(&tmp);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use codemcp_web_agent::{CatalogEffort, CatalogModel};

    const L: Limits<'static> = Limits {
        max_model_tier: 3,
        max_effort: "high",
    };

    fn model(id: &str, aliases: &[&str], selected: bool, locked: bool) -> CatalogModel {
        CatalogModel {
            id: id.to_owned(),
            label: id.to_owned(),
            aliases: aliases.iter().map(|a| (*a).to_owned()).collect(),
            selected,
            locked,
            ..CatalogModel::default()
        }
    }

    fn effort(id: &str, locked: bool) -> CatalogEffort {
        CatalogEffort {
            id: id.to_owned(),
            label: id.to_owned(),
            locked,
            ..CatalogEffort::default()
        }
    }

    fn store() -> CatalogStore {
        let dir = std::env::temp_dir().join(format!("cm-catalog-{}", std::process::id()));
        let s = CatalogStore::open(dir.join(format!("{}.json", now_ms())));
        s.set(Catalog {
            models: vec![
                model("auto", &[], false, false),
                model("deeper-analysis", &["neon"], true, false),
                model("code-complex-work", &["carbon"], false, true),
            ],
            efforts: vec![
                effort("low", false),
                effort("high", false),
                effort("max", true),
            ],
        });
        s
    }

    #[test]
    fn slugs_are_lowercase_dashed_words() {
        assert_eq!(slug(" Code & complex work "), "code-complex-work");
        assert_eq!(slug("GPT-6.2 Sol"), "gpt-6-2-sol");
    }

    #[test]
    fn a_known_model_by_id_or_alias_and_a_listed_effort_pass() {
        let s = store();
        assert_eq!(s.blocker("neon", "high", L), None);
        assert_eq!(s.blocker("Deeper analysis", "Low", L), None);
        assert_eq!(s.blocker("", "", L), None);
    }

    #[test]
    fn unknown_and_locked_choices_are_refused_with_the_options() {
        let s = store();
        let why = s.blocker("hydrogen", "", L).unwrap();
        assert!(
            why.contains("auto, deeper-analysis, code-complex-work"),
            "{why}"
        );
        assert!(s.blocker("carbon", "", L).unwrap().contains("locked"));
        assert!(
            s.blocker("", "extreme", L)
                .unwrap()
                .contains("low, high, max")
        );
        assert!(s.blocker("", "max", L).unwrap().contains("locked"));
    }

    #[test]
    fn efforts_of_another_model_are_left_to_the_page() {
        let s = store();
        // `auto` is not the selected model, so the listed efforts do not describe it.
        assert_eq!(s.blocker("auto", "whatever", L), None);
    }

    #[test]
    fn a_flagship_and_a_high_effort_are_refused_by_the_owners_ceilings() {
        let dir = std::env::temp_dir().join(format!("cm-catalog-ceiling-{}", now_ms()));
        let s = CatalogStore::open(dir.join("x.json"));
        let (mut sol, mut astra) = (
            model("gpt-6-sol", &[], true, false),
            model("gpt-6-astra", &[], false, false),
        );
        (sol.tier, astra.tier) = (3, 4);
        let (mut high, mut xhigh) = (effort("high", false), effort("extra-high", false));
        (high.rank, xhigh.rank) = (4, 5);
        s.set(Catalog {
            models: vec![sol, astra],
            efforts: vec![high, xhigh],
        });
        assert_eq!(s.blocker("gpt-6-sol", "high", L), None);
        assert!(
            s.blocker("gpt-6-astra", "", L)
                .unwrap()
                .contains("flagship")
        );
        assert!(s.blocker("", "extra-high", L).unwrap().contains("ceiling"));
        let raised = Limits {
            max_model_tier: 4,
            max_effort: "extra-high",
        };
        assert_eq!(s.blocker("gpt-6-astra", "extra-high", raised), None);
        // what the caller of agent_fanout sees agrees with what a spawn is allowed
        let v = s.view(L).unwrap();
        assert_eq!(v["models"][0]["allowed"], true);
        assert_eq!(v["models"][1]["allowed"], false);
        assert_eq!(v["efforts"][0]["allowed"], true);
        assert_eq!(v["efforts"][1]["allowed"], false);
        assert_eq!(v["limits"]["maxEffort"], "high");
    }

    #[test]
    fn an_empty_effort_list_is_not_a_refusal() {
        let dir = std::env::temp_dir().join(format!("cm-catalog-noeffort-{}", now_ms()));
        let s = CatalogStore::open(dir.join("x.json"));
        s.set(Catalog {
            models: vec![model("latest", &[], true, false)],
            efforts: vec![],
        });
        assert_eq!(s.blocker("latest", "high", L), None);
    }

    #[test]
    fn nothing_known_never_blocks_but_an_observed_empty_picker_refuses_a_choice() {
        let dir = std::env::temp_dir().join(format!("cm-catalog-empty-{}", now_ms()));
        let s = CatalogStore::open(dir.join("x.json"));
        assert_eq!(s.blocker("anything", "any", L), None);
        assert!(s.view(L).is_none());
        // An account whose page has no picker (a free plan) replaces what an earlier account showed.
        let s = store();
        s.set(Catalog::default());
        assert_eq!(s.view(L).unwrap()["models"], serde_json::json!([]));
        assert!(
            s.blocker("neon", "", L)
                .unwrap()
                .contains("no model or effort picker")
        );
        assert!(
            s.blocker("", "high", L)
                .unwrap()
                .contains("no model or effort picker")
        );
        assert_eq!(s.blocker("", "", L), None);
    }

    #[test]
    fn the_reading_survives_a_restart() {
        let dir = std::env::temp_dir().join(format!("cm-catalog-keep-{}", now_ms()));
        let path = dir.join("x.json");
        let a = CatalogStore::open(path.clone());
        a.set(Catalog {
            models: vec![model("auto", &[], true, false)],
            efforts: vec![],
        });
        let b = CatalogStore::open(path);
        assert_eq!(b.view(L).unwrap()["models"][0]["id"], "auto");
    }
}
