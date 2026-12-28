//! The `telegram.*` window methods. Reachable only from an authenticated window through `Hub::handle`; none of
//! them is a tool, resource or prompt.

use super::{
    Live, PAIRING_TTL_MS, REVIEW_TTL_MS, Review, TelegramManager, now_ms, random_token, registry,
};
use crate::hub::Hub;
use codemcp_protocol::{ErrorCode, ProtocolError};
use codemcp_telegram::api::ApiError;
use codemcp_telegram::format;
use codemcp_telegram::store::{
    Account, DecideOutcome, NotificationPrefs, NotifyLevel, NotifyMode, PairingRequest, QuietHours,
    Role, Store, StoreError,
};
use serde_json::{Value, json};
use std::sync::Arc;

fn bad(m: &str) -> ProtocolError {
    ProtocolError::new(ErrorCode::InvalidRequest, m)
}

fn conflict(m: &str) -> ProtocolError {
    ProtocolError::new(ErrorCode::Conflict, m)
}

fn internal() -> ProtocolError {
    ProtocolError::new(ErrorCode::Internal, "the Telegram store failed")
}

fn user_id(p: &Value) -> Result<i64, ProtocolError> {
    p.get("userId")
        .and_then(Value::as_str)
        .filter(|s| s.len() <= 20)
        .and_then(|s| s.parse::<i64>().ok())
        .filter(|v| *v > 0)
        .ok_or_else(|| bad("userId must be a decimal string"))
}

fn request_id(p: &Value) -> Result<i64, ProtocolError> {
    p.get("requestId")
        .and_then(Value::as_str)
        .filter(|s| s.len() <= 20)
        .and_then(|s| s.parse::<i64>().ok())
        .filter(|v| *v > 0)
        .ok_or_else(|| bad("requestId must be a decimal string"))
}

fn flag(p: &Value, key: &str) -> Result<Option<bool>, ProtocolError> {
    match p.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::Bool(b)) => Ok(Some(*b)),
        Some(_) => Err(bad(&format!("{key} must be a boolean"))),
    }
}

impl Hub {
    /// Dispatches the `telegram.*` methods.
    pub(crate) async fn telegram_call(
        self: &Arc<Self>,
        window: &str,
        method: &str,
        p: &Value,
    ) -> Result<Value, ProtocolError> {
        let m = self.telegram_manager().ok_or_else(|| {
            ProtocolError::new(
                ErrorCode::UnsupportedCapability,
                "Telegram is not available",
            )
        })?;
        m.admin(window, method, p).await
    }
}

pub(super) fn status_value(m: &TelegramManager) -> Value {
    let (settings, counts, accounts, pending, storage) = match m.store.get() {
        Some(s) => {
            let settings = s.settings().ok();
            let bot_id = settings
                .as_ref()
                .and_then(|x| x.bot.as_ref())
                .map(|b| b.bot_id);
            let accounts = bot_id
                .and_then(|b| s.accounts(b).ok())
                .map_or(0, |a| a.len());
            let pending = s.pending_requests(now_ms()).map_or(0, |p| p.len());
            let counts = s.outbox_counts().ok();
            let ok = settings.is_some();
            (
                settings,
                counts,
                accounts,
                pending,
                if ok { "ok" } else { "unavailable" },
            )
        }
        None => (None, None, 0, 0, "unavailable"),
    };
    let g = m.lock();
    let enabled = settings.as_ref().is_some_and(|s| s.enabled);
    let state = if storage != "ok" {
        "unavailable"
    } else if !enabled {
        "disabled"
    } else if g.token.is_none() {
        "needs_token"
    } else {
        g.state
    };
    let bot = g
        .bot
        .as_ref()
        .map(|b| json!({"id": b.id.to_string(), "username": b.username, "name": b.name}));
    let q = counts.unwrap_or_default();
    let review = m.hub.upgrade().and_then(|h| h.telegram_review_window());
    json!({
        "revision": m.rev.load(std::sync::atomic::Ordering::SeqCst),
        "enabled": enabled,
        "pairingAllowed": settings.as_ref().is_none_or(|s| s.pairing_allowed),
        "language": g.language,
        "state": state,
        "hasCredential": g.token.is_some(),
        "bot": bot,
        "polling": {
            "lastSuccessAtMs": g.last_success_ms,
            "lastErrorCode": g.last_error,
            "retryAtMs": g.retry_at_ms,
        },
        "counts": {"accounts": accounts, "pending": pending},
        "queue": {"depth": q.queued + q.sending, "sent": q.sent, "failed": q.failed, "unknown": q.unknown},
        "storage": storage,
        "storageReason": (storage != "ok").then(|| g.storage_reason.unwrap_or("database")),
        "webhookActive": g.webhook_active,
        "reviewWindow": review,
    })
}

