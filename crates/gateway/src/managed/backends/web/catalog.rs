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
        write_atomic(&self.path, &view(&stored));
        *self.state.write().unwrap_or_else(PoisonError::into_inner) = Some(stored);
    }

    /// The reading for the caller of `agent_fanout`: what may be asked for and what is locked.
    pub fn view(&self) -> Option<Value> {
        self.state
            .read()
            .unwrap_or_else(PoisonError::into_inner)
            .as_ref()
            .map(view)
    }

    /// Why a spawn naming this `model` and `effort` cannot run, from the last reading; `None` when it can or when
    /// nothing is known (the driver then verifies the selection on the page itself).
    pub fn blocker(&self, model: &str, effort: &str) -> Option<String> {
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
        }
        None
    }
}

fn view(s: &Stored) -> Value {
    json!({
        "observedMs": s.observed_ms,
        "models": s.catalog.models,
        "efforts": s.catalog.efforts,
        "use": "pass a model id (or alias) and an effort id to agent_spawn as model and effort; locked entries need a higher plan",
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
        assert_eq!(s.blocker("neon", "high"), None);
        assert_eq!(s.blocker("Deeper analysis", "Low"), None);
        assert_eq!(s.blocker("", ""), None);
    }

    #[test]
    fn unknown_and_locked_choices_are_refused_with_the_options() {
        let s = store();
        let why = s.blocker("hydrogen", "").unwrap();
        assert!(
            why.contains("auto, deeper-analysis, code-complex-work"),
            "{why}"
        );
        assert!(s.blocker("carbon", "").unwrap().contains("locked"));
        assert!(s.blocker("", "extreme").unwrap().contains("low, high, max"));
        assert!(s.blocker("", "max").unwrap().contains("locked"));
    }

    #[test]
    fn efforts_of_another_model_are_left_to_the_page() {
        let s = store();
        // `auto` is not the selected model, so the listed efforts do not describe it.
        assert_eq!(s.blocker("auto", "whatever"), None);
    }

    #[test]
    fn an_empty_effort_list_is_not_a_refusal() {
        let dir = std::env::temp_dir().join(format!("cm-catalog-noeffort-{}", now_ms()));
        let s = CatalogStore::open(dir.join("x.json"));
        s.set(Catalog {
            models: vec![model("latest", &[], true, false)],
            efforts: vec![],
        });
        assert_eq!(s.blocker("latest", "high"), None);
    }

    #[test]
    fn nothing_known_never_blocks_but_an_observed_empty_picker_refuses_a_choice() {
        let dir = std::env::temp_dir().join(format!("cm-catalog-empty-{}", now_ms()));
        let s = CatalogStore::open(dir.join("x.json"));
        assert_eq!(s.blocker("anything", "any"), None);
        assert!(s.view().is_none());
        // An account whose page has no picker (a free plan) replaces what an earlier account showed.
        let s = store();
        s.set(Catalog::default());
        assert_eq!(s.view().unwrap()["models"], serde_json::json!([]));
        assert!(
            s.blocker("neon", "")
                .unwrap()
                .contains("no model or effort picker")
        );
        assert!(
            s.blocker("", "high")
                .unwrap()
                .contains("no model or effort picker")
        );
        assert_eq!(s.blocker("", ""), None);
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
        assert_eq!(b.view().unwrap()["models"][0]["id"], "auto");
    }
}
