#![allow(missing_docs)]
mod common;
use codemcp_oauth::*;
use common::*;
use serde_json::json;

#[test]
fn discovery_documents_have_required_fields() {
    let h = harness();
    assert_eq!(
        h.server.protected_resource_metadata(),
        json!({
            "resource": RESOURCE,
            "authorization_servers": [ISSUER],
            "scopes_supported": ["read","write","execute","network","control"],
            "bearer_methods_supported": ["header"],
            "resource_name": "CodeMCP",
        })
    );
    assert_eq!(
        h.server.authorization_server_metadata(),
        json!({
            "issuer": ISSUER,
            "authorization_endpoint": "https://mcp.example.com/authorize",
            "token_endpoint": "https://mcp.example.com/token",
            "registration_endpoint": "https://mcp.example.com/register",
            "revocation_endpoint": "https://mcp.example.com/revoke",
            "scopes_supported": ["read","write","execute","network","control"],
            "response_types_supported": ["code"],
            "grant_types_supported": ["authorization_code", "refresh_token"],
            "token_endpoint_auth_methods_supported": ["none", "client_secret_basic", "client_secret_post"],
            "revocation_endpoint_auth_methods_supported": ["none"],
            "code_challenge_methods_supported": ["S256"],
            "authorization_response_iss_parameter_supported": true,
            "client_id_metadata_document_supported": true,
        })
    );
    assert_eq!(
        h.server.prm_url(),
        "https://mcp.example.com/.well-known/oauth-protected-resource/mcp"
    );
    assert_eq!(
        h.server.prm_paths(),
        [
            "/.well-known/oauth-protected-resource/mcp",
            "/.well-known/oauth-protected-resource"
        ]
    );
    assert_eq!(
        h.server.as_metadata_paths(),
        [
            "/.well-known/oauth-authorization-server",
            "/.well-known/openid-configuration"
        ]
    );
    assert_eq!(
        h.server.www_authenticate_unauthorized(None),
        format!("Bearer resource_metadata=\"{}\"", h.server.prm_url())
    );
    assert_eq!(
        h.server
            .www_authenticate_insufficient_scope(&["write", "execute"]),
        format!(
            "Bearer error=\"insufficient_scope\", scope=\"write execute\", resource_metadata=\"{}\"",
            h.server.prm_url()
        )
    );
}

#[test]
fn metadata_follows_feature_flags_and_issuer_paths() {
    let mut c = cfg();
    c.enable_dcr = false;
    c.enable_cimd = false;
    c.issuer = "https://mcp.example.com/gw".into();
    let h = harness_with(
        c,
        Store::open_in_memory().unwrap(),
        std::sync::Arc::new(ManualClock::new(1)),
    );
    let m = h.server.authorization_server_metadata();
    assert!(m.get("registration_endpoint").is_none());
    assert!(m.get("client_id_metadata_document_supported").is_none());
    assert_eq!(
        m["authorization_endpoint"],
        "https://mcp.example.com/gw/authorize"
    );
    assert_eq!(
        h.server.as_metadata_paths(),
        [
            "/.well-known/oauth-authorization-server/gw",
            "/.well-known/openid-configuration/gw",
            "/gw/.well-known/openid-configuration"
        ]
    );
}

