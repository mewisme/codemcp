//! Outbound OAuth for Streamable HTTP servers, current specification only.
//!
//! The host drives a two-step flow: [`begin`] returns the URL the user opens, [`Pending::complete`] exchanges the
//! callback for [`Tokens`]. The host stores the tokens (nothing is persisted here) and hands an [`OAuthSession`] to
//! [`crate::Connection::connect_with_tokens`]. Discovery, registration, PKCE, `state`, `iss` and the resource
//! indicator are the SDK's; this module adds the policy around them: protected resource metadata is required (no
//! guessed endpoints), every request goes through the same address-checked, redirect-free client as the server
//! itself, and a refresh never crosses authorization servers.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, PoisonError};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

pub use codemcp_oauth::BoxFuture;
use codemcp_oauth::{Resolve, SystemDns, is_loopback_host};
use rmcp::transport::auth::CredentialStore as _;
use rmcp::transport::auth::{
    AuthError, AuthorizationManager, AuthorizationMetadata, AuthorizationMetadataSource,
    InMemoryCredentialStore, OAuthClientConfig, OAuthHttpClient, OAuthHttpClientFuture,
    OAuthHttpRequest, StoredCredentials,
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::sync::watch;
use url::Url;

use crate::error::Redactor;
use crate::{Secretish, UpstreamError, http};

/// Deadline of one authorization step (discovery, registration, exchange, refresh, revocation).
const STEP: Duration = Duration::from_secs(60);
const REQUEST: Duration = Duration::from_secs(30);
const MAX_BODY: usize = 256 * 1024;
/// A token is refreshed before use when it expires within this.
const EXPIRY_MARGIN: u64 = 30;

/// How to authorize against one server.
#[derive(Clone)]
pub struct OAuthConfig {
    /// Pre-registered client id.
    pub client_id: Option<String>,
    /// Its secret, for a confidential client.
    pub client_secret: Option<Secretish>,
    /// Client ID Metadata Document URL, used when the authorization server supports it.
    pub client_metadata_url: Option<String>,
    /// Name sent on dynamic registration.
    pub client_name: String,
    /// Scopes to ask for; empty lets the challenge and metadata decide.
    pub scopes: Vec<String>,
    /// The `WWW-Authenticate` value of [`UpstreamError::AuthRequired`], if that started the flow.
    pub challenge: Option<String>,
    /// Permit a loopback server (and its loopback authorization server) over plain `http`.
    pub allow_loopback_http: bool,
    /// Permit private-network addresses.
    pub allow_private_network: bool,
    /// Resolver used for the address checks.
    pub dns: Arc<dyn Resolve>,
}

impl Default for OAuthConfig {
    fn default() -> Self {
        Self {
            client_id: None,
            client_secret: None,
            client_metadata_url: None,
            client_name: "CodeMCP".to_owned(),
            scopes: Vec::new(),
            challenge: None,
            allow_loopback_http: false,
            allow_private_network: false,
            dns: Arc::new(SystemDns),
        }
    }
}

/// The result of an authorization, to be kept in the host's secret storage. `Debug` shows no secret.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Tokens {
    server_url: String,
    issuer: String,
    client_id: String,
    client_secret: Option<String>,
    access_token: String,
    refresh_token: Option<String>,
    /// Unix seconds.
    expires_at: Option<u64>,
    scopes: Vec<String>,
}

impl Tokens {
    /// The server these tokens were issued for.
    pub fn server_url(&self) -> &str {
        &self.server_url
    }

    /// The authorization server.
    pub fn issuer(&self) -> &str {
        &self.issuer
    }

    /// The client they were issued to.
    pub fn client_id(&self) -> &str {
        &self.client_id
    }

    /// Granted scopes.
    pub fn scopes(&self) -> &[String] {
        &self.scopes
    }

    /// Expiry in Unix seconds, if the server said.
    pub fn expires_at(&self) -> Option<u64> {
        self.expires_at
    }

