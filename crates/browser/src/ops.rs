//! The Camoufox tool operations beyond the legacy eight: tabs, scripts, input devices, page reading, storage and
//! observation. Every operation runs under the session's operation lock, re-checks the owner, the workspace
//! generation and the browser's liveness, is cancelled when the session closes, and returns bounded JSON.
//!
//! Page content is untrusted. Credentials (cookies, storage) leave a session only through the explicit storage
//! operations below, and only in-process: the gateway writes them to a host artifact, never into a tool result.

use crate::driver::CfTab;
use crate::error::BrowserError;
use crate::manager::{MAX_IMAGE_BYTES, Manager, Pick, Session, SessionInfo, Tgt, valid_selector};
use crate::page::{
    CONSENT_JS, ElementRef, TYPING_TARGET_JS, UPLOAD_MARK_JS, images_js, links_js, ref_names_js,
    scroll_js, select_js, snapshot_js, table_rows_js, upload_target_js, valid_ref,
};
use crate::policy::{check_url, origin_of};
use codemcp_camoufox::button_bit;
use codemcp_camoufox::keys::parse_key;
use codemcp_camoufox::page_ops::MAIN_WORLD_PREFIX;
use serde_json::{Map, Value, json};
use std::path::PathBuf;
use std::sync::Arc;

/// The engine reads a leading `mw:` as "run in the page's own world"; only the `mainWorld` argument may say that, so
/// that the approval names the world the script really runs in.
fn refuse_world_prefix(script: &str) -> Result<(), BrowserError> {
    if script.starts_with(MAIN_WORLD_PREFIX) {
        return Err(invalid(
            "a script cannot start with mw:; set mainWorld to run it in the page's own world",
        ));
    }
    Ok(())
}
use std::time::{Duration, SystemTime, UNIX_EPOCH};

/// Tabs one session may have open.
pub const MAX_TABS: usize = 10;
/// Largest JSON answer of a page script or evaluation.
pub const MAX_RESULT_BYTES: usize = 256 * 1024;

/// Camoufox drops a cookie whose expiry is -1 or lies beyond its lifetime cap: a session cookie carries no expiry at
/// all, and a persistent one is cut to just under the 400 days Firefox allows. An expiry of 0 or below means "session
/// cookie"; a positive one in the past is a cookie the browser would have thrown away, so it is left out.
pub(crate) fn normalise_cookies(cookies: Vec<Value>) -> Vec<Value> {
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0.0, |d| d.as_secs_f64());
    cookies
        .into_iter()
        .filter_map(|mut c| {
            let expires = c.get("expires").and_then(Value::as_f64);
            if expires.is_some_and(|e| e > 0.0 && e <= now) {
                return None;
            }
            if let Some(o) = c.as_object_mut() {
                match expires {
                    Some(e) if e > now => {
                        o.insert(
                            "expires".into(),
                            json!(e.min(now + 399.0 * 86_400.0).floor()),
                        );
                    }
                    _ => {
                        o.remove("expires");
                    }
                }
            }
            Some(c)
        })
        .collect()
}

/// `at` as an RFC 3339 time in UTC with milliseconds.
fn rfc3339(at: SystemTime) -> String {
    let since = at.duration_since(UNIX_EPOCH).unwrap_or_default();
    let secs = since.as_secs();
    // Days since 1970-01-01 to a calendar date (Howard Hinnant's `civil_from_days`, for non-negative days).
    let z = secs / 86_400 + 719_468;
    let era = z / 146_097;
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = yoe + era * 400 + u64::from(month <= 2);
    format!(
        "{year:04}-{month:02}-{day:02}T{:02}:{:02}:{:02}.{:03}Z",
        secs / 3600 % 24,
        secs / 60 % 60,
        secs % 60,
        since.subsec_millis()
    )
}

/// A tab opened for one step of an operation and never made the active one. It goes with this value, also when the
/// caller stopped waiting.
struct ScratchTab {
    session: Arc<Session>,
    tab: Arc<CfTab>,
}

impl Drop for ScratchTab {
    fn drop(&mut self) {
        self.session.conn.drop_tab(&self.tab.id);
        if !self.tab.page.is_closed()
            && let Ok(rt) = tokio::runtime::Handle::try_current()
        {
            let tab = self.tab.clone();
            rt.spawn(async move {
                let _ = tab.page.close().await;
            });
        }
    }
}

fn invalid(m: &str) -> BrowserError {
    BrowserError::InvalidRequest(m.to_owned())
}

fn parse(raw: &str) -> Result<Value, BrowserError> {
    serde_json::from_str(raw).map_err(|_| BrowserError::Failed("unreadable page answer".to_owned()))
}

/// Cuts the accessibility tree to a bounded size: depth and node count are limited and the cut is reported.
fn prune_tree(node: &Value, depth: usize, budget: &mut usize) -> Value {
    *budget = budget.saturating_sub(1);
    let Some(o) = node.as_object() else {
        return node.clone();
    };
    let mut out = Map::new();
    for (k, v) in o {
        if k == "children" {
            continue;
        }
        out.insert(k.clone(), v.clone());
    }
    if let Some(children) = o.get("children").and_then(Value::as_array) {
        if depth >= 40 || *budget == 0 {
            out.insert("truncated".into(), json!(true));
        } else {
            let mut kept = Vec::new();
            for c in children {
                if *budget == 0 {
                    out.insert("truncated".into(), json!(true));
                    break;
                }
                kept.push(prune_tree(c, depth + 1, budget));
            }
            out.insert("children".into(), Value::Array(kept));
        }
    }
    Value::Object(out)
}

/// Whether `c` can only group digits: an apostrophe or one of the spaces that never break.
fn groups_only(c: char) -> bool {
    matches!(c, '\'' | '\u{2019}' | '\u{a0}' | '\u{202f}' | '\u{2009}')
}

/// Whether the lengths of digit groups are those of a grouped number: 1,234,567 or, as in India, 12,34,567.
fn grouped(groups: &[&str]) -> bool {
    let [first, middle @ .., last] = groups else {
        return false;
    };
    (1..=3).contains(&first.len())
        && !first.starts_with('0')
        && last.len() == 3
        && (middle.iter().all(|g| g.len() == 3)
            || (first.len() <= 2 && middle.iter().all(|g| g.len() == 2)))
}

/// Reads digits with separators between them as plain `digits[.digits]`; `None` when the separators fit no number (a
/// version, a date). A lone comma groups when exactly three digits follow (1,234) and is a decimal comma otherwise
/// (12,50); a lone point is always a decimal point.
fn plain_number(run: &str) -> Option<String> {
    let groups: Vec<&str> = run.split(|c: char| !c.is_ascii_digit()).collect();
    let marks: Vec<char> = run.chars().filter(|c| !c.is_ascii_digit()).collect();
    let Some((&last, earlier)) = marks.split_last() else {
        return Some(run.to_owned());
    };
    let decimal = if earlier.is_empty() {
        last == '.' || (last == ',' && !grouped(&groups))
    } else {
        !groups_only(last) && !earlier.contains(&last)
    };
    let (whole, fraction) = if decimal {
        let (fraction, whole) = groups.split_last()?;
        (whole, Some(*fraction))
    } else {
        (groups.as_slice(), None)
    };
    let same = marks[..whole.len() - 1].windows(2).all(|w| w[0] == w[1]);
    if whole.len() > 1 && !(same && grouped(whole)) {
        return None;
    }
    let whole = whole.concat();
    Some(match fraction {
        Some(f) => format!("{whole}.{f}"),
        None => whole,
    })
}

