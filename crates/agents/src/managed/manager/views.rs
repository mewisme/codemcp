//! Read models and the server-observed journal.

use super::*;

pub(super) fn child_rows(
    conn: &Connection,
    key: &SessionKey,
) -> Result<(AgentRow, AttemptRow), AuthError> {
    let att = find_attempt_by_session(conn, key.hash())
        .map_err(|_| AuthError::Storage)?
        .ok_or(AuthError::Revoked)?;
    let a = load_agent(conn, &att.agent_id)
        .map_err(|_| AuthError::Storage)?
        .ok_or(AuthError::Revoked)?;
    if a.state.is_terminal() || a.attempt != att.attempt || att.state != "claimed" {
        return Err(AuthError::Revoked);
    }
    Ok((a, att))
}

pub(super) fn authority_of(a: &AgentRow) -> ChildAuthority {
    ChildAuthority {
        agent_id: a.id.clone(),
        attempt: a.attempt,
        turn: a.turn,
        workspace_identity: a.workspace_identity.clone(),
        generation: a.generation,
        scopes: a.scopes.clone(),
        parent_controller: a.controller.clone(),
        backend: a.backend.id.clone(),
        policy: a.policy.clone(),
    }
}

pub(super) fn completion_json(c: &Completion) -> Value {
    json!({
        "turn": c.turn,
        "status": c.status.as_str(),
        "summary": c.summary,
        "resultMarkdown": c.result_markdown,
        "provenance": c.provenance,
        "provenanceNote": "Reported by the delegated agent itself; the gateway has not verified it.",
        "attempt": c.attempt,
        "at": c.at,
    })
}

pub(super) fn view(a: &AgentRow, owner: bool) -> Value {
    let recent: Vec<&str> = a
        .reasoning
        .iter()
        .rev()
        .take(5)
        .rev()
        .map(|r| r.text.as_str())
        .collect();
    let mut v = json!({
        "id": a.id,
        "parentId": a.parent_id,
        "rootId": a.root_id,
        "depth": a.depth,
        "backend": a.backend.id,
        "candidates": a.candidates.iter().map(|b| b.id.as_str()).collect::<Vec<_>>(),
        "kind": a.backend.kind.as_str(),
        "state": a.state.as_str(),
        "attempt": a.attempt,
        "generation": a.generation,
        "attemptGeneration": a.attempt,
        "turn": a.turn,
        "revision": a.revision,
        "summary": a.summary,
        "scopes": a.scopes.iter().map(|c| c.as_str()).collect::<Vec<_>>(),
        "progress": {
            "hasCheckpoint": a.checkpoint.is_some(),
            "checkpointRevision": a.checkpoint_rev,
            "reasoning": recent,
        },
        "lastCompletedResponseMs": a.last_completed_response_ms,
        "statusReason": a.status_reason,
        "result": a.completion.as_ref().map(completion_json),
        "resultHistory": a.completion_history.iter().map(completion_json).collect::<Vec<_>>(),
        "createdMs": a.created_ms,
        "updatedMs": a.updated_ms,
        "lastActivityMs": a.last_activity_ms,
    });
    if owner && let Some(o) = v.as_object_mut() {
        o.insert("controller".into(), json!(a.controller));
        o.insert("workspaceIdentity".into(), json!(a.workspace_identity));
    }
    if let Some(p) = &a.policy
        && let Some(o) = v.as_object_mut()
    {
        o.insert("policy".into(), json!(p));
        o.insert("policySummary".into(), json!(p.summary()));
    }
    v
}

/// Every attempt of an agent with the backend it ran on, where it ran and what it used.
fn attempts_json(conn: &Connection, agent_id: &str) -> Value {
    let rows = load_attempts(conn, agent_id).unwrap_or_default();
    Value::Array(
        rows.into_iter()
            .map(|att| {
                let usage = load_attempt_usage(conn, agent_id, att.attempt).unwrap_or_default();
                json!({
                    "attempt": att.attempt,
                    "backend": att.backend_id,
                    "state": att.state,
                    "startedMs": att.started_ms,
                    "route": att.route,
                    "usage": usage,
                })
            })
            .collect(),
    )
}

impl Manager {
    /// Attempts whose claim was issued and has neither been consumed nor expired: the window in which a session
    /// that proves nothing yet could still become a child.
    pub fn claims_pending(&self) -> usize {
        let now = self.clock.now_ms();
        self.read(|conn, _| {
            let n: i64 = conn.query_row(
                "SELECT COUNT(*) FROM attempts a JOIN agents g ON g.id = a.agent_id
                 WHERE a.state = 'issued' AND a.claim_expires_ms > ?1 AND g.state = 'starting'",
                [now],
                |r| r.get(0),
            )?;
            Ok(usize::try_from(n).unwrap_or(usize::MAX))
        })
        .unwrap_or(0)
    }

    /// Record a fact the SERVER observed (never the child). Text is sanitized and clipped to
    /// 512 bytes; text that looks like a secret is refused.
    pub fn record_fact(
        &self,
        agent_id: &str,
        attempt: i64,
        fact: Fact,
    ) -> Result<(), ManagedError> {
        let trimmed = fact.text.trim();
        if trimmed.is_empty() {
            return Err(ManagedError::Invalid("fact is empty".into()));
        }
        if redact_secrets(trimmed) != trimmed {
            return Err(ManagedError::Invalid("fact looks like a secret".into()));
        }
        let flat = sanitize_line(trimmed, usize::MAX);
        let text = clip_bytes(&flat, super::super::journal::JOURNAL_FACT_BYTES).to_string();
        self.run(false, |c| {
            let a = c.load(agent_id)?;
            if a.state.is_terminal() || a.attempt != attempt {
                return Err(conflict("stale_attempt"));
            }
            push_fact(c.tx, agent_id, attempt, c.now, fact.kind, &text)?;
            Ok::<_, ManagedError>(())
        })
        .map(|_| ())
    }