    /// Whether the access token can be renewed without the user.
    pub fn can_refresh(&self) -> bool {
        self.refresh_token.is_some()
    }

    fn redactor(&self) -> Redactor {
        let redactor = Redactor::default();
        for secret in [Some(&self.access_token), self.refresh_token.as_ref()]
            .into_iter()
            .chain([self.client_secret.as_ref()])
            .flatten()
        {
            redactor.remember(secret);
        }
        redactor
    }
}

impl std::fmt::Debug for Tokens {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Tokens")
            .field("server_url", &self.server_url)
            .field("issuer", &self.issuer)
            .field("expires_at", &self.expires_at)
            .field("scopes", &self.scopes)
            .finish_non_exhaustive()
    }
}

fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_secs())
}

/// The only HTTP client of the authorization code: address-checked per request, pinned, no redirects, bounded.
#[derive(Clone)]
struct SecureHttp {
    loopback: bool,
    private: bool,
    dns: Arc<dyn Resolve>,
    /// Set when policy refused a request; the SDK would otherwise report it as an ordinary discovery failure.
    refused: Arc<AtomicBool>,
}

impl SecureHttp {
    fn new(server_url: &str, config: &OAuthConfig) -> Self {
        // Only a loopback server may have a loopback authorization server.
        let local = Url::parse(server_url)
            .ok()
            .is_some_and(|u| u.host_str().is_some_and(is_loopback_host));
        Self {
            loopback: config.allow_loopback_http && local,
            private: config.allow_private_network,
            dns: config.dns.clone(),
            refused: Arc::default(),
        }
    }

    /// A client pinned to the checked addresses of `url`.
    async fn client(&self, url: &str) -> Result<(Url, reqwest::Client), UpstreamError> {
        let pinned = http::pin(url, self.loopback, self.private, self.dns.as_ref()).await;
        if matches!(pinned, Err(UpstreamError::Blocked(_))) {
            self.refused.store(true, Ordering::SeqCst);
        }
        let (url, addrs) = pinned?;
        let client = http::builder(&url, &addrs)?
            .timeout(REQUEST)
            .build()
            .map_err(|_| UpstreamError::Unavailable("http client setup failed".into()))?;
        Ok((url, client))
    }

    /// The SDK error as ours. `redactor` covers secrets the server may echo.
    fn error(&self, error: &AuthError, redactor: &Redactor) -> UpstreamError {
        if self.refused.load(Ordering::SeqCst) {
            return UpstreamError::Blocked("authorization URL or address not allowed".into());
        }
        match error {
            AuthError::AuthorizationRequired | AuthError::TokenRefreshRejected(_) => {
                UpstreamError::AuthRequired {
                    www_authenticate: None,
                    forbidden: false,
                }
            }
            AuthError::HttpError(_)
            | AuthError::DiscoveryRequestFailed { .. }
            | AuthError::TokenRefreshFailed(_) => {
                UpstreamError::Unavailable(redactor.message(&error.to_string()))
            }
            _ => UpstreamError::Protocol(redactor.message(&error.to_string())),
        }
    }
}

impl OAuthHttpClient for SecureHttp {
    fn execute(&self, request: OAuthHttpRequest) -> OAuthHttpClientFuture<'_> {
        Box::pin(async move {
            // The requested redirect policy is ignored: redirects are never followed.
            let request = request.request;
            let (_, client) = self.client(&request.uri().to_string()).await?;
            let mut response = client.execute(reqwest::Request::try_from(request)?).await?;
            let mut builder = ::http::Response::builder().status(response.status());
            for (name, value) in response.headers() {
                builder = builder.header(name, value);
            }
            let mut body = Vec::new();
            while let Some(chunk) = response.chunk().await? {
                if body.len() + chunk.len() > MAX_BODY {
                    return Err("authorization response is too large".into());
                }
                body.extend_from_slice(&chunk);
            }
            Ok(builder.body(body)?)
        })
    }
}

