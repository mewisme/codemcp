//! Admission: spawn, follow-up, cancel and delete.

use super::*;

impl Manager {
    /// Admit a managed agent. The agent is persisted before any effect is returned; it either
    /// starts (`SpawnAttempt` effect) or waits in the queue.
    pub fn spawn(&self, req: SpawnRequest) -> Result<SpawnOutcome, ManagedError> {
        let invalid = |m: &str| ManagedError::Invalid(m.to_string());
        if req.controller.trim().is_empty() {
            return Err(invalid("controller is required"));
        }
        if req.workspace_identity.trim().is_empty() {
            return Err(invalid("workspace identity is required"));
        }
        if req.task_prompt.trim().is_empty() {
            return Err(invalid("task prompt is required"));
        }
        if req.task_prompt.len() > MAX_PROMPT_BYTES {
            return Err(invalid("task prompt is too large"));
        }
        if let Some(k) = &req.idempotency_key
            && (k.is_empty() || k.len() > 128)
        {
            return Err(invalid("idempotency key must be 1..=128 bytes"));
        }
        let mut candidates = vec![req.backend.clone()];
        for b in &req.fallbacks {
            if !candidates.iter().any(|c| c.id == b.id) {
                candidates.push(b.clone());
            }
        }
        if candidates.iter().any(|b| !b.can_run_unattended) {
            return Err(ManagedError::Unsupported(
                "backend cannot run unattended".into(),
            ));
        }
        if candidates.iter().all(|b| b.capacity == 0) {
            return Err(ManagedError::Unsupported("backend has no capacity".into()));
        }
        if let Some(p) = &req.policy {
            p.validate()?;
        }
        if let Some(o) = &req.options {
            let text = serde_json::to_string(o).unwrap_or_default();
            if !o.is_object() || text.len() > MAX_OPTIONS_BYTES {
                return Err(invalid("spawn options must be a small JSON object"));
            }
        }
        let scopes = normalize_scopes(&req.scopes);
        let (outcome, effects) = self.run(true, |c| {
            if let Some(key) = &req.idempotency_key {
                let found = load_agents(
                    c.conn(),
                    "WHERE controller = ?1 AND idempotency_key = ?2",
                    &[&req.controller as &dyn rusqlite::ToSql, key],
                )?;
                if let Some(a) = found.into_iter().next() {
                    return Ok((a.id, a.state, false));
                }
            }
            let mut depth = 0;
            let mut root = String::new();
            let mut parent_policy: Option<AgentPolicy> = None;
            if let Some(pid) = &req.parent_id {
                let parent = load_agent(c.conn(), pid)?
                    .filter(|p| p.controller == req.controller)
                    .ok_or(ManagedError::NotFound)?;
                if parent.state.is_terminal() {
                    return Err(conflict("parent_terminal"));
                }
                if parent.workspace_identity != req.workspace_identity {
                    return Err(invalid("child must share the parent's workspace"));
                }
                depth = parent.depth + 1;
                if scopes.iter().any(|s| !parent.scopes.contains(s)) {
                    return Err(ManagedError::ScopeEscalation);
                }
                if depth > c.limits.max_depth {
                    return Err(ManagedError::Limit("depth".into()));
                }
                let children: i64 = c.conn().query_row(
                    &format!(
                        "SELECT COUNT(*) FROM agents WHERE parent_id = ?1 AND state NOT IN {TERMINAL_SQL}"
                    ),
                    [pid],
                    |r| r.get(0),
                )?;
                if children as usize >= c.limits.max_children_per_parent {
                    return Err(ManagedError::Limit("children_per_parent".into()));
                }
                root = parent.root_id.clone();
                parent_policy = parent.policy.clone();
            }
            let mine: i64 = c.conn().query_row(
                &format!(
                    "SELECT COUNT(*) FROM agents WHERE controller = ?1 AND state NOT IN {TERMINAL_SQL}"
                ),
                [&req.controller],
                |r| r.get(0),
            )?;
            if mine as usize >= c.limits.max_agents_per_controller {
                return Err(ManagedError::Limit("agents_per_controller".into()));
            }
            // Delegated servers are never inherited: a child has those it asks for, and only ones its parent has.
            let policy = match (&req.policy, &parent_policy) {
                (own, Some(parent)) => Some(own.clone().unwrap_or_default().within(parent)),
                (Some(own), None) => {
                    let mut own = own.clone();
                    if req.parent_id.is_some() {
                        own.capabilities.clear();
                    }
                    Some(own)
                }
                (None, None) => None,
            }
            .filter(|p| !p.is_empty());
            if let Some(p) = &policy {
                p.validate()?;
            }
            let queued: i64 = c.conn().query_row(
                "SELECT COUNT(*) FROM agents WHERE state = 'queued'",
                [],
                |r| r.get(0),
            )?;
            // The first candidate with free capacity; it starts unless agents are already
            // waiting for that same backend (the queue is first come, first served).
            let mut chosen: Option<BackendInfo> = None;
            for b in &candidates {
                if c.has_capacity(b)? {
                    let waiting: i64 = c.conn().query_row(
                        "SELECT COUNT(*) FROM agents WHERE state = 'queued' AND backend_id = ?1",
                        [&b.id],
                        |r| r.get(0),
                    )?;
                    if waiting == 0 {
                        chosen = Some(b.clone());
                        break;
                    }
                }
            }
            let can_start = chosen.is_some();
            if !can_start && queued as usize >= c.limits.max_queue {
                return Err(ManagedError::Limit("queue_full".into()));
            }
            let id = AgentId::generate()?.0;
            if root.is_empty() {
                root = id.clone();
            }
            let first_line = req
                .task_prompt
                .lines()
                .find(|l| !l.trim().is_empty())
                .unwrap_or("");
            let mut a = AgentRow {
                id: id.clone(),
                parent_id: req.parent_id.clone(),
                root_id: root,
                depth,
                controller: req.controller.clone(),
                backend: chosen.unwrap_or_else(|| req.backend.clone()),
                workspace_identity: req.workspace_identity.clone(),
                generation: req.generation,
                scopes: scopes.clone(),
                task_prompt_hash: sha256_hex(&req.task_prompt),
                task_prompt: req.task_prompt.clone(),
                turn_message: None,
                summary: sanitize_line(first_line, MAX_SUMMARY_CHARS),
                state: AgentState::Queued,
                revision: 1,
                attempt: 0,
                max_attempts: i64::from(c.policy.max_attempts),
                turn: 1,
                turn_first_attempt: 1,
                created_ms: c.now,
                updated_ms: c.now,
                state_since_ms: c.now,
                last_activity_ms: c.now,
                last_completed_response_ms: None,
                status_reason: None,
                idempotency_key: req.idempotency_key.clone(),
                completion: None,
                checkpoint: None,
                checkpoint_rev: 0,
                reasoning: Vec::new(),
                backoff_until_ms: None,
                fence_next: None,
                parent_session_hash: req.parent_session.as_ref().map(|k| k.hash().to_string()),
                completion_history: Vec::new(),
                candidates: candidates.clone(),
                policy,
                options: req.options.clone(),
            };
            insert_agent(c.tx, &a)?;
            record_event(c.tx, &a.id, c.now, "state", "admitted")?;
            if can_start {
                c.start_attempt(&mut a, None)?;
            }
            Ok::<_, ManagedError>((a.id, a.state, true))
        })?;
        Ok(SpawnOutcome {
            agent_id: outcome.0,
            state: outcome.1,
            created: outcome.2,
            effects,
        })
    }

