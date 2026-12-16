//! The child side: session binding, claim, authority and the child-only tools.

use super::*;

impl Manager {
    /// The managed child a session is bound to (from a claim), whether the binding is still
    /// active, was fenced, or its agent has since been pruned (a tombstone remembers the session).
    /// A session that never claimed is `Ok(None)`. A storage failure is an error, never `None`: the
    /// gateway must deny the call then, because it cannot tell an owner session from a child's.
    pub fn session_binding(
        &self,
        key: &SessionKey,
    ) -> Result<Option<SessionBindingInfo>, ManagedError> {
        self.read(|conn, _| {
            let Some(att) = find_attempt_by_session(conn, key.hash())? else {
                return Ok(
                    find_tombstone(conn, key.hash())?.map(|agent_id| SessionBindingInfo {
                        agent_id,
                        attempt: 0,
                        active: false,
                    }),
                );
            };
            let Some(a) = load_agent(conn, &att.agent_id)? else {
                return Ok(Some(SessionBindingInfo {
                    agent_id: att.agent_id,
                    attempt: att.attempt,
                    active: false,
                }));
            };
            let active =
                att.state == "claimed" && a.attempt == att.attempt && !a.state.is_terminal();
            Ok(Some(SessionBindingInfo {
                agent_id: att.agent_id,
                attempt: att.attempt,
                active,
            }))
        })
    }

    /// Consume the one-time claim for the session that presents it. Atomic compare-and-consume;
    /// exactly one caller wins, and a session is bound at most once, ever.
    pub fn claim(
        &self,
        key: &SessionKey,
        agent_id: &str,
        claim_secret: &str,
    ) -> Result<ChildAuthority, ClaimError> {
        self.claim_diagnosed(key, agent_id, claim_secret)
            .map_err(|f| f.error)
    }

    /// [`Manager::claim`] with the private reason of a rejection, for privileged diagnostics only.
    pub fn claim_diagnosed(
        &self,
        key: &SessionKey,
        agent_id: &str,
        claim_secret: &str,
    ) -> Result<ChildAuthority, ClaimFailure> {
        self.claim_checked(key, agent_id, claim_secret, None)
    }

    /// [`Manager::claim_diagnosed`] for a claim that must come from one workspace: `expect` is the
    /// (workspace identity, generation) the claiming call runs in. A claim from anywhere else is
    /// rejected before the claim is consumed, inside the same transaction.
    pub fn claim_checked(
        &self,
        key: &SessionKey,
        agent_id: &str,
        claim_secret: &str,
        expect: Option<(&str, i64)>,
    ) -> Result<ChildAuthority, ClaimFailure> {
        let reject = |reason| ClaimFailure {
            error: ClaimError::Rejected,
            reason,
        };
        let hash = sha256_hex(claim_secret);
        let (auth, _) = self.run::<_, ClaimFailure>(false, |c| {
            let Some(mut a) =
                load_agent(c.conn(), agent_id).map_err(|_| reject(ClaimReason::Storage))?
            else {
                return Err(reject(ClaimReason::UnknownAgent));
            };
            if let Some((workspace, generation)) = expect
                && (a.workspace_identity != workspace || a.generation != generation)
            {
                return Err(reject(ClaimReason::WorkspaceChanged));
            }
            if a.parent_session_hash.as_deref() == Some(key.hash()) {
                return Err(reject(ClaimReason::ParentSession));
            }
            let Some(att) = load_attempt(c.conn(), agent_id, a.attempt)
                .map_err(|_| reject(ClaimReason::Storage))?
            else {
                return Err(reject(ClaimReason::WrongAttempt));
            };
            if let Some(bound) = find_attempt_by_session(c.conn(), key.hash())
                .map_err(|_| reject(ClaimReason::Storage))?
            {
                let same = bound.agent_id == agent_id
                    && bound.attempt == a.attempt
                    && bound.state == "claimed";
                return Err(reject(if same {
                    ClaimReason::Reused
                } else {
                    ClaimReason::SessionBound
                }));
            }
            if find_tombstone(c.conn(), key.hash())
                .map_err(|_| reject(ClaimReason::Storage))?
                .is_some()
            {
                return Err(reject(ClaimReason::SessionBound));
            }
            let n =
                c.tx.execute(
                    "UPDATE attempts SET state = 'claimed', claimed_ms = ?3, session_hash = ?4
                     WHERE agent_id = ?1 AND attempt = ?2 AND state = 'issued'
                       AND claim_hash = ?5 AND claim_expires_ms >= ?3
                       AND EXISTS (SELECT 1 FROM agents
                                   WHERE id = ?1 AND state = 'starting' AND attempt = ?2)",
                    params![agent_id, a.attempt, c.now, key.hash(), hash],
                )
                .map_err(|_| reject(ClaimReason::Storage))?;
            if n != 1 {
                let reason = if att.state == "claimed" {
                    ClaimReason::Reused
                } else if att.state != "issued" {
                    ClaimReason::Fenced
                } else if a.state != AgentState::Starting {
                    ClaimReason::State
                } else if att.claim_hash != hash {
                    ClaimReason::WrongSecret
                } else if c.now > att.claim_expires_ms {
                    ClaimReason::Expired
                } else {
                    ClaimReason::State
                };
                return Err(reject(reason));
            }
            c.tx.execute(
                "INSERT OR REPLACE INTO session_tombstones (session_hash, agent_id, ended_ms)
                 VALUES (?1, ?2, ?3)",
                params![key.hash(), agent_id, c.now],
            )
            .map_err(|_| reject(ClaimReason::Storage))?;
            a.last_activity_ms = c.now;
            c.transition(&mut a, AgentState::Working, None)
                .map_err(|_| reject(ClaimReason::Storage))?;
            Ok(authority_of(&a))
        })?;
        Ok(auth)
    }