fn request_view(r: &PairingRequest) -> Value {
    serde_json::to_value(r).unwrap_or(Value::Null)
}

impl TelegramManager {
    fn store(&self) -> Result<&Arc<Store>, ProtocolError> {
        self.store.get().ok_or_else(|| {
            ProtocolError::new(
                ErrorCode::UnsupportedCapability,
                "Telegram storage is unavailable",
            )
        })
    }

    fn bot_id(&self) -> Result<i64, ProtocolError> {
        self.lock()
            .bot
            .as_ref()
            .map(|b| b.id)
            .ok_or_else(|| conflict("the bot is not verified yet"))
    }

    fn account_view(&self, store: &Store, a: &Account) -> Value {
        let global = store.features().unwrap_or_default();
        let mut v = serde_json::to_value(a).unwrap_or(Value::Null);
        // A stored switch of a capability that no longer exists stays in the store and means nothing.
        if let Some(o) = v["overrides"].as_object_mut() {
            o.retain(|id, _| registry::capability(id).is_some());
        }
        v["capabilities"] = json!(registry::effective_map(&global, a));
        v
    }

    pub(super) async fn admin(
        self: &Arc<Self>,
        window: &str,
        method: &str,
        p: &Value,
    ) -> Result<Value, ProtocolError> {
        match method {
            "telegram.status" => Ok(status_value(self)),
            "telegram.setCredential" => self.set_credential(p).await,
            "telegram.clearCredential" => self.clear_credential().await,
            "telegram.configure" => self.configure(p).await,
            "telegram.test" => Ok(self.test().await),
            "telegram.webhook.delete" => self.webhook_delete().await,
            "telegram.pairing.create" => self.pairing_create(false),
            "telegram.pairing.regenerate" => self.pairing_create(true),
            "telegram.pairing.current" => self.pairing_current(),
            "telegram.pairing.cancel" => self.pairing_cancel(),
            "telegram.pairing.pending" => self.pairing_pending(),
            "telegram.pairing.review" => self.pairing_review(window, p),
            "telegram.pairing.decide" => self.pairing_decide(window, p),
            "telegram.accounts.list" => self.accounts_list(),
            "telegram.accounts.update" => self.accounts_update(p),
            "telegram.accounts.disable" => self.accounts_disable(p),
            "telegram.accounts.revoke" => self.accounts_revoke(p),
            "telegram.features.get" => self.features_get(),
            "telegram.features.set" => self.features_set(p),
            "telegram.notifications.get" => self.notifications_get(),
            "telegram.notifications.set" => self.notifications_set(p),
            "telegram.activity.list" => self.activity_list(p),
            _ => Err(ProtocolError::new(
                ErrorCode::UnknownMethod,
                "unknown method",
            )),
        }
    }

    // ------------------------------------------------------------ credential and lifecycle

