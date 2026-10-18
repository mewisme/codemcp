package plan

import (
	"fmt"
	"strings"
)

type InterruptionCheckpoint struct {
	ContentID      string `json:"content_id"`
	PhaseID        string `json:"phase_id"`
	CompletedTasks int    `json:"completed_tasks"`
	NextTaskID     string `json:"next_task_id,omitempty"`
}

func (m *ExecutionManager) WorktreeOwner(workspaceID, worktreeID string) ExecutionBinding {
	if m == nil {
		return ExecutionBinding{}
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	var result ExecutionBinding
	lease, ok := m.leases[executionWorktreeKey(workspaceID, worktreeID)]
	if !ok || verifyLeaseFile(lease) != nil {
		return ExecutionBinding{}
	}
	for _, binding := range m.bindings {
		if binding.WorkspaceID != workspaceID || binding.WorktreeID != worktreeID {
			continue
		}
		if result.PlanName != "" {
			return ExecutionBinding{}
		}
		result = binding
	}
	return result
}

func (m *ExecutionManager) SealInterruption(session, workspaceID, worktreeID, planName, contentID, receiptID string) error {
	if m == nil || strings.TrimSpace(receiptID) == "" {
		return ErrExecutionBindingConflict
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	key := executionWorktreeKey(workspaceID, worktreeID)
	if err := m.assertLeaseLocked(session, workspaceID, worktreeID); err != nil {
		return err
	}
	binding, ok := m.bindings[executionBindingKey(session, workspaceID, worktreeID)]
	if !ok || binding.SchemaVersion != V2SchemaVersion || binding.Closed ||
		binding.PlanName != planName || binding.BaselineContentID != contentID {
		return fmt.Errorf("%w: interrupt acknowledgment does not match the current live V2 phase", ErrExecutionBindingConflict)
	}
	if m.inflight[key] != 0 {
		return fmt.Errorf("%w: worktree has an in-flight mutation", ErrExecutionBindingConflict)
	}
	if existing := m.sealed[key]; existing != "" && existing != receiptID {
		return fmt.Errorf("%w: worktree already has another interruption receipt", ErrExecutionBindingConflict)
	}
	m.sealed[key] = receiptID
	return nil
}

func (m *ExecutionManager) AssertSealedInterruption(session, workspaceID, worktreeID, receiptID string) error {
	if m == nil {
		return ErrExecutionBindingConflict
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	if err := m.assertLeaseLocked(session, workspaceID, worktreeID); err != nil {
		return err
	}
	if receiptID == "" || m.sealed[executionWorktreeKey(workspaceID, worktreeID)] != receiptID {
		return fmt.Errorf("%w: trusted interruption receipt does not own sealed epoch", ErrExecutionBindingConflict)
	}
	return nil
}

func (m *ExecutionManager) InterruptIsSealed(workspaceID, worktreeID string) bool {
	if m == nil {
		return false
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.sealed[executionWorktreeKey(workspaceID, worktreeID)] != ""
}
