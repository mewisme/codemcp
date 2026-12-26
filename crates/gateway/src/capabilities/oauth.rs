//! Outbound OAuth as the owner drives it from the editor. The window keeps the tokens (SecretStorage) and pushes them
//! back with `capabilities.credential.set` of kind `oauth`; the gateway only holds them in memory, renews them through
//! the connection and tells the lease window when they rotate. Nothing here is an MCP tool, and no token is logged.

use super::{Capabilities, Credential, find, invalid, loopback, origin_of, trust_key};
use crate::capabilities::trust::Trust;
use crate::hub::Hub;
use codemcp_capability_config::{Auth, Transport};
use codemcp_protocol::{Envelope, ErrorCode, ProtocolError};
use codemcp_upstream::oauth::{self, OAuthConfig, Pending, Tokens};
use serde_json::{Value, json};
use std::sync::Arc;
use std::time::{Duration, Instant};

/// Where the browser returns when the window names no redirect: the person pastes that address back.
const DEFAULT_REDIRECT: &str = "http://127.0.0.1:33418/callback";
/// How long an authorization may take in the browser.
const AUTHORIZATION_TTL: Duration = Duration::from_secs(600);
const MAX_AUTHORIZATIONS: usize = 8;

/// One authorization waiting for the browser.
pub(super) struct Authorization {
    window: String,
    alias: String,
    reference: String,
    origin: String,
    definition: String,
    pending: Arc<Pending>,
    started: Instant,
}

pub(super) fn config(
    url: &str,
    client_id: Option<String>,
    scopes: Vec<String>,
    challenge: Option<String>,
) -> OAuthConfig {
    OAuthConfig {
        client_id,
        scopes,
        challenge,
        allow_loopback_http: loopback(url),
        ..OAuthConfig::default()
    }
}

/// The stored tokens, when they were issued for this very server.
pub(super) fn parse_tokens(secret: &str, url: &str) -> Option<Tokens> {
    serde_json::from_str::<Tokens>(secret)
        .ok()
        .filter(|t| t.server_url() == url)
}

/// The values inside stored tokens that must not appear in results.
pub(super) fn secrets_of(tokens: &str) -> Vec<String> {
    let v: Value = serde_json::from_str(tokens).unwrap_or_default();
    ["accessToken", "refreshToken", "clientSecret"]
        .iter()
        .filter_map(|k| v.get(k).and_then(Value::as_str).map(str::to_owned))
        .collect()
}

fn failed(e: &codemcp_upstream::UpstreamError) -> ProtocolError {
    ProtocolError::new(ErrorCode::TransportUnavailable, e.to_string())
}

/// Hands new (or, as `null`, removed) tokens to the window that stores them. Only the lease window gets them.
pub(super) fn tokens_event(hub: &Hub, window: &str, alias: &str, reference: &str, tokens: &Value) {
    let event = Envelope::event(
        "e0",
        "capabilities.tokens",
        json!({"alias": alias, "credentialRef": reference, "tokens": tokens}),
    );
    if let Ok(line) = event.encode() {
        hub.send_to_window(window, line);
    }
}

/// What the definition of an OAuth server says, when its authorization may start.
struct Target {
    url: String,
    reference: String,
    client_id: Option<String>,
    scopes: Vec<String>,
    origin: String,
    definition: String,
}

impl Capabilities {
    /// The OAuth server `alias` of the holder's trusted workspace.
    fn oauth_target(&self, window: &str, alias: &str) -> Result<Target, ProtocolError> {
        let inner = self.lock();
        let active = Self::require_holder(&inner, window)?;
        let snap = inner
            .active_snapshot()
            .ok_or_else(|| invalid("nothing was synced"))?;
        let server = find(&snap.resolution, alias).ok_or_else(|| invalid("unknown server"))?;
        let Some(spec) = &server.spec else {
            return Err(invalid("the definition is invalid"));
        };
        let (
            Auth::Oauth {
                credential_ref,
                client_id,
                scopes,
            },
            Transport::StreamableHttp { url },
        ) = (&spec.auth, &spec.transport)
        else {
            return Err(invalid("the server does not use OAuth"));
        };
        if !snap.trusted
            || self
                .trust
                .status(&trust_key(snap, &active.workspace, server), &server.digest)
                != Trust::Trusted
        {
            return Err(invalid("trust the server before authorizing it"));
        }
        Ok(Target {
            url: url.clone(),
            reference: credential_ref.clone(),
            client_id: client_id.clone(),
            scopes: scopes.clone(),
            origin: origin_of(server).unwrap_or_default(),
            definition: server.digest.clone(),
        })
    }