    /// Moves the binding of a claimed attempt to a new session, on proof of the attempt's claim secret. Some providers
    /// open a new MCP session for each tool call, so the session that claimed is gone by the time the agent reports; the
    /// secret (never stored in clear) is what identifies the agent then. Only the claimed, unfinished attempt of the
    /// agent can be rebound, and only to a session that never was bound before. The old session stays ended.
    pub fn rebind_session(
        &self,
        key: &SessionKey,
        agent_id: &str,
        claim_secret: &str,
    ) -> Result<(), ClaimFailure> {
        let reject = |reason| ClaimFailure {
            error: ClaimError::Rejected,
            reason,
        };
        let hash = sha256_hex(claim_secret);
        self.run::<_, ClaimFailure>(false, |c| {
            let Some(a) =
                load_agent(c.conn(), agent_id).map_err(|_| reject(ClaimReason::Storage))?
            else {
                return Err(reject(ClaimReason::UnknownAgent));
            };
            if a.state.is_terminal() {
                return Err(reject(ClaimReason::State));
            }
            let Some(att) = load_attempt(c.conn(), agent_id, a.attempt)
                .map_err(|_| reject(ClaimReason::Storage))?
            else {
                return Err(reject(ClaimReason::WrongAttempt));
            };
            if att.state != "claimed" {
                return Err(reject(ClaimReason::Fenced));
            }
            if att.claim_hash != hash {
                return Err(reject(ClaimReason::WrongSecret));
            }
            if let Some(bound) = find_attempt_by_session(c.conn(), key.hash())
                .map_err(|_| reject(ClaimReason::Storage))?
            {
                return if bound.agent_id == agent_id && bound.attempt == a.attempt {
                    Ok(())
                } else {
                    Err(reject(ClaimReason::SessionBound))
                };
            }
            if find_tombstone(c.conn(), key.hash())
                .map_err(|_| reject(ClaimReason::Storage))?
                .is_some()
            {
                return Err(reject(ClaimReason::SessionBound));
            }
            c.tx.execute(
                "UPDATE attempts SET session_hash = ?3
                 WHERE agent_id = ?1 AND attempt = ?2 AND state = 'claimed' AND claim_hash = ?4",
                params![agent_id, a.attempt, key.hash(), hash],
            )
            .map_err(|_| reject(ClaimReason::Storage))?;
            c.tx.execute(
                "INSERT OR REPLACE INTO session_tombstones (session_hash, agent_id, ended_ms)
                 VALUES (?1, ?2, ?3)",
                params![key.hash(), agent_id, c.now],
            )
            .map_err(|_| reject(ClaimReason::Storage))?;
            Ok(())
        })
        .map(|_| ())
    }

