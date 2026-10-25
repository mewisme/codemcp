package agent

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"time"
	"unicode/utf8"
)

const (
	MaxReasoningContentBytes = 8192
	MaxReasoningEntries      = 64

	ReasoningSourceBackend  = "chatgpt-web"
	ReasoningSourceClaimed  = "agent_reasoning"
	ReasoningSourceToolCall = "tool_call"
)

// ReasoningEntry is private to the owning controller; it must not enter
// Record, Snapshot, Event, completion, or recovery continuation data.
type ReasoningEntry struct {
	Source            string    `json:"source"`
	Content           string    `json:"content"`
	Tool              string    `json:"tool,omitempty"`
	CallID            string    `json:"call_id,omitempty"`
	WorkspaceID       string    `json:"workspace_id,omitempty"`
	AgentID           ID        `json:"agent_id"`
	AttemptGeneration uint64    `json:"attempt_generation"`
	Turn              uint64    `json:"turn"`
	Sequence          uint64    `json:"sequence"`
	Time              time.Time `json:"time"`
}

// ObserveClaimedToolCall adds an invocation reference, not call payloads, to
// the same private timeline as managed reasoning. Identity is server-bound.
func (manager *Manager) ObserveClaimedToolCall(identity, tool, callID, workspaceID string) bool {
	if manager == nil || identity == "" || tool == "" || callID == "" || len(tool) > 128 || len(callID) > 128 {
		return false
	}
	manager.mu.Lock()
	defer manager.mu.Unlock()
	if manager.closed {
		return false
	}
	item, err := manager.claimedEntryLocked(identity)
	if err != nil {
		return false
	}
	value := manager.appendReasoningLocked(item, ReasoningSourceToolCall, "")
	value.Tool, value.CallID, value.WorkspaceID = tool, callID, workspaceID
	item.reasoning[len(item.reasoning)-1] = value
	return true
}

// ReasoningPage is a private, owner-authorized projection. It is deliberately
// independent from the public managed-agent event/snapshot transport.
type ReasoningPage struct {
	Entries         []ReasoningEntry `json:"entries"`
	LatestSequence  uint64           `json:"latest_sequence"`
	OldestSequence  uint64           `json:"oldest_sequence,omitempty"`
	HistoryComplete bool             `json:"history_complete"`
	Terminal        bool             `json:"terminal"`
}

func validReasoningContent(content string) bool {
	return strings.TrimSpace(content) != "" && utf8.ValidString(content) && len(content) <= MaxReasoningContentBytes
}

// appendReasoningLocked never calls changedLocked or publishes agent events.
func (manager *Manager) appendReasoningLocked(item *entry, source, content string) ReasoningEntry {
	item.reasoningSequence++
	value := ReasoningEntry{
		Source: source, Content: content, AgentID: item.record.ID,
		AttemptGeneration: item.record.AttemptGeneration, Turn: item.record.Turn,
		Sequence: item.reasoningSequence, Time: manager.now().UTC(),
	}
	if len(item.reasoning) == MaxReasoningEntries {
		copy(item.reasoning, item.reasoning[1:])
		item.reasoning[len(item.reasoning)-1] = value
	} else {
		item.reasoning = append(item.reasoning, value)
	}
	if item.reasoningNotify != nil {
		close(item.reasoningNotify)
	}
	item.reasoningNotify = make(chan struct{})
	return value
}

// ObserveBackendReasoning accepts only current-generation ChatGPT Web backend
// text. Content is a bounded append-only chunk, not an entire DOM snapshot.
func (manager *Manager) ObserveBackendReasoning(id ID, attemptGeneration uint64, content string) bool {
	if manager == nil || attemptGeneration == 0 || !validReasoningContent(content) {
		return false
	}
	manager.mu.Lock()
	defer manager.mu.Unlock()
	item := manager.entries[id]
	if manager.closed || item == nil || item.record.State.Terminal() ||
		item.record.State != StateWorking && item.record.State != StateIdle ||
		item.record.RecoveryState != RecoveryNone ||
		item.record.Backend != BackendID(ReasoningSourceBackend) ||
		item.record.AttemptGeneration != attemptGeneration {
		return false
	}
	manager.appendReasoningLocked(item, ReasoningSourceBackend, content)
	return true
}

