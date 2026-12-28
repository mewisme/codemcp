//! Origin-side Access JWT verification with real RSA signatures. The key set endpoint is a labelled in-memory double.
#![allow(missing_docs)]

use codemcp_cloudflare::*;
use jsonwebtoken::{Algorithm, EncodingKey, Header, encode};
use rsa::pkcs1::EncodeRsaPrivateKey;
use rsa::traits::PublicKeyParts;
use rsa::{RsaPrivateKey, RsaPublicKey};
use serde_json::{Value, json};
use std::future::Future;
use std::pin::Pin;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

const TEAM: &str = "acme.cloudflareaccess.com";
const AUD: &str = "aud-tag-1234";

struct Pair {
    kid: String,
    enc: EncodingKey,
    jwk: Jwk,
}

fn b64(bytes: &[u8]) -> String {
    const T: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    let mut out = String::new();
    for c in bytes.chunks(3) {
        let n = (u32::from(c[0]) << 16)
            | (u32::from(*c.get(1).unwrap_or(&0)) << 8)
            | u32::from(*c.get(2).unwrap_or(&0));
        for i in 0..=c.len() {
            out.push(T[((n >> (18 - 6 * i)) & 63) as usize] as char);
        }
    }
    out
}

fn make_pair(kid: &str) -> Pair {
    let key = RsaPrivateKey::new(&mut rand::thread_rng(), 2048).unwrap();
    let pem = key.to_pkcs1_pem(rsa::pkcs8::LineEnding::LF).unwrap();
    let public = RsaPublicKey::from(&key);
    Pair {
        kid: kid.into(),
        enc: EncodingKey::from_rsa_pem(pem.as_bytes()).unwrap(),
        jwk: Jwk {
            kid: kid.into(),
            kty: "RSA".into(),
            n: b64(&public.n().to_bytes_be()),
            e: b64(&public.e().to_bytes_be()),
        },
    }
}

fn keys() -> &'static (Pair, Pair) {
    static K: OnceLock<(Pair, Pair)> = OnceLock::new();
    K.get_or_init(|| (make_pair("k1"), make_pair("k2")))
}

fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_secs()
}

struct Source {
    set: Mutex<Result<Vec<Jwk>, String>>,
    fetches: AtomicUsize,
}
impl JwksSource for Source {
    fn fetch(&self) -> Pin<Box<dyn Future<Output = Result<Vec<Jwk>, String>> + Send + '_>> {
        self.fetches.fetch_add(1, Ordering::SeqCst);
        let r = self.set.lock().unwrap().clone();
        Box::pin(async move { r })
    }
}

struct Shared(Arc<Source>);
impl JwksSource for Shared {
    fn fetch(&self) -> Pin<Box<dyn Future<Output = Result<Vec<Jwk>, String>> + Send + '_>> {
        self.0.fetch()
    }
}

fn verifier(set: Vec<Jwk>, tweak: impl FnOnce(&mut AccessConfig)) -> (AccessVerifier, Arc<Source>) {
    let src = Arc::new(Source {
        set: Mutex::new(Ok(set)),
        fetches: AtomicUsize::new(0),
    });
    let mut cfg = AccessConfig::new(
        TEAM,
        AUD,
        vec!["Alice@Example.com".into(), "svc-client-id.access".into()],
    );
    cfg.min_refetch = Duration::from_millis(0);
    tweak(&mut cfg);
    (
        AccessVerifier::new(cfg, Box::new(Shared(src.clone()))).unwrap(),
        src,
    )
}

fn claims(over: Value) -> Value {
    let mut c = json!({"iss": format!("https://{TEAM}"), "aud": [AUD], "sub": "user-id-1", "email": "alice@example.com", "iat": now(), "nbf": now() - 5, "exp": now() + 300, "type": "app"});
    for (k, v) in over.as_object().unwrap() {
        if v.is_null() {
            c.as_object_mut().unwrap().remove(k);
        } else {
            c[k] = v.clone();
        }
    }
    c
}

fn sign(p: &Pair, c: &Value) -> String {
    let mut h = Header::new(Algorithm::RS256);
    h.kid = Some(p.kid.clone());
    encode(&h, c, &p.enc).unwrap()
}

