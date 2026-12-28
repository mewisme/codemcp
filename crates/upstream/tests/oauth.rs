//! Authorization against the mock authorization server (G04-02, G04-04).

mod common;

use std::sync::Arc;

use codemcp_upstream::oauth::{OAuthConfig, OAuthSession, Tokens, begin, refresh, revoke};
use codemcp_upstream::testing::{FakeHttp, Quirk};
use codemcp_upstream::{CancellationToken, Connection, TransportSpec, UpstreamError};
use common::*;

const REDIRECT: &str = "http://127.0.0.1:3000/callback";

fn config() -> OAuthConfig {
    OAuthConfig {
        allow_loopback_http: true,
        ..OAuthConfig::default()
    }
}

fn spec(url: &str) -> TransportSpec {
    TransportSpec::Http {
        url: url.into(),
        headers: Vec::new(),
        allow_loopback_http: true,
        allow_private_network: false,
    }
}

async fn start(quirk: Quirk) -> FakeHttp {
    FakeHttp::start_protected(quirk).await.unwrap()
}

async fn authorize(server: &FakeHttp) -> Tokens {
    let pending = begin(&server.url, &config(), REDIRECT).await.unwrap();
    let callback = server
        .auth()
        .unwrap()
        .authorize(pending.authorize_url())
        .unwrap();
    pending
        .complete(&callback.state, &callback.code, Some(&callback.iss))
        .await
        .unwrap()
}

async fn connect(server: &FakeHttp, session: &OAuthSession) -> Result<Connection, UpstreamError> {
    Connection::connect_with_tokens(spec(&server.url), limits(), Arc::new(session.clone())).await
}

async fn echo(connection: &Connection) -> Result<(), UpstreamError> {
    connection
        .call_tool("echo", Default::default(), CancellationToken::new())
        .await
        .map(drop)
}

fn count(server: &FakeHttp, rpc: &str) -> usize {
    server.methods().iter().filter(|m| *m == rpc).count()
}

fn grants(server: &FakeHttp, grant: &str) -> usize {
    let grant = format!("grant_type={grant}");
    server
        .requests()
        .iter()
        .filter(|r| r.raw.contains(&grant))
        .count()
}

#[tokio::test]
async fn authorization_binds_resource_pkce_and_client_and_the_token_is_used() {
    let server = start(Quirk::None).await;
    let error = Connection::connect(spec(&server.url), limits())
        .await
        .unwrap_err();
    let UpstreamError::AuthRequired {
        www_authenticate, ..
    } = error
    else {
        panic!("{error:?}");
    };
    let mut config = config();
    config.challenge = www_authenticate;
    let pending = begin(&server.url, &config, REDIRECT).await.unwrap();
    let url = pending.authorize_url();
    for expected in ["code_challenge_method=S256", "resource=", "offline_access"] {
        assert!(url.contains(expected), "{url}");
    }
    let callback = server.auth().unwrap().authorize(url).unwrap();
    let tokens = pending
        .complete(&callback.state, &callback.code, Some(&callback.iss))
        .await
        .unwrap();
    assert_eq!(tokens.issuer(), server.auth().unwrap().issuer());
    assert!(tokens.can_refresh() && tokens.expires_at().is_some());
    let debug = format!("{tokens:?}");
    assert!(
        !debug.contains("access-") && !debug.contains("refresh-"),
        "{debug}"
    );
    let stored = serde_json::to_string(&tokens).unwrap();
    assert_eq!(serde_json::from_str::<Tokens>(&stored).unwrap(), tokens);

    let session = OAuthSession::new(tokens, &server.url, config).unwrap();
    let connection = connect(&server, &session).await.unwrap();
    echo(&connection).await.unwrap();
}

