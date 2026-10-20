package agent

import (
	"errors"
	"fmt"
	"strings"
	"time"
	"unicode/utf8"
)

type CompletionEvent struct {
	AgentID     ID
	WorkspaceID string
	Status      State
	Title       string
	Summary     string
	// AttemptGeneration is supplied from trusted claimed-session state when
	// completion comes from MCP. Zero retains compatibility for server-owned
	// observers that are not bound to an individual backend generation.
	AttemptGeneration uint64
	// ResultMarkdown is the full intended final Markdown answer supplied by a
	// trusted claimed managed child. Its size is not capped by MaxResultBytes.
	// Absent means preserve the existing backend Copy/DOM result path.
	ResultMarkdown string
}

type CompletionObserver interface {
	ObserveAcceptedCompletion(CompletionEvent) error
}

func (event CompletionEvent) Validate() error {
	if err := ValidateID(event.AgentID); err != nil {
		return err
	}
	if strings.TrimSpace(event.WorkspaceID) == "" {
		return errors.New("completion workspace_id is required")
	}
	if event.ResultMarkdown != "" {
		if !utf8.ValidString(event.ResultMarkdown) || strings.TrimSpace(event.ResultMarkdown) == "" {
			return errors.New("result_markdown must be nonempty valid UTF-8")
		}
		if event.AttemptGeneration == 0 {
			return errors.New("result_markdown requires a claimed attempt generation")
		}
	}
	switch event.Status {
	case StateCompleted, StatePartial, StateBlocked, StateCancelled:
		return nil
	default:
		return fmt.Errorf("invalid accepted completion status %q", event.Status)
	}
}

// ObserveAcceptedCompletion must only be called after the canonical completion
// authority has accepted and persisted the child completion.
func (manager *Manager) ObserveAcceptedCompletion(event CompletionEvent) error {
	if manager == nil {
		return errors.New("managed agent manager is unavailable")
	}
	if err := event.Validate(); err != nil {
		return err
	}
	now := manager.now()
	var closeBackend Backend
	var closeHandle Handle
	manager.mu.Lock()
	defer func() {
		manager.mu.Unlock()
		if closeHandle != nil {
			manager.launchTerminalCleanup(event.AgentID, closeBackend, closeHandle, canonicalCompletionCloseGrace)
		}
	}()
	manager.pruneTerminalLocked(now)
	item := manager.entries[event.AgentID]
	if err := validateAcceptedCompletionLocked(item, event); err != nil {
		return err
	}
	if item.record.State == StateCompletionPending || item.record.State.Terminal() {
		if event.ResultMarkdown != "" && (!item.record.ResultFromCompletion || item.record.Result != event.ResultMarkdown) {
			return errors.New("managed agent already accepted a different result_markdown")
		}
		return nil
	}
	closeBackend, closeHandle, err := manager.applyAcceptedCompletionLocked(item, event, now)
	return err
}

// CommitAcceptedCompletion serializes durable completion acceptance with the
// managed-agent state transition so cancellation or backend refresh cannot
// race between persistence and correlation.
func (manager *Manager) CommitAcceptedCompletion(event CompletionEvent, persist func() error) error {
	if manager == nil {
		return errors.New("managed agent manager is unavailable")
	}
	if persist == nil {
		return errors.New("managed agent completion persistence callback is required")
	}
	if err := event.Validate(); err != nil {
		return err
	}
	now := manager.now()
	var closeBackend Backend
	var closeHandle Handle
	manager.mu.Lock()
	defer func() {
		manager.mu.Unlock()
		if closeHandle != nil {
			manager.launchTerminalCleanup(event.AgentID, closeBackend, closeHandle, canonicalCompletionCloseGrace)
		}
	}()
	manager.pruneTerminalLocked(now)
	item := manager.entries[event.AgentID]
	if err := validateAcceptedCompletionLocked(item, event); err != nil {
		return err
	}
	alreadyCorrelated := item.record.State == StateCompletionPending || item.record.State.Terminal()
	if alreadyCorrelated && event.ResultMarkdown != "" &&
		(!item.record.ResultFromCompletion || item.record.Result != event.ResultMarkdown) {
		return errors.New("managed agent already accepted a different result_markdown")
	}
	if err := persist(); err != nil {
		return err
	}
	if alreadyCorrelated {
		return nil
	}
	var err error
	closeBackend, closeHandle, err = manager.applyAcceptedCompletionLocked(item, event, now)
	if err != nil {
		return fmt.Errorf("durable completion accepted but managed-agent transition failed: %w", err)
	}
	return nil
}