/// Discovery for one server, restricted to what the current specification allows.
struct Discovery {
    manager: AuthorizationManager,
    metadata: AuthorizationMetadata,
    issuer: String,
    http: SecureHttp,
}

async fn discover(server_url: &str, config: &OAuthConfig) -> Result<Discovery, UpstreamError> {
    let secure = SecureHttp::new(server_url, config);
    // Refuse the server URL itself before the SDK looks at it.
    secure.client(server_url).await?;
    let redactor = Redactor::default();
    let mut manager =
        AuthorizationManager::new_with_oauth_http_client(server_url, Arc::new(secure.clone()))
            .await
            .map_err(|e| secure.error(&e, &redactor))?;
    let resolution = manager
        .resolve_metadata_from_challenge(config.challenge.as_deref())
        .await
        .map_err(|e| secure.error(&e, &redactor))?;
    if resolution.source != AuthorizationMetadataSource::ProtectedResourceMetadata {
        return Err(if secure.refused.load(Ordering::SeqCst) {
            UpstreamError::Blocked("authorization URL or address not allowed".into())
        } else {
            UpstreamError::Protocol("server publishes no OAuth protected resource metadata".into())
        });
    }
    let metadata = resolution.metadata;
    let issuer = metadata
        .issuer
        .clone()
        .ok_or_else(|| UpstreamError::Protocol("authorization server names no issuer".into()))?;
    if !metadata
        .code_challenge_methods_supported
        .as_ref()
        .is_some_and(|m| m.iter().any(|m| m == "S256"))
    {
        return Err(UpstreamError::Protocol(
            "authorization server does not support PKCE S256".into(),
        ));
    }
    let endpoints = [
        Some(metadata.authorization_endpoint.as_str()),
        Some(metadata.token_endpoint.as_str()),
        metadata.registration_endpoint.as_deref(),
        revocation_endpoint(&metadata),
    ];
    for endpoint in endpoints.into_iter().flatten() {
        secure.client(endpoint).await?;
    }
    manager.set_metadata(metadata.clone());
    Ok(Discovery {
        manager,
        metadata,
        issuer,
        http: secure,
    })
}

fn revocation_endpoint(metadata: &AuthorizationMetadata) -> Option<&str> {
    metadata
        .additional_fields
        .get("revocation_endpoint")
        .and_then(Value::as_str)
}

async fn step<T>(work: impl Future<Output = Result<T, UpstreamError>>) -> Result<T, UpstreamError> {
    tokio::time::timeout(STEP, work)
        .await
        .unwrap_or_else(|_| Err(UpstreamError::Timeout { sent: true }))
}

/// A callback target: `https`, loopback `http`, or an application's own scheme.
fn check_redirect_uri(uri: &str) -> Result<(), UpstreamError> {
    let url = Url::parse(uri).ok();
    let ok = url.as_ref().is_some_and(|u| match u.scheme() {
        "https" => true,
        "http" => u.host_str().is_some_and(is_loopback_host),
        "data" | "file" | "javascript" | "vbscript" | "about" | "blob" => false,
        _ => true,
    }) && url.is_some_and(|u| u.fragment().is_none());
    if ok {
        Ok(())
    } else {
        Err(UpstreamError::Blocked("redirect URI not allowed".into()))
    }
}

/// An authorization waiting for the browser to return.
pub struct Pending {
    authorize_url: String,
    state: String,
    server_url: String,
    issuer: String,
    client_id: String,
    client_secret: Option<String>,
    http: SecureHttp,
    /// Taken by the one callback that carries the right `state`.
    manager: tokio::sync::Mutex<Option<AuthorizationManager>>,
}

impl std::fmt::Debug for Pending {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Pending")
            .field("server_url", &self.server_url)
            .field("issuer", &self.issuer)
            .finish_non_exhaustive()
    }
}