    /// Owner sends a follow-up to an `idle` agent: starts turn + 1 as a new attempt.
    pub fn send(
        &self,
        controller: &str,
        agent_id: &str,
        message: &str,
        if_revision: Option<i64>,
    ) -> Result<Vec<Effect>, ManagedError> {
        if message.trim().is_empty() {
            return Err(ManagedError::Invalid("message is required".into()));
        }
        if message.len() > MAX_PROMPT_BYTES {
            return Err(ManagedError::Invalid("message is too large".into()));
        }
        let (_, effects) = self.run(true, |c| {
            let mut a = c.load(agent_id)?;
            if a.controller != controller {
                return Err(ManagedError::NotFound);
            }
            if if_revision.is_some_and(|r| r != a.revision) {
                return Err(conflict("stale_revision"));
            }
            if a.state != AgentState::Idle {
                return Err(ManagedError::Conflict(format!(
                    "state_{}",
                    a.state.as_str()
                )));
            }
            if !a.backend.supports_followup {
                return Err(conflict("followup_unsupported"));
            }
            if !c.has_capacity(&a.backend)? {
                return Err(ManagedError::Limit("capacity".into()));
            }
            let bound = a.backend.supports_followup
                && load_attempt(c.conn(), &a.id, a.attempt)?
                    .is_some_and(|att| att.state == "claimed");
            if !bound {
                return c.start_attempt(&mut a, Some(message.to_string()));
            }
            // The chat and its MCP session live on: same attempt, same binding, next turn.
            a.archive_completion();
            a.turn += 1;
            a.turn_message = Some(message.to_string());
            a.turn_first_attempt = a.attempt;
            a.last_activity_ms = c.now;
            c.mem.hints.remove(&a.id);
            record_event(c.tx, &a.id, c.now, "followup", &format!("turn {}", a.turn))?;
            c.transition(&mut a, AgentState::Working, None)?;
            c.effects.push(Effect::FollowUp {
                agent_id: a.id.clone(),
                attempt: a.attempt,
                turn: a.turn,
                message: message.to_string(),
                backend: a.backend.id.clone(),
            });
            Ok(())
        })?;
        Ok(effects)
    }