// applyAcceptedCompletionLocked runs only after durable acceptance. A trusted,
// nonempty Markdown result is the final answer, so the provider turn does
// not need DOM final evidence. No result keeps the existing pending workflow.
// Terminal cleanup is registered under the lock and launched after unlock.
func (manager *Manager) applyAcceptedCompletionLocked(item *entry, event CompletionEvent, now time.Time) (Backend, Handle, error) {
	if err := item.transitionLocked(StateCompletionPending, now); err != nil {
		return nil, nil, err
	}
	item.pendingTerminal = event.Status
	if event.ResultMarkdown == "" {
		return nil, nil, nil
	}
	item.record.Result = event.ResultMarkdown
	item.record.ResultFormat = ResultFormatMarkdown
	item.record.ResultFromCompletion = true
	// The completion tool call is about to return; do not retain an
	// in-flight counter after revoking the session binding.
	item.record.InflightToolCalls = 0
	backend, handle := item.backend, item.handle
	if err := manager.markTerminalResultLocked(item, event.Status, event.ResultMarkdown, ResultFormatMarkdown, "", now); err != nil {
		return nil, nil, err
	}
	if handle != nil {
		manager.registerCleanupLocked(cleanupJob{id: item.record.ID, backend: backend, handle: handle})
	}
	return backend, handle, nil
}

func validateAcceptedCompletionLocked(item *entry, event CompletionEvent) error {
	if item == nil {
		return ErrAgentNotFound
	}
	if item.record.WorkspaceID != strings.TrimSpace(event.WorkspaceID) {
		return errors.New("managed agent completion workspace mismatch")
	}
	if item.record.RecoveryState != RecoveryNone ||
		(event.AttemptGeneration != 0 && item.record.AttemptGeneration != event.AttemptGeneration) {
		return ErrClaimRejected
	}
	if item.record.State == StateCompletionPending {
		if item.pendingTerminal == event.Status {
			return nil
		}
		return errors.New("managed agent already has a different pending completion")
	}
	if item.record.State.Terminal() {
		if item.record.State == event.Status {
			return nil
		}
		return fmt.Errorf("managed agent is already terminal with state %q", item.record.State)
	}
	if item.record.State != StateWorking {
		return fmt.Errorf("managed agent completion requires working state, got %q", item.record.State)
	}
	return nil
}

// HasAcceptedCanonicalResult is a read-only, generation-fenced signal that
// the agent_complete tool already supplied a trusted result_markdown. It may
// skip optional browser Copy extraction, even if canonical completion has
// already terminalized the agent without waiting for provider DOM final.
func (manager *Manager) HasAcceptedCanonicalResult(id ID, attemptGeneration uint64) bool {
	if manager == nil || attemptGeneration == 0 {
		return false
	}
	manager.mu.RLock()
	defer manager.mu.RUnlock()
	item := manager.entries[id]
	return item != nil && item.record.AttemptGeneration == attemptGeneration &&
		(item.record.State == StateCompletionPending || item.record.State.Terminal()) &&
		item.record.ResultFromCompletion && item.record.ResultFormat == ResultFormatMarkdown
}

// IsIdempotentCanonicalCompletion permits only the identical terminal result
// from the same claimed agent generation to be retried after its binding was
// deactivated. It grants no new agent authority and never reopens a session.
func (manager *Manager) IsIdempotentCanonicalCompletion(event CompletionEvent) bool {
	if manager == nil || event.ResultMarkdown == "" || event.AttemptGeneration == 0 {
		return false
	}
	manager.mu.RLock()
	defer manager.mu.RUnlock()
	item := manager.entries[event.AgentID]
	return item != nil && item.record.AttemptGeneration == event.AttemptGeneration &&
		item.record.WorkspaceID == strings.TrimSpace(event.WorkspaceID) &&
		item.record.State == event.Status && item.record.ResultFromCompletion &&
		item.record.ResultFormat == ResultFormatMarkdown && item.record.Result == event.ResultMarkdown
}

var _ CompletionObserver = (*Manager)(nil)