    /// Authority of a child to make new calls, derived from stored state on every call: the
    /// session must be bound to the current claimed attempt and the agent `working`.
    pub fn authority(&self, key: &SessionKey) -> Result<ChildAuthority, AuthError> {
        let guard = lock(&self.inner);
        let (a, _) = child_rows(&guard.store.conn, key)?;
        if a.state != AgentState::Working {
            return Err(AuthError::NotWorking(a.state));
        }
        Ok(authority_of(&a))
    }

    /// Like [`Manager::authority`] but also valid while a completed turn drains (`completion_pending`), so operations
    /// already in flight can finish, and while the finished turn waits for a follow-up (`idle`), so an identical
    /// `agent_complete` retry that lands after the drain is still answered idempotently. The caller restricts what such a
    /// session may do to `agent_complete`.
    pub fn drain_authority(&self, key: &SessionKey) -> Result<ChildAuthority, AuthError> {
        let guard = lock(&self.inner);
        let (a, _) = child_rows(&guard.store.conn, key)?;
        let finished_turn = a.state == AgentState::Idle && a.completion.is_some();
        if !matches!(a.state, AgentState::Working | AgentState::CompletionPending) && !finished_turn
        {
            return Err(AuthError::NotWorking(a.state));
        }
        Ok(authority_of(&a))
    }

    /// Replace the checkpoint (<= 8 KiB). `if_revision` is the checkpoint revision the writer
    /// last saw. Returns the new checkpoint revision.
    pub fn checkpoint(
        &self,
        key: &SessionKey,
        text: &str,
        if_revision: Option<i64>,
    ) -> Result<i64, ManagedError> {
        if text.len() > MAX_CHECKPOINT_BYTES {
            return Err(ManagedError::Invalid("checkpoint is too large".into()));
        }
        let (rev, _) = self.run(false, |c| {
            let (mut a, _) = child_rows(c.conn(), key)?;
            if a.state != AgentState::Working {
                return Err(ManagedError::Unauthorized);
            }
            if if_revision.is_some_and(|r| r != a.checkpoint_rev) {
                return Err(conflict("stale_revision"));
            }
            a.checkpoint = Some(text.to_string());
            a.checkpoint_rev += 1;
            a.last_activity_ms = c.now;
            save_agent(c.tx, &mut a, c.now)?;
            Ok::<_, ManagedError>(a.checkpoint_rev)
        })?;
        Ok(rev)
    }

    /// Append a user-facing progress line (sanitized, secrets redacted, ring of 50).
    pub fn reasoning(&self, key: &SessionKey, text: &str) -> Result<(), ManagedError> {
        let clean = sanitize_line(text, MAX_REASONING_BYTES);
        if clean.is_empty() {
            return Err(ManagedError::Invalid("progress line is empty".into()));
        }
        self.run(false, |c| {
            let (mut a, _) = child_rows(c.conn(), key)?;
            if a.state != AgentState::Working {
                return Err(ManagedError::Unauthorized);
            }
            a.reasoning.push(ReasoningEntry {
                at: c.now,
                text: clean.clone(),
            });
            if a.reasoning.len() > REASONING_RING {
                let drop = a.reasoning.len() - REASONING_RING;
                a.reasoning.drain(..drop);
            }
            a.last_activity_ms = c.now;
            save_agent(c.tx, &mut a, c.now)?;
            Ok::<_, ManagedError>(())
        })
        .map(|_| ())
    }

