//! Executing the manager's effects: start an attempt on its backend, continue it with a follow-up, end it. What the
//! backend observed is mapped to the manager's reports; a final answer read from the page completes nothing, only an
//! accepted `agent_complete` does.

use super::backends::{AttemptSpec, Progress, TurnFailure, TurnOutput};
use super::runtime::{Attempt, ManagedRuntime, lock, now_ms};
use codemcp_agents::managed::{AttemptPhase, Effect, ExitInfo, redact_secrets};
use serde_json::{Value, json};
use std::sync::Arc;
use std::sync::atomic::Ordering;
use std::time::{Duration, Instant};
use tokio::task::JoinHandle;

/// Longest `lastVisibleReply` kept, in characters.
const VISIBLE_CHARS: usize = 2000;

impl ManagedRuntime {
    /// Executes what the manager asked for. Each effect runs on its own task.
    pub fn execute(self: &Arc<Self>, effects: Vec<Effect>) -> Vec<JoinHandle<()>> {
        let mut handles = Vec::new();
        for effect in effects {
            let me = Arc::clone(self);
            match effect {
                Effect::SpawnAttempt {
                    agent_id,
                    attempt,
                    turn,
                    backend,
                    task_prompt,
                    claim_secret,
                    workspace_identity,
                    parent_id,
                    options,
                    ..
                } => {
                    let spec = AttemptSpec {
                        backend,
                        agent_id,
                        attempt,
                        turn,
                        task_prompt,
                        claim_secret,
                        workspace_identity,
                        parent_id,
                        generation: None,
                        options,
                    };
                    handles.push(tokio::spawn(async move { me.run_attempt(spec).await }));
                }
                Effect::FollowUp {
                    agent_id,
                    attempt,
                    message,
                    ..
                } => handles.push(tokio::spawn(async move {
                    me.run_follow_up(agent_id, attempt, message).await;
                })),
                Effect::KillAttempt {
                    agent_id,
                    attempt,
                    resource,
                    reason,
                } => handles.push(tokio::spawn(async move {
                    me.kill(agent_id, attempt, resource, reason).await;
                })),
            }
        }
        handles
    }

    fn report_progress(&self, agent_id: &str, attempt: i64, phase: AttemptPhase) {
        if let Some(m) = &self.manager {
            let _ = m.attempt_progress(agent_id, attempt, phase);
        }
    }

    fn progress_fn(&self, agent_id: &str, attempt: i64) -> Progress {
        let mgr = self.manager.clone();
        let agent = agent_id.to_owned();
        Arc::new(move |phase: AttemptPhase| {
            if let Some(m) = &mgr {
                let _ = m.attempt_progress(&agent, attempt, phase);
            }
        })
    }

    async fn run_attempt(self: Arc<Self>, mut spec: AttemptSpec) {
        let Some(m) = self.manager.clone() else {
            return;
        };
        self.report_progress(&spec.agent_id, spec.attempt, AttemptPhase::Acquiring);
        let Some(view) = m.owner_get(&spec.agent_id) else {
            return;
        };
        spec.generation = view["generation"].as_u64();
        let Some(backend) = self.registry.get(&spec.backend).cloned() else {
            let _ = self.finish_attempt_raw(
                &spec.agent_id,
                spec.attempt,
                ExitInfo {
                    retryable: false,
                    detail: Some("the backend of this agent is not available".to_owned()),
                    reason: Some("backend_unavailable".to_owned()),
                    ..ExitInfo::default()
                },
            );
            return;
        };
        let progress = self.progress_fn(&spec.agent_id, spec.attempt);
        let live = match backend.open(&spec, progress).await {
            Ok(live) => live,
            Err(info) => {
                let _ = self.finish_attempt_raw(&spec.agent_id, spec.attempt, info);
                return;
            }
        };
        let att = Arc::new(Attempt {
            agent_id: spec.agent_id.clone(),
            attempt: spec.attempt,
            backend: Arc::clone(&backend),
            live,
            exited: Default::default(),
            killed: Default::default(),
        });
        lock(&self.attempts).insert((spec.agent_id.clone(), spec.attempt), att.clone());
        let mut resource = att.live.resource();
        if let Some(o) = resource.as_object_mut() {
            o.insert("kind".to_owned(), json!(backend.id()));
        }
        if m.attempt_started(&spec.agent_id, spec.attempt, resource)
            .is_err()
        {
            // The attempt was fenced while its surface opened: nothing may run in it.
            att.killed.store(true, Ordering::SeqCst);
            att.live.cancel().await;
            lock(&self.attempts).remove(&(spec.agent_id.clone(), spec.attempt));
            return;
        }
        self.report_progress(&spec.agent_id, spec.attempt, AttemptPhase::SurfaceReady);
        let result = att.live.start(&spec).await;
        self.after_turn(&att, spec.turn, result).await;
    }

    async fn run_follow_up(self: Arc<Self>, agent_id: String, attempt: i64, message: String) {
        let att = lock(&self.attempts)
            .get(&(agent_id.clone(), attempt))
            .cloned();
        let Some(att) = att else {
            // The conversation is gone (for example a restart): report it so the manager starts a replacement.
            let _ = self.finish_attempt_raw(
                &agent_id,
                attempt,
                ExitInfo {
                    detail: Some("the chat of this agent is gone".to_owned()),
                    reason: Some("followup_unavailable".to_owned()),
                    ..ExitInfo::default()
                },
            );
            return;
        };
        let turn = self
            .manager
            .as_ref()
            .and_then(|m| m.owner_get(&agent_id))
            .and_then(|v| v["turn"].as_i64())
            .unwrap_or(0);
        let result = att.live.follow_up(message).await;
        self.after_turn(&att, turn, result).await;
    }

