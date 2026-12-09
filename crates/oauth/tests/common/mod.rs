#![allow(missing_docs, dead_code)]
//! Shared fixtures.

use codemcp_oauth::*;
use serde_json::Value;
use std::collections::HashMap;
use std::sync::{Arc, Mutex};

pub const ISSUER: &str = "https://mcp.example.com";
pub const RESOURCE: &str = "https://mcp.example.com/mcp";
pub const CIMD: &str = "https://client.example/oauth/client.json";
pub const CB: &str = "https://client.example/cb";
pub const SECRET: &str = "browser-cookie-secret";

pub fn verifier() -> String {
    "v3rifier-".repeat(6)
}

pub fn challenge() -> String {
    pkce_challenge(&verifier())
}

#[derive(Default)]
pub struct FakeResolver {
    pub docs: Mutex<HashMap<String, Result<ClientMeta, ResolveError>>>,
}

impl FakeResolver {
    pub fn put(&self, meta: ClientMeta) {
        self.docs
            .lock()
            .unwrap()
            .insert(meta.client_id.clone(), Ok(meta));
    }
}

impl ClientResolver for FakeResolver {
    fn resolve_cimd<'a>(&'a self, url: &'a str) -> BoxFuture<'a, Result<ClientMeta, ResolveError>> {
        let r = self
            .docs
            .lock()
            .unwrap()
            .get(url)
            .cloned()
            .unwrap_or(Err(ResolveError::Fetch("not found".into())));
        Box::pin(async move { r })
    }
}

pub fn meta(client_id: &str, uris: &[&str]) -> ClientMeta {
    ClientMeta {
        client_id: client_id.to_owned(),
        name: "Test Client".to_owned(),
        redirect_uris: uris.iter().map(|s| (*s).to_owned()).collect(),
        token_endpoint_auth_method: "none".to_owned(),
        logo_uri: None,
        client_uri: None,
        scope: None,
    }
}

pub struct Harness {
    pub server: Arc<OAuthServer>,
    pub clock: Arc<ManualClock>,
    pub resolver: Arc<FakeResolver>,
    pub store: Store,
}

pub fn cfg() -> IssuerConfig {
    let mut c = IssuerConfig::new(ISSUER, RESOURCE);
    // Most tests start many authorizations back to back; the global limit has its own test.
    c.authorize_global_per_minute = 100_000;
    c
}

pub fn harness() -> Harness {
    harness_with(
        cfg(),
        Store::open_in_memory().unwrap(),
        Arc::new(ManualClock::new(1_000_000)),
    )
}

pub fn harness_with(cfg: IssuerConfig, store: Store, clock: Arc<ManualClock>) -> Harness {
    let resolver = Arc::new(FakeResolver::default());
    resolver.put(meta(CIMD, &[CB, "http://127.0.0.1/cb"]));
    let server =
        Arc::new(OAuthServer::new(cfg, store.clone(), clock.clone(), resolver.clone()).unwrap());
    Harness {
        server,
        clock,
        resolver,
        store,
    }
}

pub fn params(client: &str, redirect: &str) -> AuthorizeParams {
    AuthorizeParams {
        response_type: Some("code".into()),
        client_id: Some(client.into()),
        redirect_uri: Some(redirect.into()),
        code_challenge: Some(challenge()),
        code_challenge_method: Some("S256".into()),
        state: Some("st4te".into()),
        scope: Some("read write".into()),
        resource: Some(RESOURCE.into()),
        request_origin: None,
        remote: None,
    }
}

pub fn binding() -> BrowserBinding {
    BrowserBinding::from_secret(SECRET)
}

pub fn q(url: &str) -> HashMap<String, String> {
    url::Url::parse(url)
        .unwrap()
        .query_pairs()
        .map(|(k, v)| (k.into_owned(), v.into_owned()))
        .collect()
}

pub fn f(pairs: &[(&str, &str)]) -> Vec<(String, String)> {
    pairs
        .iter()
        .map(|(k, v)| ((*k).to_owned(), (*v).to_owned()))
        .collect()
}

pub fn approve_all(scopes: &[&str]) -> Decision {
    Decision {
        approve: true,
        scopes_granted: scopes.iter().map(|s| (*s).to_owned()).collect(),
        workspace: None,
    }
}

/// begin + approve + poll; returns the authorization code.
pub async fn get_code(h: &Harness, p: AuthorizeParams, scopes: &[&str]) -> String {
    let pc = h
        .server
        .begin_authorization(p, binding())
        .await
        .expect("begin");
    h.server
        .decide(&pc.id, &pc.decision_token, approve_all(scopes))
        .expect("decide");
    match h.server.poll_browser(&pc.id, SECRET) {
        BrowserPoll::Redirect(u) => q(&u).remove("code").expect("code"),
        other => panic!("unexpected poll {other:?}"),
    }
}

pub fn code_form(client: &str, code: &str, redirect: &str) -> Vec<(String, String)> {
    f(&[
        ("grant_type", "authorization_code"),
        ("client_id", client),
        ("code", code),
        ("code_verifier", &verifier()),
        ("redirect_uri", redirect),
        ("resource", RESOURCE),
    ])
}

pub fn ok(r: TokenResult) -> Value {
    match r {
        TokenResult::Ok(v) => v,
        TokenResult::Err { status, body } => panic!("token error {status} {body}"),
    }
}

pub fn err(r: TokenResult) -> (u16, String) {
    match r {
        TokenResult::Err { status, body } => (status, body["error"].as_str().unwrap().to_owned()),
        TokenResult::Ok(v) => panic!("unexpected success {v}"),
    }
}

/// Full flow to a token pair for the CIMD client.
pub async fn tokens(h: &Harness, scopes: &[&str]) -> Value {
    let code = get_code(h, params(CIMD, CB), scopes).await;
    ok(h.server.token(&code_form(CIMD, &code, CB)))
}

pub fn temp_db(name: &str) -> std::path::PathBuf {
    let dir = std::env::temp_dir().join(format!("codemcp-oauth-{}-{name}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    dir.join("oauth.sqlite")
}

pub fn deny() -> Decision {
    Decision {
        approve: false,
        scopes_granted: vec![],
        workspace: None,
    }
}