/// Discovers the authorization server, obtains a client id and builds the URL the user must open. The host is
/// responsible for showing [`Pending::issuer`] and for matching the callback to the right owner and server.
pub async fn begin(
    server_url: &str,
    config: &OAuthConfig,
    redirect_uri: &str,
) -> Result<Pending, UpstreamError> {
    check_redirect_uri(redirect_uri)?;
    step(async {
        let Discovery {
            mut manager,
            metadata,
            issuer,
            http,
        } = discover(server_url, config).await?;

        let scopes = if config.scopes.is_empty() {
            manager.select_initial_scopes(&[]).await
        } else {
            // Configured scopes, plus what the challenge asks for (step-up) and offline access where offered.
            let mut scopes = config.scopes.clone();
            let challenged = config.challenge.as_deref().and_then(challenge_scope);
            let offline = metadata
                .scopes_supported
                .iter()
                .flatten()
                .find(|s| *s == "offline_access");
            for scope in challenged
                .iter()
                .flat_map(|s| s.split_whitespace())
                .chain(offline.map(String::as_str))
            {
                if !scopes.iter().any(|s| s == scope) {
                    scopes.push(scope.to_owned());
                }
            }
            scopes
        };
        let scope_refs: Vec<&str> = scopes.iter().map(String::as_str).collect();

        let redactor = Redactor::default();
        if let Some(secret) = &config.client_secret {
            redactor.remember(secret.expose());
        }
        let by_document = metadata
            .additional_fields
            .get("client_id_metadata_document_supported")
            .and_then(Value::as_bool)
            == Some(true);
        let (client_id, client_secret) = if let Some(id) = &config.client_id {
            (
                id.clone(),
                config.client_secret.as_ref().map(|s| s.expose().to_owned()),
            )
        } else if let Some(document) = config.client_metadata_url.as_ref().filter(|_| by_document) {
            let valid = Url::parse(document)
                .is_ok_and(|u| u.scheme() == "https" && u.path() != "/" && u.fragment().is_none());
            if !valid {
                return Err(UpstreamError::Blocked("invalid client metadata URL".into()));
            }
            (document.clone(), None)
        } else if metadata.registration_endpoint.is_some() {
            let registered = manager
                .register_client(&config.client_name, redirect_uri, &scope_refs)
                .await
                .map_err(|e| http.error(&e, &redactor))?;
            (registered.client_id, registered.client_secret)
        } else {
            return Err(UpstreamError::Protocol(
                "authorization server needs a pre-registered client id".into(),
            ));
        };
        let mut client = OAuthClientConfig::new(client_id.clone(), redirect_uri);
        if let Some(secret) = &client_secret {
            client = client.with_client_secret(secret.clone());
        }
        manager
            .configure_client(client)
            .map_err(|e| http.error(&e, &redactor))?;
        let authorize_url = manager
            .get_authorization_url(&scope_refs)
            .await
            .map_err(|e| http.error(&e, &redactor))?;
        let state = Url::parse(&authorize_url)
            .ok()
            .and_then(|u| {
                u.query_pairs()
                    .find(|(k, _)| k == "state")
                    .map(|(_, v)| v.into_owned())
            })
            .ok_or_else(|| UpstreamError::Protocol("authorization URL has no state".into()))?;
        Ok(Pending {
            authorize_url,
            state,
            server_url: server_url.to_owned(),
            issuer,
            client_id,
            client_secret,
            http,
            manager: tokio::sync::Mutex::new(Some(manager)),
        })
    })
    .await
}

fn challenge_scope(challenge: &str) -> Option<String> {
    let rest = challenge.split_once("scope=\"")?.1;
    Some(rest.split_once('"')?.0.to_owned())
}

#[derive(Deserialize)]
struct TokenResponse {
    access_token: String,
    refresh_token: Option<String>,
    expires_in: Option<u64>,
    scope: Option<String>,
}

