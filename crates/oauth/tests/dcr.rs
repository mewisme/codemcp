#![allow(missing_docs)]
mod common;
use codemcp_oauth::*;
use common::*;
use serde_json::json;
use std::sync::Arc;

fn doc() -> serde_json::Value {
    json!({"redirect_uris": ["https://claude.example/callback"], "client_name": "Claude", "token_endpoint_auth_method": "none"})
}

#[tokio::test]
async fn registered_client_completes_the_flow_as_unverified() {
    let h = harness();
    let r = h.server.register_client(doc(), "1.1.1.1").await.unwrap();
    let id = r["client_id"].as_str().unwrap().to_owned();
    assert!(id.starts_with("cm_dcr_") && id.len() == 7 + 32);
    assert_eq!(r["token_endpoint_auth_method"], "none");
    assert_eq!(r["response_types"], json!(["code"]));
    assert_eq!(
        r["grant_types"],
        json!(["authorization_code", "refresh_token"])
    );
    assert!(r.get("client_secret").is_none());
    assert_eq!(r["client_id_issued_at"], 1000);
    let redirect = "https://claude.example/callback";
    let pc = h
        .server
        .begin_authorization(params(&id, redirect), binding())
        .await
        .unwrap();
    let v = h.server.pending().remove(0);
    assert_eq!(v.identity, ClientIdentity::DynamicUnverified);
    assert_eq!(v.client_display, "Claude");
    h.server
        .decide(&pc.id, &pc.decision_token, approve_all(&["read"]))
        .unwrap();
    let BrowserPoll::Redirect(u) = h.server.poll_browser(&pc.id, SECRET) else {
        panic!()
    };
    let t = ok(h.server.token(&code_form(&id, &q(&u)["code"], redirect)));
    assert!(
        h.server
            .verify_access_token(t["access_token"].as_str().unwrap(), Some("read"))
            .is_ok()
    );
    // other redirect URIs are not honoured for a registered client
    assert!(matches!(
        h.server
            .begin_authorization(params(&id, "https://evil.example/callback"), binding())
            .await,
        Err(AuthorizeError::Page { .. })
    ));
}

#[tokio::test]
async fn registration_input_is_bounded_and_validated() {
    let mut c = cfg();
    c.dcr_rate_per_hour = 10_000;
    let h = harness_with(
        c,
        Store::open_in_memory().unwrap(),
        Arc::new(ManualClock::new(1_000_000)),
    );
    let reg = |d: serde_json::Value| {
        let s = h.server.clone();
        async move { s.register_client(d, "r").await }
    };
    let with = |k: &str, v: serde_json::Value| {
        let mut d = doc();
        d[k] = v;
        d
    };
    assert!(matches!(
        reg(json!("x")).await,
        Err(OAuthError::InvalidClientMetadata(_))
    ));
    assert!(matches!(
        reg(json!({})).await,
        Err(OAuthError::InvalidRedirectUri(_))
    ));
    assert!(matches!(
        reg(with("redirect_uris", json!([]))).await,
        Err(OAuthError::InvalidRedirectUri(_))
    ));
    let six: Vec<String> = (0..6).map(|i| format!("https://c.example/cb{i}")).collect();
    assert!(matches!(
        reg(with("redirect_uris", json!(six))).await,
        Err(OAuthError::InvalidRedirectUri(_))
    ));
    for bad in [
        "http://c.example/cb",
        "https://c.example/cb#f",
        "https://u@c.example/cb",
        "javascript:alert(1)",
        "https://*.c.example/cb",
        "myapp://cb",
        "not a uri",
        "",
    ] {
        assert!(
            matches!(
                reg(with("redirect_uris", json!([bad]))).await,
                Err(OAuthError::InvalidRedirectUri(_))
            ),
            "{bad}"
        );
    }
    assert!(matches!(
        reg(with("redirect_uris", json!([5]))).await,
        Err(OAuthError::InvalidRedirectUri(_))
    ));
    // A client that asks for more than is supported is answered with what is supported (RFC 7591 §3.2.1).
    for m in [
        "client_secret_basic",
        "client_secret_post",
        "private_key_jwt",
        "client_secret_jwt",
    ] {
        let r = reg(with("token_endpoint_auth_method", json!(m)))
            .await
            .unwrap();
        assert_eq!(r["token_endpoint_auth_method"], "none", "{m}");
        assert!(r.get("client_secret").is_none(), "{m}");
    }
    assert!(matches!(
        reg(with("token_endpoint_auth_method", json!(5))).await,
        Err(OAuthError::InvalidClientMetadata(_))
    ));
    let r = reg(with(
        "grant_types",
        json!([
            "authorization_code",
            "urn:ietf:params:oauth:grant-type:jwt-bearer",
            "password"
        ]),
    ))
    .await
    .unwrap();
    assert_eq!(r["grant_types"], json!(["authorization_code"]));
    for g in [json!(["password"]), json!([])] {
        let r = reg(with("grant_types", g)).await.unwrap();
        assert_eq!(
            r["grant_types"],
            json!(["authorization_code", "refresh_token"])
        );
    }
    assert!(matches!(
        reg(with("grant_types", json!("authorization_code"))).await,
        Err(OAuthError::InvalidClientMetadata(_))
    ));
    let r = reg(with("response_types", json!(["code", "id_token"])))
        .await
        .unwrap();
    assert_eq!(r["response_types"], json!(["code"]));
    let r = reg(with("scope", json!("read root"))).await.unwrap();
    assert_eq!(r["scope"], "read");
    let r = reg(with("scope", json!("root"))).await.unwrap();
    assert!(r.get("scope").is_none());
    assert!(matches!(
        reg(with("client_name", json!(5))).await,
        Err(OAuthError::InvalidClientMetadata(_))
    ));
    let big = with("client_name", json!("x".repeat(9000)));
    assert!(matches!(
        reg(big).await,
        Err(OAuthError::InvalidClientMetadata(_))
    ));
    // loopback redirects are fine with any scheme-valid port
    assert!(
        reg(with(
            "redirect_uris",
            json!([
                "http://127.0.0.1:1234/cb",
                "http://localhost/cb",
                "http://[::1]/cb"
            ])
        ))
        .await
        .is_ok()
    );
    // scope subset accepted and echoed
    let r = reg(with("scope", json!("read write read"))).await.unwrap();
    assert_eq!(r["scope"], "read write");
    // name is sanitised and capped
    let r = reg(with(
        "client_name",
        json!(format!("<img onerror=x>\u{202e}{}", "n".repeat(300))),
    ))
    .await
    .unwrap();
    let name = r["client_name"].as_str().unwrap();
    assert!(name.chars().count() <= 100 && !name.contains('<') && !name.contains('\u{202e}'));
    let r = reg(with("client_name", json!("\u{202e}<>"))).await.unwrap();
    assert_eq!(r["client_name"], "Unnamed client");
}