#[tokio::test]
async fn happy_path_with_refresh_rotation_and_reuse_detection() {
    let h = harness();
    let pc = h
        .server
        .begin_authorization(params(CIMD, CB), binding())
        .await
        .unwrap();
    let pending = h.server.pending();
    assert_eq!(pending.len(), 1);
    assert_eq!(pending[0].id, pc.id);
    assert_eq!(pending[0].client_id, CIMD);
    assert_eq!(
        pending[0].identity,
        ClientIdentity::CimdVerifiedDocument {
            host: "client.example".into()
        }
    );
    assert_eq!(pending[0].redirect_host, "client.example");
    assert!(!pending[0].redirect_loopback);
    assert_eq!(pending[0].scopes_requested, ["read", "write"]);
    assert!(!pending[0].resource_omitted);
    assert_eq!(h.server.poll_browser(&pc.id, SECRET), BrowserPoll::Waiting);
    let d = Decision {
        approve: true,
        scopes_granted: vec!["read".into()],
        workspace: Some(WorkspaceBinding {
            identity: "ws-1".into(),
            generation: 7,
        }),
    };
    h.server.decide(&pc.id, &pc.decision_token, d).unwrap();
    let BrowserPoll::Redirect(url) = h.server.poll_browser(&pc.id, SECRET) else {
        panic!()
    };
    let qs = q(&url);
    assert!(url.starts_with("https://client.example/cb?"));
    assert_eq!(qs["state"], "st4te");
    assert_eq!(qs["iss"], ISSUER);
    let code = qs["code"].clone();
    assert_eq!(
        h.server.poll_browser(&pc.id, SECRET),
        BrowserPoll::Unknown,
        "delivered once"
    );

    let t = ok(h.server.token(&code_form(CIMD, &code, CB)));
    assert_eq!(t["token_type"], "Bearer");
    assert_eq!(t["expires_in"], 3600);
    assert_eq!(t["scope"], "read");
    let at = t["access_token"].as_str().unwrap();
    let rt = t["refresh_token"].as_str().unwrap();
    assert!(at.starts_with("cm_at_") && at.len() == 49);
    assert!(rt.starts_with("cm_rt_") && rt.len() == 49);

    let v = h.server.verify_access_token(at, Some("read")).unwrap();
    assert_eq!(v.scopes, ["read"]);
    assert_eq!(v.subject, "owner");
    assert_eq!(v.resource, RESOURCE);
    assert_eq!(v.client_id, CIMD);
    assert_eq!(
        v.workspace,
        Some(WorkspaceBinding {
            identity: "ws-1".into(),
            generation: 7
        })
    );
    assert!(v.principal.starts_with("oauth:") && v.principal.len() == 22);
    assert_eq!(
        h.server.verify_access_token(at, Some("write")),
        Err(VerifyError::InsufficientScope {
            needed: "write".into()
        })
    );
    assert_eq!(
        h.server.verify_access_token(rt, None),
        Err(VerifyError::Invalid)
    );
    assert_eq!(
        h.server.verify_access_token("", None),
        Err(VerifyError::Missing)
    );
    assert_eq!(
        h.server.verify_access_token("garbage", None),
        Err(VerifyError::Invalid)
    );

    // refresh rotation
    let r = f(&[
        ("grant_type", "refresh_token"),
        ("client_id", CIMD),
        ("refresh_token", rt),
    ]);
    let t2 = ok(h.server.token(&r));
    let at2 = t2["access_token"].as_str().unwrap();
    let rt2 = t2["refresh_token"].as_str().unwrap();
    assert_ne!(rt, rt2);
    assert!(h.server.verify_access_token(at2, None).is_ok());
    // old refresh token reuse revokes the whole family
    let (status, e) = err(h.server.token(&r));
    assert_eq!((status, e.as_str()), (400, "invalid_grant"));
    assert_eq!(
        h.server.verify_access_token(at2, None),
        Err(VerifyError::Revoked)
    );
    assert_eq!(
        h.server.verify_access_token(at, None),
        Err(VerifyError::Revoked)
    );
    let r2 = f(&[
        ("grant_type", "refresh_token"),
        ("client_id", CIMD),
        ("refresh_token", rt2),
    ]);
    assert_eq!(err(h.server.token(&r2)).1, "invalid_grant");
    let grants = h.server.list_grants(Page::default());
    assert_eq!(grants.len(), 1);
    assert_eq!(grants[0].status, GrantStatus::Revoked);
}

#[tokio::test]
async fn refresh_narrows_scope_only_and_checks_client_and_resource() {
    let h = harness();
    let t = tokens(&h, &["read", "write"]).await;
    let rt = t["refresh_token"].as_str().unwrap().to_owned();
    let base = |extra: &[(&str, &str)], rt: &str| {
        let mut v = vec![
            ("grant_type", "refresh_token"),
            ("client_id", CIMD),
            ("refresh_token", rt),
        ];
        v.extend_from_slice(extra);
        f(&v)
    };
    assert_eq!(
        err(h.server.token(&base(&[("scope", "read execute")], &rt))).1,
        "invalid_scope"
    );
    assert_eq!(
        err(h
            .server
            .token(&base(&[("resource", "https://other.example/mcp")], &rt)))
        .1,
        "invalid_target"
    );
    let wrong_client = f(&[
        ("grant_type", "refresh_token"),
        ("client_id", "cm_dcr_x"),
        ("refresh_token", &rt),
    ]);
    assert_eq!(err(h.server.token(&wrong_client)).1, "invalid_grant");
    let t2 = ok(h.server.token(&base(&[("scope", "read")], &rt)));
    assert_eq!(t2["scope"], "read");
    let at2 = t2["access_token"].as_str().unwrap();
    assert!(h.server.verify_access_token(at2, Some("write")).is_err());
    // narrowing is per access token: the next refresh may still use the full grant scope
    let rt2 = t2["refresh_token"].as_str().unwrap();
    let t3 = ok(h.server.token(&base(&[], rt2)));
    assert_eq!(t3["scope"], "read write");
}