#[tokio::test]
async fn callbacks_with_a_wrong_state_issuer_or_code_are_refused() {
    let server = start(Quirk::None).await;
    let auth = server.auth().unwrap();

    let pending = begin(&server.url, &config(), REDIRECT).await.unwrap();
    let callback = auth.authorize(pending.authorize_url()).unwrap();
    let error = pending
        .complete("forged", &callback.code, Some(&callback.iss))
        .await
        .unwrap_err();
    assert!(matches!(error, UpstreamError::Blocked(_)), "{error:?}");
    assert_eq!(grants(&server, "authorization_code"), 0);
    // The forged callback did not consume the flow; the real one works once.
    pending
        .complete(&callback.state, &callback.code, Some(&callback.iss))
        .await
        .unwrap();
    let error = pending
        .complete(&callback.state, &callback.code, Some(&callback.iss))
        .await
        .unwrap_err();
    assert!(matches!(error, UpstreamError::Blocked(_)), "{error:?}");

    for iss in [Some("https://evil.example"), None] {
        let pending = begin(&server.url, &config(), REDIRECT).await.unwrap();
        let callback = auth.authorize(pending.authorize_url()).unwrap();
        let error = pending
            .complete(&callback.state, &callback.code, iss)
            .await
            .unwrap_err();
        assert!(matches!(error, UpstreamError::Protocol(_)), "{error:?}");
    }
    // The code never reached the token endpoint for those.
    assert_eq!(grants(&server, "authorization_code"), 1);

    // A code injected from another flow fails PKCE.
    let first = begin(&server.url, &config(), REDIRECT).await.unwrap();
    let second = begin(&server.url, &config(), REDIRECT).await.unwrap();
    let victim = auth.authorize(first.authorize_url()).unwrap();
    let error = second
        .complete(second.state(), &victim.code, Some(&victim.iss))
        .await
        .unwrap_err();
    assert!(!error.to_string().contains(&victim.code), "{error}");

    // The redirect URI is bound at the start.
    let pending = begin(&server.url, &config(), REDIRECT).await.unwrap();
    let elsewhere = pending
        .authorize_url()
        .replace("%3A3000%2Fcallback", "%3A4000%2Fcallback");
    let callback = auth.authorize(&elsewhere).unwrap();
    pending
        .complete(&callback.state, &callback.code, Some(&callback.iss))
        .await
        .unwrap_err();

    for bad in ["http://evil.example/cb", "javascript:alert(1)", "not a uri"] {
        let error = begin(&server.url, &config(), bad).await.unwrap_err();
        assert!(matches!(error, UpstreamError::Blocked(_)), "{bad}");
    }
}

#[tokio::test]
async fn untrustworthy_metadata_stops_before_any_registration_or_token_request() {
    for quirk in [
        Quirk::NoResourceMetadata,
        Quirk::NoMetadata,
        Quirk::IssuerMismatch,
        Quirk::ResourceMismatch,
        Quirk::NoPkce,
        Quirk::PrivateAuthorizationServer,
        Quirk::PlainTokenEndpoint,
        Quirk::ScriptAuthorizationEndpoint,
    ] {
        let server = start(quirk).await;
        let result = begin(&server.url, &config(), REDIRECT).await;
        assert!(result.is_err(), "{quirk:?}");
        assert!(
            server
                .requests()
                .iter()
                .all(|r| !["/register", "/token", "/authorize"].contains(&r.path.as_str())),
            "{quirk:?}"
        );
    }
}

#[tokio::test]
async fn a_token_endpoint_redirect_is_not_followed() {
    let server = start(Quirk::RedirectingToken).await;
    let pending = begin(&server.url, &config(), REDIRECT).await.unwrap();
    let callback = server
        .auth()
        .unwrap()
        .authorize(pending.authorize_url())
        .unwrap();
    pending
        .complete(&callback.state, &callback.code, Some(&callback.iss))
        .await
        .unwrap_err();
    assert!(server.requests().iter().all(|r| r.path != "/token2"));
}

