//! Which editor chose which setting of the shared gateway.
//!
//! One gateway serves every editor of the OS user: Stable and Insiders, and each VS Code profile, have settings of
//! their own and push them when a window connects. A push marked `onAttach` is only that, not a decision made now, so
//! it does not replace what another editor with an open window chose; what the owner changes in a window always
//! applies. Choices are kept in memory, like the tunnels and settings they are about.

use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::borrow::Cow;
use std::collections::{HashMap, HashSet};
use std::sync::{Mutex, MutexGuard, PoisonError};

/// The mark of a push made because the window connected.
const ON_ATTACH: &str = "onAttach";

const TELEMETRY: &str = "telemetry";
const PRIVATE_NETWORK: &str = "browser.allowPrivateNetwork";

/// One shared setting as a request states it.
struct Part {
    name: &'static str,
    /// The payload key, when a request can carry several settings.
    key: Option<&'static str>,
    /// Identifies the value; a digest, because it may hold a credential.
    value: [u8; 32],
    /// It only takes something away (telemetry off, no private network), so it applies whoever chose otherwise.
    narrows: bool,
}

fn digest(v: &Value) -> [u8; 32] {
    Sha256::digest(v.to_string().as_bytes()).into()
}

/// The shared settings a request would change; none for every other method.
fn parts(method: &str, p: &Value) -> Vec<Part> {
    let whole = |name, value: &Value, narrows| {
        vec![Part {
            name,
            key: None,
            value: digest(value),
            narrows,
        }]
    };
    let each = |keys: &[(&'static str, &'static str)]| {
        keys.iter()
            .filter_map(|&(key, name)| {
                let v = p.get(key)?;
                Some(Part {
                    name,
                    key: Some(key),
                    value: digest(v),
                    narrows: name == PRIVATE_NETWORK && *v == json!(false),
                })
            })
            .collect()
    };
    match method {
        "tunnel.openai.configure" => whole("openai", &json!([p["tunnelId"], p["apiKey"]]), false),
        "tunnel.openai.clear" => whole("openai", &Value::Null, false),
        "tunnel.cloudflare.configure" => {
            let mut wanted = p.clone();
            if let Some(o) = wanted.as_object_mut() {
                o.remove(ON_ATTACH);
                o.remove("onlyIfChanged");
            }
            whole("cloudflare.named", &wanted, false)
        }
        "tunnel.cloudflare.stop" if p["mode"] == "named" => {
            whole("cloudflare.named", &Value::Null, false)
        }
        "localhttp.configure" => whole("localHttp", &p["enabled"], false),
        "mcp.configure" => whole("mcp.mode", &p["mode"], false),
        "telemetry.configure" => whole(TELEMETRY, &p["enabled"], p["enabled"] == json!(false)),
        "browser.configure" => each(&[
            ("camoufoxExecutable", "browser.camoufoxExecutable"),
            ("privateHeadless", "browser.privateHeadless"),
            ("allowPrivateNetwork", PRIVATE_NETWORK),
        ]),
        "attention.set" => each(&[("enabled", "attention.enabled")]),
        _ => Vec::new(),
    }
}

/// The request that reads what `method` would have changed.
fn read_of(method: &str) -> &'static str {
    match method {
        "tunnel.openai.configure" | "tunnel.openai.clear" => "tunnel.openai.status",
        "localhttp.configure" => "localhttp.status",
        "mcp.configure" => "mcp.status",
        "telemetry.configure" => "telemetry.status",
        _ => "tunnel.cloudflare.status",
    }
}

struct Choice {
    value: [u8; 32],
    /// The editors that chose this value.
    editors: Vec<String>,
}

/// What becomes of a request.
pub(crate) struct Taken<'a> {
    /// The method to run: the one asked for, or the read that answers instead of it.
    pub(crate) method: &'a str,
    pub(crate) payload: Cow<'a, Value>,
    /// Something of the request was left out because another open editor chose otherwise.
    pub(crate) held: bool,
}

/// The choices in force.
#[derive(Default)]
pub(crate) struct Choices {
    by: Mutex<HashMap<&'static str, Choice>>,
}