#[tokio::test]
async fn registration_is_rate_limited_per_remote_and_capped() {
    let h = harness();
    for _ in 0..10 {
        h.server.register_client(doc(), "9.9.9.9").await.unwrap();
    }
    let e = h
        .server
        .register_client(doc(), "9.9.9.9")
        .await
        .unwrap_err();
    assert!(matches!(e, OAuthError::RateLimited));
    assert_eq!((e.status(), e.code()), (429, "slow_down"));
    h.server.register_client(doc(), "8.8.8.8").await.unwrap();
    h.clock.advance(3_600_000);
    h.server.register_client(doc(), "9.9.9.9").await.unwrap();

    let mut c = cfg();
    c.dcr_rate_per_hour = 100_000;
    let h = harness_with(
        c,
        Store::open_in_memory().unwrap(),
        Arc::new(ManualClock::new(1_000_000)),
    );
    for i in 0..200 {
        h.server
            .register_client(doc(), &format!("r{i}"))
            .await
            .unwrap();
    }
    // a full table never refuses: the oldest unused registration makes room
    h.server.register_client(doc(), "x").await.unwrap();
    // unused registrations expire after 1 h
    h.clock.advance(3_600_000 + 1);
    h.server.register_client(doc(), "y").await.unwrap();
}

#[tokio::test]
async fn a_full_registration_table_evicts_the_oldest_unused_client_not_a_used_one() {
    let mut c = cfg();
    c.dcr_rate_per_hour = 100_000;
    let h = harness_with(
        c,
        Store::open_in_memory().unwrap(),
        Arc::new(ManualClock::new(1_000_000)),
    );
    let redirect = "https://claude.example/callback";
    let mut ids = Vec::new();
    for i in 0..200 {
        let r = h
            .server
            .register_client(doc(), &format!("r{i}"))
            .await
            .unwrap();
        ids.push(r["client_id"].as_str().unwrap().to_owned());
        h.clock.advance(1);
    }
    // the first registration gets used, the second stays unused
    let code = get_code(&h, params(&ids[0], redirect), &["read"]).await;
    ok(h.server.token(&code_form(&ids[0], &code, redirect)));
    let fresh = h.server.register_client(doc(), "new").await.unwrap();
    let fresh_id = fresh["client_id"].as_str().unwrap().to_owned();
    assert!(matches!(
        h.server
            .begin_authorization(params(&ids[1], redirect), binding())
            .await,
        Err(AuthorizeError::Page { .. })
    ));
    for id in [&ids[0], &fresh_id, &ids[2]] {
        h.server
            .begin_authorization(params(id, redirect), binding())
            .await
            .unwrap_or_else(|e| panic!("{id}: {e:?}"));
    }
}