    /// Owner cancels. A running attempt is fenced first and the agent only becomes `cancelled`
    /// once the runtime confirms the exit; past `cleanup_deadline` it becomes `unknown`.
    /// Live children of the agent are fenced and cancelled in the same transaction, so a
    /// cancelled parent never leaves a child with authority.
    pub fn cancel(&self, controller: &str, agent_id: &str) -> Result<CancelOutcome, ManagedError> {
        self.cancel_turn(controller, agent_id, None)
    }

    /// [`Manager::cancel`] that only applies to one turn of the agent: a holder of a stale
    /// handle (an earlier turn) is refused with `stale_turn` and nothing changes.
    pub fn cancel_turn(
        &self,
        controller: &str,
        agent_id: &str,
        expect_turn: Option<i64>,
    ) -> Result<CancelOutcome, ManagedError> {
        let (state, effects) = self.run(true, |c| {
            let mut a = c.load(agent_id)?;
            if a.controller != controller {
                return Err(ManagedError::NotFound);
            }
            if expect_turn.is_some_and(|t| t != a.turn) {
                return Err(conflict("stale_turn"));
            }
            c.cancel_row(&mut a, "cancelled_by_owner")?;
            c.cancel_children(&a.id, "cancelled_with_parent")?;
            Ok::<_, ManagedError>(a.state)
        })?;
        Ok(CancelOutcome { state, effects })
    }

    /// Owner removes an agent that never ran: no attempt was ever started (it is queued, or it
    /// ended while still queued) and it has no children. Anything that ran is a record of real
    /// work and is refused with `not_deletable`; an agent with children with `has_children`.
    pub fn delete_unrun(&self, controller: &str, agent_id: &str) -> Result<(), ManagedError> {
        self.run(false, |c| {
            let a = c.load(agent_id)?;
            if a.controller != controller {
                return Err(ManagedError::NotFound);
            }
            if a.attempt != 0 || !(a.state == AgentState::Queued || a.state.is_terminal()) {
                return Err(conflict("not_deletable"));
            }
            let children: i64 = c.tx.query_row(
                "SELECT COUNT(*) FROM agents WHERE parent_id = ?1",
                params![agent_id],
                |r| r.get(0),
            )?;
            if children > 0 {
                return Err(conflict("has_children"));
            }
            for table in ["events", "journal", "attempts"] {
                c.tx.execute(
                    &format!("DELETE FROM {table} WHERE agent_id = ?1"),
                    params![agent_id],
                )?;
            }
            c.tx.execute("DELETE FROM agents WHERE id = ?1", params![agent_id])?;
            c.mem.forget(agent_id);
            Ok::<_, ManagedError>(())
        })?;
        Ok(())
    }
}
