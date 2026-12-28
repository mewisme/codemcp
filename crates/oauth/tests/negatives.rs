#![allow(missing_docs)]
mod common;
use codemcp_oauth::*;
use common::*;
use std::sync::{Arc, Barrier};

async fn expect_page(h: &Harness, client: &str, redirect: Option<&str>) {
    let mut p = params(client, CB);
    p.redirect_uri = redirect.map(str::to_owned);
    match h.server.begin_authorization(p, binding()).await {
        Err(AuthorizeError::Page { .. }) => {}
        other => panic!("{redirect:?} must be a page error, got {other:?}"),
    }
    assert!(
        h.server.pending().is_empty(),
        "{redirect:?} created a pending consent"
    );
}

#[tokio::test]
async fn bad_redirect_uris_never_redirect() {
    let h = harness();
    let bad = [
        "https://client.example/cb2",
        "https://client.example/CB",
        "https://client.example/cb/",
        "https://evil.example/cb",
        "https://client.example.evil.com/cb",
        "https://client.example/*",
        "https://*.example/cb",
        "https://client.example@evil.com/cb",
        "https://user:pw@client.example/cb",
        "https://client.example/cb#frag",
        "https://client.example/cb#",
        "javascript:alert(1)",
        "http://client.example/cb",
        "http://127.0.0.1:99/other",
        "http://localhost:9/cb",
        "http://[::1]:9/cb",
        "https://client.example:8443/cb",
        "custom://app/cb",
        "data:text/html,x",
        "",
        " https://client.example/cb",
        "https://client.example/cb\n",
        "https://client.example\\@evil.com/cb",
        "//evil.example/cb",
        "/cb",
    ];
    for r in bad {
        expect_page(&h, CIMD, Some(r)).await;
    }
    expect_page(&h, CIMD, None).await;
    // loopback http with a port may not stand in for a non-loopback registration
    h.resolver.put(meta(CIMD, &[CB]));
    expect_page(&h, CIMD, Some("http://127.0.0.1:5000/cb")).await;
    // unknown / malformed clients
    expect_page(&h, "cm_dcr_00000000000000000000000000000000", Some(CB)).await;
    expect_page(&h, "https://unknown.example/c.json", Some(CB)).await;
    expect_page(&h, "http://client.example/oauth/client.json", Some(CB)).await;
    expect_page(&h, "https://client.example/", Some(CB)).await;
    expect_page(&h, "https://client.example/a/../client.json", Some(CB)).await;
    expect_page(&h, "https://client.example/c.json#x", Some(CB)).await;
    expect_page(&h, "https://u@client.example/c.json", Some(CB)).await;
    let mut p = params(CIMD, CB);
    p.client_id = None;
    assert!(matches!(
        h.server.begin_authorization(p, binding()).await,
        Err(AuthorizeError::Page { .. })
    ));
}

#[tokio::test]
async fn cimd_resolver_output_is_not_trusted_blindly() {
    let h = harness();
    let mut m = meta(CIMD, &[CB]);
    m.client_id = "https://other.example/x.json".into();
    h.resolver.put(m);
    h.resolver.docs.lock().unwrap().insert(
        CIMD.into(),
        Ok(ClientMeta {
            client_id: "https://other.example/x.json".into(),
            ..meta(CIMD, &[CB])
        }),
    );
    expect_page(&h, CIMD, Some(CB)).await;
    let mut m = meta(CIMD, &["javascript:alert(1)"]);
    m.client_id = CIMD.into();
    h.resolver.put(m);
    expect_page(&h, CIMD, Some("javascript:alert(1)")).await;
}

async fn expect_redirect_error(h: &Harness, p: AuthorizeParams, code: &str, state: Option<&str>) {
    match h.server.begin_authorization(p, binding()).await {
        Err(AuthorizeError::Redirect { error, url }) => {
            assert_eq!(error, code);
            assert!(url.starts_with("https://client.example/cb?"), "{url}");
            let qs = q(&url);
            assert_eq!(qs["error"], code);
            assert_eq!(qs["iss"], ISSUER);
            assert_eq!(qs.get("state").map(String::as_str), state);
            assert!(!qs.contains_key("code"));
        }
        other => panic!("expected redirect error {code}, got {other:?}"),
    }
    assert!(h.server.pending().is_empty());
}