impl Choices {
    fn by(&self) -> MutexGuard<'_, HashMap<&'static str, Choice>> {
        self.by.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Decides what of a request applies. `open` are the editors with a connected window.
    pub(crate) fn take<'a>(
        &self,
        editor: Option<&str>,
        open: impl FnOnce() -> HashSet<String>,
        method: &'a str,
        p: &'a Value,
    ) -> Taken<'a> {
        let as_asked = |payload| Taken {
            method,
            payload,
            held: false,
        };
        if p.get(ON_ATTACH).is_none() {
            return as_asked(Cow::Borrowed(p));
        }
        let mut rest = p.clone();
        let fields = rest.as_object_mut();
        let on_attach = fields.and_then(|o| o.remove(ON_ATTACH)) == Some(json!(true));
        let parts = parts(method, p);
        if !on_attach || parts.is_empty() {
            return as_asked(Cow::Owned(rest));
        }
        let open = open();
        let by = self.by();
        let mut held = false;
        for part in parts {
            let other = !part.narrows
                && by.get(part.name).is_some_and(|c| {
                    c.value != part.value
                        && c.editors
                            .iter()
                            .any(|e| Some(e.as_str()) != editor && open.contains(e))
                });
            if !other {
                continue;
            }
            held = true;
            let Some(key) = part.key else {
                return Taken {
                    method: read_of(method),
                    payload: Cow::Owned(rest),
                    held,
                };
            };
            if let Some(o) = rest.as_object_mut() {
                o.remove(key);
            }
        }
        Taken {
            method,
            payload: Cow::Owned(rest),
            held,
        }
    }

    /// Records that `editor` chose what this request, which succeeded, stated.
    pub(crate) fn settle(&self, editor: Option<&str>, method: &str, p: &Value) {
        let parts = parts(method, p);
        if parts.is_empty() {
            return;
        }
        let mut by = self.by();
        for part in parts {
            if by.get(part.name).is_none_or(|c| c.value != part.value) {
                by.insert(
                    part.name,
                    Choice {
                        value: part.value,
                        editors: Vec::new(),
                    },
                );
            }
            if let (Some(c), Some(e)) = (by.get_mut(part.name), editor)
                && !c.editors.iter().any(|x| x == e)
            {
                c.editors.push(e.to_owned());
            }
        }
    }

    /// What must not outlast the editors that allowed it: the requests that take back telemetry and private-network
    /// access chosen only by editors that have no window any more.
    pub(crate) fn take_back(&self, open: &HashSet<String>) -> Vec<(&'static str, Value)> {
        let mut by = self.by();
        [
            (TELEMETRY, "telemetry.configure", "enabled"),
            (PRIVATE_NETWORK, "browser.configure", "allowPrivateNetwork"),
        ]
        .into_iter()
        .filter_map(|(name, method, key)| {
            let c = by.get(name)?;
            if c.editors.is_empty() || c.editors.iter().any(|e| open.contains(e)) {
                return None;
            }
            by.remove(name);
            Some((method, json!({ key: false })))
        })
        .collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn open(editors: &[&str]) -> HashSet<String> {
        editors.iter().map(|e| (*e).to_owned()).collect()
    }

    /// Pushes `p` from `editor` while `a` and `b` have windows; the method that would run and what is left of it.
    fn push(c: &Choices, editor: &str, method: &str, p: &Value) -> (String, Value, bool) {
        let t = c.take(Some(editor), || open(&["a", "b"]), method, p);
        if t.method == method {
            c.settle(Some(editor), method, &t.payload);
        }
        (t.method.to_owned(), t.payload.into_owned(), t.held)
    }

    #[test]
    fn connecting_does_not_replace_what_another_open_editor_chose_but_a_change_does() {
        let c = Choices::default();
        let key = |id: &str| json!({"tunnelId": id, "apiKey": "k"});
        let attach = |id: &str| json!({"tunnelId": id, "apiKey": "k", "onAttach": true});
        push(&c, "a", "tunnel.openai.configure", &attach("t1"));
        for (method, p) in [
            ("tunnel.openai.configure", attach("t2")),
            ("tunnel.openai.clear", json!({"onAttach": true})),
        ] {
            let (runs, _, held) = push(&c, "b", method, &p);
            assert_eq!((runs.as_str(), held), ("tunnel.openai.status", true));
        }
        // The editor's own other windows, and an editor that wants the same, change nothing for each other.
        assert!(!push(&c, "a", "tunnel.openai.configure", &attach("t1")).2);
        assert!(!push(&c, "b", "tunnel.openai.configure", &attach("t1")).2);

        let (runs, _, held) = push(&c, "b", "tunnel.openai.configure", &key("t2"));
        assert_eq!((runs.as_str(), held), ("tunnel.openai.configure", false));
        assert!(push(&c, "a", "tunnel.openai.configure", &attach("t1")).2);
    }

    #[test]
    fn an_editor_without_a_window_no_longer_holds_its_choice() {
        let c = Choices::default();
        c.settle(Some("a"), "localhttp.configure", &json!({"enabled": true}));
        let p = json!({"enabled": false, "onAttach": true});
        let t = c.take(Some("b"), || open(&["b"]), "localhttp.configure", &p);
        assert_eq!((t.method, t.held), ("localhttp.configure", false));
        assert_eq!(*t.payload, json!({"enabled": false}));
    }

    #[test]
    fn only_the_settings_another_editor_chose_are_left_out_and_a_restriction_never_is() {
        let c = Choices::default();
        let mine = json!({"privateHeadless": false, "allowPrivateNetwork": true});
        push(&c, "a", "browser.configure", &mine);
        let p = json!({"privateHeadless": true, "allowPrivateNetwork": false, "camoufoxExecutable": "x", "onAttach": true});
        let (_, left, held) = push(&c, "b", "browser.configure", &p);
        assert!(held);
        assert_eq!(
            left,
            json!({"allowPrivateNetwork": false, "camoufoxExecutable": "x"})
        );
        push(&c, "a", "telemetry.configure", &json!({"enabled": true}));
        let off = json!({"enabled": false, "onAttach": true});
        assert!(!push(&c, "b", "telemetry.configure", &off).2);
        let on = json!({"enabled": true, "onAttach": true});
        assert!(push(&c, "a", "telemetry.configure", &on).2);
    }

    #[test]
    fn what_an_editor_allowed_is_taken_back_once_none_of_its_windows_is_open() {
        let c = Choices::default();
        push(
            &c,
            "a",
            "browser.configure",
            &json!({"allowPrivateNetwork": true}),
        );
        assert!(c.take_back(&open(&["a", "b"])).is_empty());
        assert_eq!(
            c.take_back(&open(&["b"])),
            [("browser.configure", json!({"allowPrivateNetwork": false}))]
        );
        assert!(c.take_back(&open(&["b"])).is_empty());
    }
}