fn token_response(response: &impl Serialize) -> Result<TokenResponse, UpstreamError> {
    serde_json::to_value(response)
        .and_then(serde_json::from_value)
        .map_err(|_| UpstreamError::Protocol("unreadable token response".into()))
}

impl Pending {
    /// The URL to open in the user's browser.
    pub fn authorize_url(&self) -> &str {
        &self.authorize_url
    }

    /// The `state` the callback must carry.
    pub fn state(&self) -> &str {
        &self.state
    }

    /// The authorization server the user will be sent to.
    pub fn issuer(&self) -> &str {
        &self.issuer
    }

    /// Exchanges the callback. A wrong `state` is refused without consuming the flow; the right one works once.
    pub async fn complete(
        &self,
        state: &str,
        code: &str,
        iss: Option<&str>,
    ) -> Result<Tokens, UpstreamError> {
        if state != self.state {
            return Err(UpstreamError::Blocked("state mismatch".into()));
        }
        let manager = self
            .manager
            .lock()
            .await
            .take()
            .ok_or_else(|| UpstreamError::Blocked("authorization already completed".into()))?;
        let redactor = Redactor::default();
        redactor.remember(code);
        if let Some(secret) = &self.client_secret {
            redactor.remember(secret);
        }
        step(async {
            let response = manager
                .exchange_code_for_token_with_issuer(code, state, iss)
                .await
                .map_err(|e| self.http.error(&e, &redactor))?;
            let response = token_response(&response)?;
            let scopes = match response.scope {
                Some(scope) => scope.split_whitespace().map(str::to_owned).collect(),
                None => manager.get_current_scopes().await,
            };
            Ok(Tokens {
                server_url: self.server_url.clone(),
                issuer: self.issuer.clone(),
                client_id: self.client_id.clone(),
                client_secret: self.client_secret.clone(),
                access_token: response.access_token,
                refresh_token: response.refresh_token,
                expires_at: response.expires_in.map(|s| now().saturating_add(s)),
                scopes,
            })
        })
        .await
    }
}

/// Discovery for stored tokens: they are only ever sent back to the authorization server that issued them.
async fn rediscover(tokens: &Tokens, config: &OAuthConfig) -> Result<Discovery, UpstreamError> {
    let mut config = config.clone();
    config.challenge = None;
    let discovery = discover(&tokens.server_url, &config).await?;
    if discovery.issuer != tokens.issuer {
        return Err(UpstreamError::AuthRequired {
            www_authenticate: None,
            forbidden: false,
        });
    }
    Ok(discovery)
}

/// Renews the access token. [`UpstreamError::AuthRequired`] means the user has to authorize again.
pub async fn refresh(tokens: &Tokens, config: &OAuthConfig) -> Result<Tokens, UpstreamError> {
    let Some(refresh_token) = &tokens.refresh_token else {
        return Err(UpstreamError::AuthRequired {
            www_authenticate: None,
            forbidden: false,
        });
    };
    step(async {
        let Discovery {
            mut manager, http, ..
        } = rediscover(tokens, config).await?;
        let redactor = tokens.redactor();
        let response = serde_json::from_value(json!({
            "access_token": tokens.access_token,
            "token_type": "bearer",
            "refresh_token": refresh_token,
        }))
        .map_err(|_| UpstreamError::Protocol("unreadable stored token".into()))?;
        let store = InMemoryCredentialStore::new();
        store
            .save(
                StoredCredentials::new(
                    tokens.client_id.clone(),
                    Some(response),
                    tokens.scopes.clone(),
                    Some(now()),
                )
                .with_issuer(Some(tokens.issuer.clone())),
            )
            .await
            .map_err(|e| http.error(&e, &redactor))?;
        manager.set_credential_store(store);
        // The redirect URI plays no part in a refresh.
        let mut client = OAuthClientConfig::new(tokens.client_id.clone(), &tokens.server_url);
        if let Some(secret) = &tokens.client_secret {
            client = client.with_client_secret(secret.clone());
        }
        manager
            .configure_client(client)
            .map_err(|e| http.error(&e, &redactor))?;
        let response = manager
            .refresh_token()
            .await
            .map_err(|e| http.error(&e, &redactor))?;
        let response = token_response(&response)?;
        Ok(Tokens {
            access_token: response.access_token,
            refresh_token: response
                .refresh_token
                .or_else(|| tokens.refresh_token.clone()),
            expires_at: response.expires_in.map(|s| now().saturating_add(s)),
            scopes: match response.scope {
                Some(scope) => scope.split_whitespace().map(str::to_owned).collect(),
                None => tokens.scopes.clone(),
            },
            ..tokens.clone()
        })
    })
    .await
}