#[tokio::test]
async fn invalid_requests_redirect_with_state_and_iss() {
    let h = harness();
    let mut p = params(CIMD, CB);
    p.code_challenge_method = Some("plain".into());
    expect_redirect_error(&h, p, "invalid_request", Some("st4te")).await;
    let mut p = params(CIMD, CB);
    p.code_challenge_method = None;
    expect_redirect_error(&h, p, "invalid_request", Some("st4te")).await;
    let mut p = params(CIMD, CB);
    p.code_challenge = None;
    expect_redirect_error(&h, p, "invalid_request", Some("st4te")).await;
    let mut p = params(CIMD, CB);
    p.code_challenge = Some("short".into());
    expect_redirect_error(&h, p, "invalid_request", Some("st4te")).await;
    let mut p = params(CIMD, CB);
    p.code_challenge = Some(format!("{}!", "a".repeat(43)));
    expect_redirect_error(&h, p, "invalid_request", Some("st4te")).await;
    let mut p = params(CIMD, CB);
    p.response_type = Some("token".into());
    expect_redirect_error(&h, p, "unsupported_response_type", Some("st4te")).await;
    let mut p = params(CIMD, CB);
    p.scope = Some("read root".into());
    expect_redirect_error(&h, p, "invalid_scope", Some("st4te")).await;
    let mut p = params(CIMD, CB);
    p.resource = Some("https://mcp.example.com/other".into());
    expect_redirect_error(&h, p, "invalid_target", Some("st4te")).await;
    let mut p = params(CIMD, CB);
    p.resource = Some("https://other.example/mcp".into());
    expect_redirect_error(&h, p, "invalid_target", Some("st4te")).await;
    let mut p = params(CIMD, CB);
    p.state = Some("s".repeat(8193));
    expect_redirect_error(&h, p, "invalid_request", None).await;
    let mut p = params(CIMD, CB);
    p.state = Some("bad\nstate".into());
    expect_redirect_error(&h, p, "invalid_request", None).await;
}

#[test]
fn repeated_authorize_params_are_rejected() {
    let pairs = f(&[("client_id", "a"), ("client_id", "b")]);
    assert!(matches!(
        AuthorizeParams::from_pairs(&pairs),
        Err(AuthorizeError::Page { .. })
    ));
    let ok = AuthorizeParams::from_pairs(&f(&[
        ("client_id", "a"),
        ("unknown", "x"),
        ("scope", "read"),
    ]))
    .unwrap();
    assert_eq!(ok.client_id.as_deref(), Some("a"));
    assert_eq!(ok.scope.as_deref(), Some("read"));
}

#[tokio::test]
async fn consent_decisions_are_guarded() {
    let h = harness();
    let pc = h
        .server
        .begin_authorization(params(CIMD, CB), binding())
        .await
        .unwrap();
    let ok_d = || approve_all(&["read"]);
    assert!(matches!(
        h.server.decide(&pc.id, "", ok_d()),
        Err(OAuthError::Unauthorized)
    ));
    assert!(matches!(
        h.server.decide(&pc.id, "wrong", ok_d()),
        Err(OAuthError::Unauthorized)
    ));
    assert!(matches!(
        h.server.decide("nope", &pc.decision_token, ok_d()),
        Err(OAuthError::NotFound)
    ));
    // the id and cookie secret are not decision tokens
    assert!(h.server.decide(&pc.id, SECRET, ok_d()).is_err());
    assert!(h.server.decide(&pc.id, &pc.id, ok_d()).is_err());
    // escalation and emptiness do not consume the consent
    assert!(matches!(
        h.server
            .decide(&pc.id, &pc.decision_token, approve_all(&["read", "bogus"])),
        Err(OAuthError::InvalidScope)
    ));
    assert!(matches!(
        h.server
            .decide(&pc.id, &pc.decision_token, approve_all(&["admin"])),
        Err(OAuthError::InvalidScope)
    ));
    assert!(matches!(
        h.server
            .decide(&pc.id, &pc.decision_token, approve_all(&[])),
        Err(OAuthError::InvalidScope)
    ));
    assert_eq!(h.server.poll_browser(&pc.id, SECRET), BrowserPoll::Waiting);
    h.server
        .decide(&pc.id, &pc.decision_token, approve_all(&["read", "write"]))
        .unwrap();
    assert!(matches!(
        h.server.decide(&pc.id, &pc.decision_token, ok_d()),
        Err(OAuthError::AlreadyDecided)
    ));
    // a different browser cannot fetch the redirect, and failing does not burn it
    assert_eq!(
        h.server.poll_browser(&pc.id, "other-secret"),
        BrowserPoll::Unknown
    );
    assert_eq!(h.server.poll_browser(&pc.id, ""), BrowserPoll::Unknown);
    assert!(matches!(
        h.server.poll_browser(&pc.id, SECRET),
        BrowserPoll::Redirect(_)
    ));
    assert_eq!(h.server.poll_browser(&pc.id, SECRET), BrowserPoll::Unknown);
}

