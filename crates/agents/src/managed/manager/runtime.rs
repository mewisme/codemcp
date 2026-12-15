//! Runtime reports: attempt lifecycle, recovery, timers and completion fencing.

use super::*;

impl Manager {
    /// The runtime reports where an attempt actually runs (endpoint, account, model, effort).
    /// Labels only; they are clipped and shown in views and the audit.
    pub fn attempt_routed(
        &self,
        agent_id: &str,
        attempt: i64,
        route: &Route,
    ) -> Result<(), ManagedError> {
        let route = route.sanitized();
        self.run(false, |c| {
            if set_attempt_route(c.tx, agent_id, attempt, &route)? {
                Ok(())
            } else {
                Err(ManagedError::NotFound)
            }
        })?;
        Ok(())
    }

    /// The runtime reports usage of an attempt; reports add up.
    pub fn attempt_usage(
        &self,
        agent_id: &str,
        attempt: i64,
        usage: &AttemptUsage,
    ) -> Result<(), ManagedError> {
        self.run(false, |c| {
            if load_attempt(c.conn(), agent_id, attempt)?.is_none() {
                return Err(ManagedError::NotFound);
            }
            add_attempt_usage(c.tx, agent_id, attempt, usage)?;
            Ok::<_, ManagedError>(())
        })?;
        Ok(())
    }

    /// The runtime started the process of an attempt; `resource` is its opaque reference
    /// (never a secret), kept so a kill or a follow-up can find it.
    pub fn attempt_started(
        &self,
        agent_id: &str,
        attempt: i64,
        resource: Value,
    ) -> Result<(), ManagedError> {
        let text = serde_json::to_string(&resource)
            .map_err(|_| ManagedError::Invalid("resource is not JSON".into()))?;
        if text.len() > 4096 {
            return Err(ManagedError::Invalid("resource is too large".into()));
        }
        self.run(false, |c| {
            let n = c.tx.execute(
                "UPDATE attempts SET resource_json = ?3 WHERE agent_id = ?1 AND attempt = ?2
                 AND state != 'ended'",
                params![agent_id, attempt, text],
            )?;
            if n == 0 {
                return Err(ManagedError::NotFound);
            }
            Ok(())
        })
        .map(|_| ())
    }

    /// The runtime confirms an attempt's process is gone. An exit of the current attempt with no
    /// completion is a failure and follows the retry policy; an old attempt's exit only updates
    /// that attempt.
    pub fn attempt_exited(
        &self,
        agent_id: &str,
        attempt: i64,
        info: ExitInfo,
    ) -> Result<Vec<Effect>, ManagedError> {
        let reason = info.reason.as_deref().and_then(sanitize_reason);
        let exit = json!({
            "code": info.code,
            "killed": info.killed,
            "detail": info.detail.as_deref().map(|d| sanitize_line(d, 256)),
            "retryable": info.retryable,
            "ambiguousSubmission": info.ambiguous_submission,
            "reason": reason,
        })
        .to_string();
        let (_, effects) = self.run(true, |c| {
            let mut a = c.load(agent_id)?;
            let att = load_attempt(c.conn(), agent_id, attempt)?.ok_or(ManagedError::NotFound)?;
            if att.state == "ended" {
                return Ok(());
            }
            c.tx.execute(
                "UPDATE attempts SET state = 'ended', end_reason = ?3, exit_json = ?4,
                    fenced_ms = COALESCE(fenced_ms, ?5)
                 WHERE agent_id = ?1 AND attempt = ?2",
                params![
                    agent_id,
                    attempt,
                    if info.killed { "killed" } else { "exited" },
                    exit,
                    c.now
                ],
            )?;
            if a.attempt != attempt {
                return Ok(());
            }
            c.mem.forget(&a.id);
            // The prompt may have been accepted: never resubmit. Otherwise a non-retryable exit
            // fails with its own reason. Only a retry-bound fence is overridden; a cancel or an
            // interruption in progress still ends as asked.
            let fail_reason = if info.ambiguous_submission {
                Some("submission_ambiguous".to_string())
            } else if !info.retryable {
                Some(reason.clone().unwrap_or_else(|| "not_retryable".into()))
            } else {
                None
            };
            match a.state {
                AgentState::Starting | AgentState::Working => {
                    let why = reason.as_deref().unwrap_or("backend_exit");
                    a.fence_next = Some("retry".into());
                    c.transition(&mut a, AgentState::Fencing, Some(why))?;
                    match fail_reason {
                        Some(r) => c.transition(&mut a, AgentState::Failed, Some(&r)),
                        None => c.resolve_fence(&mut a),
                    }
                }
                AgentState::Fencing => match fail_reason {
                    Some(r) if a.fence_next.as_deref() == Some("retry") => {
                        c.transition(&mut a, AgentState::Failed, Some(&r))
                    }
                    _ => c.resolve_fence(&mut a),
                },
                AgentState::CompletionPending => c.finish_completion(&mut a),
                _ => Ok(()),
            }
        })?;
        Ok(effects)
    }

    /// Start of the workspace-change fence: every non-terminal agent whose generation is not
    /// `current` (all of them for `None`) loses its authority and ends `interrupted` with reason
    /// `workspace_changed`. Nothing is retried or moved to another workspace.
    pub fn fence_workspace(&self, current: Option<i64>) -> Result<Vec<Effect>, ManagedError> {
        let (_, effects) = self.run(true, |c| {
            c.interrupt_where("workspace_changed", "workspace changed", |a| {
                current != Some(a.generation)
            })
        })?;
        Ok(effects)
    }