/// Revokes the refresh and access tokens. `false`: the server advertises no revocation endpoint.
pub async fn revoke(tokens: &Tokens, config: &OAuthConfig) -> Result<bool, UpstreamError> {
    step(async {
        let discovery = rediscover(tokens, config).await?;
        let Some(endpoint) = revocation_endpoint(&discovery.metadata) else {
            return Ok(false);
        };
        let post_only = discovery
            .metadata
            .additional_fields
            .get("revocation_endpoint_auth_methods_supported")
            .and_then(Value::as_array)
            .is_some_and(|m| !m.iter().any(|m| m == "client_secret_basic"));
        let refresh = tokens
            .refresh_token
            .iter()
            .map(|t| (t.as_str(), "refresh_token"));
        let access = std::iter::once((tokens.access_token.as_str(), "access_token"));
        for (token, hint) in refresh.chain(access) {
            let (url, client) = discovery.http.client(endpoint).await?;
            let mut request = client
                .post(url)
                .header("content-type", "application/x-www-form-urlencoded");
            // The serializer is not `Send`, so it ends before the request is awaited.
            let body = {
                let mut form = url::form_urlencoded::Serializer::new(String::new());
                form.append_pair("token", token)
                    .append_pair("token_type_hint", hint)
                    .append_pair("client_id", &tokens.client_id);
                if let Some(secret) = &tokens.client_secret {
                    if post_only {
                        form.append_pair("client_secret", secret);
                    } else {
                        request = request.basic_auth(&tokens.client_id, Some(secret));
                    }
                }
                form.finish()
            };
            let response = request
                .body(body)
                .send()
                .await
                .map_err(|_| UpstreamError::Unavailable("revocation request failed".into()))?;
            if !response.status().is_success() {
                return Err(UpstreamError::Unavailable(format!(
                    "revocation refused: HTTP {}",
                    response.status().as_u16()
                )));
            }
        }
        Ok(true)
    })
    .await
}

/// Supplies the bearer token of an HTTP connection. It is asked before every request, so a renewal happens before a
/// send, never as a replay of one.
pub trait TokenSource: Send + Sync {
    /// The server URL the tokens belong to; they are never sent anywhere else.
    fn resource(&self) -> &str;
    /// A token to send now.
    fn access_token(&self) -> BoxFuture<'_, Result<Secretish, UpstreamError>>;
    /// The server answered 401 to this token.
    fn rejected(&self, token: &Secretish);
}

struct Held {
    tokens: Tokens,
    /// Set once renewal is impossible; only a new authorization helps.
    dead: bool,
}

struct Shared {
    server_url: String,
    config: OAuthConfig,
    /// Held across a refresh, which makes refreshes single-flight.
    held: tokio::sync::Mutex<Held>,
    rejected: Mutex<Option<Secretish>>,
    /// The token replaced a rejected one and no call was accepted with it yet.
    unproven: AtomicBool,
    updates: watch::Sender<Tokens>,
}

/// The [`TokenSource`] over stored [`Tokens`].
#[derive(Clone)]
pub struct OAuthSession(Arc<Shared>);

impl std::fmt::Debug for OAuthSession {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("OAuthSession")
            .field("server_url", &self.0.server_url)
            .finish_non_exhaustive()
    }
}