#[tokio::test]
async fn a_revoked_token_fails_the_call_once_and_the_next_one_refreshes_first() {
    let server = start(Quirk::None).await;
    let session = OAuthSession::new(authorize(&server).await, &server.url, config()).unwrap();
    let updates = session.updates();
    let connection = connect(&server, &session).await.unwrap();

    server.auth().unwrap().revoke_access();
    let error = echo(&connection).await.unwrap_err();
    assert!(
        matches!(error, UpstreamError::AuthRequired { .. }),
        "{error:?}"
    );
    assert_eq!(count(&server, "tools/call"), 1);
    assert_eq!(grants(&server, "refresh_token"), 0);

    echo(&connection).await.unwrap();
    assert_eq!(count(&server, "tools/call"), 2);
    assert_eq!(grants(&server, "refresh_token"), 1);
    assert!(updates.has_changed().unwrap());

    // Refresh is gone too: nothing is sent once the session knows.
    server.auth().unwrap().revoke_all();
    echo(&connection).await.unwrap_err();
    let error = echo(&connection).await.unwrap_err();
    assert!(
        matches!(error, UpstreamError::AuthRequired { .. }),
        "{error:?}"
    );
    assert_eq!(count(&server, "tools/call"), 3);
    echo(&connection).await.unwrap_err();
    assert_eq!(grants(&server, "refresh_token"), 2);
}

#[tokio::test]
async fn a_refused_token_recovers_once_until_a_call_proves_the_new_one() {
    let server = start(Quirk::None).await;
    let session = OAuthSession::new(authorize(&server).await, &server.url, config()).unwrap();
    let connection = connect(&server, &session).await.unwrap();
    let refuse = async || {
        server.auth().unwrap().revoke_access();
        echo(&connection).await.unwrap_err();
    };
    refuse().await;
    assert!(session.recovers().await);
    // The listing renews the token, which the server then refuses too.
    connection.list_tools().await.unwrap();
    refuse().await;
    assert!(!session.recovers().await);

    connection.list_tools().await.unwrap();
    echo(&connection).await.unwrap();
    session.proved();
    refuse().await;
    assert!(session.recovers().await);

    server.auth().unwrap().revoke_all();
    echo(&connection).await.unwrap_err();
    assert!(!session.recovers().await);
}

#[tokio::test]
async fn expiring_tokens_are_renewed_once_for_concurrent_calls() {
    let server = start(Quirk::None).await;
    server.auth().unwrap().set_expires_in(1);
    let tokens = authorize(&server).await;
    server.auth().unwrap().set_expires_in(3600);
    let session = OAuthSession::new(tokens, &server.url, config()).unwrap();
    let connection = connect(&server, &session).await.unwrap();
    let (a, b, c) = tokio::join!(echo(&connection), echo(&connection), echo(&connection));
    assert!(a.is_ok() && b.is_ok() && c.is_ok());
    assert_eq!(grants(&server, "refresh_token"), 1);
}

#[tokio::test]
async fn tokens_never_cross_servers_or_authorization_servers() {
    let first = start(Quirk::None).await;
    let second = start(Quirk::None).await;
    let tokens = authorize(&first).await;

    let error = OAuthSession::new(tokens.clone(), &second.url, config()).unwrap_err();
    assert!(
        matches!(error, UpstreamError::AuthRequired { .. }),
        "{error:?}"
    );
    let session = OAuthSession::new(tokens.clone(), &first.url, config()).unwrap();
    let error = connect(&second, &session).await.unwrap_err();
    assert!(matches!(error, UpstreamError::Blocked(_)), "{error:?}");
    assert!(second.requests().is_empty());

    first.auth().unwrap().migrate();
    let before = grants(&first, "refresh_token");
    let error = refresh(&tokens, &config()).await.unwrap_err();
    assert!(
        matches!(error, UpstreamError::AuthRequired { .. }),
        "{error:?}"
    );
    assert_eq!(grants(&first, "refresh_token"), before);
    assert!(revoke(&tokens, &config()).await.is_err());
    assert!(first.requests().iter().all(|r| r.path != "/revoke"));
}

#[tokio::test]
async fn revocation_invalidates_both_tokens_and_stops_the_session() {
    let server = start(Quirk::None).await;
    let session = OAuthSession::new(authorize(&server).await, &server.url, config()).unwrap();
    let connection = connect(&server, &session).await.unwrap();
    assert_eq!(server.auth().unwrap().live(), (1, 1));
    assert!(session.revoke().await.unwrap());
    assert_eq!(server.auth().unwrap().live(), (0, 0));
    let error = echo(&connection).await.unwrap_err();
    assert!(
        matches!(error, UpstreamError::AuthRequired { .. }),
        "{error:?}"
    );
    assert_eq!(count(&server, "tools/call"), 0);
}