#[tokio::test]
async fn unused_registration_expires_but_used_one_lives_30_days() {
    let h = harness();
    let unused = h.server.register_client(doc(), "a").await.unwrap()["client_id"]
        .as_str()
        .unwrap()
        .to_owned();
    let used = h.server.register_client(doc(), "b").await.unwrap()["client_id"]
        .as_str()
        .unwrap()
        .to_owned();
    let redirect = "https://claude.example/callback";
    let code = get_code(&h, params(&used, redirect), &["read"]).await;
    ok(h.server.token(&code_form(&used, &code, redirect)));
    h.clock.advance(25 * 3_600_000);
    assert!(matches!(
        h.server
            .begin_authorization(params(&unused, redirect), binding())
            .await,
        Err(AuthorizeError::Page { .. })
    ));
    h.server
        .begin_authorization(params(&used, redirect), binding())
        .await
        .unwrap();
    h.clock.advance(31 * 24 * 3_600_000);
    h.server.sweep();
    assert!(matches!(
        h.server
            .begin_authorization(params(&used, redirect), binding())
            .await,
        Err(AuthorizeError::Page { .. })
    ));
}

#[tokio::test]
async fn disabled_registration_is_refused() {
    let mut c = cfg();
    c.enable_dcr = false;
    let h = harness_with(
        c,
        Store::open_in_memory().unwrap(),
        Arc::new(ManualClock::new(1)),
    );
    assert!(matches!(
        h.server.register_client(doc(), "r").await,
        Err(OAuthError::Disabled)
    ));
}

#[test]
fn cimd_documents_are_validated() {
    let id = CIMD;
    let good = || json!({"client_id": id, "client_name": "App", "redirect_uris": [CB], "token_endpoint_auth_method": "none", "logo_uri": "https://client.example/l.png"});
    let m = parse_cimd_document(id, &good()).unwrap();
    assert_eq!(m.name, "App");
    assert_eq!(m.logo_uri.as_deref(), Some("https://client.example/l.png"));
    let with = |k: &str, v: serde_json::Value| {
        let mut d = good();
        d[k] = v;
        d
    };
    let bad = [
        with("client_id", json!("https://client.example/other.json")),
        with("client_secret", json!("s")),
        with("client_secret_expires_at", json!(0)),
        with("token_endpoint_auth_method", json!("client_secret_basic")),
        with("token_endpoint_auth_method", json!("private_key_jwt")),
        with(
            "jwks",
            json!({"keys": [{"kty": "RSA", "n": "x", "e": "AQAB", "d": "secret"}]}),
        ),
        with("redirect_uris", json!([])),
        with("redirect_uris", json!(["http://client.example/cb"])),
        with("redirect_uris", json!(["https://client.example/cb#x"])),
        with("redirect_uris", json!(["javascript:alert(1)"])),
        with("redirect_uris", json!(["https://client.example/*"])),
        with(
            "redirect_uris",
            json!(
                (0..11)
                    .map(|i| format!("https://client.example/{i}"))
                    .collect::<Vec<_>>()
            ),
        ),
        with("grant_types", json!(["implicit"])),
        with("grant_types", json!(["refresh_token"])),
        with("grant_types", json!(["authorization_code", 5])),
        with("response_types", json!(["token"])),
        with("logo_uri", json!(5)),
        json!([1, 2]),
        json!({"redirect_uris": [CB]}),
    ];
    for (i, d) in bad.iter().enumerate() {
        assert!(parse_cimd_document(id, d).is_err(), "case {i}: {d}");
    }
    let mut d = good();
    d["client_name"] = json!("<b>\u{202e}Bold</b>");
    assert_eq!(parse_cimd_document(id, &d).unwrap().name, "bBold/b");
    d.as_object_mut().unwrap().remove("client_name");
    assert_eq!(parse_cimd_document(id, &d).unwrap().name, "client.example");
    let mut d = good();
    d["grant_types"] = json!([
        "authorization_code",
        "refresh_token",
        "urn:ietf:params:oauth:grant-type:jwt-bearer"
    ]);
    assert!(
        parse_cimd_document(id, &d).is_ok(),
        "unused extra grant types are ignored"
    );
    let mut d = good();
    d["jwks"] = json!({"keys": [{"kty": "RSA", "n": "x", "e": "AQAB"}]});
    assert!(
        parse_cimd_document(id, &d).is_ok(),
        "public keys are allowed"
    );
}

#[test]
fn cimd_private_key_jwt_is_accepted_only_when_none_is_listed() {
    let id = CIMD;
    let doc = |methods: serde_json::Value| {
        let mut d = json!({"client_id": id, "client_name": "ChatGPT", "redirect_uris": [CB],
            "token_endpoint_auth_method": "private_key_jwt",
            "grant_types": ["authorization_code", "refresh_token", "urn:ietf:params:oauth:grant-type:jwt-bearer"],
            "response_types": ["code"], "jwks_uri": "https://client.example/jwks.json"});
        if !methods.is_null() {
            d["token_endpoint_auth_methods_supported"] = methods;
        }
        d
    };
    let m = parse_cimd_document(id, &doc(json!(["none", "private_key_jwt"]))).unwrap();
    assert_eq!(m.token_endpoint_auth_method, "none");
    assert!(parse_cimd_document(id, &doc(json!(["private_key_jwt"]))).is_err());
    assert!(parse_cimd_document(id, &doc(serde_json::Value::Null)).is_err());
}
