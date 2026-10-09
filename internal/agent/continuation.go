package agent

import (
	"errors"
	"fmt"
	"strings"
)

const (
	MaxCheckpointBytes          = 8192
	MaxContinuationFacts        = 32
	MaxContinuationFactBytes    = 512
	MaxContinuationContextBytes = MaxCheckpointBytes + MaxContinuationFacts*MaxContinuationFactBytes + 2048
)

// continuationContextLocked composes a fresh, bounded snapshot from the
// current journal. It never recursively includes an earlier bootstrap/prompt.
func continuationContextLocked(item *entry) string {
	if item == nil {
		return ""
	}
	var text strings.Builder
	if item.checkpoint != "" {
		text.WriteString("Latest child checkpoint (verify before relying on it):\n")
		text.WriteString(item.checkpoint)
		text.WriteString("\n")
	}
	if len(item.continuationFacts) != 0 {
		text.WriteString("Recent server-observed tool metadata (not proof of lasting state):\n")
		for _, fact := range item.continuationFacts {
			text.WriteString("- ")
			text.WriteString(fact)
			text.WriteByte('\n')
		}
	}
	return boundUTF8(text.String(), MaxContinuationContextBytes)
}

func recoveryFailureText(generation uint64, cause error) string {
	return BoundErrorText(fmt.Sprintf("managed agent recovery attempt %d failed: %s", generation, BoundError(cause)))
}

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
	// Compact consecutive duplicate observations rather than evicting useful
	// changed-path/process metadata during repeated validations.
	if length := len(item.continuationFacts); length > 0 && item.continuationFacts[length-1] == fact {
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