#[tokio::test]
async fn a_valid_assertion_for_an_allow_listed_user_is_accepted() {
    let (k1, _) = keys();
    let (v, _) = verifier(vec![k1.jwk.clone()], |_| {});
    let id = v.verify(&sign(k1, &claims(json!({})))).await.unwrap();
    assert_eq!(id.principal, "access:alice@example.com");
}

#[tokio::test]
async fn service_tokens_are_identified_by_common_name() {
    let (k1, _) = keys();
    let (v, _) = verifier(vec![k1.jwk.clone()], |_| {});
    let t = sign(
        k1,
        &claims(json!({"email": null, "common_name": "svc-client-id.access", "sub": ""})),
    );
    assert_eq!(
        v.verify(&t).await.unwrap().principal,
        "access:svc-client-id.access"
    );
}

#[tokio::test]
async fn wrong_issuer_audience_expiry_and_not_before_are_rejected() {
    let (k1, _) = keys();
    let (v, _) = verifier(vec![k1.jwk.clone()], |c| c.leeway = Duration::from_secs(5));
    for (name, over) in [
        (
            "issuer",
            json!({"iss": "https://evil.cloudflareaccess.com"}),
        ),
        ("issuer scheme", json!({"iss": format!("http://{TEAM}")})),
        ("audience", json!({"aud": ["someone-else"]})),
        ("audience string", json!({"aud": "someone-else"})),
        ("expired", json!({"exp": now() - 3600})),
        ("expired within leeway edge", json!({"exp": now() - 30})),
        ("not yet valid", json!({"nbf": now() + 3600})),
        ("no exp", json!({"exp": null})),
        ("no aud", json!({"aud": null})),
        ("no iss", json!({"iss": null})),
    ] {
        assert_eq!(
            v.verify(&sign(k1, &claims(over))).await,
            Err(AccessError::Invalid),
            "{name}"
        );
    }
}