/// Whether the text before a number makes it negative: a minus that stands for a sign (`-5`, `- 5`, `-$5`, `$-5`), not
/// one between two words (`item-5`).
fn negative(before: &str) -> bool {
    let currency =
        |c: char| !c.is_alphanumeric() && !c.is_whitespace() && c != '-' && c != '\u{2212}';
    matches!(before.trim_end(), "-" | "\u{2212}")
        || before
            .trim_end_matches(currency)
            .strip_suffix(['-', '\u{2212}'])
            .is_some_and(|b| !b.ends_with(char::is_alphanumeric))
}

/// The one number of a text, with its currency or unit ignored, as `[-]digits[.digits][e±digits]`. `None` when the text
/// holds none, more than one (a range, `5 of 10`, a date), or something that is not a plain number.
fn only_number(text: &str) -> Option<String> {
    let start = text.find(|c: char| c.is_ascii_digit())?;
    let mut end = start;
    while let Some(c) = text[end..].chars().next() {
        let next = end + c.len_utf8();
        let joins = matches!(c, '.' | ',') || groups_only(c);
        if c.is_ascii_digit() || (joins && text[next..].starts_with(|c: char| c.is_ascii_digit())) {
            end = next;
        } else {
            break;
        }
    }
    let mut number = plain_number(&text[start..end])?;
    let mut before = &text[..start];
    // `.5`
    if let Some(b) = before.strip_suffix('.')
        && !number.contains('.')
        && !b.ends_with(char::is_alphanumeric)
    {
        number.insert_str(0, "0.");
        before = b;
    }
    let mut rest = &text[end..];
    if let Some(e) = rest.strip_prefix(['e', 'E']) {
        let digits = e.strip_prefix(['+', '-']).unwrap_or(e);
        let n = digits.bytes().take_while(u8::is_ascii_digit).count();
        if n > 0 && !digits[n..].starts_with(char::is_alphanumeric) {
            number.push('e');
            number.push_str(&e[..e.len() - digits.len() + n]);
            rest = &digits[n..];
        }
    }
    if rest.contains(|c: char| c.is_ascii_digit()) {
        return None;
    }
    if negative(before) {
        number.insert(0, '-');
    }
    Some(number)
}

/// A number without a fraction (`12` and `12.00`, not `12.5`).
fn whole_number(number: &str) -> Option<i64> {
    let digits = match number.split_once('.') {
        Some((whole, fraction)) if fraction.bytes().all(|b| b == b'0') => whole,
        _ => number,
    };
    digits.parse().ok()
}

/// Converts a raw value to the JSON type a schema property asks for; `None` when it does not fit.
fn coerce(raw: &str, ty: Option<&str>) -> Option<Value> {
    let t = raw.trim();
    match ty {
        None | Some("string") => Some(json!(t)),
        Some("number") => only_number(t)?
            .parse::<f64>()
            .ok()
            .filter(|f| f.is_finite())
            .map(|f| json!(f)),
        Some("integer") => whole_number(&only_number(t)?).map(|i| json!(i)),
        Some("boolean") => match t.to_ascii_lowercase().as_str() {
            "true" | "yes" | "1" => Some(json!(true)),
            "false" | "no" | "0" => Some(json!(false)),
            _ => None,
        },
        Some(_) => None,
    }
}

/// Emulation settings of `browser_emulate`; `None` leaves a setting alone.
#[derive(Debug, Clone, Default)]
pub struct Emulation {
    /// `dark`, `light` or `no-preference`.
    pub color_scheme: Option<String>,
    /// `reduce` or `no-preference`.
    pub reduced_motion: Option<String>,
    /// `screen` or `print`.
    pub media: Option<String>,
    /// IANA time zone id.
    pub timezone: Option<String>,
    /// BCP 47 locale.
    pub locale: Option<String>,
}

/// One property of an extraction schema: name, `x-ref` and JSON type.
type SchemaField = (String, Option<String>, Option<String>);

/// Reads `x-ref` properties of a schema; refuses a schema the extractor cannot honour.
fn schema_fields(schema: &Value) -> Result<Vec<SchemaField>, BrowserError> {
    if schema.get("type").and_then(Value::as_str) != Some("object") {
        return Err(invalid("the top-level schema must have type: object"));
    }
    let props = schema
        .get("properties")
        .and_then(Value::as_object)
        .ok_or_else(|| invalid("the schema must have a properties object"))?;
    if props.len() > 100 {
        return Err(invalid("a schema may name at most 100 properties"));
    }
    let mut out = Vec::new();
    for (name, def) in props {
        let def = def
            .as_object()
            .ok_or_else(|| invalid("every schema property must be an object"))?;
        let ty = def.get("type").and_then(Value::as_str);
        if let Some(t) = ty
            && !matches!(t, "string" | "number" | "integer" | "boolean")
        {
            return Err(invalid(&format!(
                "property \"{name}\" has unsupported type \"{t}\" (string, number, integer and boolean are supported)"
            )));
        }
        let reference = def.get("x-ref").and_then(Value::as_str);
        if let Some(r) = reference
            && !valid_ref(r)
        {
            return Err(invalid(&format!(
                "property \"{name}\" has an invalid x-ref"
            )));
        }
        out.push((
            name.clone(),
            reference.map(str::to_owned),
            ty.map(str::to_owned),
        ));
    }
    Ok(out)
}

impl Manager {
    /// Runs `fut`, ending it with `Cancelled` when the session closes meanwhile.
    pub(crate) async fn cancellable<T>(
        &self,
        s: &Session,
        fut: impl Future<Output = Result<T, BrowserError>>,
    ) -> Result<T, BrowserError> {
        let mut rx = s.closing.subscribe();
        if *rx.borrow() {
            return Err(BrowserError::Cancelled);
        }
        tokio::select! {
            r = fut => r,
            _ = rx.changed() => Err(BrowserError::Cancelled),
        }
    }

