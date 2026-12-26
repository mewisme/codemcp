//! A mock authorization server sharing an origin with the protected fake MCP server.

use std::collections::{HashMap, HashSet};
use std::sync::{Mutex, PoisonError};

use codemcp_oauth::pkce_challenge;
use serde_json::{Value, json};
use url::{Url, form_urlencoded};

/// What the mock gets wrong.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub enum Quirk {
    /// A conforming server.
    #[default]
    None,
    /// No protected resource metadata, only authorization server metadata.
    NoResourceMetadata,
    /// Nothing is published; only guessed legacy endpoints would exist.
    NoMetadata,
    /// The metadata claims another issuer.
    IssuerMismatch,
    /// The resource metadata is about another resource.
    ResourceMismatch,
    /// No PKCE support is advertised.
    NoPkce,
    /// The resource names an authorization server on a private address.
    PrivateAuthorizationServer,
    /// The token endpoint is plain `http` on a public name.
    PlainTokenEndpoint,
    /// The authorization endpoint is a script URL.
    ScriptAuthorizationEndpoint,
    /// The token endpoint redirects.
    RedirectingToken,
}

/// The browser's return to the redirect URI.
#[derive(Debug, Clone)]
pub struct Callback {
    /// Authorization code.
    pub code: String,
    /// Echoed `state`.
    pub state: String,
    /// RFC 9207 issuer.
    pub iss: String,
}

struct Grant {
    challenge: String,
    redirect_uri: String,
    client_id: String,
}

#[derive(Default)]
struct State {
    codes: HashMap<String, Grant>,
    access: HashSet<String>,
    refresh: HashSet<String>,
    issued: usize,
    expires_in: Option<u64>,
    migrated: bool,
}

/// The authorization state of a protected [`super::FakeHttp`].
pub struct FakeAuth {
    base: String,
    quirk: Quirk,
    state: Mutex<State>,
}