    /// The facts kept for an agent, oldest first.
    pub fn facts(&self, agent_id: &str) -> Result<Vec<JournalEntry>, ManagedError> {
        self.read(|conn, _| Ok(load_facts(conn, agent_id)?))
    }

    // ---- views -----------------------------------------------------------------------------

    /// One agent as its controller sees it; a foreign or unknown id is `None`.
    pub fn get(&self, controller: &str, agent_id: &str) -> Option<Value> {
        self.read(|conn, _| {
            Ok(load_agent(conn, agent_id)?
                .filter(|a| a.controller == controller)
                .map(|a| {
                    let mut v = view(&a, false);
                    if let Some(o) = v.as_object_mut() {
                        o.insert("attempts".into(), attempts_json(conn, &a.id));
                    }
                    v
                }))
        })
        .ok()
        .flatten()
    }

    /// The controller's agents, oldest first.
    pub fn list(&self, controller: &str, filter: &ListFilter) -> Vec<Value> {
        self.list_rows(Some(controller), filter, false)
    }

    /// One agent for the local owner UI (any controller).
    pub fn owner_get(&self, agent_id: &str) -> Option<Value> {
        self.read(|conn, _| {
            Ok(load_agent(conn, agent_id)?.map(|a| {
                let mut v = view(&a, true);
                if let Some(o) = v.as_object_mut() {
                    o.insert("attempts".into(), attempts_json(conn, &a.id));
                }
                v
            }))
        })
        .ok()
        .flatten()
    }

    /// Every agent for the local owner UI.
    pub fn owner_list(&self, filter: &ListFilter) -> Vec<Value> {
        self.list_rows(None, filter, true)
    }

    fn list_rows(&self, controller: Option<&str>, filter: &ListFilter, owner: bool) -> Vec<Value> {
        self.read(|conn, _| Ok(load_agents(conn, "ORDER BY rowid", &[])?))
            .unwrap_or_default()
            .into_iter()
            .filter(|a| controller.is_none_or(|c| a.controller == c))
            .filter(|a| filter.state.is_none_or(|s| a.state == s))
            .filter(|a| {
                filter
                    .parent_id
                    .as_ref()
                    .is_none_or(|p| a.parent_id.as_ref() == Some(p))
            })
            .filter(|a| filter.root_id.as_ref().is_none_or(|r| &a.root_id == r))
            .filter(|a| !(filter.active_only && a.state.is_terminal()))
            .map(|a| view(&a, owner))
            .collect()
    }

    /// Agents that block deactivating the workspace: anything starting, working, completing,
    /// fencing or backing off, and `unknown` agents with a resource that was never confirmed gone.
    pub fn reconcile_blockers(&self) -> Result<Vec<Blocker>, ManagedError> {
        self.read(|conn, _| {
            let rows = load_agents(
                conn,
                "WHERE state IN ('starting','working','completion_pending','fencing','backoff','unknown')
                 ORDER BY rowid",
                &[],
            )?;
            let mut out = Vec::new();
            for a in rows {
                if a.state == AgentState::Unknown {
                    let live = load_attempts(conn, &a.id)?
                        .iter()
                        .any(|att| att.state != "ended" && att.resource_json.is_some());
                    if !live {
                        continue;
                    }
                }
                out.push(Blocker {
                    agent_id: a.id,
                    state: a.state,
                    backend: a.backend.id,
                    attempt: a.attempt,
                });
            }
            Ok(out)
        })
    }

    /// The state-change journal of an agent (bounded), oldest first, for diagnostics.
    pub fn events(&self, agent_id: &str) -> Result<Vec<(i64, String)>, ManagedError> {
        self.read(|conn, _| {
            let mut stmt =
                conn.prepare("SELECT at_ms, note FROM events WHERE agent_id = ?1 ORDER BY id")?;
            let rows = stmt.query_map([agent_id], |r| Ok((r.get(0)?, r.get(1)?)))?;
            Ok(rows.collect::<Result<Vec<_>, _>>()?)
        })
    }

    /// Record an owner-visible note for an agent (for example how its child connected). `kind` is a
    /// short lowercase code; the text is sanitized and clipped. Only the runtime calls this, never a child.
    pub fn record_note(&self, agent_id: &str, kind: &str, note: &str) -> Result<(), ManagedError> {
        let kind_ok = !kind.is_empty()
            && kind.len() <= 24
            && kind.bytes().all(|b| b.is_ascii_lowercase() || b == b'_');
        if !kind_ok {
            return Err(ManagedError::Invalid("note kind is not valid".into()));
        }
        let text = sanitize_line(note, 256);
        self.run(false, |c| {
            c.load(agent_id)?;
            record_event(c.tx, agent_id, c.now, kind, &text)?;
            Ok::<_, ManagedError>(())
        })
        .map(|_| ())
    }

    /// The newest journal line of `kind` for an agent, with its time.
    pub fn latest_event(
        &self,
        agent_id: &str,
        kind: &str,
    ) -> Result<Option<(i64, String)>, ManagedError> {
        self.read(|conn, _| {
            Ok(conn
                .query_row(
                    "SELECT at_ms, note FROM events WHERE agent_id = ?1 AND kind = ?2
                     ORDER BY id DESC LIMIT 1",
                    params![agent_id, kind],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )
                .optional()?)
        })
    }
}