    /// Session + operation lock + tab selection, then `f` on the Camoufox tab.
    async fn with_tab<T, F, Fut>(&self, t: &Tgt<'_>, f: F) -> Result<T, BrowserError>
    where
        F: FnOnce(Arc<Session>, Arc<CfTab>) -> Fut,
        Fut: Future<Output = Result<T, BrowserError>>,
    {
        let s = self.session(t.owner, t.generation, t.session).await?;
        let _g = self.lock_op(&s).await?;
        self.select_tab(&s, t.tab)?;
        let tab = s.conn.active_tab();
        f(Arc::clone(&s), tab).await
    }

    async fn effect<T>(
        &self,
        s: &Session,
        fut: impl Future<Output = Result<T, codemcp_camoufox::Error>>,
    ) -> Result<T, BrowserError> {
        self.fence_effect(s).await?;
        self.cancellable(s, async { fut.await.map_err(|e| self.failed(s, &e, true)) })
            .await
    }

    async fn read<T>(
        &self,
        s: &Session,
        fut: impl Future<Output = Result<T, codemcp_camoufox::Error>>,
    ) -> Result<T, BrowserError> {
        self.cancellable(s, async {
            fut.await.map_err(|e| self.failed(s, &e, false))
        })
        .await
    }

    // ----- tabs -----

    /// Opens another tab in the session's window (same cookies and storage) and makes it the active one.
    pub async fn new_tab(&self, t: &Tgt<'_>, url: Option<&str>) -> Result<Value, BrowserError> {
        if let Some(u) = url {
            check_url(u)?;
        }
        let s = self.session(t.owner, t.generation, t.session).await?;
        let _g = self.lock_op(&s).await?;
        let c = &s.conn;
        c.sweep();
        if c.tab_list().len() >= MAX_TABS {
            return Err(BrowserError::Capacity(format!(
                "a session may have at most {MAX_TABS} tabs; close one first"
            )));
        }
        self.fence_effect(&s).await?;
        let tab = self
            .cancellable(&s, async {
                c.open_tab().await.map_err(|e| self.failed(&s, &e, true))
            })
            .await?;
        if let Some(u) = url
            && let Err(e) = self.navigate_active(&s, u).await
        {
            let _ = tab.page.close().await;
            c.drop_tab(&tab.id);
            return Err(e);
        }
        let info = self.describe(&s).await?;
        Ok(
            json!({"tabId": tab.id, "url": info.url, "title": info.title, "tabs": c.tab_list().len()}),
        )
    }

    /// The session's tabs: id, whether it is the active one, address (without query) and title.
    pub async fn list_tabs(&self, t: &Tgt<'_>) -> Result<Value, BrowserError> {
        let s = self.session(t.owner, t.generation, t.session).await?;
        let c = &s.conn;
        let active = c.active_id();
        let mut out = Vec::new();
        for tab in c.tab_list() {
            if tab.page.is_closed() {
                continue;
            }
            let r = tokio::time::timeout(
                Duration::from_secs(3),
                tab.page
                    .evaluate("JSON.stringify({u: location.href, t: document.title})"),
            )
            .await;
            let v = match r {
                Ok(Ok(Value::String(raw))) => parse(&raw).unwrap_or_default(),
                _ => Value::Null,
            };
            let url = v["u"].as_str().unwrap_or("");
            out.push(json!({
                "tabId": tab.id,
                "active": tab.id == active,
                "url": url.split(['?', '#']).next().unwrap_or(""),
                "title": v["t"].as_str().unwrap_or("").chars().take(200).collect::<String>(),
            }));
        }
        Ok(json!({"tabs": out, "untrusted": true}))
    }

    /// Makes a tab the active one and brings its window to the front.
    pub async fn activate_tab(&self, t: &Tgt<'_>) -> Result<SessionInfo, BrowserError> {
        if t.tab.is_none() {
            return Err(invalid("name the tab to activate"));
        }
        let s = self.session(t.owner, t.generation, t.session).await?;
        let _g = self.lock_op(&s).await?;
        self.select_tab(&s, t.tab)?;
        let tab = s.conn.active_tab();
        let _ = tab.page.bring_to_front().await;
        self.describe(&s).await
    }

    /// Closes one tab. The last tab of a session cannot be closed: ending the session is `browser_close`.
    pub async fn close_tab(&self, t: &Tgt<'_>) -> Result<Value, BrowserError> {
        let id = t.tab.ok_or_else(|| invalid("name the tab to close"))?;
        let s = self.session(t.owner, t.generation, t.session).await?;
        let _g = self.lock_op(&s).await?;
        let c = &s.conn;
        c.sweep();
        let tab = c
            .tab(id)
            .ok_or_else(|| invalid("no such tab in this session"))?;
        if c.tab_list().len() == 1 {
            return Err(invalid(
                "the last tab of a session cannot be closed; use browser_close to end the session",
            ));
        }
        self.effect(&s, tab.page.close()).await?;
        c.drop_tab(id);
        s.forget_gen(id);
        Ok(json!({"closed": id, "activeTabId": c.active_id(), "tabs": c.tab_list().len()}))
    }

    // ----- scripts -----

    /// Evaluates JavaScript in the tab and returns its JSON value. By default the script runs in Camoufox's isolated
    /// world: it sees the DOM but not variables page scripts defined. `main_world` (only in a session opened with
    /// main-world access) runs it in the page's own world, which page scripts can observe and tamper with.
    pub async fn evaluate(
        &self,
        t: &Tgt<'_>,
        expression: &str,
        timeout: Duration,
        main_world: bool,
    ) -> Result<Value, BrowserError> {
        if expression.is_empty() || expression.len() > 20_000 {
            return Err(invalid("an expression is 1-20000 characters"));
        }
        refuse_world_prefix(expression)?;
        self.with_tab(t, |s, tab| async move {
            if main_world && !s.conn.main_world {
                return Err(BrowserError::Denied(
                    "this session was not opened with main-world access; open one with mainWorld enabled".to_owned(),
                ));
            }
            self.fence_effect(&s).await?;
            let r = self
                .cancellable(&s, async {
                    if main_world {
                        tab.page
                            .evaluate_main_world(expression, timeout)
                            .await
                            .map_err(|e| self.failed(&s, &e, true))
                    } else {
                        let r = tab
                            .page
                            .evaluate_raw(expression, timeout)
                            .await
                            .map_err(|e| self.failed(&s, &e, true))?;
                        if let Some(ex) = r.get("exceptionDetails") {
                            let text = ex["text"]
                                .as_str()
                                .or_else(|| ex["value"].as_str())
                                .unwrap_or("the script threw");
                            return Err(BrowserError::Failed(text.chars().take(300).collect()));
                        }
                        Ok(r["result"]["value"].clone())
                    }
                })
                .await?;
            if r.to_string().len() > MAX_RESULT_BYTES {
                return Err(BrowserError::Failed(
                    "the result is too large; return less".to_owned(),
                ));
            }
            Ok(json!({"value": r, "untrusted": true, "world": if main_world { "main" } else { "isolated" }}))
        })
        .await
    }

    /// Registers a script that runs in the tab before each later navigation's own scripts. Scripts accumulate and end
    /// with the tab. A script runs before the document exists, so it cannot touch the DOM; it can define globals
    /// (isolated world) or hooks (main world, which needs main-world access).
    pub async fn add_init_script(
        &self,
        t: &Tgt<'_>,
        script: &str,
        main_world: bool,
    ) -> Result<Value, BrowserError> {
        if script.is_empty() || script.len() > 20_000 {
            return Err(invalid("a script is 1-20000 characters"));
        }
        refuse_world_prefix(script)?;
        self.with_tab(t, |s, tab| async move {
            if main_world && !s.conn.main_world {
                return Err(BrowserError::Denied(
                    "this session was not opened with main-world access; open one with mainWorld enabled".to_owned(),
                ));
            }
            // The new list is kept only once the browser took it; the operation lock keeps a second writer out.
            let mut all = tab.inits.lock().unwrap_or_else(std::sync::PoisonError::into_inner).clone();
            if all.len() >= 20 {
                return Err(BrowserError::Capacity(
                    "a tab may have at most 20 init scripts".to_owned(),
                ));
            }
            all.push(if main_world {
                format!("{MAIN_WORLD_PREFIX}{script}")
            } else {
                script.to_owned()
            });
            self.effect(&s, tab.page.set_init_scripts(&all)).await?;
            let scripts = all.len();
            *tab.inits.lock().unwrap_or_else(std::sync::PoisonError::into_inner) = all;
            Ok(json!({"tabId": tab.id, "scripts": scripts, "appliesTo": "later navigations of this tab"}))
        })
        .await
    }

    // ----- navigation -----

    async fn history(&self, t: &Tgt<'_>, forward: bool) -> Result<Value, BrowserError> {
        self.with_tab(t, |s, tab| async move {
            self.fence_effect(&s).await?;
            let moved = self
                .cancellable(&s, async {
                    let to = Duration::from_secs(30);
                    let r = if forward {
                        tab.page.go_forward(to).await
                    } else {
                        tab.page.go_back(to).await
                    };
                    r.map_err(|e| self.failed(&s, &e, true))
                })
                .await?;
            if !moved {
                return Ok(json!({"moved": false, "reason": if forward { "there is no later history entry" } else { "there is no earlier history entry" }}));
            }
            let i = self.describe(&s).await?;
            Ok(json!({"moved": true, "url": i.url, "title": i.title, "untrusted": true}))
        })
        .await
    }

    /// One step back in the tab's history.
    pub async fn back(&self, t: &Tgt<'_>) -> Result<Value, BrowserError> {
        self.history(t, false).await
    }

    /// One step forward in the tab's history.
    pub async fn forward(&self, t: &Tgt<'_>) -> Result<Value, BrowserError> {
        self.history(t, true).await
    }

    /// Reloads the tab.
    pub async fn refresh(&self, t: &Tgt<'_>) -> Result<Value, BrowserError> {
        self.with_tab(t, |s, tab| async move {
            self.effect(&s, tab.page.reload(Duration::from_secs(30)))
                .await?;
            let i = self.describe(&s).await?;
            Ok(json!({"url": i.url, "title": i.title, "untrusted": true}))
        })
        .await
    }

    // ----- input -----

    /// Scrolls the page by `amount` pixels (default 500) in a direction.
    pub async fn scroll(
        &self,
        t: &Tgt<'_>,
        direction: &str,
        amount: i64,
    ) -> Result<Value, BrowserError> {
        let (dx, dy) = match direction {
            "up" => (0, -amount),
            "down" => (0, amount),
            "left" => (-amount, 0),
            "right" => (amount, 0),
            _ => return Err(invalid("direction is up, down, left or right")),
        };
        self.with_tab(t, |s, _| async move {
            self.fence_effect(&s).await?;
            parse(&self.eval(&s, &scroll_js(dx, dy)).await?)
        })
        .await
    }

    /// A mouse-wheel turn over an element, a selector match or a point (reaches nested scroll areas and hover menus).
    pub async fn mouse_wheel(
        &self,
        t: &Tgt<'_>,
        over: Pick<'_>,
        dx: f64,
        dy: f64,
    ) -> Result<Value, BrowserError> {
        if !dx.is_finite() || !dy.is_finite() || dx.abs() > 20_000.0 || dy.abs() > 20_000.0 {
            return Err(invalid("wheel deltas are numbers between -20000 and 20000"));
        }
        self.with_tab(t, |s, tab| async move {
            let (x, y) = match over {
                Pick::Point(x, y) => (x, y),
                other => {
                    let at = self.locate(&s, other).await?;
                    (
                        at["x"].as_f64().unwrap_or(0.0),
                        at["y"].as_f64().unwrap_or(0.0),
                    )
                }
            };
            self.effect(&s, tab.page.wheel(x, y, dx, dy)).await?;
            Ok(json!({"wheeled": {"x": x, "y": y, "deltaX": dx, "deltaY": dy}}))
        })
        .await
    }

    /// A trusted press-move-release drag between two viewport points.
    pub async fn drag(
        &self,
        t: &Tgt<'_>,
        start: (f64, f64),
        end: (f64, f64),
        steps: u32,
        button: &str,
    ) -> Result<Value, BrowserError> {
        let b = match button {
            "left" => 0,
            "middle" => 1,
            "right" => 2,
            _ => return Err(invalid("button is left, middle or right")),
        };
        if !(1..=100).contains(&steps) {
            return Err(invalid("steps is between 1 and 100"));
        }
        let held = button_bit(b);
        self.with_tab(t, |s, tab| async move {
            self.effect(&s, tab.page.mouse_button("mousemove", start.0, start.1, b, 0)).await?;
            self.effect(&s, tab.page.mouse_button("mousedown", start.0, start.1, b, 0)).await?;
            for i in 1..=steps {
                let f = f64::from(i) / f64::from(steps);
                let (x, y) = (start.0 + (end.0 - start.0) * f, start.1 + (end.1 - start.1) * f);
                self.effect(&s, tab.page.mouse_button("mousemove", x, y, b, held)).await?;
            }
            self.effect(&s, tab.page.mouse_button("mouseup", end.0, end.1, b, held)).await?;
            Ok(json!({"dragged": {"from": [start.0, start.1], "to": [end.0, end.1], "steps": steps}}))
        })
        .await
    }

    /// Presses and releases one keyboard key (`Enter`, `Escape`, `Tab`, `ArrowDown`, `F5`, a character).
    pub async fn press(&self, t: &Tgt<'_>, key: &str) -> Result<Value, BrowserError> {
        let k = parse_key(key).ok_or_else(|| {
            invalid("unknown key; use a name like Enter, Escape, Tab, ArrowDown, Backspace, F5 or one character")
        })?;
        self.with_tab(t, |s, tab| async move {
            // A character would be typed into whatever has focus: never into a password field (sign in yourself).
            if k.key.chars().count() == 1 {
                match self.eval(&s, TYPING_TARGET_JS).await?.as_str() {
                    "password" => {
                        return Err(BrowserError::Refused(
                            "typing into password fields is refused: sign in yourself in the browser window"
                                .to_owned(),
                        ));
                    }
                    "frame" => {
                        return Err(BrowserError::Refused(
                            "focus is inside a frame of another site, where a password field cannot be ruled out: type there yourself in the browser window"
                                .to_owned(),
                        ));
                    }
                    _ => {}
                }
            }
            self.effect(&s, tab.page.press_key(&k)).await?;
            Ok(json!({"pressed": k.key}))
        })
        .await
    }

    /// Chooses an option of a native `<select>` by visible label, then by value. The choice is applied to the element
    /// and announced with `input` and `change` events (script-made, so not "trusted"): a native dropdown cannot be
    /// driven through the browser's input events.
    pub async fn select_option(
        &self,
        t: &Tgt<'_>,
        pick: Pick<'_>,
        option: &str,
    ) -> Result<Value, BrowserError> {
        if option.len() > 500 {
            return Err(invalid("an option is at most 500 characters"));
        }
        self.with_tab(t, |s, _| async move {
            let target = match pick {
                Pick::Ref(r) if valid_ref(r) => {
                    let g = s.gen_of();
                    if g == 0 {
                        return Err(invalid(
                            "this tab has no snapshot yet; take a browser_snapshot first",
                        ));
                    }
                    ElementRef::Ref(r, g)
                }
                Pick::Ref(_) => {
                    return Err(invalid("ref must come from a snapshot (for example e3)"));
                }
                Pick::Selector(sel) => {
                    valid_selector(sel)?;
                    ElementRef::Selector(sel)
                }
                Pick::Point(..) => return Err(invalid("select needs a ref or a selector")),
            };
            self.fence_effect(&s).await?;
            let v = parse(&self.eval(&s, &select_js(target, option)).await?)?;
            if let Some(m) = v["message"].as_str() {
                return Err(invalid(m));
            }
            Ok(v)
        })
        .await
    }

    /// Resizes the viewport of the tab.
    pub async fn set_viewport(
        &self,
        t: &Tgt<'_>,
        width: u32,
        height: u32,
    ) -> Result<Value, BrowserError> {
        if !(100..=4000).contains(&width) || !(100..=4000).contains(&height) {
            return Err(invalid("width and height are between 100 and 4000 pixels"));
        }
        self.with_tab(t, |s, tab| async move {
            self.effect(&s, tab.page.set_viewport(width, height))
                .await?;
            Ok(json!({"width": width, "height": height}))
        })
        .await
    }

    /// Waits for the page to settle: loaded, optionally with the network idle for 500 ms, optionally after dismissing a
    /// cookie or consent dialog with a real click.
    pub async fn wait_settled(
        &self,
        t: &Tgt<'_>,
        timeout: Duration,
        network: bool,
        dismiss_consent: bool,
    ) -> Result<Value, BrowserError> {
        self.with_tab(t, |s, tab| async move {
            let deadline = tokio::time::Instant::now() + timeout;
            let mut dismissed: Option<String> = None;
            if dismiss_consent {
                let v = parse(&self.eval(&s, CONSENT_JS).await?)?;
                if v["found"] == true {
                    let (x, y) = (v["x"].as_f64().unwrap_or(0.0), v["y"].as_f64().unwrap_or(0.0));
                    self.effect(&s, tab.page.click_at(x, y)).await?;
                    dismissed = Some(v["name"].as_str().unwrap_or("").to_owned());
                }
            }
            let ready = self
                .cancellable(&s, async {
                    loop {
                        if self.eval(&s, "document.readyState").await? == "complete" {
                            return Ok(true);
                        }
                        if tokio::time::Instant::now() >= deadline {
                            return Ok(false);
                        }
                        tokio::time::sleep(Duration::from_millis(100)).await;
                    }
                })
                .await?;
            let idle = if network {
                let left = deadline.saturating_duration_since(tokio::time::Instant::now());
                self.cancellable(&s, async {
                    Ok(tab.page.wait_network_idle(Duration::from_millis(500), left).await)
                })
                .await?
            } else {
                true
            };
            Ok(json!({"loaded": ready, "networkIdle": network.then_some(idle), "dismissedConsent": dismissed}))
        })
        .await
    }

    // ----- reading -----

    /// The raw accessibility tree of the tab (no element references), bounded in depth and size.
    pub async fn ax_tree(&self, t: &Tgt<'_>) -> Result<Value, BrowserError> {
        self.with_tab(t, |s, tab| async move {
            let tree = self.read(&s, tab.page.ax_tree()).await?;
            let mut budget = 4000usize;
            let pruned = prune_tree(&tree, 0, &mut budget);
            Ok(json!({"tree": pruned, "truncated": budget == 0, "untrusted": true}))
        })
        .await
    }

    /// Clickable and fillable elements as candidate targets. Takes a new snapshot generation, like `snapshot`.
    pub async fn actionables(&self, t: &Tgt<'_>, limit: usize) -> Result<Value, BrowserError> {
        self.with_tab(t, |s, _| async move {
            let g = s.next_gen();
            let mut v = parse(
                &self
                    .eval(
                        &s,
                        &snapshot_js(g, s.ref_start(), 0, limit.clamp(1, 500), false, true),
                    )
                    .await?,
            )?;
            s.set_gen(g);
            s.advance_refs(&v);
            v["tabId"] = json!(s.conn.target());
            v["generation"] = json!(g);
            v["untrusted"] = json!(true);
            Ok(v)
        })
        .await
    }

    /// One page of the rows of a table named in a snapshot (`table-N` or the table's `id`).
    pub async fn table_rows(
        &self,
        t: &Tgt<'_>,
        table_id: &str,
        offset: usize,
        limit: usize,
    ) -> Result<Value, BrowserError> {
        if table_id.is_empty() || table_id.len() > 200 || table_id.chars().any(char::is_control) {
            return Err(invalid("a table id is 1-200 characters"));
        }
        self.with_tab(t, |s, _| async move {
            let mut v = parse(
                &self
                    .eval(&s, &table_rows_js(table_id, offset, limit.clamp(1, 500)))
                    .await?,
            )?;
            if let Some(m) = v["message"].as_str() {
                return Err(invalid(m));
            }
            v["untrusted"] = json!(true);
            Ok(v)
        })
        .await
    }

    /// One page of the links of the document.
    pub async fn links(
        &self,
        t: &Tgt<'_>,
        limit: usize,
        offset: usize,
    ) -> Result<Value, BrowserError> {
        self.with_tab(t, |s, _| async move {
            let mut v = parse(
                &self
                    .eval(&s, &links_js(limit.clamp(1, 500), offset))
                    .await?,
            )?;
            v["untrusted"] = json!(true);
            Ok(v)
        })
        .await
    }

    /// The images of the document; with `include_data` each is fetched inside the page (its cookies apply) and
    /// returned as base64 up to `max_bytes` each and [`MAX_IMAGE_BYTES`] together; an image left out says why.
    pub async fn images(
        &self,
        t: &Tgt<'_>,
        limit: usize,
        include_data: bool,
        max_bytes: usize,
    ) -> Result<Value, BrowserError> {
        self.with_tab(t, |s, tab| async move {
            let js = images_js(
                limit.clamp(1, 20),
                include_data,
                max_bytes.clamp(1, MAX_IMAGE_BYTES),
                MAX_IMAGE_BYTES,
            );
            let r = self
                .read(&s, tab.page.evaluate_raw(&js, Duration::from_secs(60)))
                .await?;
            if r.get("exceptionDetails").is_some() {
                return Err(BrowserError::Failed(
                    "the page rejected the operation".to_owned(),
                ));
            }
            let mut v = parse(r["result"]["value"].as_str().unwrap_or("{}"))?;
            v["untrusted"] = json!(true);
            Ok(v)
        })
        .await
    }

    /// Pulls values out of the page by a JSON Schema whose properties name snapshot references with `x-ref`: each
    /// value is that element's accessible name, converted to the property's type.
    pub async fn extract(&self, t: &Tgt<'_>, schema: &Value) -> Result<Value, BrowserError> {
        let fields = schema_fields(schema)?;
        let required: Vec<&str> = schema
            .get("required")
            .and_then(Value::as_array)
            .map(|a| a.iter().filter_map(Value::as_str).collect())
            .unwrap_or_default();
        self.with_tab(t, |s, _| async move {
            let g = s.gen_of();
            if g == 0 {
                return Err(invalid("this tab has no snapshot yet; take a browser_snapshot first"));
            }
            let refs: Vec<String> = fields.iter().filter_map(|(_, r, _)| r.clone()).collect();
            let names = parse(&self.eval(&s, &ref_names_js(&refs, g)).await?)?;
            if names["error"] == "stale" {
                return Err(invalid(
                    "the element references are stale: the page changed or a newer snapshot was taken; take a new browser_snapshot",
                ));
            }
            let mut out = Map::new();
            for (name, reference, ty) in &fields {
                let value = reference
                    .as_ref()
                    .and_then(|r| names[r.as_str()].as_str())
                    .filter(|v| !v.is_empty())
                    .and_then(|v| coerce(v, ty.as_deref()))
                    .unwrap_or(Value::Null);
                if value.is_null() && required.contains(&name.as_str()) {
                    return Err(invalid(&format!(
                        "required property \"{name}\" could not be extracted (x-ref {})",
                        reference.as_deref().unwrap_or("missing")
                    )));
                }
                out.insert(name.clone(), value);
            }
            Ok(json!({"data": out, "untrusted": true}))
        })
        .await
    }

    // ----- files -----

    /// Attaches files to a file input, without the operating system's dialog. `trigger` names the input itself or a
    /// control that opens the chooser (the chooser is intercepted, never shown). The gateway has already resolved
    /// `files` to host-controlled upload files.
    pub async fn upload(
        &self,
        t: &Tgt<'_>,
        trigger: Option<Pick<'_>>,
        files: &[PathBuf],
        timeout: Duration,
    ) -> Result<Value, BrowserError> {
        if files.is_empty() || files.len() > 10 {
            return Err(invalid("upload 1-10 files"));
        }
        let paths: Vec<String> = files
            .iter()
            .map(|f| f.to_string_lossy().into_owned())
            .collect();
        self.with_tab(t, |s, tab| async move {
            self.fence_effect(&s).await?;
            let direct = match trigger {
                None => Some(
                    "(() => { const f = Array.from(document.querySelectorAll('input[type=file]')); return f.length === 1 ? f[0] : null; })()".to_owned(),
                ),
                Some(p) => {
                    let at = self.locate_by(&s, p, upload_target_js).await?;
                    if at["file"] == true {
                        Some(UPLOAD_MARK_JS.to_owned())
                    } else {
                        let (x, y) = (at["x"].as_f64().unwrap_or(0.0), at["y"].as_f64().unwrap_or(0.0));
                        // The chooser is intercepted so no native dialog opens; the click then reports the input.
                        self.effect(&s, tab.page.intercept_file_chooser(true)).await?;
                        let _ = tab.page.take_file_chooser();
                        self.effect(&s, tab.page.click_at(x, y)).await?;
                        None
                    }
                }
            };
            let (context, object) = if let Some(expr) = direct {
                self.effect(&s, tab.page.evaluate_handle(&expr)).await.map_err(|_| {
                    invalid("no single file input was found; name the upload control with ref or selector")
                })?
            } else {
                let deadline = tokio::time::Instant::now() + timeout;
                let found = self
                    .cancellable(&s, async {
                        loop {
                            if let Some(c) = tab.page.take_file_chooser() {
                                return Ok(Some(c));
                            }
                            if tokio::time::Instant::now() >= deadline {
                                return Ok(None);
                            }
                            tokio::time::sleep(Duration::from_millis(50)).await;
                        }
                    })
                    .await;
                let _ = tab.page.intercept_file_chooser(false).await;
                found?.ok_or_else(|| BrowserError::Timeout("the control did not open a file chooser in time".to_owned()))?
            };
            let r = self.effect(&s, tab.page.set_file_input_files(&object, &paths)).await;
            tab.page.dispose_handle(&context, &object).await;
            r?;
            Ok(json!({"attached": files.len()}))
        })
        .await
    }

    // ----- storage (credentials; in-process only) -----

    /// Cookies and localStorage of the session as a Playwright-style storage state. THIS VALUE IS A CREDENTIAL: the
    /// gateway writes it to a protected host artifact and never returns it to a model or a trace.
    pub async fn export_storage_state(&self, t: &Tgt<'_>) -> Result<Value, BrowserError> {
        let s = self.session(t.owner, t.generation, t.session).await?;
        let _g = self.lock_op(&s).await?;
        let c = &s.conn;
        let cookies = self.read(&s, c.browser.cookies(c.context())).await?;
        let mut origins: Vec<Value> = Vec::new();
        let mut seen: Vec<String> = Vec::new();
        for tab in c.tab_list() {
            let r = tokio::time::timeout(
                Duration::from_secs(5),
                tab.page.evaluate(
                    "JSON.stringify({o: location.origin, l: Object.entries(localStorage)})",
                ),
            )
            .await;
            let Ok(Ok(Value::String(raw))) = r else {
                continue;
            };
            let v = parse(&raw)?;
            let origin = v["o"].as_str().unwrap_or("").to_owned();
            if origin_of(&origin).is_none() || seen.contains(&origin) {
                continue;
            }
            seen.push(origin.clone());
            let items: Vec<Value> = v["l"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|p| {
                    Some(json!({"name": p.get(0)?.as_str()?, "value": p.get(1)?.as_str()?}))
                })
                .collect();
            origins.push(json!({"origin": origin, "localStorage": items}));
        }
        let cookies: Vec<Value> = cookies
            .into_iter()
            .map(|c| {
                json!({"name": c["name"], "value": c["value"], "domain": c["domain"], "path": c["path"],
                       "expires": c["expires"], "httpOnly": c["httpOnly"], "secure": c["secure"], "sameSite": c["sameSite"]})
            })
            .collect();
        Ok(json!({"cookies": cookies, "origins": origins}))
    }

    /// Adds cookies (already parsed and validated by the gateway) to the session's browser context.
    pub async fn import_cookies(
        &self,
        t: &Tgt<'_>,
        cookies: Vec<Value>,
    ) -> Result<usize, BrowserError> {
        if cookies.is_empty() || cookies.len() > 2000 {
            return Err(invalid("import 1-2000 cookies"));
        }
        let cookies = normalise_cookies(cookies);
        let n = cookies.len();
        let s = self.session(t.owner, t.generation, t.session).await?;
        let _g = self.lock_op(&s).await?;
        let c = &s.conn;
        self.effect(&s, c.browser.set_cookies(c.context(), cookies))
            .await?;
        Ok(n)
    }

    /// Seeds localStorage for http(s) origins by visiting each origin in a short-lived tab of the session. An origin that
    /// redirects to another one fails the call before anything is written there. The values are credentials-grade data:
    /// they are never echoed.
    pub async fn import_local_storage(
        &self,
        t: &Tgt<'_>,
        origins: &[(String, Vec<(String, String)>)],
    ) -> Result<usize, BrowserError> {
        if origins.is_empty() || origins.len() > 20 {
            return Err(invalid("import 1-20 origins"));
        }
        for (o, items) in origins {
            let ok = origin_of(o).is_some_and(|x| x.eq_ignore_ascii_case(o.trim_end_matches('/')));
            if !ok {
                return Err(invalid(
                    "an origin is scheme://host[:port] of an http or https site",
                ));
            }
            check_url(&format!("{}/", o.trim_end_matches('/')))?;
            if items.len() > 200
                || items
                    .iter()
                    .any(|(k, v)| k.is_empty() || k.len() > 1000 || v.len() > 256 * 1024)
            {
                return Err(invalid(
                    "an origin takes at most 200 items; a name is 1-1000 characters and a value at most 256 KiB",
                ));
            }
        }
        let s = self.session(t.owner, t.generation, t.session).await?;
        let _g = self.lock_op(&s).await?;
        let c = &s.conn;
        c.sweep();
        if c.tab_list().len() >= MAX_TABS {
            return Err(BrowserError::Capacity("close a tab first".to_owned()));
        }
        let mut total = 0;
        for (done, (origin, items)) in origins.iter().enumerate() {
            self.fence_effect(&s).await?;
            let scratch = ScratchTab {
                tab: self
                    .cancellable(&s, async {
                        c.open_background_tab()
                            .await
                            .map_err(|e| self.failed(&s, &e, true))
                    })
                    .await?,
                session: s.clone(),
            };
            let tab = &scratch.tab;
            let result = async {
                let site = format!("{}/", origin.trim_end_matches('/'));
                self.effect(&s, tab.page.goto(&site, Duration::from_secs(30)))
                    .await?;
                let list: Vec<[&str; 2]> = items.iter().map(|(k, v)| [k.as_str(), v.as_str()]).collect();
                // Compared and written in one script: the page cannot move to another origin in between.
                let js = format!(
                    "(() => {{ if (location.origin !== new URL({}).origin) return location.origin; for (const [k, v] of {}) localStorage.setItem(k, v); return true; }})()",
                    json!(site),
                    json!(list)
                );
                let written = self.effect(&s, tab.page.evaluate(&js)).await?;
                if written != true {
                    return Err(BrowserError::Refused(format!(
                        "{origin} leads to {}, so nothing was written for it ({done} of {} origins were seeded before it); name the origin the site really uses",
                        written.as_str().unwrap_or("another origin"),
                        origins.len()
                    )));
                }
                Ok(())
            }
            .await;
            let _ = tab.page.close().await;
            drop(scratch);
            result?;
            total += items.len();
        }
        Ok(total)
    }

    // ----- observation -----

    /// Console output, uncaught errors and dialogs the tab reported (newest last, bounded).
    pub async fn console(&self, t: &Tgt<'_>, limit: usize) -> Result<Value, BrowserError> {
        let s = self.session(t.owner, t.generation, t.session).await?;
        let c = &s.conn;
        let tab = match t.tab {
            Some(id) => c
                .tab(id)
                .ok_or_else(|| invalid("no such tab in this session"))?,
            None => c.active_tab(),
        };
        let limit = limit.clamp(1, 200);
        let tail = |ring: &std::collections::VecDeque<Value>| -> Vec<Value> {
            ring.iter()
                .skip(ring.len().saturating_sub(limit))
                .cloned()
                .collect()
        };
        let v = tab.page.observed(|o| {
            json!({"console": tail(&o.console), "errors": tail(&o.errors), "dialogs": tail(&o.dialogs),
                   "openDialogs": o.open_dialogs.len()})
        });
        Ok(json!({"tabId": tab.id, "log": v, "untrusted": true}))
    }

    /// Network requests the tab made (newest last, bounded). Query strings and credential headers are not reported.
    pub async fn network(
        &self,
        t: &Tgt<'_>,
        limit: usize,
        failed_only: bool,
    ) -> Result<Value, BrowserError> {
        let s = self.session(t.owner, t.generation, t.session).await?;
        let c = &s.conn;
        let tab = match t.tab {
            Some(id) => c
                .tab(id)
                .ok_or_else(|| invalid("no such tab in this session"))?,
            None => c.active_tab(),
        };
        let limit = limit.clamp(1, 200);
        let mut all = tab.page.observed(|o| (o.requests(), o.inflight()));
        let inflight = all.1;
        all.0.retain(|r| {
            !failed_only
                || r["failed"].is_string()
                || r["status"].as_u64().is_some_and(|c| c >= 400)
        });
        let skip = all.0.len().saturating_sub(limit);
        let rows: Vec<Value> = all
            .0
            .into_iter()
            .skip(skip)
            .map(|mut r| {
                if let Some(u) = r["url"].as_str() {
                    r["url"] = json!(u.split(['?', '#']).next().unwrap_or(""));
                }
                r
            })
            .collect();
        Ok(json!({"tabId": tab.id, "inflight": inflight, "requests": rows, "untrusted": true}))
    }

    /// The tab's observation state needed by callers that decide what happens to dialogs.
    pub async fn set_dialog_policy(
        &self,
        t: &Tgt<'_>,
        accept: Option<bool>,
    ) -> Result<(), BrowserError> {
        self.with_tab(t, |s, tab| async move {
            self.fence_effect(&s).await?;
            tab.page.set_dialog_policy(accept);
            Ok(())
        })
        .await
    }

    /// Emulation for a tab and its window: colour scheme, reduced motion, media type, time zone and locale. Colour, motion and media apply to the tab; the rest to the
    /// whole session. `None` fields stay as they are.
    pub async fn emulate(&self, t: &Tgt<'_>, e: &Emulation) -> Result<Value, BrowserError> {
        for (name, val) in [("timezoneId", &e.timezone), ("locale", &e.locale)] {
            if let Some(v) = val
                && (v.is_empty()
                    || v.len() > 64
                    || !v.bytes().all(|b| {
                        b.is_ascii_alphanumeric() || matches!(b, b'/' | b'_' | b'-' | b'+')
                    }))
            {
                return Err(invalid(&format!(
                    "{name} is a plain identifier such as Asia/Tokyo or en-US"
                )));
            }
        }
        self.with_tab(t, |s, tab| async move {
            let c = &s.conn;
            let with_ctx = |mut p: Value| {
                if let Some(id) = c.context() {
                    p["browserContextId"] = json!(id);
                }
                p
            };
            self.fence_effect(&s).await?;
            let mut applied = Vec::new();
            let mut media = Map::new();
            if let Some(v) = &e.color_scheme {
                media.insert("colorScheme".into(), json!(v));
                applied.push("colorScheme");
            }
            if let Some(v) = &e.reduced_motion {
                media.insert("reducedMotion".into(), json!(v));
                applied.push("reducedMotion");
            }
            if let Some(v) = &e.media {
                media.insert("type".into(), json!(v));
                applied.push("media");
            }
            if !media.is_empty() {
                self.effect(&s, tab.page.set_emulated_media(Value::Object(media))).await?;
            }
            if let Some(z) = &e.timezone {
                self.effect(&s, c.browser.call("Browser.setTimezoneOverride", with_ctx(json!({"timezoneId": z})))).await?;
                applied.push("timezoneId");
            }
            if let Some(l) = &e.locale {
                self.effect(&s, c.browser.call("Browser.setLocaleOverride", with_ctx(json!({"locale": l})))).await?;
                applied.push("locale");
            }
            Ok(json!({"applied": applied, "note": "applies to new documents and to pages that read it after this call"}))
        })
        .await
    }

    /// The tab's recorded requests as a HAR 1.2 document, without query strings, cookies or credential headers. The
    /// gateway writes it to a host artifact.
    pub async fn har(&self, t: &Tgt<'_>) -> Result<Value, BrowserError> {
        let s = self.session(t.owner, t.generation, t.session).await?;
        let c = &s.conn;
        let tab = match t.tab {
            Some(id) => c
                .tab(id)
                .ok_or_else(|| invalid("no such tab in this session"))?,
            None => c.active_tab(),
        };
        Ok(tab
            .page
            .observed(|o| har_document(o.started_at(), &o.requests())))
    }

    /// Downloads the session's browser reported.
    pub async fn downloads(&self, t: &Tgt<'_>) -> Result<Value, BrowserError> {
        let s = self.session(t.owner, t.generation, t.session).await?;
        let c = &s.conn;
        let rows: Vec<Value> = c
            .browser
            .downloads()
            .into_iter()
            .map(|d| json!({"id": d["uuid"], "name": d["suggestedFileName"], "state": d["state"],
                            "url": d["url"].as_str().map(|u| u.split(['?', '#']).next().unwrap_or("").to_owned())}))
            .collect();
        Ok(json!({"downloads": rows, "untrusted": true}))
    }
}

/// Recorded requests as a HAR 1.2 document, without query strings. `began` is the time the requests' `atMs` count from.
fn har_document(began: Option<SystemTime>, requests: &[Value]) -> Value {
    let began = began.unwrap_or(UNIX_EPOCH);
    let strip = |u: &str| u.split(['?', '#']).next().unwrap_or("").to_owned();
    let pairs = |h: &Value| -> Vec<Value> {
        h.as_object()
            .into_iter()
            .flatten()
            .map(|(k, v)| json!({"name": k, "value": v}))
            .collect()
    };
    let entries: Vec<Value> = requests
        .iter()
        .map(|r| {
            let at = r["atMs"].as_u64().unwrap_or(0);
            let done = r["finishedAtMs"].as_u64().unwrap_or(at);
            json!({
                "startedDateTime": rfc3339(began + Duration::from_millis(at)),
                "time": done.saturating_sub(at),
                "request": {"method": r["method"], "url": strip(r["url"].as_str().unwrap_or("")), "httpVersion": r["protocol"].as_str().unwrap_or(""),
                            "headers": pairs(&r["requestHeaders"]), "queryString": [], "cookies": [], "headersSize": -1, "bodySize": -1},
                "response": {"status": r["status"].as_u64().unwrap_or(0), "statusText": r["statusText"].as_str().unwrap_or(""),
                             "httpVersion": r["protocol"].as_str().unwrap_or(""), "headers": pairs(&r["responseHeaders"]), "cookies": [],
                             "content": {"size": r["bodySize"].as_u64().unwrap_or(0), "mimeType": r["responseHeaders"]["content-type"].as_str().unwrap_or("")},
                             "redirectURL": "", "headersSize": -1, "bodySize": r["bodySize"].as_i64().unwrap_or(-1)},
                "cache": {}, "timings": {"send": 0, "wait": done.saturating_sub(at), "receive": 0},
                "_failed": r["failed"],
            })
        })
        .collect();
    json!({"log": {"version": "1.2", "creator": {"name": "codemcp", "version": "1"}, "pages": [], "entries": entries}})
}

#[cfg(test)]
mod tests {
    use super::*;
    use codemcp_camoufox::observe::Observed;

