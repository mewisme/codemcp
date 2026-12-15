//! Optional automatic sign-in of an account, for the person who asked for it.
//!
//! What it is: the person stored a username and password in the editor's SecretStorage and turned the feature on for
//! one account. When asked, the gateway fetches those credentials from the window for THIS use only
//! ([`CredentialBroker`]), types them into the provider's own sign-in form with real input events (never inside a script,
//! never as a tool argument), checks the result with the same read-only sign-in script a manual sign-in uses, and drops
//! the credentials. The browser is the account's durable `managed-agent` profile and honours the profile's window
//! preference, so a background sign-in is possible.
//!
//! What it never does: keep a credential anywhere (not in `accounts.json`, the trace, a log, an error message, a tool
//! result or a setting), solve or work around anything the provider puts in the way, or run for a provider that has not
//! been reviewed for it. A multi-factor prompt, a passkey, a human-verification challenge or a page this flow does not
//! recognise ends the attempt with `needs_user_action` and the browser closed; the person then uses Sign in (a visible
//! window) and finishes it themselves.
//!
//! Production registers NO flow: none of the three accounts offers an automatable credential form within these rules
//! (see [`unsupported_reason`]). The machinery and its contract are tested against a scripted fake provider
//! ([`FormFlow`]); a provider is added by reviewing it and registering a flow, nothing else.

use super::{AccountDef, AccountError, Accounts, Status, USER_OWNER, account, eval_json, now_ms};
use codemcp_browser::{BoxFut, BrowserError, Manager, OpenExtras, OpenSpec, ProfileChoice};
use codemcp_web_agent::{SessionTab, Tab, TabError};
use serde::Deserialize;
use serde_json::{Value, json};
use std::sync::Arc;
use std::time::Duration;

/// Longest a whole automatic sign-in may take.
const FLOW_TIMEOUT: Duration = Duration::from_secs(120);
/// Bound of one page script.
const SCRIPT_TIMEOUT: Duration = Duration::from_secs(15);

/// A credential. It prints as nothing, cannot be cloned or serialised, and overwrites its text when dropped.
pub struct Secret(String);

impl Secret {
    /// Wraps a credential received from the window.
    pub fn new(value: String) -> Self {
        Self(value)
    }

    /// The text, for typing into the provider's form and for nothing else.
    pub fn expose(&self) -> &str {
        &self.0
    }
}

impl std::fmt::Debug for Secret {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("Secret(..)")
    }
}

impl Drop for Secret {
    fn drop(&mut self) {
        let mut bytes = std::mem::take(&mut self.0).into_bytes();
        bytes.fill(0);
        std::hint::black_box(&bytes);
    }
}

/// What one sign-in needs.
#[derive(Debug)]
pub struct Credentials {
    /// Account name or e-mail address, as the form wants it.
    pub username: Secret,
    /// Password.
    pub password: Secret,
}

/// Why credentials were not handed over.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CredentialError {
    /// Nothing is stored for the account, or the person did not turn the feature on for it.
    NotStored,
    /// The person (or the editor's secret store) refused this use.
    Declined,
    /// The window could not be asked.
    Unreachable,
}

/// Where credentials come from: asked for at each use, never cached by the gateway.
pub trait CredentialBroker: Send + Sync {
    /// The credentials of `account` for one sign-in.
    fn fetch<'a>(&'a self, account: &'a str) -> BoxFut<'a, Result<Credentials, CredentialError>>;
}

/// The broker of production: asks the window that requested the sign-in (`accounts.credentials.get`).
///
/// Request `{provider}`; reply `{status: "provided", username, password}`, or `{status: "unavailable"}` when nothing is
/// stored or the feature is off for the account, or `{status: "declined"}` when the person refused this use.
pub struct WindowBroker {
    hub: Arc<crate::hub::Hub>,
    window: String,
}

impl WindowBroker {
    /// A broker that asks `window`.
    pub fn new(hub: Arc<crate::hub::Hub>, window: &str) -> Self {
        Self {
            hub,
            window: window.to_owned(),
        }
    }
}

