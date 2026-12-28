#![allow(missing_docs)]
mod common;
use codemcp_oauth::*;
use common::*;

const REDIRECT: &str = "https://gemini.example/oauth/callback";

fn secret_form(client: &str, code: &str, secret: Option<&str>) -> Vec<(String, String)> {
    let mut form = code_form(client, code, REDIRECT);
    if let Some(s) = secret {
        form.push(("client_secret".to_owned(), s.to_owned()));
    }
    form
}

#[tokio::test]
async fn owner_created_client_needs_its_secret_on_every_grant() {
    let h = harness();
    let made = h
        .server
        .create_static_client("Gemini", &[REDIRECT.to_owned()])
        .unwrap();
    let id = made.client.client_id.clone();
    assert!(id.starts_with("cm_app_"));
    assert_eq!(h.server.list_static_clients(), vec![made.client.clone()]);

    // authorization works with the registered redirect only, and shows the owner's name
    let code = get_code(&h, params(&id, REDIRECT), &["read"]).await;
    assert!(matches!(
        h.server
            .begin_authorization(params(&id, "https://evil.example/cb"), binding())
            .await,
        Err(AuthorizeError::Page { .. })
    ));

    // no secret, wrong secret: refused, and the refused attempt must not burn a valid code
    assert_eq!(
        err(h.server.token(&secret_form(&id, &code, None))),
        (401, "invalid_client".to_owned())
    );
    assert_eq!(
        err(h.server.token(&secret_form(&id, &code, Some("nope")))),
        (401, "invalid_client".to_owned())
    );
    let t = ok(h
        .server
        .token(&secret_form(&id, &code, Some(&made.client_secret))));

    // the refresh grant needs the secret as well
    let refresh = t["refresh_token"].as_str().unwrap().to_owned();
    let rform = |secret: Option<&str>| {
        let mut v = f(&[
            ("grant_type", "refresh_token"),
            ("client_id", &id),
            ("refresh_token", &refresh),
        ]);
        if let Some(s) = secret {
            v.push(("client_secret".to_owned(), s.to_owned()));
        }
        v
    };
    assert_eq!(err(h.server.token(&rform(None))).0, 401);
    let t2 = ok(h.server.token(&rform(Some(&made.client_secret))));
    assert!(
        h.server
            .verify_access_token(t2["access_token"].as_str().unwrap(), Some("read"))
            .is_ok()
    );
}

#[tokio::test]
async fn deleting_the_client_revokes_its_grants_and_unredeemed_codes() {
    let h = harness();
    let made = h
        .server
        .create_static_client("Gemini", &[REDIRECT.to_owned()])
        .unwrap();
    let id = made.client.client_id.clone();
    let code = get_code(&h, params(&id, REDIRECT), &["read"]).await;
    let t = ok(h
        .server
        .token(&secret_form(&id, &code, Some(&made.client_secret))));
    let access = t["access_token"].as_str().unwrap().to_owned();
    let pending_code = get_code(&h, params(&id, REDIRECT), &["read"]).await;

    let revoked = h.server.delete_static_client(&id).unwrap().unwrap();
    assert_eq!(revoked.len(), 1);
    assert!(h.server.verify_access_token(&access, Some("read")).is_err());
    assert!(h.server.list_static_clients().is_empty());
    assert!(h.server.delete_static_client(&id).unwrap().is_none());
    assert!(matches!(
        h.server
            .begin_authorization(params(&id, REDIRECT), binding())
            .await,
        Err(AuthorizeError::Page { .. })
    ));
    // the client no longer exists and a `cm_app_` id never falls back to a public client
    assert_eq!(
        err(h.server.token(&secret_form(&id, &pending_code, None))),
        (401, "invalid_client".to_owned())
    );
}

#[test]
fn creation_is_validated_and_secrets_are_not_stored() {
    let h = harness();
    let uri = |s: &str| vec![s.to_owned()];
    let unnamed = h.server.create_static_client("  ", &uri(REDIRECT)).unwrap();
    assert_eq!(unnamed.client.name, "Unnamed client");
    assert!(h.server.create_static_client("x", &[]).is_err());
    assert!(
        h.server
            .create_static_client("x", &uri("http://evil.example/cb"))
            .is_err()
    );
    assert!(
        h.server
            .create_static_client("x", &uri("https://*.example/cb"))
            .is_err()
    );
    let a = h
        .server
        .create_static_client("A", &[REDIRECT.to_owned(), REDIRECT.to_owned()])
        .unwrap();
    let b = h.server.create_static_client("B", &uri(REDIRECT)).unwrap();
    assert_ne!(a.client_secret, b.client_secret);
    assert_ne!(a.client.client_id, b.client.client_id);
    assert_eq!(a.client.redirect_uris, vec![REDIRECT.to_owned()]);
    let listed = serde_json::to_string(&h.server.list_static_clients()).unwrap();
    assert!(!listed.contains(&a.client_secret) && !listed.contains(&b.client_secret));
}