    /// The backend finished a turn (a final answer in the agent's session) or failed.
    async fn after_turn(
        self: &Arc<Self>,
        att: &Arc<Attempt>,
        turn: i64,
        result: Result<TurnOutput, TurnFailure>,
    ) {
        match result {
            Ok(out) => {
                let text = redact_secrets(&out.visible);
                let clipped: String = text.chars().take(VISIBLE_CHARS).collect();
                lock(&self.visible).insert(att.agent_id.clone(), (now_ms(), clipped));
                self.await_completion(att, turn).await;
            }
            Err(f) => self.turn_failed(att, f).await,
        }
    }

    /// A final answer was observed. Only an accepted `agent_complete` completes the turn: wait the grace for an
    /// in-flight or late one, then end the attempt as "no completion".
    async fn await_completion(self: &Arc<Self>, att: &Arc<Attempt>, turn: i64) {
        let Some(m) = self.manager.clone() else {
            return;
        };
        let grace = att.backend.no_completion_grace();
        let deadline = Instant::now() + grace;
        let notify = m.subscribe();
        loop {
            if att.killed.load(Ordering::SeqCst) || att.exited.load(Ordering::SeqCst) {
                return;
            }
            let Some(v) = m.owner_get(&att.agent_id) else {
                return;
            };
            let state = v["state"].as_str().unwrap_or("");
            if v["attempt"].as_i64() != Some(att.attempt)
                || !matches!(state, "working" | "starting")
            {
                return;
            }
            let _ = turn;
            let left = deadline.saturating_duration_since(Instant::now());
            if left.is_zero() {
                break;
            }
            tokio::select! {
                () = notify.notified() => {}
                () = tokio::time::sleep(left.min(Duration::from_millis(250))) => {}
            }
        }
        self.end_attempt(
            att,
            ExitInfo {
                detail: Some(
                    "a final answer was seen on the page but the agent never reported a completion"
                        .to_owned(),
                ),
                reason: Some("no_completion".to_owned()),
                ..ExitInfo::default()
            },
        )
        .await;
    }

    async fn turn_failed(self: &Arc<Self>, att: &Arc<Attempt>, f: TurnFailure) {
        if att.killed.load(Ordering::SeqCst) {
            return;
        }
        // A turn that already has its accepted completion is not failed by what the page did afterwards.
        if f.soft
            && let Some(v) = self
                .manager
                .as_ref()
                .and_then(|m| m.owner_get(&att.agent_id))
            && v["attempt"].as_i64() == Some(att.attempt)
            && matches!(v["state"].as_str(), Some("completion_pending" | "idle"))
        {
            return;
        }
        self.end_attempt(att, f.info).await;
    }

    /// Physically ends the attempt (stop generation, release its surface), then reports the exit. A surface that
    /// cannot be confirmed released is not reported: the manager's cleanup deadline then makes the agent `unknown`.
    async fn end_attempt(self: &Arc<Self>, att: &Arc<Attempt>, mut info: ExitInfo) {
        att.killed.store(true, Ordering::SeqCst);
        att.live.cancel().await;
        if !att.live.release().await {
            return;
        }
        info.killed = info.killed || info.reason.as_deref() == Some("killed");
        if let Some(effects) = self.finish_attempt(att, info) {
            self.execute(effects);
        }
    }

    fn finish_attempt(&self, att: &Attempt, info: ExitInfo) -> Option<Vec<Effect>> {
        if att.exited.swap(true, Ordering::SeqCst) {
            return None;
        }
        lock(&self.attempts).remove(&(att.agent_id.clone(), att.attempt));
        self.manager
            .as_ref()?
            .attempt_exited(&att.agent_id, att.attempt, info)
            .ok()
    }

    fn finish_attempt_raw(
        self: &Arc<Self>,
        agent_id: &str,
        attempt: i64,
        info: ExitInfo,
    ) -> Option<()> {
        lock(&self.attempts).remove(&(agent_id.to_owned(), attempt));
        let effects = self
            .manager
            .as_ref()?
            .attempt_exited(agent_id, attempt, info)
            .ok()?;
        self.execute(effects);
        Some(())
    }

    async fn kill(
        self: Arc<Self>,
        agent_id: String,
        attempt: i64,
        resource: Option<Value>,
        reason: String,
    ) {
        let att = lock(&self.attempts)
            .get(&(agent_id.clone(), attempt))
            .cloned();
        let backend = att.as_ref().map(|a| Arc::clone(&a.backend)).or_else(|| {
            let kind = resource.as_ref()?["kind"].as_str()?;
            self.registry.get(kind).cloned()
        });
        // Let the model's last message finish rendering before the surface goes, when the turn simply ended.
        if matches!(reason.as_str(), "turn_complete" | "idle_ttl")
            && !self.shutting.load(Ordering::SeqCst)
            && let Some(b) = &backend
        {
            tokio::time::sleep(b.settle_grace()).await;
        }
        let info = ExitInfo {
            killed: true,
            detail: Some(format!("ended by the runtime: {reason}")),
            reason: Some("killed".to_owned()),
            ..ExitInfo::default()
        };
        match att {
            Some(att) => self.end_attempt(&att, info).await,
            None => {
                // No live attempt here (it never started, or the gateway restarted): release what it may have left.
                if let (Some(b), Some(res)) = (&backend, &resource)
                    && !b.reap(res).await
                {
                    return;
                }
                lock(&self.attempts).remove(&(agent_id.clone(), attempt));
                if let Some(m) = &self.manager
                    && let Ok(effects) = m.attempt_exited(&agent_id, attempt, info)
                {
                    self.execute(effects);
                }
            }
        }
    }
}