impl CredentialBroker for WindowBroker {
    fn fetch<'a>(&'a self, account: &'a str) -> BoxFut<'a, Result<Credentials, CredentialError>> {
        Box::pin(async move {
            let reply = self
                .hub
                .request_window(
                    &self.window,
                    "accounts.credentials.get",
                    json!({"provider": account}),
                    Duration::from_secs(60),
                )
                .await
                .map_err(|_| CredentialError::Unreachable)?;
            match reply["status"].as_str() {
                Some("provided") => {
                    let text = |k: &str| {
                        reply[k]
                            .as_str()
                            .filter(|v| !v.is_empty() && v.len() <= 1024)
                            .map(|v| Secret::new(v.to_owned()))
                    };
                    match (text("username"), text("password")) {
                        (Some(username), Some(password)) => Ok(Credentials { username, password }),
                        _ => Err(CredentialError::NotStored),
                    }
                }
                Some("declined") => Err(CredentialError::Declined),
                _ => Err(CredentialError::NotStored),
            }
        })
    }
}

/// What a person has to do after an automatic sign-in stopped.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum UserAction {
    /// A one-time code or another second factor.
    Mfa,
    /// A passkey or security-key prompt.
    Passkey,
    /// A CAPTCHA.
    Captcha,
    /// Any other human-verification or risk challenge.
    Challenge,
    /// The provider did not accept the stored credentials.
    CredentialsRejected,
    /// A page the flow does not recognise.
    UnrecognizedPage,
}

impl UserAction {
    /// The wire word.
    pub fn code(self) -> &'static str {
        match self {
            Self::Mfa => "mfa",
            Self::Passkey => "passkey",
            Self::Captcha => "captcha",
            Self::Challenge => "challenge",
            Self::CredentialsRejected => "credentials_rejected",
            Self::UnrecognizedPage => "unrecognized_page",
        }
    }

    fn message(self) -> &'static str {
        match self {
            Self::Mfa => "the provider asks for a second factor; use Sign in and enter it yourself",
            Self::Passkey => "the provider asks for a passkey; use Sign in and approve it yourself",
            Self::Captcha | Self::Challenge => {
                "the provider shows a human-verification challenge; use Sign in and complete it yourself"
            }
            Self::CredentialsRejected => {
                "the provider did not accept the stored credentials; update them or use Sign in"
            }
            Self::UnrecognizedPage => {
                "the sign-in page was not what was expected; use Sign in and continue yourself"
            }
        }
    }
}

/// How one automatic sign-in ended.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum FlowOutcome {
    /// The page shows a signed-in state (the caller still verifies it with the site's own script).
    SignedIn,
    /// A person has to continue.
    NeedsUserAction(UserAction),
    /// Something broke (no credential text is ever in the message).
    Failed(String),
}

/// The sign-in of one provider: how its form is filled, which pages mean a challenge.
pub trait LoginFlow: Send + Sync {
    /// The account this flow is for.
    fn account(&self) -> &'static str;
    /// Drives the open sign-in page of `tab` to a signed-in state, or reports why it stopped.
    fn run<'a>(&'a self, tab: &'a dyn Tab, credentials: &'a Credentials)
    -> BoxFut<'a, FlowOutcome>;
}

/// Why CodeMCP offers no automatic sign-in for an account (`None`: a flow was reviewed and registered).
pub fn unsupported_reason(id: &str) -> &'static str {
    match id {
        "chatgpt-web" => {
            "ChatGPT's sign-in is protected by human-verification challenges and by second-factor or passkey prompts, and the account's terms do not allow automated access"
        }
        "claude-web" => {
            "Claude signs in with an emailed link or code or with a Google account, not with a credential form CodeMCP may fill"
        }
        "gemini-web" => {
            "Google accounts block sign-in from automated browsers and can ask for a second factor or a passkey at any time"
        }
        _ => "this account has no reviewed automatic sign-in",
    }
}

/// A generic sign-in form: one or two steps (user name, then password) found by CSS selectors, with the markers of the
/// pages that need a person. It is data, not provider knowledge: a provider is added by reviewing its pages.
pub struct FormFlow {
    /// Account id.
    pub account: &'static str,
    /// The user-name input.
    pub username_field: &'static str,
    /// The button that ends the user-name step (empty: the password step's button does).
    pub username_next: &'static str,
    /// The password input.
    pub password_field: &'static str,
    /// The button that submits the password.
    pub submit: &'static str,
    /// Present only when signed in.
    pub signed_in: &'static str,
    /// Selectors of pages that need a person, by kind.
    pub challenge_selectors: &'static [(UserAction, &'static str)],
    /// Lower-case text that marks such a page, by kind.
    pub challenge_text: &'static [(UserAction, &'static str)],
}