    #[test]
    fn an_expired_cookie_is_left_out_and_a_session_cookie_keeps_no_expiry() {
        let cookie = |name: &str, expires: f64| json!({"name": name, "expires": expires});
        let kept = normalise_cookies(vec![
            cookie("past", 1_000.0),
            cookie("zero", 0.0),
            cookie("minus", -1.0),
            cookie("far", 4_000_000_000.0),
        ]);
        let names: Vec<&str> = kept.iter().filter_map(|c| c["name"].as_str()).collect();
        assert_eq!(names, ["zero", "minus", "far"]);
        assert!(kept[0].get("expires").is_none() && kept[1].get("expires").is_none());
        assert!(
            kept[2]["expires"]
                .as_f64()
                .is_some_and(|e| e < 4_000_000_000.0)
        );
    }

    #[test]
    fn har_times_are_dates() {
        // 2024-02-29T23:59:59.999Z, one millisecond before March.
        let began = UNIX_EPOCH + Duration::from_millis(1_709_251_199_999);
        let har = har_document(Some(began), &[json!({"atMs": 0}), json!({"atMs": 1})]);
        assert_eq!(
            har["log"]["entries"][0]["startedDateTime"],
            "2024-02-29T23:59:59.999Z"
        );
        assert_eq!(
            har["log"]["entries"][1]["startedDateTime"],
            "2024-03-01T00:00:00.000Z"
        );
        assert_eq!(rfc3339(UNIX_EPOCH), "1970-01-01T00:00:00.000Z");
    }