#[tokio::test]
async fn token_and_refresh_expire() {
    let h = harness();
    let t = tokens(&h, &["read"]).await;
    let at = t["access_token"].as_str().unwrap().to_owned();
    let rt = t["refresh_token"].as_str().unwrap().to_owned();
    h.clock.advance(3_600_000);
    assert_eq!(
        h.server.verify_access_token(&at, None),
        Err(VerifyError::Expired)
    );
    let r = f(&[
        ("grant_type", "refresh_token"),
        ("client_id", CIMD),
        ("refresh_token", &rt),
    ]);
    let t2 = ok(h.server.token(&r));
    assert!(
        h.server
            .verify_access_token(t2["access_token"].as_str().unwrap(), None)
            .is_ok()
    );
    h.clock.advance(31 * 24 * 3_600_000);
    let r = f(&[
        ("grant_type", "refresh_token"),
        ("client_id", CIMD),
        ("refresh_token", t2["refresh_token"].as_str().unwrap()),
    ]);
    assert_eq!(err(h.server.token(&r)).1, "invalid_grant");
}

#[tokio::test]
async fn default_scope_is_read_and_resource_may_be_omitted() {
    let h = harness();
    let mut p = params(CIMD, CB);
    p.scope = None;
    p.resource = None;
    let pc = h.server.begin_authorization(p, binding()).await.unwrap();
    let view = h.server.pending().remove(0);
    assert_eq!(view.scopes_requested, ["read"]);
    assert!(view.resource_omitted);
    assert_eq!(view.resource, RESOURCE);
    h.server
        .decide(&pc.id, &pc.decision_token, approve_all(&["read"]))
        .unwrap();
}

#[tokio::test]
async fn loopback_redirect_matches_any_port() {
    let h = harness();
    let p = params(CIMD, "http://127.0.0.1:53124/cb");
    let pc = h.server.begin_authorization(p, binding()).await.unwrap();
    let v = h.server.pending().remove(0);
    assert!(v.redirect_loopback);
    h.server
        .decide(&pc.id, &pc.decision_token, approve_all(&["read"]))
        .unwrap();
    let BrowserPoll::Redirect(u) = h.server.poll_browser(&pc.id, SECRET) else {
        panic!()
    };
    assert!(u.starts_with("http://127.0.0.1:53124/cb?"));
}

#[tokio::test]
async fn redirect_preserves_existing_query_and_encodes_state() {
    let h = harness();
    h.resolver
        .put(meta(CIMD, &["https://client.example/cb?x=1"]));
    let mut p = params(CIMD, "https://client.example/cb?x=1");
    p.state = Some("a b&c=d/é✓#%".into());
    let code = {
        let pc = h.server.begin_authorization(p, binding()).await.unwrap();
        h.server
            .decide(&pc.id, &pc.decision_token, approve_all(&["read"]))
            .unwrap();
        let BrowserPoll::Redirect(u) = h.server.poll_browser(&pc.id, SECRET) else {
            panic!()
        };
        let qs = q(&u);
        assert_eq!(qs["x"], "1");
        assert_eq!(qs["state"], "a b&c=d/é✓#%");
        assert_eq!(qs["iss"], ISSUER);
        assert!(!u.contains(' '));
        qs["code"].clone()
    };
    assert!(!code.is_empty());
}

#[tokio::test]
async fn pending_view_text_is_sanitised() {
    let h = harness();
    let mut m = meta(CIMD, &[CB]);
    m.name = "<script>x</script>\u{202e}Evil\u{0007}  Corp".into();
    h.resolver.put(m);
    h.server
        .begin_authorization(params(CIMD, CB), binding())
        .await
        .unwrap();
    let v = h.server.pending().remove(0);
    assert_eq!(v.client_display, "scriptx/scriptEvil Corp");
    assert!(sanitize_display("\u{202e}\u{200b}<b>\n\t", 10) == "b");
    assert_eq!(sanitize_display(&"a".repeat(500), 100).len(), 100);
}