#[derive(Deserialize)]
struct Seen {
    kind: String,
}

fn lit(s: &str) -> String {
    serde_json::to_string(s).unwrap_or_else(|_| "\"\"".to_owned())
}

impl FormFlow {
    fn classify_js(&self) -> String {
        let pairs = |rows: &[(UserAction, &str)]| {
            let items: Vec<String> = rows
                .iter()
                .map(|(a, v)| format!("[{},{}]", lit(a.code()), lit(v)))
                .collect();
            format!("[{}]", items.join(","))
        };
        format!(
            r#"(() => {{
  const vis = (el) => {{ if (!el || !el.isConnected) return false; const s = getComputedStyle(el); if (s.display === 'none' || s.visibility === 'hidden') return false; const r = el.getBoundingClientRect(); return r.width > 0 || r.height > 0; }};
  const q = (sel) => {{ if (!sel) return null; for (const el of document.querySelectorAll(sel)) if (vis(el)) return el; return null; }};
  const text = (document.body ? document.body.innerText : '').toLowerCase().slice(0, 6000);
  for (const [kind, sel] of {sel}) if (q(sel)) return {{kind}};
  for (const [kind, t] of {txt}) if (text.includes(t)) return {{kind}};
  if (q({signed_in})) return {{kind: 'signed_in'}};
  if (q({password})) return {{kind: 'password'}};
  if (q({username})) return {{kind: 'username'}};
  return {{kind: 'unknown'}};
}})()"#,
            sel = pairs(self.challenge_selectors),
            txt = pairs(self.challenge_text),
            signed_in = lit(self.signed_in),
            password = lit(self.password_field),
            username = lit(self.username_field),
        )
    }

    fn focus_js(selector: &str) -> String {
        format!(
            "(() => {{ for (const el of document.querySelectorAll({s})) {{ const r = el.getBoundingClientRect(); if (r.width > 0 || r.height > 0) {{ el.focus(); if (el.select) el.select(); return true; }} }} return false; }})()",
            s = lit(selector)
        )
    }

    fn click_js(selector: &str) -> String {
        format!(
            "(() => {{ for (const el of document.querySelectorAll({s})) {{ const r = el.getBoundingClientRect(); if (r.width > 0 || r.height > 0) {{ el.click(); return true; }} }} return false; }})()",
            s = lit(selector)
        )
    }

    async fn kind(&self, tab: &dyn Tab) -> Result<String, TabError> {
        let seen: Seen = eval_json(tab, &self.classify_js(), SCRIPT_TIMEOUT).await?;
        Ok(seen.kind)
    }

    /// Waits (a few seconds) for the page to show something other than `was`.
    async fn next_kind(&self, tab: &dyn Tab, was: &str) -> Result<String, TabError> {
        let mut now = was.to_owned();
        for _ in 0..24 {
            tokio::time::sleep(Duration::from_millis(250)).await;
            now = self.kind(tab).await?;
            if now != was && now != "unknown" {
                return Ok(now);
            }
        }
        Ok(now)
    }

    async fn type_into(
        &self,
        tab: &dyn Tab,
        field: &str,
        value: &Secret,
    ) -> Result<bool, TabError> {
        let focused: bool = eval_json(tab, &Self::focus_js(field), SCRIPT_TIMEOUT).await?;
        if !focused {
            return Ok(false);
        }
        tab.insert_text(value.expose()).await?;
        Ok(true)
    }

    async fn press(&self, tab: &dyn Tab, button: &str) -> Result<bool, TabError> {
        eval_json(tab, &Self::click_js(button), SCRIPT_TIMEOUT).await
    }

    async fn drive(&self, tab: &dyn Tab, creds: &Credentials) -> Result<FlowOutcome, TabError> {
        let mut kind = self.kind(tab).await?;
        let mut password_sent = false;
        for _ in 0..8 {
            match kind.as_str() {
                "signed_in" => return Ok(FlowOutcome::SignedIn),
                "mfa" => return Ok(FlowOutcome::NeedsUserAction(UserAction::Mfa)),
                "passkey" => return Ok(FlowOutcome::NeedsUserAction(UserAction::Passkey)),
                "captcha" => return Ok(FlowOutcome::NeedsUserAction(UserAction::Captcha)),
                "challenge" => return Ok(FlowOutcome::NeedsUserAction(UserAction::Challenge)),
                "username" => {
                    if !self
                        .type_into(tab, self.username_field, &creds.username)
                        .await?
                    {
                        return Ok(FlowOutcome::NeedsUserAction(UserAction::UnrecognizedPage));
                    }
                    let button = if self.username_next.is_empty() {
                        self.submit
                    } else {
                        self.username_next
                    };
                    if !self.press(tab, button).await? {
                        return Ok(FlowOutcome::NeedsUserAction(UserAction::UnrecognizedPage));
                    }
                    let next = self.next_kind(tab, "username").await?;
                    if next == "username" {
                        return Ok(FlowOutcome::NeedsUserAction(
                            UserAction::CredentialsRejected,
                        ));
                    }
                    kind = next;
                }
                "password" => {
                    if password_sent {
                        // The password page is showing again after it was submitted: the provider said no.
                        return Ok(FlowOutcome::NeedsUserAction(
                            UserAction::CredentialsRejected,
                        ));
                    }
                    if !self
                        .type_into(tab, self.password_field, &creds.password)
                        .await?
                    {
                        return Ok(FlowOutcome::NeedsUserAction(UserAction::UnrecognizedPage));
                    }
                    if !self.press(tab, self.submit).await? {
                        return Ok(FlowOutcome::NeedsUserAction(UserAction::UnrecognizedPage));
                    }
                    password_sent = true;
                    kind = self.next_kind(tab, "password").await?;
                }
                _ => {
                    // Not a sign-in page yet (still loading, or something else): give it a moment, then stop.
                    let next = self.next_kind(tab, "unknown").await?;
                    if next == "unknown" {
                        return Ok(FlowOutcome::NeedsUserAction(UserAction::UnrecognizedPage));
                    }
                    kind = next;
                }
            }
        }
        Ok(FlowOutcome::NeedsUserAction(UserAction::UnrecognizedPage))
    }
}