#[tokio::test]
async fn denial_redirects_with_access_denied() {
    let h = harness();
    let pc = h
        .server
        .begin_authorization(params(CIMD, CB), binding())
        .await
        .unwrap();
    let d = Decision {
        approve: false,
        scopes_granted: vec![],
        workspace: None,
    };
    h.server.decide(&pc.id, &pc.decision_token, d).unwrap();
    let BrowserPoll::Denied(u) = h.server.poll_browser(&pc.id, SECRET) else {
        panic!()
    };
    let qs = q(&u);
    assert_eq!(qs["error"], "access_denied");
    assert_eq!(qs["state"], "st4te");
    assert_eq!(qs["iss"], ISSUER);
    assert!(!qs.contains_key("code"));
    assert!(h.server.list_grants(Page::default()).is_empty());
}

#[tokio::test]
async fn expired_consent_cannot_be_approved() {
    let h = harness();
    let pc = h
        .server
        .begin_authorization(params(CIMD, CB), binding())
        .await
        .unwrap();
    h.clock.advance(120_000);
    assert!(h.server.pending().is_empty());
    assert!(matches!(
        h.server
            .decide(&pc.id, &pc.decision_token, approve_all(&["read"])),
        Err(OAuthError::Expired)
    ));
    let BrowserPoll::Expired(u) = h.server.poll_browser(&pc.id, SECRET) else {
        panic!()
    };
    let qs = q(&u);
    assert_eq!(qs["error"], "access_denied");
    assert_eq!(qs["iss"], ISSUER);
    assert_eq!(h.server.poll_browser(&pc.id, SECRET), BrowserPoll::Unknown);
}

#[tokio::test]
async fn pending_consents_are_bounded() {
    let h = harness();
    // one waiting consent per client, so the table is filled by eight different clients
    for i in 0..8 {
        let id = format!("https://client.example/c{i}.json");
        h.resolver.put(meta(&id, &[CB]));
        h.server
            .begin_authorization(params(&id, CB), binding())
            .await
            .unwrap();
    }
    assert_eq!(h.server.pending().len(), 8);
    expect_overflow(&h).await;
    h.clock.advance(121_000);
    h.server.sweep();
    assert!(h.server.pending().is_empty());
    h.server
        .begin_authorization(params(CIMD, CB), binding())
        .await
        .unwrap();
}

async fn expect_overflow(h: &Harness) {
    match h
        .server
        .begin_authorization(params(CIMD, CB), binding())
        .await
    {
        Err(AuthorizeError::Redirect { error, .. }) => assert_eq!(error, "temporarily_unavailable"),
        other => panic!("{other:?}"),
    }
}

#[tokio::test]
async fn authorization_requests_are_rate_limited_per_client() {
    let mut c = cfg();
    c.authorize_rate_per_minute = 3;
    let h = harness_with(
        c,
        Store::open_in_memory().unwrap(),
        Arc::new(ManualClock::new(1)),
    );
    for _ in 0..3 {
        let pc = h
            .server
            .begin_authorization(params(CIMD, CB), binding())
            .await
            .unwrap();
        // a client has at most one waiting consent: answer it so the next request is judged by the rate limit
        h.server.decide(&pc.id, &pc.decision_token, deny()).unwrap();
    }
    match h
        .server
        .begin_authorization(params(CIMD, CB), binding())
        .await
    {
        Err(AuthorizeError::Page { error, .. }) => assert_eq!(error, "temporarily_unavailable"),
        other => panic!("{other:?}"),
    }
    h.clock.advance(60_000);
    h.server
        .begin_authorization(params(CIMD, CB), binding())
        .await
        .unwrap();
}