#[tokio::test]
async fn a_long_opaque_state_is_echoed_back_unchanged() {
    // Gemini sends a state of about 2,400 characters.
    let h = harness();
    let made = h
        .server
        .create_static_client("Connector", &[REDIRECT.to_owned()])
        .unwrap();
    let state = "g".repeat(2500);
    let mut p = params(&made.client.client_id, REDIRECT);
    p.state = Some(state.clone());
    let pc = h.server.begin_authorization(p, binding()).await.unwrap();
    h.server
        .decide(&pc.id, &pc.decision_token, approve_all(&["read"]))
        .unwrap();
    let BrowserPoll::Redirect(u) = h.server.poll_browser(&pc.id, SECRET) else {
        panic!()
    };
    assert_eq!(q(&u)["state"], state);
}

#[tokio::test]
async fn deleting_the_client_kills_a_pending_consent_and_never_degrades_to_public() {
    let h = harness();
    let made = h
        .server
        .create_static_client("Gemini", &[REDIRECT.to_owned()])
        .unwrap();
    let id = made.client.client_id.clone();
    let pc = h
        .server
        .begin_authorization(params(&id, REDIRECT), binding())
        .await
        .unwrap();
    h.server.delete_static_client(&id).unwrap().unwrap();
    assert!(
        h.server
            .decide(&pc.id, &pc.decision_token, approve_all(&["read"]))
            .is_err()
    );
    assert!(h.server.pending().is_empty());
    assert!(!matches!(
        h.server.poll_browser(&pc.id, SECRET),
        BrowserPoll::Redirect(_)
    ));
    // the id never resolves again, with or without a secret, on every endpoint
    assert!(
        h.server
            .begin_authorization(params(&id, REDIRECT), binding())
            .await
            .is_err()
    );
    let mut refresh = f(&[
        ("grant_type", "refresh_token"),
        ("client_id", &id),
        ("refresh_token", "cm_rt_x"),
    ]);
    assert_eq!(err(h.server.token(&refresh)).0, 401);
    refresh.push(("client_secret".to_owned(), made.client_secret.clone()));
    assert_eq!(err(h.server.token(&refresh)).0, 401);
}

#[tokio::test]
async fn a_code_issued_before_the_delete_cannot_be_exchanged_with_the_old_secret() {
    let h = harness();
    let made = h
        .server
        .create_static_client("Gemini", &[REDIRECT.to_owned()])
        .unwrap();
    let id = made.client.client_id.clone();
    let code = get_code(&h, params(&id, REDIRECT), &["read"]).await;
    h.server.delete_static_client(&id).unwrap().unwrap();
    assert_eq!(
        err(h
            .server
            .token(&secret_form(&id, &code, Some(&made.client_secret))))
        .0,
        401
    );
    assert!(
        h.server
            .list_grants(Page {
                offset: 0,
                limit: 100
            })
            .is_empty()
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn delete_racing_decide_and_exchange_never_leaves_a_live_grant() {
    for round in 0..40 {
        let h = std::sync::Arc::new(harness());
        let made = h
            .server
            .create_static_client("Gemini", &[REDIRECT.to_owned()])
            .unwrap();
        let id = made.client.client_id.clone();
        // one consent waiting, one code already issued
        let code = get_code(&h, params(&id, REDIRECT), &["read"]).await;
        let pc = h
            .server
            .begin_authorization(params(&id, REDIRECT), binding())
            .await
            .unwrap();
        let (h1, h2, h3) = (h.clone(), h.clone(), h.clone());
        let (id2, secret) = (id.clone(), made.client_secret.clone());
        let exchange =
            std::thread::spawn(move || h1.server.token(&secret_form(&id2, &code, Some(&secret))));
        let decide = std::thread::spawn(move || {
            h2.server
                .decide(&pc.id, &pc.decision_token, approve_all(&["read"]))
                .is_ok()
        });
        if round % 2 == 0 {
            std::thread::yield_now();
        }
        let del =
            std::thread::spawn(move || h3.server.delete_static_client(&id).unwrap().is_some());
        let exchanged = exchange.join().unwrap();
        decide.join().unwrap();
        assert!(del.join().unwrap());
        // whatever won, nothing survives the delete
        if let TokenResult::Ok(t) = exchanged {
            assert!(
                h.server
                    .verify_access_token(t["access_token"].as_str().unwrap(), Some("read"))
                    .is_err()
            );
        }
        assert!(h.server.pending().is_empty());
        assert!(
            h.server
                .list_grants(Page {
                    offset: 0,
                    limit: 100
                })
                .iter()
                .all(|g| g.status != GrantStatus::Active)
        );
    }
}
