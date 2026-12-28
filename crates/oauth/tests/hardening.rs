#![allow(missing_docs)]
//! Abuse limits, scope drift and revocation reporting.
mod common;
use codemcp_oauth::*;
use common::*;
use serde_json::json;
use std::sync::{Arc, Mutex};

fn refresh_form(client: &str, rt: &str) -> Vec<(String, String)> {
    f(&[
        ("grant_type", "refresh_token"),
        ("client_id", client),
        ("refresh_token", rt),
    ])
}

async fn tokens_with(h: &Harness, scopes: &[&str]) -> serde_json::Value {
    let mut p = params(CIMD, CB);
    p.scope = Some(scopes.join(" "));
    let code = get_code(h, p, scopes).await;
    ok(h.server.token(&code_form(CIMD, &code, CB)))
}

#[tokio::test]
async fn rfc7009_revocation_of_a_refresh_token_reports_the_grant_and_its_principal() {
    let h = harness();
    let t = tokens(&h, &["read"]).await;
    let at = t["access_token"].as_str().unwrap();
    let rt = t["refresh_token"].as_str().unwrap();
    let principal = h.server.verify_access_token(at, None).unwrap().principal;
    // an access token only revokes itself: no grant is reported
    assert_eq!(h.server.revoke(&f(&[("token", at)])).unwrap(), None);
    // unknown tokens report nothing
    assert_eq!(
        h.server.revoke(&f(&[("token", "cm_rt_unknown")])).unwrap(),
        None
    );
    let g = h.server.revoke(&f(&[("token", rt)])).unwrap().unwrap();
    assert_eq!(g.principal, principal);
    assert_eq!(g.client_id, CIMD);
    // repeating it reports nothing: the grant was already revoked
    assert_eq!(h.server.revoke(&f(&[("token", rt)])).unwrap(), None);
}

#[tokio::test]
async fn an_issuer_change_reports_every_grant_with_the_principal_it_authenticated_as() {
    let h = harness();
    let a = tokens(&h, &["read"]).await;
    let b = tokens(&h, &["read"]).await;
    let mut old: Vec<String> = [&a, &b]
        .iter()
        .map(|t| {
            h.server
                .verify_access_token(t["access_token"].as_str().unwrap(), None)
                .unwrap()
                .principal
        })
        .collect();
    old.sort();
    let h2 = harness_with(
        IssuerConfig::new("https://other.example.com", "https://other.example.com/mcp"),
        h.store.clone(),
        h.clock.clone(),
    );
    assert!(h2.store.issuer_changed());
    let mut reported: Vec<String> = h2
        .server
        .invalidate_all_for_issuer_change()
        .into_iter()
        .map(|g| g.principal)
        .collect();
    reported.sort();
    assert_eq!(reported, old, "the principals of the old issuer");
}

#[tokio::test]
async fn replayed_codes_and_refresh_tokens_notify_the_revocation_hook() {
    let h = harness();
    let seen = Arc::new(Mutex::new(Vec::<String>::new()));
    let sink = seen.clone();
    h.server
        .on_grant_revoked(move |g| sink.lock().unwrap().push(g.principal.clone()));

    // a replayed refresh token
    let t = tokens(&h, &["read"]).await;
    let principal = h
        .server
        .verify_access_token(t["access_token"].as_str().unwrap(), None)
        .unwrap()
        .principal;
    let rt = t["refresh_token"].as_str().unwrap().to_owned();
    ok(h.server.token(&refresh_form(CIMD, &rt)));
    assert_eq!(
        err(h.server.token(&refresh_form(CIMD, &rt))).1,
        "invalid_grant"
    );
    assert_eq!(*seen.lock().unwrap(), vec![principal]);

    // a replayed authorization code
    seen.lock().unwrap().clear();
    let code = get_code(&h, params(CIMD, CB), &["read"]).await;
    let first = ok(h.server.token(&code_form(CIMD, &code, CB)));
    let principal = h
        .server
        .verify_access_token(first["access_token"].as_str().unwrap(), None)
        .unwrap()
        .principal;
    assert_eq!(
        err(h.server.token(&code_form(CIMD, &code, CB))).1,
        "invalid_grant"
    );
    assert_eq!(*seen.lock().unwrap(), vec![principal]);
}

#[tokio::test]
async fn a_flood_of_distinct_keys_cannot_lock_new_clients_out_of_the_token_endpoint() {
    let h = harness();
    // far more distinct remotes than the limiter table holds
    for i in 0..5000u32 {
        let remote = format!("10.{}.{}.{}", (i >> 16) & 255, (i >> 8) & 255, i & 255);
        let form = refresh_form(CIMD, "cm_rt_x");
        assert_eq!(
            err(h.server.token_with_remote(&form, &remote)).0,
            400,
            "remote {i} must still be served"
        );
    }
    // a limit still holds for one remote, whatever client ids it invents
    for i in 0..60 {
        let form = refresh_form(&format!("https://c{i}.example/c.json"), "cm_rt_x");
        assert_eq!(err(h.server.token_with_remote(&form, "9.9.9.9")).0, 400);
    }
    let form = refresh_form("https://fresh.example/c.json", "cm_rt_x");
    assert_eq!(err(h.server.token_with_remote(&form, "9.9.9.9")).0, 429);
}