    pub(super) async fn oauth_begin(
        &self,
        window: &str,
        alias: &str,
        redirect: Option<&str>,
    ) -> Result<Value, ProtocolError> {
        let target = self.oauth_target(window, alias)?;
        // Only a challenge this very definition was answered with names where to authorize it.
        let challenge = self
            .lock()
            .challenges
            .get(&(alias.to_owned(), target.definition.clone()))
            .cloned();
        let config = config(&target.url, target.client_id, target.scopes, challenge);
        let pending = oauth::begin(&target.url, &config, redirect.unwrap_or(DEFAULT_REDIRECT))
            .await
            .map_err(|e| failed(&e))?;
        let reply = json!({"url": pending.authorize_url(), "state": pending.state(), "issuer": pending.issuer()});
        let mut inner = self.lock();
        inner
            .authorizations
            .retain(|_, a| a.started.elapsed() < AUTHORIZATION_TTL && a.alias != alias);
        if inner.authorizations.len() >= MAX_AUTHORIZATIONS {
            return Err(ProtocolError::new(
                ErrorCode::RateLimited,
                "too many authorizations are waiting",
            ));
        }
        inner.authorizations.insert(
            pending.state().to_owned(),
            Authorization {
                window: window.to_owned(),
                alias: alias.to_owned(),
                reference: target.reference,
                origin: target.origin,
                definition: target.definition,
                pending: Arc::new(pending),
                started: Instant::now(),
            },
        );
        Ok(reply)
    }

    pub(super) async fn oauth_complete(
        &self,
        hub: &Hub,
        window: &str,
        state: &str,
        code: &str,
        iss: Option<&str>,
    ) -> Result<Value, ProtocolError> {
        let unknown = || invalid("this authorization is not waiting; start it again");
        let waiting = {
            let mut inner = self.lock();
            Self::require_holder(&inner, window)?;
            if !inner
                .authorizations
                .get(state)
                .is_some_and(|a| a.window == window && a.started.elapsed() < AUTHORIZATION_TTL)
            {
                return Err(unknown());
            }
            inner.authorizations.remove(state).ok_or_else(unknown)?
        };
        let tokens = waiting
            .pending
            .complete(state, code, iss)
            .await
            .map_err(|e| failed(&e))?;
        // The definition may have changed while the person was in the browser.
        if self.oauth_target(window, &waiting.alias)?.definition != waiting.definition {
            return Err(ProtocolError::new(
                ErrorCode::Conflict,
                "the server definition changed; authorize again",
            ));
        }
        let secret = serde_json::to_string(&tokens)
            .map_err(|_| ProtocolError::new(ErrorCode::Internal, "tokens could not be encoded"))?;
        let value = serde_json::to_value(&tokens).unwrap_or_default();
        {
            let mut inner = self.lock();
            let id = inner.next();
            inner.credentials.insert(
                (
                    window.to_owned(),
                    waiting.alias.clone(),
                    waiting.reference.clone(),
                ),
                Credential {
                    origin: waiting.origin,
                    kind: "oauth".to_owned(),
                    secret,
                    id,
                },
            );
            self.reconcile(&mut inner);
            self.announce(hub, inner);
        }
        tokens_event(hub, window, &waiting.alias, &waiting.reference, &value);
        Ok(json!({"credentialRef": waiting.reference, "tokens": value}))
    }

    /// Forgets the tokens of `alias` at once, then revokes them at the authorization server.
    pub(super) async fn oauth_revoke(
        &self,
        hub: &Hub,
        window: &str,
        alias: &str,
    ) -> Result<Value, ProtocolError> {
        let target = self.oauth_target(window, alias)?;
        let held = {
            let mut inner = self.lock();
            let held = inner.credentials.remove(&(
                window.to_owned(),
                alias.to_owned(),
                target.reference.clone(),
            ));
            if held.is_some() {
                self.reconcile(&mut inner);
                self.announce(hub, inner);
            }
            held
        };
        tokens_event(hub, window, alias, &target.reference, &Value::Null);
        let Some(tokens) = held.and_then(|c| parse_tokens(&c.secret, &target.url)) else {
            return Ok(json!({"revoked": false}));
        };
        let config = config(&target.url, target.client_id, target.scopes, None);
        let revoked = oauth::revoke(&tokens, &config)
            .await
            .map_err(|e| failed(&e))?;
        Ok(json!({"revoked": revoked}))
    }

    /// The connection renewed the tokens of `alias`: keep the new ones (the connection stays) and tell the window.
    pub(super) fn rotated(&self, hub: &Hub, alias: &str, generation: u64, tokens: &Tokens) {
        let (Ok(secret), Ok(value)) = (serde_json::to_string(tokens), serde_json::to_value(tokens))
        else {
            return;
        };
        let mut inner = self.lock();
        let inner_ref = &mut *inner;
        let (Some(active), Some(server)) = (
            &inner_ref.active,
            inner_ref
                .servers
                .get_mut(alias)
                .filter(|s| s.generation == generation),
        ) else {
            return;
        };
        let window = active.window.clone();
        let Some((key, held)) = inner_ref
            .credentials
            .iter_mut()
            .find(|((w, a, _), c)| *w == window && a == alias && c.kind == "oauth")
        else {
            return;
        };
        let reference = key.2.clone();
        server.secrets = secrets_of(&secret).into();
        held.secret = secret;
        self.republish(&mut inner);
        drop(inner);
        tokens_event(hub, &window, alias, &reference, &value);
    }
}