    async fn set_credential(self: &Arc<Self>, p: &Value) -> Result<Value, ProtocolError> {
        let token = p
            .get("token")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|t| !t.is_empty() && t.len() <= 256)
            .ok_or_else(|| bad("token is required"))?;
        if self.store.get().is_none() {
            // The editor keeps the token as well and sends it once per link. A storage that opens again by itself finds
            // it here.
            if self.client_for(token).is_ok() {
                self.replace_token(Some(token.to_owned()));
            }
            self.reconcile().await;
            self.store()?;
        }
        // Every window sends the stored token when it links. The one already in use replaces nothing: that would
        // interrupt the bot and drop the pairing code on screen. `restart` is the person's own Reconnect.
        let restart = flag(p, "restart")?.unwrap_or(false);
        let in_use = || {
            let g = self.lock();
            !restart && !g.auth_failed && g.token.as_deref() == Some(token)
        };
        if !in_use() {
            let client = self
                .client_for(token)
                .map_err(|_| bad("that does not look like a Telegram bot token"))?;
            // Other failures (offline, Telegram unavailable) keep the token; the supervisor verifies it later.
            if let Err(ApiError::Unauthorized) = client.get_me().await {
                return Err(bad("Telegram rejected this bot token"));
            }
        }
        // Asked again: another window may have sent the same token meanwhile.
        if in_use() {
            self.reconcile().await;
            return Ok(status_value(self));
        }
        self.replace_token(Some(token.to_owned()));
        self.poller_stop().await;
        self.reconcile().await;
        self.changed();
        Ok(status_value(self))
    }

    async fn clear_credential(self: &Arc<Self>) -> Result<Value, ProtocolError> {
        self.replace_token(None);
        self.poller_stop().await;
        {
            let mut g = self.lock();
            g.reviews.clear();
            g.callbacks.clear();
            g.surface.clear();
            g.profile_sig = None;
        }
        if let Some(s) = self.store.get()
            && let Ok(Some(sess)) = s.active_session(now_ms())
        {
            let _ = s.cancel_session(sess.session_id, now_ms());
        }
        self.reconcile().await;
        self.changed();
        Ok(status_value(self))
    }

    async fn configure(self: &Arc<Self>, p: &Value) -> Result<Value, ProtocolError> {
        let store = self.store()?;
        let enabled = flag(p, "enabled")?;
        let pairing = flag(p, "pairingAllowed")?;
        // `language` is an explicit choice; `languageDefault` only fills an unset one (first initialisation
        // from the editor's display language). Anything but en/vi is refused or, for the default, ignored.
        if let Some(l) = p.get("language").and_then(Value::as_str) {
            let l = l.trim().to_ascii_lowercase();
            store
                .set_language(&l)
                .map_err(|_| bad("unsupported language"))?;
            self.lock().language = Some(l);
        } else if let Some(d) = p.get("languageDefault").and_then(Value::as_str) {
            let d = if codemcp_telegram::format::is_vi(Some(d)) {
                "vi"
            } else {
                "en"
            };
            if store.init_language(d).unwrap_or(false) {
                self.lock().language = Some(d.to_owned());
            }
        }
        if let Some(v) = enabled {
            store.set_enabled(v).map_err(|_| internal())?;
            if !v {
                self.poller_stop().await;
                self.lock().live = None;
                if let Ok(Some(sess)) = store.active_session(now_ms()) {
                    let _ = store.cancel_session(sess.session_id, now_ms());
                }
            }
            let _ = store.record_activity(
                now_ms(),
                "bot",
                if v { "enabled" } else { "disabled" },
                None,
                "the Telegram integration was switched in VS Code",
            );
        }
        if let Some(v) = pairing {
            store.set_pairing_allowed(v).map_err(|_| internal())?;
            if !v {
                self.lock().live = None;
                if let Ok(Some(sess)) = store.active_session(now_ms()) {
                    let _ = store.cancel_session(sess.session_id, now_ms());
                }
            }
        }
        self.reconcile().await;
        self.changed();
        Ok(status_value(self))
    }

    async fn poller_stop(&self) {
        self.stop_poller().await;
    }

    async fn test(&self) -> Value {
        let client = {
            let g = self.lock();
            g.token.as_deref().and_then(|t| self.client_for(t).ok())
        };
        let Some(client) = client else {
            return json!({"ok": false, "webhookActive": false, "reason": "needs_token"});
        };
        let me = match client.get_me().await {
            Ok(m) => m,
            Err(e) => {
                return json!({"ok": false, "webhookActive": false, "reason": e.safe_code()});
            }
        };
        let webhook = client
            .get_webhook_info()
            .await
            .map(|w| w.is_active())
            .unwrap_or(false);
        let bot = json!({
            "id": me.id.to_string(),
            "username": me.username.clone().unwrap_or_default(),
            "name": format::sanitize_display(&me.first_name, 64),
        });
        json!({
            "ok": true,
            "bot": bot,
            "webhookActive": webhook,
            "reason": if webhook { json!("webhook_active") } else { Value::Null },
        })
    }

    async fn webhook_delete(self: &Arc<Self>) -> Result<Value, ProtocolError> {
        let client = self
            .lock()
            .token
            .as_deref()
            .and_then(|t| self.client_for(t).ok())
            .ok_or_else(|| conflict("no bot token is set"))?;
        client
            .delete_webhook()
            .await
            .map_err(|e| ProtocolError::new(ErrorCode::TransportUnavailable, e.safe_code()))?;
        if let Some(s) = self.store.get() {
            let _ = s.record_activity(
                now_ms(),
                "bot",
                "webhook_removed",
                None,
                "the webhook was removed from VS Code",
            );
        }
        self.lock().webhook_active = false;
        self.reconcile().await;
        self.changed();
        Ok(status_value(self))
    }

    // ------------------------------------------------------------ pairing

    fn pairing_view(
        &self,
        session_id: i64,
        code: &str,
        expires: i64,
        created: i64,
    ) -> Result<Value, ProtocolError> {
        let username = self
            .lock()
            .bot
            .as_ref()
            .map(|b| b.username.clone())
            .ok_or_else(|| conflict("the bot is not verified yet"))?;
        let link = format!("https://t.me/{username}?start={code}");
        let qr = codemcp_telegram::qr::svg(&link).map_err(|_| internal())?;
        let pending = self
            .store()?
            .session_state(session_id)
            .ok()
            .flatten()
            .map_or(0, |s| s.pending);
        Ok(json!({
            "sessionId": session_id.to_string(),
            "code": code,
            "link": link,
            "qrSvg": qr,
            "createdAtMs": created,
            "expiresAtMs": expires,
            "pending": pending,
        }))
    }

    fn pairing_create(&self, replace: bool) -> Result<Value, ProtocolError> {
        let store = self.store()?;
        let settings = store.settings().map_err(|_| internal())?;
        if !settings.enabled {
            return Err(conflict("Telegram is switched off"));
        }
        if !settings.pairing_allowed {
            return Err(conflict("new pairings are switched off"));
        }
        let bot_id = self.bot_id()?;
        let now = now_ms();
        if !replace && let Some(v) = self.live_view(store, now)? {
            return Ok(v);
        }
        let n = store
            .create_session(bot_id, now, PAIRING_TTL_MS)
            .map_err(|_| internal())?;
        let _ = store.record_activity(
            now,
            "pairing",
            "code_created",
            None,
            "a pairing code was created",
        );
        self.lock().live = Some(Live {
            session_id: n.session.session_id,
            code: n.code.clone(),
        });
        let v = self.pairing_view(
            n.session.session_id,
            &n.code,
            n.session.expires_at_ms,
            n.session.created_at_ms,
        )?;
        self.changed();
        Ok(v)
    }

    fn live_view(&self, store: &Store, now: i64) -> Result<Option<Value>, ProtocolError> {
        let live = self
            .lock()
            .live
            .as_ref()
            .map(|l| (l.session_id, l.code.clone()));
        let Some((sid, code)) = live else {
            return Ok(None);
        };
        match store.active_session(now) {
            Ok(Some(s)) if s.session_id == sid => Ok(Some(self.pairing_view(
                sid,
                &code,
                s.expires_at_ms,
                s.created_at_ms,
            )?)),
            _ => {
                self.lock().live = None;
                Ok(None)
            }
        }
    }

    fn pairing_current(&self) -> Result<Value, ProtocolError> {
        let store = self.store()?;
        Ok(json!({"pairing": self.live_view(store, now_ms())?}))
    }

    fn pairing_cancel(&self) -> Result<Value, ProtocolError> {
        let store = self.store()?;
        let now = now_ms();
        if let Ok(Some(s)) = store.active_session(now) {
            let _ = store.cancel_session(s.session_id, now);
            let _ = store.record_activity(
                now,
                "pairing",
                "cancelled",
                None,
                "the pairing code was cancelled",
            );
        }
        self.lock().live = None;
        self.changed();
        Ok(json!({}))
    }

    fn pairing_pending(&self) -> Result<Value, ProtocolError> {
        let store = self.store()?;
        let list = store.pending_requests(now_ms()).map_err(|_| internal())?;
        Ok(json!({"requests": list.iter().map(request_view).collect::<Vec<_>>()}))
    }

    fn pairing_review(&self, window: &str, p: &Value) -> Result<Value, ProtocolError> {
        let store = self.store()?;
        let id = request_id(p)?;
        let now = now_ms();
        let req = store
            .pending_requests(now)
            .map_err(|_| internal())?
            .into_iter()
            .find(|r| r.request_id == id)
            .ok_or_else(|| conflict("this request is no longer pending"))?;
        let token = random_token(22);
        if token.is_empty() {
            return Err(internal());
        }
        let mut g = self.lock();
        g.reviews.retain(|_, r| r.expires_ms > now);
        g.reviews.insert(
            id,
            Review {
                window: window.to_owned(),
                token: token.clone(),
                expires_ms: (now + REVIEW_TTL_MS).min(req.expires_at_ms),
            },
        );
        drop(g);
        Ok(json!({"request": request_view(&req), "decisionToken": token}))
    }

    fn pairing_decide(self: &Arc<Self>, window: &str, p: &Value) -> Result<Value, ProtocolError> {
        let store = self.store()?;
        let id = request_id(p)?;
        let approve = flag(p, "approve")?.ok_or_else(|| bad("approve is required"))?;
        let token = p
            .get("decisionToken")
            .and_then(Value::as_str)
            .ok_or_else(|| bad("decisionToken is required"))?;
        let now = now_ms();
        {
            let mut g = self.lock();
            let ok = g
                .reviews
                .get(&id)
                .is_some_and(|r| r.window == window && r.token == token && r.expires_ms > now);
            if !ok {
                return Err(conflict(
                    "this review is stale or belongs to another window",
                ));
            }
            g.reviews.remove(&id);
        }
        let outcome = store
            .decide(id, approve, now, Role::Viewer)
            .map_err(|e| match e {
                StoreError::Stale
                | StoreError::Expired
                | StoreError::Consumed
                | StoreError::NotFound => conflict("this request is no longer valid"),
                _ => internal(),
            })?;
        let (view, account, reply, activity) = match outcome {
            DecideOutcome::Approved { request, account } => {
                self.lock().live = None;
                let lang = self.lang(account.language_code.as_deref());
                let text =
                    super::i18n::get(format::is_vi(lang.as_deref()), "pairing.approved").to_owned();
                (
                    request,
                    Some(account),
                    Some(text),
                    ("approved", "an account was paired"),
                )
            }
            DecideOutcome::Denied { request } => {
                let lang = self.lang(request.identity.language_code.as_deref());
                let text =
                    super::i18n::get(format::is_vi(lang.as_deref()), "pairing.denied").to_owned();
                (
                    request,
                    None,
                    Some(text),
                    ("denied", "a pairing request was denied"),
                )
            }
            DecideOutcome::AlreadyPaired { .. } => {
                self.changed();
                return Err(conflict("this Telegram account is already paired"));
            }
        };
        let _ = store.record_activity(
            now,
            "pairing",
            activity.0,
            Some(view.identity.user_id),
            activity.1,
        );
        if let Some(text) = reply {
            let me = Arc::clone(self);
            let chat = view.identity.chat_id;
            let welcome = account.clone();
            tokio::spawn(async move {
                let _ = me.send_text(chat, &text, None).await;
                if let Some(a) = welcome {
                    me.send_welcome(&a).await;
                }
            });
        }
        self.changed();
        let mut out = json!({"request": request_view(&view)});
        if let Some(a) = account {
            out["account"] = self.account_view(store, &a);
        }
        Ok(out)
    }

    // ------------------------------------------------------------ accounts

    fn accounts_list(&self) -> Result<Value, ProtocolError> {
        let store = self.store()?;
        let Some(bot) = self.known_bot_id(store) else {
            return Ok(json!({"accounts": []}));
        };
        let list = store.accounts(bot).map_err(|_| internal())?;
        Ok(
            json!({"accounts": list.iter().map(|a| self.account_view(store, a)).collect::<Vec<_>>()}),
        )
    }

    /// The bot whose accounts are shown: the live one, else the last verified one (read-only views stay available
    /// while the token is missing).
    fn known_bot_id(&self, store: &Store) -> Option<i64> {
        self.lock()
            .bot
            .as_ref()
            .map(|b| b.id)
            .or_else(|| store.settings().ok()?.bot.map(|b| b.bot_id))
    }

    fn account_of(&self, store: &Store, p: &Value) -> Result<(i64, i64), ProtocolError> {
        let uid = user_id(p)?;
        let bot = self
            .known_bot_id(store)
            .ok_or_else(|| conflict("no bot is known yet"))?;
        Ok((bot, uid))
    }

    fn accounts_update(&self, p: &Value) -> Result<Value, ProtocolError> {
        let store = self.store()?;
        let (bot, uid) = self.account_of(store, p)?;
        let mut account = store
            .account(bot, uid)
            .map_err(|_| internal())?
            .ok_or_else(|| conflict("no such account"))?;
        // Validate everything before changing anything.
        let role = p
            .get("role")
            .filter(|v| !v.is_null())
            .map(|r| serde_json::from_value::<Role>(r.clone()).map_err(|_| bad("unknown role")))
            .transpose()?;
        let overrides = p
            .get("overrides")
            .filter(|v| !v.is_null())
            .map(|o| {
                o.as_object()
                    .ok_or_else(|| bad("overrides must be an object"))
            })
            .transpose()?;
        for (k, v) in overrides.into_iter().flatten() {
            if registry::capability(k).is_none() {
                return Err(bad("unknown capability"));
            }
            if !v.is_null() && !v.is_boolean() {
                return Err(bad("an override is true, false or null"));
            }
        }
        if let Some(role) = role {
            account = store.set_role(bot, uid, role).map_err(|_| internal())?;
        }
        for (k, v) in overrides.into_iter().flatten() {
            account = store
                .set_override(bot, uid, k, v.as_bool())
                .map_err(|_| internal())?;
        }
        let _ = store.record_activity(
            now_ms(),
            "account",
            "updated",
            Some(uid),
            "role or permissions changed",
        );
        self.changed();
        Ok(self.account_view(store, &account))
    }

    fn accounts_disable(&self, p: &Value) -> Result<Value, ProtocolError> {
        let store = self.store()?;
        let (bot, uid) = self.account_of(store, p)?;
        let disabled = flag(p, "disabled")?.ok_or_else(|| bad("disabled is required"))?;
        let a = store
            .set_disabled(bot, uid, disabled)
            .map_err(|_| conflict("no such account"))?;
        if disabled {
            self.forget_user(uid);
        }
        let _ = store.record_activity(
            now_ms(),
            "account",
            if disabled { "disabled" } else { "enabled" },
            Some(uid),
            "the account was switched in VS Code",
        );
        self.changed();
        Ok(self.account_view(store, &a))
    }

    fn accounts_revoke(&self, p: &Value) -> Result<Value, ProtocolError> {
        let store = self.store()?;
        let (bot, uid) = self.account_of(store, p)?;
        if !store.revoke(bot, uid).map_err(|_| internal())? {
            return Err(conflict("no such account"));
        }
        self.forget_user(uid);
        let _ = store.record_activity(
            now_ms(),
            "account",
            "revoked",
            Some(uid),
            "the account was revoked in VS Code",
        );
        self.changed();
        Ok(json!({}))
    }

    /// Everything in memory that could still act for a user who was disabled or revoked.
    fn forget_user(&self, uid: i64) {
        let mut g = self.lock();
        g.callbacks.retain(|_, c| c.user_id != uid);
        g.batches.remove(&uid);
        g.rate.remove(&uid);
    }

    // ------------------------------------------------------------ features and notifications

    fn features_get(&self) -> Result<Value, ProtocolError> {
        let store = self.store()?;
        Ok(registry::features_view(
            &store.features().map_err(|_| internal())?,
        ))
    }

    fn features_set(&self, p: &Value) -> Result<Value, ProtocolError> {
        let store = self.store()?;
        let id = p
            .get("id")
            .and_then(Value::as_str)
            .ok_or_else(|| bad("id is required"))?;
        let enabled = flag(p, "enabled")?.ok_or_else(|| bad("enabled is required"))?;
        let cap = registry::capability(id).ok_or_else(|| bad("unknown feature"))?;
        if !cap.supported {
            return Err(ProtocolError::new(
                ErrorCode::UnsupportedCapability,
                cap.unsupported_reason.unwrap_or("not supported"),
            ));
        }
        if enabled && cap.risk != registry::Risk::Safe && flag(p, "confirm")? != Some(true) {
            return Err(bad("this feature needs confirm:true"));
        }
        store.set_feature(id, enabled).map_err(|_| internal())?;
        let _ = store.record_activity(
            now_ms(),
            "feature",
            if enabled { "enabled" } else { "disabled" },
            None,
            id,
        );
        self.changed();
        self.features_get()
    }

    fn notifications_get(&self) -> Result<Value, ProtocolError> {
        let store = self.store()?;
        let settings = store.settings().map_err(|_| internal())?;
        let bot = self.known_bot_id(store);
        let accounts: Vec<Value> = bot
            .and_then(|b| store.accounts(b).ok().map(|a| (b, a)))
            .map(|(b, list)| {
                list.iter()
                    .map(|a| {
                        let prefs = store
                            .prefs(b, a.user_id)
                            .ok()
                            .flatten()
                            .unwrap_or_else(registry::default_prefs);
                        json!({"userId": a.user_id.to_string(), "prefs": prefs})
                    })
                    .collect()
            })
            .unwrap_or_default();
        Ok(json!({
            "enabled": settings.notifications_enabled,
            "catalog": registry::catalog_view(),
            "accounts": accounts,
        }))
    }

    fn notifications_set(&self, p: &Value) -> Result<Value, ProtocolError> {
        let store = self.store()?;
        if let Some(v) = flag(p, "enabled")?
            && p.get("userId").is_none()
        {
            store.set_notifications_enabled(v).map_err(|_| internal())?;
        }
        if p.get("userId").is_some() {
            let (bot, uid) = self.account_of(store, p)?;
            store
                .account(bot, uid)
                .map_err(|_| internal())?
                .ok_or_else(|| conflict("no such account"))?;
            let mut prefs: NotificationPrefs = store
                .prefs(bot, uid)
                .map_err(|_| internal())?
                .unwrap_or_else(registry::default_prefs);
            if let Some(ev) = p.get("events").filter(|v| !v.is_null()) {
                let map = ev
                    .as_object()
                    .ok_or_else(|| bad("events must be an object"))?;
                for (k, v) in map {
                    let def = registry::event(k).ok_or_else(|| bad("unknown event"))?;
                    if !def.supported {
                        return Err(ProtocolError::new(
                            ErrorCode::UnsupportedCapability,
                            def.unsupported_reason.unwrap_or("not supported"),
                        ));
                    }
                    prefs.events.insert(
                        k.clone(),
                        v.as_bool()
                            .ok_or_else(|| bad("an event is true or false"))?,
                    );
                }
            }
            if let Some(l) = p.get("level").filter(|v| !v.is_null()) {
                prefs.level = serde_json::from_value::<NotifyLevel>(l.clone())
                    .map_err(|_| bad("unknown level"))?;
            }
            if let Some(m) = p.get("mode").filter(|v| !v.is_null()) {
                prefs.mode = serde_json::from_value::<NotifyMode>(m.clone())
                    .map_err(|_| bad("unknown mode"))?;
            }
            if let Some(q) = p.get("quietHours") {
                prefs.quiet_hours = if q.is_null() {
                    None
                } else {
                    let q: QuietHours =
                        serde_json::from_value(q.clone()).map_err(|_| bad("invalid quietHours"))?;
                    if q.start_min >= 1440 || q.end_min >= 1440 {
                        return Err(bad("quiet hours are minutes of the day"));
                    }
                    Some(q)
                };
            }
            store.set_prefs(bot, uid, &prefs).map_err(|_| internal())?;
        }
        self.changed();
        self.notifications_get()
    }

    fn activity_list(&self, p: &Value) -> Result<Value, ProtocolError> {
        let store = self.store()?;
        let limit = p
            .get("limit")
            .and_then(Value::as_u64)
            .map_or(50, |l| usize::try_from(l).unwrap_or(50))
            .clamp(1, 200);
        let before = p.get("before").and_then(Value::as_i64);
        let rows = store.list_activity(limit, before).map_err(|_| internal())?;
        let next = (rows.len() == limit)
            .then(|| rows.last().map(|r| r.id))
            .flatten();
        Ok(json!({"entries": rows, "nextBefore": next}))
    }
}
