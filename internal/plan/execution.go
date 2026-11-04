package plan

import (
	"errors"
	"fmt"
	"strings"
	"sync"
)

var ErrExecutionBindingConflict = errors.New("plan execution binding conflict")
var ErrExecutionWorktreeBusy = errors.New("phase admission denied: another session owns this worktree execution")

const TerminalAcceptanceBindingID = "terminal_acceptance"
const TerminalAcceptanceBindingTitle = "Final Acceptance"

type ExecutionBinding struct {
	WorkspaceID           string `json:"workspace_id"`
	WorktreeID            string `json:"worktree_id,omitempty"`
	SchemaVersion         int    `json:"schema_version,omitempty"`
	SchedulingFingerprint string `json:"scheduling_fingerprint,omitempty"`
	PlanName              string `json:"plan_name"`
	BaselineContentID     string `json:"baseline_content_id"`
	CompletedPhases       int    `json:"completed_phases"`
	Phase                 Phase  `json:"phase"`
	TerminalAcceptance    bool   `json:"terminal_acceptance,omitempty"`
	Closed                bool   `json:"closed"`
}

type ExecutionTransition struct {
	binding       ExecutionBinding
	nextContentID string
	nextCompleted int
	closes        bool
}

type ExecutionManager struct {
	mu              sync.Mutex
	bindings        map[string]ExecutionBinding
	leases          map[string]executionLease
	inflight        map[string]int
	sealed          map[string]string
	ended           map[string]bool
	managedSessions map[string]managedAttempt
	endedAttempts   map[managedAttempt]bool
}

func NewExecutionManager() *ExecutionManager {
	return &ExecutionManager{bindings: map[string]ExecutionBinding{}, leases: map[string]executionLease{}, inflight: map[string]int{}, sealed: map[string]string{}}
}

func (m *ExecutionManager) Bind(sessionKey string, binding ExecutionBinding) (ExecutionBinding, error) {
	return m.BindScoped(sessionKey, binding, "")
}

func (m *ExecutionManager) BindScoped(sessionKey string, binding ExecutionBinding, stateRoot string) (ExecutionBinding, error) {
	if m == nil {
		return ExecutionBinding{}, errors.New("plan execution manager is unavailable")
	}
	sessionKey = strings.TrimSpace(sessionKey)
	binding = normalizeExecutionBinding(binding)
	if sessionKey == "" {
		return ExecutionBinding{}, errors.New("plan execution session is required")
	}
	if err := validateExecutionBinding(binding); err != nil {
		return ExecutionBinding{}, err
	}
	key := executionBindingKey(sessionKey, binding.WorkspaceID, binding.WorktreeID)
	m.mu.Lock()
	defer m.mu.Unlock()
	if err := m.assertSessionActiveLocked(sessionKey); err != nil {
		return ExecutionBinding{}, err
	}
	current, exists := m.bindings[key]
	if m.sealed[executionWorktreeKey(binding.WorkspaceID, binding.WorktreeID)] != "" {
		return ExecutionBinding{}, fmt.Errorf("%w: interrupted worktree cannot rebind", ErrExecutionBindingConflict)
	}
	owner, leased := m.leases[executionWorktreeKey(binding.WorkspaceID, binding.WorktreeID)]
	if m.inflight[executionWorktreeKey(binding.WorkspaceID, binding.WorktreeID)] != 0 && (!leased || owner.session != sessionKey) {
		return ExecutionBinding{}, fmt.Errorf("%w: worktree mutation is in flight", ErrExecutionBindingConflict)
	}
	if exists && current != binding && (current.Closed ||
		current.WorkspaceID != binding.WorkspaceID ||
		current.PlanName != binding.PlanName ||
		current.CompletedPhases != binding.CompletedPhases ||
		current.Phase != binding.Phase) {
		return ExecutionBinding{}, fmt.Errorf("%w: session is already bound to plan %q phase %s", ErrExecutionBindingConflict, current.PlanName, current.Phase.ID)
	}
	if _, err := m.acquireLeaseLocked(sessionKey, binding, stateRoot); err != nil {
		return ExecutionBinding{}, err
	}
	if exists {
		if current != binding {
			current.BaselineContentID = binding.BaselineContentID
			m.bindings[key] = current
		}
		return current, nil
	}
	m.bindings[key] = binding
	return binding, nil
}