#[tokio::test]
async fn token_endpoint_negatives_issue_nothing() {
    let h = harness();
    // wrong verifier
    let code = get_code(&h, params(CIMD, CB), &["read"]).await;
    let mut form = code_form(CIMD, &code, CB);
    form[3].1 = "w".repeat(43);
    assert_eq!(err(h.server.token(&form)).1, "invalid_grant");
    // the code is consumed even by a failed attempt
    assert_eq!(
        err(h.server.token(&code_form(CIMD, &code, CB))).1,
        "invalid_grant"
    );
    // short / long / bad charset verifiers
    for v in [
        "x".repeat(42),
        "x".repeat(129),
        format!("{}!", "x".repeat(50)),
    ] {
        let code = get_code(&h, params(CIMD, CB), &["read"]).await;
        let mut form = code_form(CIMD, &code, CB);
        form[3].1 = v;
        assert_eq!(err(h.server.token(&form)).1, "invalid_grant");
    }
    // wrong redirect_uri / client / resource, missing params
    let code = get_code(&h, params(CIMD, CB), &["read"]).await;
    assert_eq!(
        err(h
            .server
            .token(&code_form(CIMD, &code, "https://client.example/cb2")))
        .1,
        "invalid_grant"
    );
    let code = get_code(&h, params(CIMD, CB), &["read"]).await;
    assert_eq!(
        err(h.server.token(&code_form("cm_dcr_zz", &code, CB))).1,
        "invalid_grant"
    );
    let code = get_code(&h, params(CIMD, CB), &["read"]).await;
    let mut form = code_form(CIMD, &code, CB);
    form[5].1 = "https://other.example/mcp".into();
    assert_eq!(err(h.server.token(&form)).1, "invalid_target");
    let code = get_code(&h, params(CIMD, CB), &["read"]).await;
    let mut form = code_form(CIMD, &code, CB);
    form.remove(3);
    assert_eq!(err(h.server.token(&form)).1, "invalid_request");
    // unknown code, garbage code, grant types, duplicates
    assert_eq!(
        err(h.server.token(&code_form(CIMD, "cm_ac_nope", CB))).1,
        "invalid_grant"
    );
    assert_eq!(
        err(h
            .server
            .token(&f(&[("grant_type", "password"), ("client_id", CIMD)])))
        .1,
        "unsupported_grant_type"
    );
    assert_eq!(
        err(h.server.token(&f(&[("client_id", CIMD)]))).1,
        "invalid_request"
    );
    assert_eq!(
        err(h.server.token(&f(&[("grant_type", "authorization_code")]))).1,
        "invalid_request"
    );
    let dup = f(&[
        ("grant_type", "refresh_token"),
        ("grant_type", "refresh_token"),
        ("client_id", CIMD),
    ]);
    assert_eq!(err(h.server.token(&dup)).1, "invalid_request");
    assert!(
        h.server.list_grants(Page::default()).is_empty(),
        "no grant may exist after failures"
    );
}

#[tokio::test]
async fn expired_code_is_rejected() {
    let h = harness();
    let code = get_code(&h, params(CIMD, CB), &["read"]).await;
    h.clock.advance(60_000);
    assert_eq!(
        err(h.server.token(&code_form(CIMD, &code, CB))).1,
        "invalid_grant"
    );
    assert!(h.server.list_grants(Page::default()).is_empty());
}

#[tokio::test]
async fn code_reuse_revokes_the_grant() {
    let h = harness();
    let code = get_code(&h, params(CIMD, CB), &["read"]).await;
    let t = ok(h.server.token(&code_form(CIMD, &code, CB)));
    let at = t["access_token"].as_str().unwrap();
    assert!(h.server.verify_access_token(at, None).is_ok());
    assert_eq!(
        err(h.server.token(&code_form(CIMD, &code, CB))).1,
        "invalid_grant"
    );
    assert_eq!(
        h.server.verify_access_token(at, None),
        Err(VerifyError::Revoked)
    );
    let r = f(&[
        ("grant_type", "refresh_token"),
        ("client_id", CIMD),
        ("refresh_token", t["refresh_token"].as_str().unwrap()),
    ]);
    assert_eq!(err(h.server.token(&r)).1, "invalid_grant");
    assert_eq!(
        h.server.list_grants(Page::default())[0].status,
        GrantStatus::Revoked
    );
}

#[tokio::test]
async fn concurrent_code_redemption_has_exactly_one_winner() {
    let h = harness();
    let code = get_code(&h, params(CIMD, CB), &["read"]).await;
    let barrier = Arc::new(Barrier::new(16));
    let results: Vec<TokenResult> = std::thread::scope(|s| {
        let hs: Vec<_> = (0..16)
            .map(|_| {
                let server = h.server.clone();
                let b = barrier.clone();
                let form = code_form(CIMD, &code, CB);
                s.spawn(move || {
                    b.wait();
                    server.token(&form)
                })
            })
            .collect();
        hs.into_iter().map(|j| j.join().unwrap()).collect()
    });
    let wins = results
        .iter()
        .filter(|r| matches!(r, TokenResult::Ok(_)))
        .count();
    assert_eq!(wins, 1);
    for r in results
        .iter()
        .filter(|r| matches!(r, TokenResult::Err { .. }))
    {
        assert!(matches!(r, TokenResult::Err { body, .. } if body["error"] == "invalid_grant"));
    }
}

