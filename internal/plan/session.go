package plan

import (
	"fmt"
	"strings"
)

type managedAttempt struct {
	agentID    string
	generation uint64
}

func (m *ExecutionManager) BindManagedSession(session, agentID string, generation uint64) error {
	session, agentID = strings.TrimSpace(session), strings.TrimSpace(agentID)
	if m == nil || session == "" || agentID == "" || generation == 0 {
		return ErrExecutionBindingConflict
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	attempt := managedAttempt{agentID: agentID, generation: generation}
	if err := m.assertSessionActiveLocked(session); err != nil {
		return err
	}
	if m.endedAttempts[attempt] {
		return fmt.Errorf("%w: managed attempt has ended", ErrExecutionBindingConflict)
	}
	if current, exists := m.managedSessions[session]; exists && current != attempt {
		return fmt.Errorf("%w: session belongs to another managed attempt", ErrExecutionBindingConflict)
	}
	if m.managedSessions == nil {
		m.managedSessions = make(map[string]managedAttempt)
	}
	m.managedSessions[session] = attempt
	return nil
}

func (m *ExecutionManager) EndManagedAttempt(agentID string, generation uint64) {
	agentID = strings.TrimSpace(agentID)
	if m == nil || agentID == "" || generation == 0 {
		return
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	attempt := managedAttempt{agentID: agentID, generation: generation}
	if m.endedAttempts == nil {
		m.endedAttempts = make(map[managedAttempt]bool)
	}
	m.endedAttempts[attempt] = true
	for session, owner := range m.managedSessions {
		if owner == attempt {
			m.endSessionLocked(session)
		}
	}
}

// EndSession retires confirmed revoked authority without accepting plan completion.
// Durable lease markers remain for explicit operator recovery after mutations drain.
func (m *ExecutionManager) EndSession(session string) {
	if m == nil || strings.TrimSpace(session) == "" {
		return
	}
	session = strings.TrimSpace(session)
	m.mu.Lock()
	defer m.mu.Unlock()
	m.endSessionLocked(session)
}

func (m *ExecutionManager) endSessionLocked(session string) {
	if m.ended == nil {
		m.ended = make(map[string]bool)
	}
	m.ended[session] = true
	delete(m.managedSessions, session)
	for key, lease := range m.leases {
		if lease.session == session {
			m.retireEndedLeaseLocked(key)
		}
	}
}

func (m *ExecutionManager) assertSessionActiveLocked(session string) error {
	if m.ended[session] {
		return fmt.Errorf("%w: owning session has ended", ErrExecutionBindingConflict)
	}
	return nil
}

func (m *ExecutionManager) retireEndedLeaseLocked(key string) {
	lease, ok := m.leases[key]
	if !ok || !m.ended[lease.session] || m.inflight[key] != 0 {
		return
	}
	for bindingKey, binding := range m.bindings {
		if bindingKey == executionBindingKey(lease.session, binding.WorkspaceID, binding.WorktreeID) &&
			executionWorktreeKey(binding.WorkspaceID, binding.WorktreeID) == key {
			delete(m.bindings, bindingKey)
		}
	}
	delete(m.leases, key)
	delete(m.sealed, key)
	if lease.guard != nil {
		_ = lease.guard.Release()
	}
}