type PhaseReadmission func(previous, next ExecutionBinding) error

func (m *ExecutionManager) RebindClosedV2(sessionKey string, next ExecutionBinding, mode ExecutionMode, admit PhaseReadmission) (ExecutionBinding, error) {
	if m == nil || admit == nil {
		return ExecutionBinding{}, fmt.Errorf("%w: scheduler admission is required before phase rebind", ErrExecutionBindingConflict)
	}
	if mode != ExecutionUntilTimeout || next.SchemaVersion != V2SchemaVersion {
		return ExecutionBinding{}, fmt.Errorf("%w: same-session rebind requires an explicit V2 until_timeout plan", ErrExecutionBindingConflict)
	}
	sessionKey = strings.TrimSpace(sessionKey)
	next = normalizeExecutionBinding(next)
	if sessionKey == "" {
		return ExecutionBinding{}, errors.New("plan execution session is required")
	}
	if err := validateExecutionBinding(next); err != nil {
		return ExecutionBinding{}, err
	}
	key := executionBindingKey(sessionKey, next.WorkspaceID, next.WorktreeID)
	m.mu.Lock()
	previous, ok := m.bindings[key]
	if !ok || !previous.Closed || previous.SchemaVersion != V2SchemaVersion ||
		previous.PlanName != next.PlanName || previous.CompletedPhases != next.CompletedPhases ||
		previous.BaselineContentID != next.BaselineContentID ||
		previous.Phase.ID == next.Phase.ID {
		m.mu.Unlock()
		return ExecutionBinding{}, fmt.Errorf("%w: previous phase must be durably closed at the current revision", ErrExecutionBindingConflict)
	}
	m.mu.Unlock()
	if err := admit(previous, next); err != nil {
		return ExecutionBinding{}, fmt.Errorf("%w: fresh scheduler admission declined: %v", ErrExecutionBindingConflict, err)
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	if err := m.assertLeaseLocked(sessionKey, previous.WorkspaceID, previous.WorktreeID); err != nil {
		return ExecutionBinding{}, err
	}
	if current, stillBound := m.bindings[key]; !stillBound || current != previous {
		return ExecutionBinding{}, fmt.Errorf("%w: phase binding changed during readmission", ErrExecutionBindingConflict)
	}
	m.bindings[key] = next
	return next, nil
}

type PlanBindingSnapshot struct {
	PlanName string
	PhaseID  string
	Closed   bool
}

func (m *ExecutionManager) WorktreeBindings(workspaceID, worktreeID string) []PlanBindingSnapshot {
	if m == nil {
		return nil
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	result := []PlanBindingSnapshot{}
	for _, binding := range m.bindings {
		if binding.WorkspaceID == workspaceID && binding.WorktreeID == worktreeID {
			result = append(result, PlanBindingSnapshot{
				PlanName: binding.PlanName, PhaseID: binding.Phase.ID, Closed: binding.Closed,
			})
		}
	}
	return result
}

func (m *ExecutionManager) HasActivePlanBinding(workspaceID, worktreeID, planName string) bool {
	if m == nil {
		return false
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	for _, binding := range m.bindings {
		if binding.WorkspaceID == workspaceID &&
			binding.WorktreeID == worktreeID && binding.PlanName == planName {
			return true
		}
	}
	return false
}

func (m *ExecutionManager) Lookup(sessionKey, workspaceID string) (ExecutionBinding, bool) {
	return m.LookupWorktree(sessionKey, workspaceID, "")
}

func (m *ExecutionManager) LookupWorktree(sessionKey, workspaceID, worktreeID string) (ExecutionBinding, bool) {
	if m == nil {
		return ExecutionBinding{}, false
	}
	key := executionBindingKey(strings.TrimSpace(sessionKey), strings.TrimSpace(workspaceID), strings.TrimSpace(worktreeID))
	if key == "" {
		return ExecutionBinding{}, false
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	binding, ok := m.bindings[key]
	return binding, ok
}

func (m *ExecutionManager) Release(sessionKey, workspaceID string) bool {
	return m.ReleaseWorktree(sessionKey, workspaceID, "")
}

func (m *ExecutionManager) ReleaseWorktree(sessionKey, workspaceID, worktreeID string) bool {
	if m == nil {
		return false
	}
	key := executionBindingKey(strings.TrimSpace(sessionKey), strings.TrimSpace(workspaceID), strings.TrimSpace(worktreeID))
	if key == "" {
		return false
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	if _, ok := m.bindings[key]; !ok {
		return false
	}
	binding := m.bindings[key]
	if !m.releaseLeaseLocked(strings.TrimSpace(sessionKey), binding.WorkspaceID, binding.WorktreeID) {
		return false
	}
	delete(m.bindings, key)
	return true
}

func (m *ExecutionManager) PrepareUpdate(sessionKey, workspaceID, planName, expectedContentID string, next Document) (ExecutionTransition, error) {
	return m.PrepareUpdateWorktree(sessionKey, workspaceID, "", planName, expectedContentID, next)
}

func (m *ExecutionManager) PrepareUpdateWorktree(sessionKey, workspaceID, worktreeID, planName, expectedContentID string, next Document) (ExecutionTransition, error) {
	return m.prepareUpdateProjection(sessionKey, workspaceID, worktreeID, planName, expectedContentID, next.Phases(), next.CompletedPhaseCount(), next.ContentID(), false)
}

func (m *ExecutionManager) PrepareUpdateV2Worktree(sessionKey, workspaceID, worktreeID, planName, expectedContentID string, next PlanTree, contentID string) (ExecutionTransition, error) {
	if err := next.Validate(); err != nil {
		return ExecutionTransition{}, err
	}
	if next.Name != planName || next.Worktree != worktreeID {
		return ExecutionTransition{}, errors.New("plan tree scope does not match bound workspace identity")
	}
	if contentID == "" {
		return ExecutionTransition{}, errors.New("V2 canonical content identity is required")
	}
	if binding, exists := m.LookupWorktree(sessionKey, workspaceID, worktreeID); exists && binding.SchemaVersion == V2SchemaVersion && binding.SchedulingFingerprint != "" && binding.SchedulingFingerprint != next.Scheduling.Fingerprint() {
		return ExecutionTransition{}, fmt.Errorf("%w: active execution binding cannot modify authored scheduling policy", ErrExecutionBindingConflict)
	}
	phases := make([]Phase, 0, len(next.Phases))
	for _, phase := range next.Phases {
		phases = append(phases, Phase{ID: phase.ID, Title: phase.Title, Completed: phase.DerivedV2Status() == V2PhaseCompleted})
	}
	return m.prepareUpdateProjection(sessionKey, workspaceID, worktreeID, planName, expectedContentID, phases, next.DerivedV2Progress().CompletedPhases, contentID, next.DerivedV2Status() == StatusCompleted)
}

func (m *ExecutionManager) prepareUpdateProjection(sessionKey, workspaceID, worktreeID, planName, expectedContentID string, phases []Phase, nextCompleted int, contentID string, terminalComplete bool) (ExecutionTransition, error) {
	sessionKey = strings.TrimSpace(sessionKey)
	workspaceID = strings.TrimSpace(workspaceID)
	worktreeID = strings.TrimSpace(worktreeID)
	planName = strings.TrimSpace(planName)
	expectedContentID = strings.TrimSpace(expectedContentID)
	key := executionBindingKey(sessionKey, workspaceID, worktreeID)
	if key == "" {
		return ExecutionTransition{}, errors.New("plan execution session and workspace are required")
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	binding, ok := m.bindings[key]
	if m.sealed[executionWorktreeKey(workspaceID, worktreeID)] != "" {
		return ExecutionTransition{}, fmt.Errorf("%w: interrupted phase is sealed against checkpoint updates", ErrExecutionBindingConflict)
	}
	if !ok {
		return ExecutionTransition{}, errors.New("plan execution binding is unavailable")
	}
	if err := m.assertLeaseLocked(sessionKey, binding.WorkspaceID, binding.WorktreeID); err != nil {
		return ExecutionTransition{}, err
	}
	if binding.Closed {
		return ExecutionTransition{}, fmt.Errorf("%w: plan %q phase %s is already closed for this session", ErrExecutionBindingConflict, binding.PlanName, binding.Phase.ID)
	}
	if binding.PlanName != planName {
		return ExecutionTransition{}, fmt.Errorf("%w: session is bound to plan %q phase %s", ErrExecutionBindingConflict, binding.PlanName, binding.Phase.ID)
	}
	if binding.BaselineContentID != expectedContentID {
		return ExecutionTransition{}, fmt.Errorf("%w: expected content %q does not match bound baseline %q", ErrExecutionBindingConflict, expectedContentID, binding.BaselineContentID)
	}
	if binding.TerminalAcceptance {
		if binding.SchemaVersion != V2SchemaVersion || binding.CompletedPhases != len(phases) || nextCompleted != len(phases) {
			return ExecutionTransition{}, fmt.Errorf("%w: final acceptance requires all phases to remain completed", ErrExecutionBindingConflict)
		}
		for _, phase := range phases {
			if !phase.Completed {
				return ExecutionTransition{}, fmt.Errorf("%w: completed phase cannot regress during final acceptance", ErrExecutionBindingConflict)
			}
		}
		return ExecutionTransition{binding: binding, nextContentID: contentID, nextCompleted: nextCompleted, closes: terminalComplete}, nil
	}
	if binding.CompletedPhases < 0 || binding.CompletedPhases >= len(phases) {
		return ExecutionTransition{}, errors.New("bound plan phase is missing from the updated document")
	}
	bound := phases[binding.CompletedPhases]
	if bound.ID != binding.Phase.ID || bound.Title != binding.Phase.Title {
		return ExecutionTransition{}, fmt.Errorf("bound phase %s cannot be removed, renamed, or reordered", binding.Phase.ID)
	}
	if nextCompleted < binding.CompletedPhases {
		return ExecutionTransition{}, errors.New("completed plan progress cannot regress behind the bound phase")
	}
	if nextCompleted > binding.CompletedPhases+1 {
		return ExecutionTransition{}, fmt.Errorf("plan execution may complete only bound phase %s in this session", binding.Phase.ID)
	}
	closes := nextCompleted == binding.CompletedPhases+1
	if closes && !bound.Completed {
		return ExecutionTransition{}, fmt.Errorf("bound phase %s must be completed when plan progress advances", binding.Phase.ID)
	}
	if !closes && bound.Completed {
		return ExecutionTransition{}, fmt.Errorf("bound phase %s completion state is inconsistent with plan progress", binding.Phase.ID)
	}
	return ExecutionTransition{binding: binding, nextContentID: contentID, nextCompleted: nextCompleted, closes: closes}, nil
}

func (m *ExecutionManager) CommitUpdate(sessionKey string, transition ExecutionTransition) error {
	if m == nil {
		return errors.New("plan execution manager is unavailable")
	}
	sessionKey = strings.TrimSpace(sessionKey)
	key := executionBindingKey(sessionKey, transition.binding.WorkspaceID, transition.binding.WorktreeID)
	if key == "" {
		return errors.New("plan execution session is required")
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	current, ok := m.bindings[key]
	if m.sealed[executionWorktreeKey(transition.binding.WorkspaceID, transition.binding.WorktreeID)] != "" {
		return fmt.Errorf("%w: interruption sealed this execution epoch", ErrExecutionBindingConflict)
	}
	if err := m.assertLeaseLocked(sessionKey, transition.binding.WorkspaceID, transition.binding.WorktreeID); err != nil {
		return err
	}
	if !ok || current != transition.binding {
		return fmt.Errorf("%w: plan execution binding changed before update commit", ErrExecutionBindingConflict)
	}
	current.BaselineContentID = transition.nextContentID
	current.CompletedPhases = transition.nextCompleted
	current.Closed = transition.closes
	m.bindings[key] = current
	return nil
}

func (m *ExecutionManager) CommitTaskCheckpointWorktree(sessionKey, workspaceID, worktreeID, planName, expectedContentID, nextContentID string, completedPhases int) error {
	if m == nil || strings.TrimSpace(sessionKey) == "" || strings.TrimSpace(workspaceID) == "" {
		return errors.New("trusted plan execution binding is required")
	}
	key := executionBindingKey(strings.TrimSpace(sessionKey), strings.TrimSpace(workspaceID), strings.TrimSpace(worktreeID))
	m.mu.Lock()
	defer m.mu.Unlock()
	binding, ok := m.bindings[key]
	if m.sealed[executionWorktreeKey(workspaceID, worktreeID)] != "" {
		return fmt.Errorf("%w: interruption sealed this execution epoch", ErrExecutionBindingConflict)
	}
	if err := m.assertLeaseLocked(strings.TrimSpace(sessionKey), workspaceID, worktreeID); err != nil {
		return err
	}
	if !ok || binding.Closed || binding.TerminalAcceptance || binding.PlanName != planName || binding.BaselineContentID != expectedContentID {
		return fmt.Errorf("%w: task checkpoint does not match active phase binding or current revision", ErrExecutionBindingConflict)
	}
	if completedPhases < binding.CompletedPhases || completedPhases > binding.CompletedPhases+1 {
		return fmt.Errorf("%w: checkpoint may advance only its bound phase", ErrExecutionBindingConflict)
	}
	if nextContentID == "" {
		return errors.New("canonical checkpoint revision is required")
	}
	binding.BaselineContentID = nextContentID
	binding.Closed = completedPhases == binding.CompletedPhases+1
	binding.CompletedPhases = completedPhases
	m.bindings[key] = binding
	return nil
}

func normalizeExecutionBinding(binding ExecutionBinding) ExecutionBinding {
	binding.WorkspaceID = strings.TrimSpace(binding.WorkspaceID)
	binding.WorktreeID = strings.TrimSpace(binding.WorktreeID)
	binding.PlanName = strings.TrimSpace(binding.PlanName)
	binding.BaselineContentID = strings.TrimSpace(binding.BaselineContentID)
	binding.Phase.ID = strings.TrimSpace(binding.Phase.ID)
	binding.Phase.Title = strings.TrimSpace(binding.Phase.Title)
	return binding
}

func validateExecutionBinding(binding ExecutionBinding) error {
	if binding.WorkspaceID == "" {
		return errors.New("plan execution workspace is required")
	}
	if binding.WorktreeID != "" {
		if err := ValidateWorktreeID(binding.WorktreeID); err != nil {
			return fmt.Errorf("plan execution worktree: %w", err)
		}
	}
	if err := ValidateName(binding.PlanName); err != nil {
		return fmt.Errorf("plan execution name: %w", err)
	}
	if binding.BaselineContentID == "" {
		return errors.New("plan execution baseline content id is required")
	}
	if binding.CompletedPhases < 0 {
		return errors.New("plan execution completed phase count cannot be negative")
	}
	if binding.SchemaVersion != 0 && binding.SchemaVersion != 1 && binding.SchemaVersion != V2SchemaVersion {
		return errors.New("unsupported bound plan schema version")
	}
	if binding.Closed {
		return errors.New("new plan execution binding cannot already be closed")
	}
	if binding.Phase.Completed {
		return errors.New("plan execution phase must be incomplete")
	}
	if binding.TerminalAcceptance {
		if binding.SchemaVersion != V2SchemaVersion || binding.CompletedPhases < 1 ||
			binding.Phase.ID != TerminalAcceptanceBindingID ||
			binding.Phase.Title != TerminalAcceptanceBindingTitle {
			return errors.New("invalid final acceptance execution binding")
		}
		return nil
	}
	if err := validatePhaseIdentity(binding.Phase.ID, binding.Phase.Title, "phase", 0); err != nil {
		return err
	}
	return nil
}

func executionBindingKey(sessionKey, workspaceID string, worktreeIDs ...string) string {
	if sessionKey == "" || workspaceID == "" {
		return ""
	}
	worktreeID := ""
	if len(worktreeIDs) > 0 {
		worktreeID = strings.TrimSpace(worktreeIDs[0])
	}
	return sessionKey + "\x00" + workspaceID + "\x00" + worktreeID
}
