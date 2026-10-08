package agent

import (
	"errors"
	"strings"
)

const (
	MaxCheckpointBytes       = 8192
	MaxContinuationFacts     = 32
	MaxContinuationFactBytes = 512
)

// SaveCheckpoint accepts data, not authorization. Identity is resolved from
// the trusted claimed session and never from caller-supplied agent IDs.
func (manager *Manager) SaveCheckpoint(sessionID, summary string) error {
	if manager == nil {
		return ErrClaimRejected
	}
	summary = strings.TrimSpace(summary)
	if summary == "" || len(summary) > MaxCheckpointBytes {
		return errors.New("managed agent checkpoint must be nonempty and at most 8192 bytes")
	}
	manager.mu.Lock()
	defer manager.mu.Unlock()
	item, err := manager.claimedEntryLocked(sessionID)
	if err != nil {
		return err
	}
	item.checkpoint = boundUTF8(summary, MaxCheckpointBytes)
	return nil
}

// RecordToolFact accepts only compact server-authored facts. Tool arguments,
// response bodies, logs and credentials must never be passed here.
func (manager *Manager) RecordToolFact(binding ClaimBinding, fact string) {
	if manager == nil || !binding.Active {
		return
	}
	manager.mu.Lock()
	defer manager.mu.Unlock()
	item := manager.entries[binding.AgentID]
	if item == nil || item.record.State.Terminal() || item.record.AttemptGeneration != binding.AttemptGeneration || item.record.RecoveryState != RecoveryNone {
		return
	}
	fact = boundUTF8(strings.TrimSpace(fact), MaxContinuationFactBytes)
	if fact == "" {
		return
	}
	item.continuationFacts = append(item.continuationFacts, fact)
	if len(item.continuationFacts) > MaxContinuationFacts {
		item.continuationFacts = append([]string(nil), item.continuationFacts[len(item.continuationFacts)-MaxContinuationFacts:]...)
	}
}

func (manager *Manager) claimedEntryLocked(sessionID string) (*entry, error) {
	binding, ok := manager.sessionBindingLocked(sessionID)
	if !ok || !binding.Active {
		return nil, ErrClaimRejected
	}
	item := manager.entries[binding.AgentID]
	if item == nil || item.record.State.Terminal() || item.record.RecoveryState != RecoveryNone {
		return nil, ErrClaimRejected
	}
	return item, nil
}

// Continuation returns a bounded private journal for backend bootstrap.
func (manager *Manager) Continuation(id ID) (string, []string, error) {
	if manager == nil {
		return "", nil, ErrAgentNotFound
	}
	manager.mu.RLock()
	defer manager.mu.RUnlock()
	item := manager.entries[id]
	if item == nil {
		return "", nil, ErrAgentNotFound
	}
	return item.checkpoint, append([]string(nil), item.continuationFacts...), nil
}