#[tokio::test]
async fn token_endpoint_is_rate_limited() {
    let mut c = cfg();
    c.token_rate_per_minute = 5;
    let h = harness_with(
        c,
        Store::open_in_memory().unwrap(),
        Arc::new(ManualClock::new(1)),
    );
    let form = f(&[
        ("grant_type", "refresh_token"),
        ("client_id", CIMD),
        ("refresh_token", "cm_rt_x"),
    ]);
    for _ in 0..5 {
        assert_eq!(err(h.server.token_with_remote(&form, "1.2.3.4")).0, 400);
    }
    let (status, e) = err(h.server.token_with_remote(&form, "1.2.3.4"));
    assert_eq!((status, e.as_str()), (429, "slow_down"));
    assert_eq!(
        err(h.server.token_with_remote(&form, "5.6.7.8")).0,
        400,
        "other remotes unaffected"
    );
    h.clock.advance(60_000);
    assert_eq!(err(h.server.token_with_remote(&form, "1.2.3.4")).0, 400);
}

#[tokio::test]
async fn revocation_is_immediate() {
    let h = harness();
    let t = tokens(&h, &["read"]).await;
    let at = t["access_token"].as_str().unwrap();
    let rt = t["refresh_token"].as_str().unwrap();
    // unknown tokens are fine
    h.server.revoke(&f(&[("token", "cm_at_unknown")])).unwrap();
    assert!(h.server.revoke(&f(&[])).is_err());
    // revoking the access token leaves the refresh token usable
    h.server.revoke(&f(&[("token", at)])).unwrap();
    assert_eq!(
        h.server.verify_access_token(at, None),
        Err(VerifyError::Revoked)
    );
    // another client cannot revoke it
    h.server
        .revoke(&f(&[("token", rt), ("client_id", "cm_dcr_other")]))
        .unwrap();
    let r = f(&[
        ("grant_type", "refresh_token"),
        ("client_id", CIMD),
        ("refresh_token", rt),
    ]);
    let t2 = ok(h.server.token(&r));
    let at2 = t2["access_token"].as_str().unwrap();
    // revoking the refresh token kills the grant and its access tokens
    h.server
        .revoke(&f(&[("token", t2["refresh_token"].as_str().unwrap())]))
        .unwrap();
    assert_eq!(
        h.server.verify_access_token(at2, None),
        Err(VerifyError::Revoked)
    );

    let t3 = tokens(&h, &["read"]).await;
    let gid = h
        .server
        .list_grants(Page::default())
        .into_iter()
        .find(|g| g.status == GrantStatus::Active)
        .unwrap()
        .id;
    assert!(h.server.revoke_grant(&gid).unwrap());
    assert!(!h.server.revoke_grant(&gid).unwrap());
    assert_eq!(
        h.server
            .verify_access_token(t3["access_token"].as_str().unwrap(), None),
        Err(VerifyError::Revoked)
    );

    let t4 = tokens(&h, &["read"]).await;
    let t5 = tokens(&h, &["read"]).await;
    assert_eq!(h.server.revoke_all().unwrap(), 2);
    for t in [t4, t5] {
        assert_eq!(
            h.server
                .verify_access_token(t["access_token"].as_str().unwrap(), None),
            Err(VerifyError::Revoked)
        );
    }
}

#[tokio::test]
async fn deleting_revoked_grant_forgets_history_without_restoring_any_access() {
    let h = harness();
    let active = tokens(&h, &["read"]).await;
    let revoked = tokens(&h, &["read"]).await;
    let active_token = active["access_token"].as_str().unwrap();
    let revoked_token = revoked["access_token"].as_str().unwrap();
    let active_id = h
        .server
        .verify_access_token(active_token, None)
        .unwrap()
        .grant_id;
    let revoked_id = h
        .server
        .verify_access_token(revoked_token, None)
        .unwrap()
        .grant_id;

    assert!(!h.server.delete_revoked_grant(&active_id));
    assert!(h.server.verify_access_token(active_token, None).is_ok());
    assert!(h.server.revoke_grant(&revoked_id).unwrap());
    assert!(h.server.delete_revoked_grant(&revoked_id));
    assert!(!h.server.delete_revoked_grant(&revoked_id));
    assert!(
        h.server
            .list_grants(Page::default())
            .iter()
            .all(|g| g.id != revoked_id)
    );
    assert!(h.server.verify_access_token(revoked_token, None).is_err());
    assert!(h.server.verify_access_token(active_token, None).is_ok());
}

#[tokio::test]
async fn revoke_all_kills_unredeemed_codes() {
    let h = harness();
    let code = get_code(&h, params(CIMD, CB), &["read"]).await;
    h.server.revoke_all().unwrap();
    assert_eq!(
        err(h.server.token(&code_form(CIMD, &code, CB))).1,
        "invalid_grant"
    );
}