    /// Crash recovery; call at gateway start before anything runs. Every non-terminal agent
    /// becomes `interrupted` (never resumed), every attempt is fenced and ended, claims are
    /// revoked. Committed completions are untouched. Returns the backend resources that may
    /// still be alive so the caller can reap them.
    pub fn recover(&self) -> Result<Vec<OrphanResource>, ManagedError> {
        let (orphans, _) = self.run(false, |c| {
            let mut orphans = Vec::new();
            let mut stmt = c.conn().prepare(
                "SELECT agent_id, attempt, resource_json FROM attempts
                 WHERE state != 'ended' AND resource_json IS NOT NULL ORDER BY agent_id, attempt",
            )?;
            let rows = stmt.query_map([], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, i64>(1)?,
                    r.get::<_, String>(2)?,
                ))
            })?;
            for row in rows {
                let (agent_id, attempt, json) = row?;
                if let Ok(resource) = serde_json::from_str(&json) {
                    orphans.push(OrphanResource {
                        agent_id,
                        attempt,
                        resource,
                    });
                }
            }
            drop(stmt);
            let live = load_agents(
                c.conn(),
                &format!("WHERE state NOT IN {TERMINAL_SQL} ORDER BY rowid"),
                &[],
            )?;
            for mut a in live {
                record_event(
                    c.tx,
                    &a.id,
                    c.now,
                    "recover",
                    "gateway restarted; not resumed",
                )?;
                c.transition(&mut a, AgentState::Interrupted, Some("gateway_restart"))?;
            }
            c.tx.execute(
                "UPDATE attempts SET state = 'ended', end_reason = 'gateway_restart',
                    fenced_ms = COALESCE(fenced_ms, ?1) WHERE state != 'ended'",
                [c.now],
            )?;
            c.effects.clear();
            Ok::<_, ManagedError>(orphans)
        })?;
        Ok(orphans)
    }

    /// Deterministic timer pass: claim deadlines, inactivity, ceiling, cleanup deadline, backoff,
    /// idle TTL, completion drain, queue. Idempotent for a given instant.
    pub fn tick(&self) -> Result<Vec<Effect>, ManagedError> {
        let (_, effects) = self.run(true, |c| {
            let live = load_agents(
                c.conn(),
                &format!("WHERE state NOT IN {TERMINAL_SQL} AND state != 'queued' ORDER BY rowid"),
                &[],
            )?;
            for mut a in live {
                c.tick_agent(&mut a)?;
            }
            c.sweep_orphans()?;
            prune(c.tx, c.now)?;
            Ok::<_, ManagedError>(())
        })?;
        Ok(effects)
    }

    /// Start queued agents that now fit, FIFO.
    pub fn drain_queue(&self) -> Result<Vec<Effect>, ManagedError> {
        let (_, effects) = self.run(true, |_| Ok::<_, ManagedError>(()))?;
        Ok(effects)
    }

    /// The runtime reports the in-flight operations of a completed turn are done.
    pub fn finish_completion(
        &self,
        agent_id: &str,
        attempt: i64,
    ) -> Result<Vec<Effect>, ManagedError> {
        let (_, effects) = self.run(true, |c| {
            let mut a = c.load(agent_id)?;
            if a.attempt == attempt && a.state == AgentState::CompletionPending {
                c.finish_completion(&mut a)?;
            }
            Ok::<_, ManagedError>(())
        })?;
        Ok(effects)
    }

    /// The provider showed activity (for example a streaming reply). Defers the inactivity
    /// timer, but never the absolute ceiling.
    pub fn hint_provider_activity(&self, agent_id: &str, attempt: i64) {
        let now = self.clock.now_ms();
        lock(&self.inner)
            .mem
            .hints
            .insert(agent_id.to_string(), (attempt, now));
    }

    /// The runtime reports how far the provider session of an attempt got. Recorded as one event
    /// line (a repeat of the previous phase is not recorded again, so the bounded event ring is
    /// not flooded). `generating` and `tool_active` are provider-activity hints that defer the
    /// inactivity timer; no phase ever counts as a completed MCP response or as a completion.
    pub fn attempt_progress(
        &self,
        agent_id: &str,
        attempt: i64,
        phase: AttemptPhase,
    ) -> Result<(), ManagedError> {
        self.run(false, |c| {
            let a = c.load(agent_id)?;
            if a.state.is_terminal() || a.attempt != attempt {
                return Err(conflict("stale_attempt"));
            }
            let note = format!("attempt {attempt}: {}", phase.as_str());
            let last: Option<String> = c
                .conn()
                .query_row(
                    "SELECT note FROM events WHERE agent_id = ?1 AND kind = 'progress'
                     ORDER BY id DESC LIMIT 1",
                    [agent_id],
                    |r| r.get(0),
                )
                .optional()?;
            if last.as_deref() != Some(note.as_str()) {
                record_event(c.tx, agent_id, c.now, "progress", &note)?;
            }
            if phase.is_activity() {
                c.mem.hints.insert(agent_id.to_string(), (attempt, c.now));
            }
            Ok::<_, ManagedError>(())
        })
        .map(|_| ())
    }
}