#[tokio::test]
async fn bad_signatures_algorithm_confusion_and_garbage_are_rejected() {
    let (k1, k2) = keys();
    let (v, _) = verifier(vec![k1.jwk.clone()], |_| {});
    // signed by a different key but claiming k1's kid
    let mut h = Header::new(Algorithm::RS256);
    h.kid = Some("k1".into());
    let forged = encode(&h, &claims(json!({})), &k2.enc).unwrap();
    assert_eq!(v.verify(&forged).await, Err(AccessError::Invalid));
    // tampered payload
    let good = sign(k1, &claims(json!({})));
    let mut parts: Vec<String> = good.split('.').map(str::to_owned).collect();
    parts[1] = b64(claims(json!({"email": "mallory@example.com"}))
        .to_string()
        .as_bytes());
    assert_eq!(v.verify(&parts.join(".")).await, Err(AccessError::Invalid));
    // HS256 using the public modulus as the secret, and alg=none
    let mut hs = Header::new(Algorithm::HS256);
    hs.kid = Some("k1".into());
    let hs_token = encode(
        &hs,
        &claims(json!({})),
        &EncodingKey::from_secret(k1.jwk.n.as_bytes()).unwrap(),
    )
    .unwrap();
    assert_eq!(v.verify(&hs_token).await, Err(AccessError::Malformed));
    let none = format!(
        "{}.{}.",
        b64(br#"{"alg":"none","typ":"JWT","kid":"k1"}"#),
        b64(claims(json!({})).to_string().as_bytes())
    );
    assert_eq!(v.verify(&none).await, Err(AccessError::Malformed));
    // missing kid, garbage, empty, oversize
    let mut nk = Header::new(Algorithm::RS256);
    nk.kid = None;
    assert_eq!(
        v.verify(&encode(&nk, &claims(json!({})), &k1.enc).unwrap())
            .await,
        Err(AccessError::Malformed)
    );
    assert_eq!(v.verify("not.a.jwt").await, Err(AccessError::Malformed));
    assert_eq!(v.verify("").await, Err(AccessError::Missing));
    assert_eq!(
        v.verify(&"a".repeat(20_000)).await,
        Err(AccessError::Malformed)
    );
}

#[tokio::test]
async fn a_valid_token_for_someone_not_on_the_allow_list_is_refused() {
    let (k1, _) = keys();
    let (v, _) = verifier(vec![k1.jwk.clone()], |_| {});
    let t = sign(
        k1,
        &claims(json!({"email": "mallory@example.com", "sub": "other"})),
    );
    assert_eq!(v.verify(&t).await, Err(AccessError::NotAllowed));
    let (none, _) = verifier(vec![k1.jwk.clone()], |c| c.allowed.clear());
    assert_eq!(
        none.verify(&sign(k1, &claims(json!({})))).await,
        Err(AccessError::NotAllowed),
        "an empty allow-list denies everyone"
    );
}

#[tokio::test]
async fn key_rotation_is_followed_but_refetches_are_rate_limited() {
    let (k1, k2) = keys();
    let (v, src) = verifier(vec![k1.jwk.clone()], |c| {
        c.min_refetch = Duration::from_millis(300)
    });
    assert!(v.verify(&sign(k1, &claims(json!({})))).await.is_ok());
    assert_eq!(src.fetches.load(Ordering::SeqCst), 1);
    // Cloudflare rotates: the new kid appears in the published set
    *src.set.lock().unwrap() = Ok(vec![k1.jwk.clone(), k2.jwk.clone()]);
    let t2 = sign(k2, &claims(json!({})));
    // inside the rate-limit window the unknown kid is refused without a fetch ...
    assert_eq!(v.verify(&t2).await, Err(AccessError::UnknownKey));
    assert_eq!(src.fetches.load(Ordering::SeqCst), 1);
    // ... and once the window passes the rotation is picked up
    tokio::time::sleep(Duration::from_millis(350)).await;
    assert!(v.verify(&t2).await.is_ok());
    assert_eq!(src.fetches.load(Ordering::SeqCst), 2);
    // a flood of bogus kids cannot cause a flood of fetches
    let mut h = Header::new(Algorithm::RS256);
    h.kid = Some("bogus".into());
    let bogus = encode(&h, &claims(json!({})), &k1.enc).unwrap();
    for _ in 0..20 {
        assert_eq!(v.verify(&bogus).await, Err(AccessError::UnknownKey));
    }
    assert!(src.fetches.load(Ordering::SeqCst) <= 3);
}

#[tokio::test]
async fn unavailable_keys_fail_closed_and_stale_keys_expire() {
    let (k1, _) = keys();
    let (v, src) = verifier(vec![], |_| {});
    *src.set.lock().unwrap() = Err("network".into());
    assert_eq!(
        v.verify(&sign(k1, &claims(json!({})))).await,
        Err(AccessError::KeysUnavailable)
    );
    // keys fetched once, then the TTL elapses while the key endpoint is down: tokens are refused, not trusted forever
    let (v2, src2) = verifier(vec![k1.jwk.clone()], |c| {
        c.key_ttl = Duration::from_millis(100)
    });
    assert!(v2.verify(&sign(k1, &claims(json!({})))).await.is_ok());
    *src2.set.lock().unwrap() = Err("network".into());
    tokio::time::sleep(Duration::from_millis(150)).await;
    assert!(v2.verify(&sign(k1, &claims(json!({})))).await.is_err());
}

/// A key endpoint that answers when told to.
struct Slow {
    jwk: Jwk,
    fetches: AtomicUsize,
    gate: tokio::sync::Semaphore,
}
struct SlowSource(Arc<Slow>);
impl JwksSource for SlowSource {
    fn fetch(&self) -> Pin<Box<dyn Future<Output = Result<Vec<Jwk>, String>> + Send + '_>> {
        self.0.fetches.fetch_add(1, Ordering::SeqCst);
        Box::pin(async move {
            self.0.gate.acquire().await.unwrap().forget();
            Ok(vec![self.0.jwk.clone()])
        })
    }
}