impl OAuthSession {
    /// Binds stored tokens to the configured server. Tokens of another server are refused.
    pub fn new(
        tokens: Tokens,
        server_url: &str,
        config: OAuthConfig,
    ) -> Result<Self, UpstreamError> {
        if tokens.server_url != server_url {
            return Err(UpstreamError::AuthRequired {
                www_authenticate: None,
                forbidden: false,
            });
        }
        Ok(Self(Arc::new(Shared {
            server_url: server_url.to_owned(),
            config,
            updates: watch::channel(tokens.clone()).0,
            held: tokio::sync::Mutex::new(Held {
                tokens,
                dead: false,
            }),
            rejected: Mutex::new(None),
            unproven: AtomicBool::new(false),
        })))
    }

    /// Signals renewed tokens, which the host must store (refresh tokens rotate).
    pub fn updates(&self) -> watch::Receiver<Tokens> {
        self.0.updates.subscribe()
    }

    /// After a 401: whether another request may be accepted, because the refused token is or can be replaced without the
    /// user. A token that was refused right after it replaced a refused one is not renewed again.
    pub async fn recovers(&self) -> bool {
        let held = self.0.held.lock().await;
        !held.dead
            && held.tokens.can_refresh()
            && !(self.0.unproven.load(Ordering::Relaxed) && self.0.is_rejected(&held.tokens))
    }

    /// A call was accepted: the token in use works.
    pub fn proved(&self) {
        self.0.unproven.store(false, Ordering::Relaxed);
    }

    /// Stops supplying tokens at once, then revokes them at the server. `false`: it offers no revocation.
    pub async fn revoke(&self) -> Result<bool, UpstreamError> {
        let mut held = self.0.held.lock().await;
        held.dead = true;
        revoke(&held.tokens, &self.0.config).await
    }
}

impl Shared {
    fn is_rejected(&self, tokens: &Tokens) -> bool {
        self.rejected
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .as_ref()
            .is_some_and(|t| t.expose() == tokens.access_token)
    }

    async fn current(&self) -> Result<Secretish, UpstreamError> {
        let required = || UpstreamError::AuthRequired {
            www_authenticate: None,
            forbidden: false,
        };
        let mut held = self.held.lock().await;
        if held.dead {
            return Err(required());
        }
        let rejected = self.is_rejected(&held.tokens);
        let expired = held
            .tokens
            .expires_at
            .is_some_and(|at| at <= now().saturating_add(EXPIRY_MARGIN));
        if rejected || expired {
            if held.tokens.refresh_token.is_none() {
                // A token in its last seconds is still worth sending.
                if rejected || held.tokens.expires_at.is_some_and(|at| at <= now()) {
                    return Err(required());
                }
            } else {
                match refresh(&held.tokens, &self.config).await {
                    Ok(tokens) => {
                        self.unproven.store(rejected, Ordering::Relaxed);
                        held.tokens = tokens.clone();
                        self.updates.send_replace(tokens);
                    }
                    Err(error) => {
                        held.dead = matches!(error, UpstreamError::AuthRequired { .. });
                        return Err(error);
                    }
                }
            }
        }
        Ok(Secretish::new(held.tokens.access_token.clone()))
    }
}

impl TokenSource for OAuthSession {
    fn resource(&self) -> &str {
        &self.0.server_url
    }

    fn access_token(&self) -> BoxFuture<'_, Result<Secretish, UpstreamError>> {
        let shared = self.0.clone();
        Box::pin(async move {
            // Detached so a cancelled caller cannot lose a rotated refresh token half way.
            tokio::spawn(async move { shared.current().await })
                .await
                .map_err(|_| UpstreamError::Unavailable("token refresh failed".into()))?
        })
    }

    fn rejected(&self, token: &Secretish) {
        *self
            .0
            .rejected
            .lock()
            .unwrap_or_else(PoisonError::into_inner) = Some(token.clone());
    }
}