/// Makes the database refuse to record a revocation (as a full disk would) until the returned guard is called.
fn refuse_revocations(path: &std::path::Path) -> impl FnOnce() {
    let other = rusqlite::Connection::open(path).unwrap();
    other
        .execute_batch(
            "CREATE TRIGGER full BEFORE UPDATE OF revoked_ms ON grants
             BEGIN SELECT RAISE(ABORT, 'disk full'); END;",
        )
        .unwrap();
    move || other.execute_batch("DROP TRIGGER full").unwrap()
}

#[tokio::test]
async fn a_revocation_the_database_refuses_is_reported_and_in_force() {
    let path = temp_db("refused");
    let clock = Arc::new(ManualClock::new(5_000_000));
    let h = harness_with(cfg(), Store::open(&path).unwrap(), clock.clone());
    let access = |t: &serde_json::Value| t["access_token"].as_str().unwrap().to_owned();
    let refresh = |h: &Harness, t: &serde_json::Value| {
        h.server.token(&f(&[
            ("grant_type", "refresh_token"),
            ("client_id", CIMD),
            ("refresh_token", t["refresh_token"].as_str().unwrap()),
        ]))
    };
    let one = tokens(&h, &["read"]).await;
    let other = tokens(&h, &["read"]).await;
    let id = h
        .server
        .verify_access_token(&access(&one), None)
        .unwrap()
        .grant_id;

    let recover = refuse_revocations(&path);
    assert!(h.server.revoke_grant(&id).is_err());
    assert_eq!(
        h.server.verify_access_token(&access(&one), None),
        Err(VerifyError::Revoked)
    );
    assert_eq!(err(refresh(&h, &one)).1, "invalid_grant");
    let shown = |h: &Harness| {
        h.server
            .list_grants(Page::default())
            .into_iter()
            .find(|g| g.id == id)
            .unwrap()
            .status
    };
    assert_eq!(shown(&h), GrantStatus::Revoked);
    assert!(h.server.verify_access_token(&access(&other), None).is_ok());

    assert!(h.server.revoke_all().is_err());
    assert_eq!(
        h.server.verify_access_token(&access(&other), None),
        Err(VerifyError::Revoked)
    );
    clock.advance(1);
    let later = tokens(&h, &["read"]).await;
    assert!(
        h.server.verify_access_token(&access(&later), None).is_ok(),
        "a client approved afterwards works"
    );

    // Once the database accepts writes again the next sweep records them, so a restart keeps them.
    recover();
    h.server.sweep();
    let again = harness_with(cfg(), Store::open(&path).unwrap(), clock);
    for t in [&one, &other] {
        assert_eq!(
            again.server.verify_access_token(&access(t), None),
            Err(VerifyError::Revoked)
        );
    }
    assert!(
        again
            .server
            .verify_access_token(&access(&later), None)
            .is_ok()
    );
}

#[tokio::test]
async fn an_owner_client_the_database_cannot_delete_is_refused_all_the_same() {
    let path = temp_db("refused-client");
    let h = harness_with(
        cfg(),
        Store::open(&path).unwrap(),
        Arc::new(ManualClock::new(5_000_000)),
    );
    let created = h
        .server
        .create_static_client("Connector", &[CB.to_owned()])
        .unwrap();
    let id = created.client.client_id;
    let code = get_code(&h, params(&id, CB), &["read"]).await;
    let mut form = code_form(&id, &code, CB);
    form.push(("client_secret".to_owned(), created.client_secret));
    let t = ok(h.server.token(&form));
    let access = t["access_token"].as_str().unwrap();
    assert!(h.server.verify_access_token(access, None).is_ok());

    let _recover = refuse_revocations(&path);
    assert!(h.server.delete_static_client(&id).is_err());
    assert_eq!(
        h.server.verify_access_token(access, None),
        Err(VerifyError::Revoked)
    );
    assert!(
        h.server
            .begin_authorization(params(&id, CB), binding())
            .await
            .is_err()
    );
}

#[tokio::test]
async fn each_pending_consent_has_its_own_code() {
    let h = harness();
    let first = h
        .server
        .begin_authorization(params(CIMD, CB), binding())
        .await
        .unwrap();
    let other = "https://other.example/client.json";
    h.resolver.put(meta(other, &[CB]));
    let second = h
        .server
        .begin_authorization(params(other, CB), binding())
        .await
        .unwrap();
    let shown = h.server.pending();
    let code = |id: &str| shown.iter().find(|p| p.id == id).unwrap().code.clone();
    assert_eq!(code(&first.id), consent_code(&first.id));
    assert_ne!(code(&first.id), code(&second.id));
    assert_eq!(code(&first.id).len(), 9);
}