#[tokio::test]
async fn a_used_up_limit_still_lets_a_live_refresh_token_through() {
    let h = harness();
    let t = tokens(&h, &["read"]).await;
    let rt = t["refresh_token"].as_str().unwrap().to_owned();
    let flood = refresh_form(CIMD, "cm_rt_x");
    for _ in 0..60 {
        assert_eq!(err(h.server.token_with_remote(&flood, "9.9.9.9")).0, 400);
    }
    assert_eq!(err(h.server.token_with_remote(&flood, "9.9.9.9")).0, 429);
    let next = ok(h
        .server
        .token_with_remote(&refresh_form(CIMD, &rt), "9.9.9.9"));
    // a rotated token is no longer a pass
    assert_eq!(
        err(h
            .server
            .token_with_remote(&refresh_form(CIMD, &rt), "9.9.9.9"))
        .0,
        429
    );
    let rt2 = next["refresh_token"].as_str().unwrap();
    ok(h.server
        .token_with_remote(&refresh_form(CIMD, rt2), "9.9.9.9"));
}

#[tokio::test]
async fn dcr_is_limited_per_ipv6_slash_64() {
    let h = harness();
    let doc = || json!({"redirect_uris": ["https://claude.example/callback"], "client_name": "C"});
    for i in 0..10 {
        h.server
            .register_client(doc(), &format!("2001:db8:aaaa:bbbb::{i:x}"))
            .await
            .unwrap();
    }
    assert!(matches!(
        h.server
            .register_client(doc(), "2001:db8:aaaa:bbbb:ffff:ffff:ffff:ffff")
            .await,
        Err(OAuthError::RateLimited)
    ));
    h.server
        .register_client(doc(), "2001:db8:aaaa:cccc::1")
        .await
        .expect("another /64 is unaffected");
}

#[tokio::test]
async fn a_grant_never_keeps_a_scope_the_owner_stopped_offering() {
    let h = harness();
    let t = tokens_with(&h, &["read", "execute"]).await;
    let at = t["access_token"].as_str().unwrap().to_owned();
    let rt = t["refresh_token"].as_str().unwrap().to_owned();
    assert!(h.server.verify_access_token(&at, Some("execute")).is_ok());

    // the owner reconfigures to offer read only (same issuer, same database)
    let mut c = cfg();
    c.scopes_supported = vec!["read".to_owned()];
    let h2 = harness_with(c, h.store.clone(), h.clock.clone());
    assert_eq!(
        h2.server.verify_access_token(&at, Some("execute")),
        Err(VerifyError::InsufficientScope {
            needed: "execute".to_owned()
        })
    );
    assert_eq!(
        h2.server.verify_access_token(&at, None).unwrap().scopes,
        vec!["read".to_owned()]
    );
    let rotated = ok(h2.server.token(&refresh_form(CIMD, &rt)));
    assert_eq!(rotated["scope"], "read");
    let rt2 = rotated["refresh_token"].as_str().unwrap().to_owned();
    // and the narrowing is permanent for that grant: widening the offer again does not bring it back
    let rotated = ok(h.server.token(&refresh_form(CIMD, &rt2)));
    assert_eq!(rotated["scope"], "read");

    // a grant that only held a scope that is no longer offered stops working
    let t = tokens_with(&h, &["execute"]).await;
    let mut c = cfg();
    c.scopes_supported = vec!["read".to_owned()];
    let h3 = harness_with(c, h.store.clone(), h.clock.clone());
    assert_eq!(
        h3.server
            .verify_access_token(t["access_token"].as_str().unwrap(), None),
        Err(VerifyError::Invalid)
    );
    assert_eq!(
        err(h3
            .server
            .token(&refresh_form(CIMD, t["refresh_token"].as_str().unwrap())))
        .1,
        "invalid_scope"
    );
}

#[tokio::test]
async fn one_pending_consent_per_client_and_a_global_budget_of_authorize_starts() {
    let mut c = cfg();
    c.authorize_global_per_minute = 6;
    let h = harness_with(
        c,
        Store::open_in_memory().unwrap(),
        Arc::new(ManualClock::new(1_000)),
    );
    h.server
        .begin_authorization(params(CIMD, CB), binding())
        .await
        .unwrap();
    match h
        .server
        .begin_authorization(params(CIMD, CB), binding())
        .await
    {
        Err(AuthorizeError::Redirect { error, .. }) => assert_eq!(error, "temporarily_unavailable"),
        other => panic!("a second pending consent for one client: {other:?}"),
    }
    assert_eq!(h.server.pending().len(), 1);
    // five more clients fill the per-minute budget of six; the seventh start is refused
    for i in 0..5 {
        let id = format!("https://client.example/c{i}.json");
        h.resolver.put(meta(&id, &[CB]));
        h.server
            .begin_authorization(params(&id, CB), binding())
            .await
            .unwrap();
    }
    let id = "https://client.example/c-late.json";
    h.resolver.put(meta(id, &[CB]));
    assert!(
        h.server
            .begin_authorization(params(id, CB), binding())
            .await
            .is_err(),
        "a seventh start within the minute"
    );
    h.clock.advance(60_001);
    h.server
        .begin_authorization(params(id, CB), binding())
        .await
        .unwrap();
}
