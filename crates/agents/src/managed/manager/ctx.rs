//! Transaction-scoped state machine behind every committed change.

use super::*;

impl Ctx<'_> {
    pub(super) fn conn(&self) -> &Connection {
        self.tx
    }

    pub(super) fn load(&self, id: &str) -> Result<AgentRow, ManagedError> {
        load_agent(self.conn(), id)?.ok_or(ManagedError::NotFound)
    }

    /// Cancel one agent: fence a live attempt first (the agent is `cancelled` once the runtime
    /// confirms the exit), cancel at once when nothing runs, and leave a terminal agent alone.
    pub(super) fn cancel_row(&mut self, a: &mut AgentRow, why: &str) -> Result<(), ManagedError> {
        match a.state {
            s if s.is_terminal() => {}
            AgentState::Queued | AgentState::Backoff => {
                self.transition(a, AgentState::Cancelled, Some(why))?;
            }
            AgentState::Fencing => {
                a.fence_next = Some("cancelled".into());
                a.status_reason = Some(why.into());
                save_agent(self.tx, a, self.now)?;
            }
            _ => {
                let live = load_attempt(self.conn(), &a.id, a.attempt)?
                    .is_some_and(|att| att.state != "ended");
                if live {
                    self.begin_fence(a, why, "cancelled")?;
                } else {
                    self.transition(a, AgentState::Cancelled, Some(why))?;
                }
            }
        }
        Ok(())
    }

    /// Cancel every non-terminal child of `parent_id`.
    pub(super) fn cancel_children(
        &mut self,
        parent_id: &str,
        why: &str,
    ) -> Result<(), ManagedError> {
        let children = load_agents(
            self.conn(),
            &format!("WHERE parent_id = ?1 AND state NOT IN {TERMINAL_SQL} ORDER BY rowid"),
            &[&parent_id as &dyn rusqlite::ToSql],
        )?;
        for mut child in children {
            self.cancel_row(&mut child, why)?;
        }
        Ok(())
    }

    /// A child whose parent already ended has no one to report to: fence and cancel it.
    pub(super) fn sweep_orphans(&mut self) -> Result<(), ManagedError> {
        let orphans = load_agents(
            self.conn(),
            &format!(
                "WHERE parent_id IS NOT NULL AND state NOT IN {TERMINAL_SQL}
                 AND parent_id IN (SELECT id FROM agents WHERE state IN {TERMINAL_SQL})
                 ORDER BY rowid"
            ),
            &[],
        )?;
        for mut child in orphans {
            self.cancel_row(&mut child, "parent_ended")?;
        }
        Ok(())
    }

    /// The only way a state changes: checked against the table, journaled, persisted.
    pub(super) fn transition(
        &mut self,
        a: &mut AgentRow,
        to: AgentState,
        reason: Option<&str>,
    ) -> Result<(), ManagedError> {
        if !allowed_transition(a.state, to) {
            return Err(conflict("invalid_transition"));
        }
        let note = match reason {
            Some(r) => format!("{} -> {} ({r})", a.state.as_str(), to.as_str()),
            None => format!("{} -> {}", a.state.as_str(), to.as_str()),
        };
        record_event(self.tx, &a.id, self.now, "state", &note)?;
        a.state = to;
        a.state_since_ms = self.now;
        if let Some(r) = reason {
            a.status_reason = Some(r.to_string());
        }
        if to != AgentState::Backoff {
            a.backoff_until_ms = None;
        }
        if to != AgentState::Fencing {
            a.fence_next = None;
        }
        if to.is_terminal() {
            fence_live_attempts(self.tx, &a.id, self.now)?;
            self.mem.forget(&a.id);
        }
        save_agent(self.tx, a, self.now)?;
        Ok(())
    }

    pub(super) fn occupying(&self, backend: Option<&str>) -> Result<usize, ManagedError> {
        const LIVE: &str =
            "state IN ('starting','working','completion_pending','fencing','backoff')";
        let n: i64 = match backend {
            Some(b) => self.conn().query_row(
                &format!("SELECT COUNT(*) FROM agents WHERE {LIVE} AND backend_id = ?1"),
                [b],
                |r| r.get(0),
            )?,
            None => self.conn().query_row(
                &format!("SELECT COUNT(*) FROM agents WHERE {LIVE}"),
                [],
                |r| r.get(0),
            )?,
        };
        Ok(usize::try_from(n).unwrap_or(usize::MAX))
    }

    /// Capacity of a backend right now: the live resolver's answer, else what was stored.
    pub(super) fn capacity_of(&self, backend: &BackendInfo) -> usize {
        self.capacity
            .as_ref()
            .and_then(|f| f(&backend.id))
            .unwrap_or(backend.capacity) as usize
    }

    pub(super) fn has_capacity(&self, backend: &BackendInfo) -> Result<bool, ManagedError> {
        Ok(self.occupying(None)? < self.limits.max_total
            && self.occupying(Some(&backend.id))? < self.capacity_of(backend))
    }

    /// The first candidate of the agent with free capacity, searching in the owner's order from
    /// `after` (exclusive; `None` starts at the first candidate) and wrapping around. When the
    /// search starts after the backend the agent holds right now, that backend is the last
    /// choice and counts as free (the agent itself occupies it).
    pub(super) fn pick_candidate(
        &self,
        a: &AgentRow,
        after: Option<usize>,
    ) -> Result<Option<BackendInfo>, ManagedError> {
        let n = a.candidates.len();
        let first = after.map_or(0, |i| i + 1);
        for step in 0..n {
            let i = (first + step) % n;
            let b = &a.candidates[i];
            if after == Some(i) {
                if self.capacity_of(b) > 0 {
                    return Ok(Some(b.clone()));
                }
            } else if after.is_none() && self.has_capacity(b)? {
                return Ok(Some(b.clone()));
            } else if after.is_some() && self.occupying(Some(&b.id))? < self.capacity_of(b) {
                // A retry moves between backends: the agent is already counted in the global
                // total, so only the backend's own room matters.
                return Ok(Some(b.clone()));
            }
        }
        Ok(None)
    }

    /// Replace (or create) the attempt of an agent. The old attempt is fenced and the new row
    /// inserted in this one transaction, so there is no moment where both are valid.
    pub(super) fn start_attempt(
        &mut self,
        a: &mut AgentRow,
        follow_up: Option<String>,
    ) -> Result<(), ManagedError> {
        let previous = if a.attempt > 0 {
            load_attempt(self.conn(), &a.id, a.attempt)?
        } else {
            None
        };
        fence_live_attempts(self.tx, &a.id, self.now)?;
        let session_hint = match (&follow_up, &previous) {
            (Some(_), Some(p)) if a.backend.supports_followup => parse_resource(p),
            _ => None,
        };
        if let Some(m) = &follow_up {
            a.archive_completion();
            a.turn += 1;
            a.turn_message = Some(m.clone());
        }
        a.attempt += 1;
        if follow_up.is_some() || a.attempt == 1 {
            a.turn_first_attempt = a.attempt;
        }
        if follow_up.is_none() && a.attempt > a.turn_first_attempt && a.candidates.len() > 1 {
            // A retry: move on to the next backend of the owner's order. Nothing is replayed on
            // the backend that just failed unless it is the only one left with capacity.
            let current = a.candidates.iter().position(|b| b.id == a.backend.id);
            if let Some(next) = self.pick_candidate(a, current)? {
                a.backend = next;
            }
        }
        let claim_secret = random_secret()?;
        let deadline = self.now + RecoveryPolicy::ms(self.policy.claim_deadline);
        insert_attempt(
            self.tx,
            &a.id,
            a.attempt,
            &sha256_hex(&claim_secret),
            deadline,
            self.now,
            &a.backend.id,
        )?;
        a.last_activity_ms = self.now;
        let retry = a.attempt > a.turn_first_attempt;
        let task_prompt = match (&session_hint, &follow_up) {
            (Some(_), Some(m)) => m.clone(),
            _ => {
                let (cp, facts): (Option<String>, Vec<JournalEntry>) = if retry || a.turn > 1 {
                    (a.checkpoint.clone(), load_facts(self.conn(), &a.id)?)
                } else {
                    (None, Vec::new())
                };
                continuation_text(
                    &a.task_prompt,
                    a.turn_message.as_deref(),
                    cp.as_deref(),
                    &facts,
                    retry,
                )
            }
        };
        let reason = if retry { Some("retry") } else { None };
        self.transition(a, AgentState::Starting, reason)?;
        self.effects.push(Effect::SpawnAttempt {
            agent_id: a.id.clone(),
            attempt: a.attempt,
            turn: a.turn,
            backend: a.backend.id.clone(),
            task_prompt,
            claim_secret,
            deadline_ms: deadline,
            session_hint,
            workspace_identity: a.workspace_identity.clone(),
            parent_id: a.parent_id.clone(),
            depth: a.depth,
            options: a.options.clone(),
        });
        Ok(())
    }

    pub(super) fn kill_effect(&mut self, a: &AgentRow, reason: &str) -> Result<(), ManagedError> {
        if let Some(att) = load_attempt(self.conn(), &a.id, a.attempt)?
            && att.state != "ended"
        {
            self.effects.push(Effect::KillAttempt {
                agent_id: a.id.clone(),
                attempt: a.attempt,
                resource: parse_resource(&att),
                reason: reason.to_string(),
            });
        }
        Ok(())
    }

    /// Revoke the current attempt and wait for the runtime to confirm it is gone.
    pub(super) fn begin_fence(
        &mut self,
        a: &mut AgentRow,
        reason: &str,
        next: &str,
    ) -> Result<(), ManagedError> {
        fence_live_attempts(self.tx, &a.id, self.now)?;
        self.kill_effect(a, reason)?;
        self.mem.forget(&a.id);
        a.fence_next = Some(next.to_string());
        self.transition(a, AgentState::Fencing, Some(reason))
    }

    /// The fenced attempt is physically gone: do what the fence was for.
    pub(super) fn resolve_fence(&mut self, a: &mut AgentRow) -> Result<(), ManagedError> {
        match a.fence_next.clone().as_deref() {
            Some("retry") => {
                let used = a.attempt - a.turn_first_attempt + 1;
                if used < a.max_attempts {
                    let delay = self
                        .policy
                        .backoff_delay(u32::try_from(used).unwrap_or(u32::MAX));
                    a.backoff_until_ms = Some(self.now + RecoveryPolicy::ms(delay));
                    self.transition(a, AgentState::Backoff, None)
                } else {
                    self.transition(a, AgentState::Failed, None)
                }
            }
            Some("cancelled") => {
                // A child fenced because its parent ended keeps saying so.
                let why = match a.status_reason.as_deref() {
                    Some(r @ ("cancelled_with_parent" | "parent_ended")) => r.to_owned(),
                    _ => "cancelled_by_owner".to_owned(),
                };
                self.transition(a, AgentState::Cancelled, Some(&why))
            }
            Some("interrupted") => self.transition(a, AgentState::Interrupted, None),
            _ => self.transition(a, AgentState::Failed, None),
        }
    }

    pub(super) fn finish_completion(&mut self, a: &mut AgentRow) -> Result<(), ManagedError> {
        let Some(c) = a.completion.clone() else {
            return Err(conflict("no_completion"));
        };
        if a.backend.supports_followup {
            self.transition(a, AgentState::Idle, None)
        } else {
            self.kill_effect(a, "turn_complete")?;
            self.transition(a, c.status.terminal_state(), None)
        }
    }

    pub(super) fn drain_queue(&mut self) -> Result<(), ManagedError> {
        let queued = load_agents(self.conn(), "WHERE state = 'queued' ORDER BY rowid", &[])?;
        for mut a in queued {
            if let Some(b) = self.pick_candidate(&a, None)? {
                a.backend = b;
                self.start_attempt(&mut a, None)?;
            }
        }
        Ok(())
    }

    pub(super) fn tick_agent(&mut self, a: &mut AgentRow) -> Result<(), ManagedError> {
        let now = self.now;
        match a.state {
            AgentState::Starting => {
                if let Some(att) = load_attempt(self.conn(), &a.id, a.attempt)?
                    && att.state == "issued"
                    && now > att.claim_expires_ms
                {
                    self.begin_fence(a, "claim_timeout", "retry")?;
                }
            }
            AgentState::Working => {
                let Some(att) = load_attempt(self.conn(), &a.id, a.attempt)? else {
                    return Ok(());
                };
                // The absolute ceiling runs from the claim / start of the turn; no call of the child moves it.
                let turn_start = att
                    .claimed_ms
                    .unwrap_or(att.started_ms)
                    .max(a.state_since_ms);
                if now >= turn_start + RecoveryPolicy::ms(self.policy.absolute_ceiling) {
                    self.kill_effect(a, "ceiling")?;
                    return self.transition(a, AgentState::Failed, Some("ceiling"));
                }
                let silent_since = turn_start.max(a.last_completed_response_ms.unwrap_or(0));
                let busy = self
                    .mem
                    .inflight
                    .get(&(a.id.clone(), a.attempt))
                    .is_some_and(|s| !s.is_empty());
                let hint = self
                    .mem
                    .hints
                    .get(&a.id)
                    .filter(|(attempt, _)| *attempt == a.attempt)
                    .map_or(0, |(_, at)| *at);
                let base = silent_since.max(hint);
                if !busy && now >= base + RecoveryPolicy::ms(self.policy.inactivity) {
                    self.begin_fence(a, "inactivity", "retry")?;
                }
            }
            AgentState::CompletionPending => {
                if now >= a.state_since_ms + RecoveryPolicy::ms(self.policy.completion_drain) {
                    self.finish_completion(a)?;
                }
            }
            AgentState::Idle => {
                if now >= a.state_since_ms + RecoveryPolicy::ms(self.policy.idle_ttl) {
                    let to = a
                        .completion
                        .as_ref()
                        .map_or(AgentState::Completed, |c| c.status.terminal_state());
                    self.kill_effect(a, "idle_ttl")?;
                    self.transition(a, to, Some("idle_ttl"))?;
                }
            }
            AgentState::Fencing => {
                if now >= a.state_since_ms + RecoveryPolicy::ms(self.policy.cleanup_deadline) {
                    self.transition(a, AgentState::Unknown, Some("cleanup_unconfirmed"))?;
                }
            }
            AgentState::Backoff if a.backoff_until_ms.is_some_and(|t| now >= t) => {
                self.start_attempt(a, None)?;
            }
            _ => {}
        }
        Ok(())
    }

    /// End every non-terminal agent matching `pick` as `interrupted`.
    pub(super) fn interrupt_where(
        &mut self,
        reason: &str,
        note: &str,
        pick: impl Fn(&AgentRow) -> bool,
    ) -> Result<(), ManagedError> {
        let live = load_agents(
            self.conn(),
            &format!("WHERE state NOT IN {TERMINAL_SQL} ORDER BY rowid"),
            &[],
        )?;
        for mut a in live.into_iter().filter(|a| pick(a)) {
            if a.state != AgentState::Fencing {
                // A fencing agent's attempt already got its kill; everything else gets one now.
                self.kill_effect(&a, reason)?;
            }
            record_event(self.tx, &a.id, self.now, "interrupted", note)?;
            self.transition(&mut a, AgentState::Interrupted, Some(reason))?;
        }
        Ok(())
    }
}