    /// The one canonical completion of this turn, accepted only from the claimed session of the
    /// current attempt. Committed with the move to `completion_pending`; an identical repeat
    /// returns the stored completion, a different one conflicts.
    pub fn complete(
        &self,
        key: &SessionKey,
        input: CompleteInput,
    ) -> Result<Completion, ManagedError> {
        let status = CompletionStatus::parse(&input.status)
            .ok_or_else(|| ManagedError::Invalid("unknown completion status".into()))?;
        if input.summary.len() > MAX_COMPLETION_SUMMARY_BYTES {
            return Err(ManagedError::Invalid("summary is too large".into()));
        }
        if input.result_markdown.len() > MAX_COMPLETION_BODY_BYTES {
            return Err(ManagedError::Invalid("result is too large".into()));
        }
        // An empty report is not an outcome: the summary is always needed, and a `completed` turn
        // must carry the report itself (the other statuses may explain themselves in the summary).
        if input.summary.trim().is_empty() {
            return Err(ManagedError::Invalid("a completion needs a summary".into()));
        }
        if status == CompletionStatus::Completed && input.result_markdown.trim().is_empty() {
            return Err(ManagedError::Invalid(
                "a completed report needs resultMarkdown; use partial or blocked when there is none"
                    .into(),
            ));
        }
        let (done, _) = self.run(false, |c| {
            let (mut a, _) = child_rows(c.conn(), key)?;
            if let Some(existing) = &a.completion
                && existing.turn == a.turn
                && existing.attempt == a.attempt
            {
                let same = existing.status == status
                    && existing.summary == input.summary
                    && existing.result_markdown == input.result_markdown;
                return if same {
                    Ok(existing.clone())
                } else {
                    Err(conflict("completion_exists"))
                };
            }
            if a.completion.is_none()
                && a.completion_history.last().is_some_and(|prev| {
                    prev.status == status
                        && prev.summary == input.summary
                        && prev.result_markdown == input.result_markdown
                })
            {
                // verbatim repeat of the previous turn's answer for a turn that has none
                return Err(conflict("stale_completion"));
            }
            if a.state != AgentState::Working {
                return Err(ManagedError::Unauthorized);
            }
            let done = Completion {
                turn: a.turn,
                status,
                summary: input.summary.clone(),
                result_markdown: input.result_markdown.clone(),
                provenance: PROVENANCE.to_string(),
                attempt: a.attempt,
                at: c.now,
            };
            a.completion = Some(done.clone());
            a.last_activity_ms = c.now;
            c.transition(&mut a, AgentState::CompletionPending, None)?;
            Ok::<_, ManagedError>(done)
        })?;
        Ok(done)
    }

    /// A child's MCP call starts. Needs current (`working`) authority.
    pub fn call_started(&self, key: &SessionKey, op_id: &str) -> Result<(), ManagedError> {
        if op_id.is_empty() || op_id.len() > 64 {
            return Err(ManagedError::Invalid(
                "operation id must be 1..=64 bytes".into(),
            ));
        }
        self.read(|conn, mem| {
            let (a, _) = child_rows(conn, key)?;
            if a.state != AgentState::Working {
                return Err(ManagedError::Unauthorized);
            }
            mem.inflight
                .entry((a.id, a.attempt))
                .or_default()
                .insert(op_id.to_string());
            Ok(())
        })
    }

    /// A child's MCP call finished. Only this moves `last_completed_response`. Allowed while a
    /// completed turn drains.
    pub fn call_finished(
        &self,
        key: &SessionKey,
        op_id: &str,
        _outcome: CallOutcome,
    ) -> Result<(), ManagedError> {
        self.run(false, |c| {
            let (mut a, _) = child_rows(c.conn(), key)?;
            if !matches!(a.state, AgentState::Working | AgentState::CompletionPending) {
                return Err(ManagedError::Unauthorized);
            }
            let slot = (a.id.clone(), a.attempt);
            if let Some(ops) = c.mem.inflight.get_mut(&slot) {
                ops.remove(op_id);
                if ops.is_empty() {
                    c.mem.inflight.remove(&slot);
                }
            }
            a.last_completed_response_ms = Some(c.now);
            a.last_activity_ms = c.now;
            save_agent(c.tx, &mut a, c.now)?;
            Ok::<_, ManagedError>(())
        })
        .map(|_| ())
    }

    /// Calls of this session's attempt that started and have not finished.
    pub fn in_flight(&self, key: &SessionKey) -> usize {
        self.read(|conn, mem| {
            let (a, _) = child_rows(conn, key)?;
            Ok(mem.inflight.get(&(a.id, a.attempt)).map_or(0, HashSet::len))
        })
        .unwrap_or(0)
    }
}