#[tokio::test]
async fn restart_keeps_grants_and_revocations_but_not_pending_or_codes() {
    let path = temp_db("restart");
    let clock = Arc::new(ManualClock::new(5_000_000));
    let (t, pending_id, pending_token, stale_code, revoked_at);
    {
        let h = harness_with(cfg(), Store::open(&path).unwrap(), clock.clone());
        t = tokens(&h, &["read"]).await;
        let t_revoked = tokens(&h, &["read"]).await;
        let gid = h
            .server
            .verify_access_token(t_revoked["access_token"].as_str().unwrap(), None)
            .unwrap()
            .grant_id;
        assert!(h.server.revoke_grant(&gid).unwrap());
        revoked_at = t_revoked["access_token"].as_str().unwrap().to_owned();
        stale_code = get_code(&h, params(CIMD, CB), &["read"]).await;
        let pc = h
            .server
            .begin_authorization(params(CIMD, CB), binding())
            .await
            .unwrap();
        pending_id = pc.id;
        pending_token = pc.decision_token;
    }
    let h = harness_with(cfg(), Store::open(&path).unwrap(), clock);
    assert!(!h.store.issuer_changed());
    assert!(
        h.server
            .verify_access_token(t["access_token"].as_str().unwrap(), Some("read"))
            .is_ok()
    );
    assert_eq!(
        h.server.verify_access_token(&revoked_at, None),
        Err(VerifyError::Revoked)
    );
    let r = f(&[
        ("grant_type", "refresh_token"),
        ("client_id", CIMD),
        ("refresh_token", t["refresh_token"].as_str().unwrap()),
    ]);
    assert!(matches!(h.server.token(&r), TokenResult::Ok(_)));
    assert!(h.server.pending().is_empty());
    assert!(matches!(
        h.server
            .decide(&pending_id, &pending_token, approve_all(&["read"])),
        Err(OAuthError::NotFound)
    ));
    assert_eq!(
        h.server.poll_browser(&pending_id, SECRET),
        BrowserPoll::Unknown
    );
    assert_eq!(
        err(h.server.token(&code_form(CIMD, &stale_code, CB))).1,
        "invalid_grant"
    );
    let _ = std::fs::remove_dir_all(path.parent().unwrap());
}

#[tokio::test]
async fn tokens_of_another_issuer_never_verify() {
    let path = temp_db("issuer");
    let clock = Arc::new(ManualClock::new(5_000_000));
    let at;
    let rt;
    {
        let h = harness_with(cfg(), Store::open(&path).unwrap(), clock.clone());
        let t = tokens(&h, &["read"]).await;
        at = t["access_token"].as_str().unwrap().to_owned();
        rt = t["refresh_token"].as_str().unwrap().to_owned();
    }
    let mut c = IssuerConfig::new(
        "https://other.trycloudflare.com",
        "https://other.trycloudflare.com/mcp",
    );
    c.enable_cimd = true;
    let h = harness_with(c, Store::open(&path).unwrap(), clock.clone());
    assert!(h.store.issuer_changed());
    assert_eq!(
        h.server.verify_access_token(&at, None),
        Err(VerifyError::WrongAudience)
    );
    let r = f(&[
        ("grant_type", "refresh_token"),
        ("client_id", CIMD),
        ("refresh_token", &rt),
    ]);
    assert_eq!(err(h.server.token(&r)).1, "invalid_grant");
    assert_eq!(h.server.invalidate_all_for_issuer_change().len(), 1);
    assert!(!h.store.issuer_changed());
    assert_eq!(
        h.server.verify_access_token(&at, None),
        Err(VerifyError::Revoked)
    );
    drop(h);
    let h = harness_with(
        IssuerConfig::new(
            "https://other.trycloudflare.com",
            "https://other.trycloudflare.com/mcp",
        ),
        Store::open(&path).unwrap(),
        clock,
    );
    assert!(!h.store.issuer_changed(), "issuer adopted");
    let _ = std::fs::remove_dir_all(path.parent().unwrap());
}