    #[test]
    fn a_number_is_read_whole_or_not_at_all() {
        // (text, as number, as integer)
        let table: &[(&str, Value, Value)] = &[
            // Currency and units.
            ("12", json!(12.0), json!(12)),
            ("$12.50", json!(12.5), Value::Null),
            ("$12.00", json!(12.0), json!(12)),
            ("10 EUR", json!(10.0), json!(10)),
            ("10EUR", json!(10.0), json!(10)),
            ("5kg each", json!(5.0), json!(5)),
            ("Price: 3 e", json!(3.0), json!(3)),
            ("75%", json!(75.0), json!(75)),
            ("Only 7.", json!(7.0), json!(7)),
            ("rating .5", json!(0.5), Value::Null),
            // Group separators and decimal commas.
            ("1,234", json!(1234.0), json!(1234)),
            ("1,234,567.89", json!(1_234_567.89), Value::Null),
            ("1.234.567", json!(1_234_567.0), json!(1_234_567)),
            ("1.234,56 €", json!(1234.56), Value::Null),
            ("1\u{202f}234,50", json!(1234.5), Value::Null),
            ("1'234.00", json!(1234.0), json!(1234)),
            ("12,34,567", json!(1_234_567.0), json!(1_234_567)),
            ("12,50", json!(12.5), Value::Null),
            ("0,125", json!(0.125), Value::Null),
            // Signs and exponents.
            ("-5", json!(-5.0), json!(-5)),
            ("- 5", json!(-5.0), json!(-5)),
            ("-$5.25", json!(-5.25), Value::Null),
            ("$-5", json!(-5.0), json!(-5)),
            ("\u{2212}3 °C", json!(-3.0), json!(-3)),
            ("item-5", json!(5.0), json!(5)),
            ("1.5e3", json!(1500.0), Value::Null),
            // More than one number, or none.
            ("5 of 10", Value::Null, Value::Null),
            ("10-20", Value::Null, Value::Null),
            ("$5 - $10", Value::Null, Value::Null),
            ("2024-05-01", Value::Null, Value::Null),
            ("1.2.3", Value::Null, Value::Null),
            ("3:45", Value::Null, Value::Null),
            ("1 234", Value::Null, Value::Null),
            ("free", Value::Null, Value::Null),
            ("", Value::Null, Value::Null),
        ];
        for (text, number, integer) in table {
            let read = |ty| coerce(text, Some(ty)).unwrap_or(Value::Null);
            assert_eq!(&read("number"), number, "number in {text:?}");
            assert_eq!(&read("integer"), integer, "integer in {text:?}");
        }
    }

    #[test]
    fn a_har_document_holds_no_query_string_anywhere() {
        let mut o = Observed::default();
        o.apply(
            "Network.requestWillBeSent",
            &json!({"requestId": "1", "method": "GET", "url": "https://a.test/in?code=S3",
                "headers": [{"name": "Referer", "value": "https://a.test/reset?t=S3"}]}),
        );
        o.apply(
            "Network.responseReceived",
            &json!({"requestId": "1", "status": 302, "statusText": "Found",
                "headers": [{"name": "Location", "value": "https://b.test/cb?code=S3#S3"}]}),
        );
        let har = har_document(o.started_at(), &o.requests()).to_string();
        assert!(har.contains("https://b.test/cb"), "{har}");
        assert!(!har.contains('?') && !har.contains("S3"), "{har}");
    }
}