/// Status, extra headers and body of a response.
pub(super) type Reply = (&'static str, String, String);

fn json_reply(status: &'static str, body: &Value) -> Reply {
    (
        status,
        "content-type: application/json\r\n".to_owned(),
        body.to_string(),
    )
}

fn oauth_error(error: &str) -> Reply {
    json_reply("400 Bad Request", &json!({ "error": error }))
}

impl FakeAuth {
    pub(super) fn new(base: String, quirk: Quirk) -> Self {
        Self {
            base,
            quirk,
            state: Mutex::default(),
        }
    }

    fn state(&self) -> std::sync::MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// The issuer identifier of the authorization server currently named by the resource.
    pub fn issuer(&self) -> String {
        if self.state().migrated {
            format!("{}/second", self.base)
        } else {
            self.base.clone()
        }
    }

    /// Lifetime of access tokens issued from now on.
    pub fn set_expires_in(&self, seconds: u64) {
        self.state().expires_in = Some(seconds);
    }

    /// Invalidates every access token; refresh tokens keep working.
    pub fn revoke_access(&self) {
        self.state().access.clear();
    }

    /// Invalidates every token.
    pub fn revoke_all(&self) {
        let mut state = self.state();
        state.access.clear();
        state.refresh.clear();
    }

    /// Moves the resource to another authorization server.
    pub fn migrate(&self) {
        self.state().migrated = true;
    }

    /// Tokens still valid (access, refresh).
    pub fn live(&self) -> (usize, usize) {
        let state = self.state();
        (state.access.len(), state.refresh.len())
    }

    /// Plays the user consenting on the authorization page.
    pub fn authorize(&self, authorize_url: &str) -> Option<Callback> {
        let url = Url::parse(authorize_url).ok()?;
        let query: HashMap<String, String> = url.query_pairs().into_owned().collect();
        let get = |name: &str| query.get(name).cloned();
        if get("code_challenge_method")? != "S256"
            || get("response_type")? != "code"
            || get("resource")? != format!("{}/mcp", self.base)
        {
            return None;
        }
        let iss = self.issuer();
        let mut state = self.state();
        state.issued += 1;
        let code = format!("code-{}", state.issued);
        state.codes.insert(
            code.clone(),
            Grant {
                challenge: get("code_challenge")?,
                redirect_uri: get("redirect_uri")?,
                client_id: get("client_id")?,
            },
        );
        Some(Callback {
            code,
            state: get("state")?,
            iss,
        })
    }

    pub(super) fn accepts(&self, authorization: Option<&str>) -> bool {
        authorization
            .and_then(|a| a.strip_prefix("Bearer "))
            .is_some_and(|t| self.state().access.contains(t))
    }

    pub(super) fn challenge(&self) -> String {
        format!(
            "www-authenticate: Bearer resource_metadata=\"{}/.well-known/oauth-protected-resource/mcp\", scope=\"mcp\"\r\n",
            self.base
        )
    }

    /// Every path other than the MCP endpoint.
    pub(super) fn serve(&self, verb: &str, path: &str, body: &str) -> Reply {
        let not_found = || ("404 Not Found", String::new(), String::new());
        if self.quirk == Quirk::NoMetadata {
            return not_found();
        }
        if path.starts_with("/.well-known/oauth-protected-resource") {
            if self.quirk == Quirk::NoResourceMetadata {
                return not_found();
            }
            let resource = if self.quirk == Quirk::ResourceMismatch {
                "https://other.example/mcp".to_owned()
            } else {
                format!("{}/mcp", self.base)
            };
            let server = if self.quirk == Quirk::PrivateAuthorizationServer {
                "https://10.0.0.1".to_owned()
            } else {
                self.issuer()
            };
            return json_reply(
                "200 OK",
                &json!({"resource": resource, "authorization_servers": [server], "scopes_supported": ["mcp"]}),
            );
        }
        if path.starts_with("/.well-known/oauth-authorization-server") {
            return json_reply("200 OK", &self.metadata());
        }
        match (verb, path) {
            ("POST", "/register") => {
                let request: Value = serde_json::from_str(body).unwrap_or_default();
                json_reply(
                    "201 Created",
                    &json!({"client_id": "registered", "redirect_uris": request["redirect_uris"]}),
                )
            }
            ("POST", "/token") if self.quirk == Quirk::RedirectingToken => (
                "307 Temporary Redirect",
                format!("location: {}/token2\r\n", self.base),
                String::new(),
            ),
            ("POST", "/token" | "/token2") => self.token(body),
            ("POST", "/revoke") => {
                let form: HashMap<_, _> = form_urlencoded::parse(body.as_bytes()).collect();
                let mut state = self.state();
                if let Some(token) = form.get("token") {
                    state.access.remove(token.as_ref());
                    state.refresh.remove(token.as_ref());
                }
                ("200 OK", String::new(), String::new())
            }
            _ => not_found(),
        }
    }

    fn metadata(&self) -> Value {
        let base = &self.base;
        let issuer = if self.quirk == Quirk::IssuerMismatch {
            "https://evil.example".to_owned()
        } else {
            self.issuer()
        };
        let authorize = if self.quirk == Quirk::ScriptAuthorizationEndpoint {
            "javascript:alert(1)".to_owned()
        } else {
            format!("{base}/authorize")
        };
        let token = if self.quirk == Quirk::PlainTokenEndpoint {
            "http://example.com/token".to_owned()
        } else {
            format!("{base}/token")
        };
        let mut metadata = json!({
            "issuer": issuer,
            "authorization_endpoint": authorize,
            "token_endpoint": token,
            "registration_endpoint": format!("{base}/register"),
            "revocation_endpoint": format!("{base}/revoke"),
            "response_types_supported": ["code"],
            "scopes_supported": ["mcp", "offline_access"],
            "authorization_response_iss_parameter_supported": true,
        });
        if self.quirk != Quirk::NoPkce {
            metadata["code_challenge_methods_supported"] = json!(["S256"]);
        }
        metadata
    }

    fn token(&self, body: &str) -> Reply {
        let form: HashMap<_, _> = form_urlencoded::parse(body.as_bytes()).collect();
        let get = |name: &str| form.get(name).map(|v| v.as_ref()).unwrap_or_default();
        if get("resource") != format!("{}/mcp", self.base) {
            return oauth_error("invalid_target");
        }
        let mut state = self.state();
        match get("grant_type") {
            "authorization_code" => {
                let Some(grant) = state.codes.remove(get("code")) else {
                    return oauth_error("invalid_grant");
                };
                if pkce_challenge(get("code_verifier")) != grant.challenge
                    || get("redirect_uri") != grant.redirect_uri
                    || get("client_id") != grant.client_id
                {
                    return oauth_error("invalid_grant");
                }
            }
            "refresh_token" => {
                if !state.refresh.remove(get("refresh_token")) {
                    return oauth_error("invalid_grant");
                }
            }
            _ => return oauth_error("unsupported_grant_type"),
        }
        state.issued += 1;
        let (access, refresh) = (
            format!("access-{}", state.issued),
            format!("refresh-{}", state.issued),
        );
        state.access.insert(access.clone());
        state.refresh.insert(refresh.clone());
        json_reply(
            "200 OK",
            &json!({"access_token": access, "refresh_token": refresh, "token_type": "Bearer",
                    "expires_in": state.expires_in.unwrap_or(3600), "scope": "mcp offline_access"}),
        )
    }
}