#[test]
fn config_validation() {
    let ok = |c: IssuerConfig| c.validate().is_ok();
    assert!(ok(cfg()));
    let mut c = cfg();
    c.issuer = "https://mcp.example.com/".into();
    assert!(!ok(c));
    let mut c = cfg();
    c.resource = "https://mcp.example.com/mcp/".into();
    assert!(!ok(c));
    let mut c = cfg();
    c.issuer = "http://mcp.example.com".into();
    c.resource = "http://mcp.example.com/mcp".into();
    assert!(!ok(c));
    let mut c = cfg();
    c.allow_loopback_http = true;
    assert!(!ok(c), "loopback flag on a public host");
    let mut c = IssuerConfig::new("http://127.0.0.1:8080", "http://127.0.0.1:8080/mcp");
    assert!(!ok(c.clone()));
    c.allow_loopback_http = true;
    assert!(ok(c));
    assert!(!ok(IssuerConfig::new(
        "https://a.example",
        "https://b.example/mcp"
    )));
    assert!(!ok(IssuerConfig::new(
        "https://a.example?x=1",
        "https://a.example/mcp"
    )));
    assert!(!ok(IssuerConfig::new(
        "https://a.example",
        "https://a.example/mcp#f"
    )));
    assert!(!ok(IssuerConfig::new(
        "https://A.example",
        "https://A.example/mcp"
    )));
    assert!(!ok(IssuerConfig::new(
        "https://u@a.example",
        "https://u@a.example/mcp"
    )));
    let mut c = cfg();
    c.scopes_supported.clear();
    assert!(!ok(c));
    let mut c = cfg();
    c.scopes_supported = vec!["a b".into()];
    assert!(!ok(c));
    let mut c = cfg();
    c.access_token_ttl_ms = 0;
    assert!(!ok(c));
    let r = Arc::new(FakeResolver::default());
    let mut c = cfg();
    c.issuer = "ftp://x".into();
    assert!(
        OAuthServer::new(
            c,
            Store::open_in_memory().unwrap(),
            Arc::new(ManualClock::new(0)),
            r
        )
        .is_err()
    );
}

// ---- garbage input ---------------------------------------------------------------------------

struct Rng(u64);
impl Rng {
    fn next(&mut self) -> u64 {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        self.0
    }
    fn string(&mut self) -> String {
        const POOL: &[char] = &[
            'a', 'Z', '0', '-', '_', '.', '~', ' ', '%', '&', '=', '?', '#', '/', ':', '@', '\\',
            '*', '\0', '\n', '\u{202e}', '€', '😀', '"', '<',
        ];
        let len = match self.next() % 5 {
            0 => 0,
            1 => 1 + (self.next() % 8) as usize,
            2 => 40 + (self.next() % 60) as usize,
            3 => 3000,
            _ => 70_000,
        };
        (0..len)
            .map(|_| POOL[(self.next() % POOL.len() as u64) as usize])
            .collect()
    }
    fn pick(&mut self, n: u64) -> bool {
        let r = self.next() % n;
        r == 0
    }
    fn opt(&mut self) -> Option<String> {
        let r = self.next() % 4;
        (r != 0).then(|| self.string())
    }
}

#[tokio::test]
async fn garbage_input_never_panics() {
    let h = harness();
    let mut rng = Rng(0x9e37_79b9_7f4a_7c15);
    let pc = h
        .server
        .begin_authorization(params(CIMD, CB), binding())
        .await
        .unwrap();
    for _ in 0..150 {
        let p = AuthorizeParams {
            response_type: rng.opt(),
            client_id: if rng.pick(3) {
                Some(CIMD.into())
            } else {
                rng.opt()
            },
            redirect_uri: if rng.pick(3) {
                Some(CB.into())
            } else {
                rng.opt()
            },
            code_challenge: rng.opt(),
            code_challenge_method: rng.opt(),
            state: rng.opt(),
            scope: rng.opt(),
            resource: rng.opt(),
            request_origin: rng.opt(),
            remote: None,
        };
        let _ = h
            .server
            .begin_authorization(
                p,
                BrowserBinding {
                    secret_hash: rng.string(),
                },
            )
            .await;
        let form: Vec<(String, String)> = (0..(rng.next() % 8))
            .map(|_| {
                let k = [
                    "grant_type",
                    "client_id",
                    "code",
                    "code_verifier",
                    "redirect_uri",
                    "refresh_token",
                    "scope",
                    "resource",
                    "token",
                ][(rng.next() % 9) as usize];
                (k.to_owned(), rng.string())
            })
            .collect();
        let _ = h.server.token_with_remote(&form, &rng.string());
        let _ = h.server.revoke(&form);
        let _ = h
            .server
            .verify_access_token(&rng.string(), rng.opt().as_deref());
        let _ = h.server.poll_browser(&rng.string(), &rng.string());
        let _ = h
            .server
            .decide(&rng.string(), &rng.string(), approve_all(&["read"]));
        let _ = h.server.register_client(serde_json::json!({"redirect_uris": [rng.string()], "client_name": rng.string(), "scope": rng.string(), "grant_types": [rng.string()]}), &rng.string()).await;
        let _ = redirect_matches(&[rng.string()], &rng.string());
        let _ = validate_redirect_uri(&rng.string());
        let _ = parse_cimd_document(
            &rng.string(),
            &serde_json::json!({"client_id": rng.string(), "redirect_uris": [rng.string()]}),
        );
        h.clock.advance(1000);
        h.server.sweep();
    }
    let _ = (pc.id, pc.decision_token);
}