impl LoginFlow for FormFlow {
    fn account(&self) -> &'static str {
        self.account
    }

    fn run<'a>(
        &'a self,
        tab: &'a dyn Tab,
        credentials: &'a Credentials,
    ) -> BoxFut<'a, FlowOutcome> {
        Box::pin(async move {
            match self.drive(tab, credentials).await {
                Ok(o) => o,
                Err(e) => FlowOutcome::Failed(e.to_string()),
            }
        })
    }
}

impl Accounts {
    /// Registers the reviewed automatic sign-in of an account.
    pub fn register_login_flow(&self, flow: Arc<dyn LoginFlow>) {
        self.flows
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .insert(flow.account(), flow);
    }

    fn login_flow(&self, id: &str) -> Option<Arc<dyn LoginFlow>> {
        self.flows
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .get(id)
            .cloned()
    }

    /// What `describe` says about automatic sign-in.
    pub(super) fn auto_login_json(&self, p: &AccountDef) -> Value {
        if self.login_flow(p.id).is_some() {
            json!({"supported": true})
        } else {
            json!({"supported": false, "reason": unsupported_reason(p.id)})
        }
    }

    /// Signs the account in without the person: credentials from `broker`, the account's durable profile, the profile's
    /// window preference. Ends with a verified sign-in, or with `autoLogin.state = needs_user_action` and the browser
    /// closed. Opens no browser for an account without a registered flow.
    pub async fn auto_login(
        &self,
        m: &Manager,
        broker: &dyn CredentialBroker,
        id: &str,
    ) -> Result<Value, AccountError> {
        let p = account(id).ok_or(AccountError::Unknown)?;
        let Some(flow) = self.login_flow(id) else {
            return Err(AccountError::NeedsUser(format!(
                "automatic sign-in is not available for {}: {}",
                p.name,
                unsupported_reason(id)
            )));
        };
        let gate = self.gate(id);
        let _g = gate.lock().await;
        self.sweep(m).await;
        if !self
            .verify_in_context
            .load(std::sync::atomic::Ordering::SeqCst)
        {
            return Err(AccountError::NeedsUser(
                "reading the page to verify the sign-in is turned off in Settings".to_owned(),
            ));
        }
        if self.login_session(m, id).is_some() {
            return Err(AccountError::NeedsUser(
                "a sign-in tab is already open for this account; finish it first".to_owned(),
            ));
        }
        let adapter = m.settings().backend;
        if adapter != codemcp_browser::AdapterId::Camoufox {
            return Err(AccountError::NeedsUser(
                "automatic sign-in runs on the Camoufox browser; choose it in Settings".to_owned(),
            ));
        }
        let credentials = match broker.fetch(id).await {
            Ok(c) => c,
            Err(CredentialError::NotStored) => {
                return Err(AccountError::NeedsUser(
                    "no credentials are stored for this account, or automatic sign-in is turned off for it"
                        .to_owned(),
                ));
            }
            Err(CredentialError::Declined) => {
                return Err(AccountError::NeedsUser(
                    "the use of the stored credentials was declined".to_owned(),
                ));
            }
            Err(CredentialError::Unreachable) => {
                return Err(AccountError::NeedsUser(
                    "the editor could not be asked for the stored credentials".to_owned(),
                ));
            }
        };
        let url = self.login_url(p);
        let session = m
            .open_with(
                OpenSpec {
                    owner: USER_OWNER,
                    workspace: "",
                    generation: None,
                    window_id: "",
                    adapter,
                    provider: Some(p.id),
                    auth_profile: None,
                    task_id: None,
                    allowed_origins: None,
                    url: Some(&url),
                },
                OpenExtras {
                    profile: ProfileChoice::Managed(p.id),
                    ..OpenExtras::default()
                },
            )
            .await
            .map_err(AccountError::Browser)?;
        self.logins
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .insert(id.to_owned(), session.id.clone());
        let tab = SessionTab::new(m.clone(), USER_OWNER, None, session.id.clone());
        self.update(id, |r| {
            r.adapter = Some(adapter.as_str().to_owned());
            r.profile_ref = Some(p.id.to_owned());
            r.status = Status::LoginInProgress;
            r.last_error_code = None;
        })?;
        let outcome = tokio::time::timeout(FLOW_TIMEOUT, flow.run(&tab, &credentials)).await;
        drop(credentials);
        let outcome = outcome.unwrap_or_else(|_| {
            FlowOutcome::Failed("the automatic sign-in took too long".to_owned())
        });
        let result = match outcome {
            FlowOutcome::SignedIn => match self.verify_locked(m, p).await {
                Ok(_) if self.record(id).status == Status::ConnectedVerified => {
                    Ok(json!({"state": "signed_in"}))
                }
                Ok(_) => Ok(needs_user(UserAction::UnrecognizedPage)),
                Err(e) => Err(e),
            },
            FlowOutcome::NeedsUserAction(a) => Ok(needs_user(a)),
            FlowOutcome::Failed(why) => Err(AccountError::Browser(BrowserError::Failed(why))),
        };
        // The tab ends in every case: a person who has to continue does so in a visible Sign in, never in this one.
        self.logins
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .remove(id);
        m.close(USER_OWNER, &session.id).await;
        let verified = self.record(id).status == Status::ConnectedVerified;
        let code = match &result {
            Ok(v) if v["state"] == "needs_user_action" => Some(format!(
                "needs_user_action:{}",
                v["action"].as_str().unwrap_or("")
            )),
            Err(_) => Some("auto_login_failed".to_owned()),
            Ok(_) => None,
        };
        self.update(id, |r| {
            if !verified {
                r.status = if r.last_verified_at.is_some() {
                    Status::ConnectedVerified
                } else {
                    Status::NotConnected
                };
            }
            r.last_error_code = code;
        })?;
        let mut v = self.describe(m, p, now_ms());
        v["autoLogin"] = result?;
        Ok(v)
    }
}

fn needs_user(a: UserAction) -> Value {
    json!({"state": "needs_user_action", "action": a.code(), "message": a.message()})
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn credentials_never_print() {
        let c = Credentials {
            username: Secret::new("mew@example.com".to_owned()),
            password: Secret::new("correct-horse".to_owned()),
        };
        let text = format!("{c:?} {:?}", c.password);
        assert!(!text.contains("correct-horse") && !text.contains("mew@example.com"));
    }

    #[test]
    fn every_account_states_why_it_is_not_automated() {
        for a in super::super::ACCOUNTS {
            assert!(unsupported_reason(a.id).len() > 40, "{}", a.id);
            assert!(
                !unsupported_reason(a.id).contains("no reviewed"),
                "{}",
                a.id
            );
        }
    }
}