/// A verifier over a slow endpoint with the production spacing of fetches.
fn slow(key_ttl: Duration) -> (Arc<AccessVerifier>, Arc<Slow>) {
    let src = Arc::new(Slow {
        jwk: keys().0.jwk.clone(),
        fetches: AtomicUsize::new(0),
        gate: tokio::sync::Semaphore::new(0),
    });
    let mut cfg = AccessConfig::new(TEAM, AUD, vec!["alice@example.com".into()]);
    cfg.key_ttl = key_ttl;
    cfg.min_refetch = cfg.min_refetch.min(key_ttl / 2);
    let v = AccessVerifier::new(cfg, Box::new(SlowSource(src.clone()))).unwrap();
    (Arc::new(v), src)
}

/// Starts `n` requests with a valid assertion and lets the running fetch answer once all of them wait.
async fn together(
    v: &Arc<AccessVerifier>,
    src: &Slow,
    n: usize,
) -> Vec<Result<Identity, AccessError>> {
    let before = src.fetches.load(Ordering::SeqCst);
    let calls: Vec<_> = (0..n)
        .map(|_| {
            let (v, t) = (v.clone(), sign(&keys().0, &claims(json!({}))));
            tokio::spawn(async move { v.verify(&t).await })
        })
        .collect();
    while src.fetches.load(Ordering::SeqCst) == before {
        tokio::task::yield_now().await;
    }
    for _ in 0..100 {
        tokio::task::yield_now().await;
    }
    src.gate.add_permits(1);
    let mut out = Vec::new();
    for c in calls {
        out.push(c.await.unwrap());
    }
    out
}

#[tokio::test]
async fn requests_that_need_the_keys_together_share_one_fetch() {
    let (v, src) = slow(Duration::from_secs(2));
    for r in together(&v, &src, 5).await {
        assert!(r.is_ok(), "first use: {r:?}");
    }
    assert_eq!(src.fetches.load(Ordering::SeqCst), 1);
    tokio::time::sleep(Duration::from_millis(2050)).await;
    for r in together(&v, &src, 5).await {
        assert!(r.is_ok(), "after the keys expired: {r:?}");
    }
    assert_eq!(src.fetches.load(Ordering::SeqCst), 2);
}

#[tokio::test]
async fn a_request_abandoned_during_the_fetch_does_not_cost_the_next_one_its_answer() {
    let (v, src) = slow(Duration::from_secs(600));
    let t = sign(&keys().0, &claims(json!({})));
    let gone = tokio::time::timeout(Duration::from_millis(20), v.verify(&t)).await;
    assert!(gone.is_err(), "the endpoint has not answered yet");
    src.gate.add_permits(1);
    assert!(v.verify(&t).await.is_ok());
    assert_eq!(src.fetches.load(Ordering::SeqCst), 1);
}

#[tokio::test]
async fn keys_are_renewed_shortly_before_they_expire() {
    let (v, src) = slow(Duration::from_secs(3));
    src.gate.add_permits(2);
    let t = sign(&keys().0, &claims(json!({})));
    assert!(v.verify(&t).await.is_ok());
    assert!(v.verify(&t).await.is_ok());
    assert_eq!(src.fetches.load(Ordering::SeqCst), 1);
    tokio::time::sleep(Duration::from_millis(2750)).await;
    assert!(v.verify(&t).await.is_ok());
    for _ in 0..10 {
        tokio::task::yield_now().await;
    }
    assert_eq!(src.fetches.load(Ordering::SeqCst), 2);
}

#[test]
fn team_domains_and_audience_are_validated() {
    for ok in ["acme.cloudflareaccess.com", "a-b1.cloudflareaccess.com"] {
        assert!(validate_team_domain(ok).is_ok(), "{ok}");
    }
    for bad in [
        "",
        "cloudflareaccess.com",
        ".cloudflareaccess.com",
        "evil.com",
        "acme.cloudflareaccess.com.evil.com",
        "acme.cloudflareaccess.com:8443",
        "a/b.cloudflareaccess.com",
        "-a.cloudflareaccess.com",
        "ACME.cloudflareaccess.com",
        "user@acme.cloudflareaccess.com",
        "169.254.169.254",
    ] {
        assert!(validate_team_domain(bad).is_err(), "{bad}");
    }
    let src = Source {
        set: Mutex::new(Ok(vec![])),
        fetches: AtomicUsize::new(0),
    };
    assert!(AccessVerifier::new(AccessConfig::new(TEAM, "", vec![]), Box::new(src)).is_err());
}