// PublishClaimedReasoning resolves agent, workspace and attempt from the
// trusted runtime claim. Child-supplied identity cannot select another agent.
func (manager *Manager) PublishClaimedReasoning(runtimeIdentity string, content string) (ReasoningEntry, error) {
	if manager == nil {
		return ReasoningEntry{}, ErrClaimRejected
	}
	manager.mu.Lock()
	defer manager.mu.Unlock()
	if manager.closed {
		return ReasoningEntry{}, ErrManagerClosed
	}
	item, err := manager.claimedEntryLocked(runtimeIdentity)
	if err != nil {
		return ReasoningEntry{}, err
	}
	if !validReasoningContent(content) {
		return ReasoningEntry{}, fmt.Errorf("reasoning content must be valid, nonempty UTF-8 and at most %d bytes", MaxReasoningContentBytes)
	}
	return manager.appendReasoningLocked(item, ReasoningSourceClaimed, content), nil
}

// ReasoningHistory is a separate owner-only read model. Its sequence cursor
// is per agent, monotonic across attempts and never mirrored into events.
func (manager *Manager) ReasoningHistory(ctx context.Context, controller Controller, agentID ID, afterSequence uint64) ([]ReasoningEntry, error) {
	page, err := manager.ReasoningRead(ctx, controller, agentID, afterSequence, 0)
	return page.Entries, err
}

// ReasoningRead supports bounded long-polling without publishing content to
// the general agent status stream. A lost ring segment is signalled explicitly.
func (manager *Manager) ReasoningRead(ctx context.Context, controller Controller, agentID ID, afterSequence uint64, timeout time.Duration) (ReasoningPage, error) {
	if manager == nil {
		return ReasoningPage{}, errors.New("managed agent manager is unavailable")
	}
	if err := controller.Validate(); err != nil {
		return ReasoningPage{}, err
	}
	if err := ValidateID(agentID); err != nil {
		return ReasoningPage{}, err
	}
	if timeout < 0 || timeout > MaxWaitDuration {
		return ReasoningPage{}, fmt.Errorf("reasoning timeout must be between 0 and %s", MaxWaitDuration)
	}
	if ctx == nil {
		ctx = context.Background()
	}
	var deadline <-chan time.Time
	if timeout > 0 {
		timer := time.NewTimer(timeout)
		defer timer.Stop()
		deadline = timer.C
	}
	for {
		if err := ctx.Err(); err != nil {
			return ReasoningPage{}, err
		}
		manager.mu.Lock()
		manager.pruneTerminalLocked(manager.now())
		item, err := manager.authorizedEntryLocked(controller, agentID)
		if err != nil {
			manager.mu.Unlock()
			return ReasoningPage{}, err
		}
		page := ReasoningPage{Entries: make([]ReasoningEntry, 0, len(item.reasoning)), LatestSequence: item.reasoningSequence, HistoryComplete: true, Terminal: item.record.State.Terminal()}
		if len(item.reasoning) > 0 {
			page.OldestSequence = item.reasoning[0].Sequence
			page.HistoryComplete = page.OldestSequence <= 1 || afterSequence >= page.OldestSequence-1
		}
		for _, value := range item.reasoning {
			if value.Sequence > afterSequence {
				page.Entries = append(page.Entries, value)
			}
		}
		reasoningNotify, lifecycleNotify := item.reasoningNotify, item.notify
		manager.mu.Unlock()
		if timeout == 0 || len(page.Entries) > 0 || page.Terminal || !page.HistoryComplete {
			return page, nil
		}
		select {
		case <-ctx.Done():
			return ReasoningPage{}, ctx.Err()
		case <-deadline:
			return manager.ReasoningRead(context.Background(), controller, agentID, afterSequence, 0)
		case <-reasoningNotify:
		case <-lifecycleNotify:
		}
	}
}
