package tools

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"strings"
	"sync"
	"time"

	"go.mewis.me/codemcp/internal/instructioncontext"
	plandoc "go.mewis.me/codemcp/internal/plan"
)

type PlanInterruptAuthorization func(context.Context, string, string, string) (string, error)
type PlanInterruptSafetyProbe func(context.Context, string, string) (bool, error)

type PlanInterruptReceipt struct {
	ID                string    `json:"id"`
	WorkspaceID       string    `json:"workspace_id"`
	WorktreeID        string    `json:"worktree_id"`
	Name              string    `json:"name"`
	UrgentPlan        string    `json:"urgent_plan"`
	Actor             string    `json:"actor"`
	Rationale         string    `json:"rationale"`
	ExpectedContentID string    `json:"expected_content_id"`
	Deadline          time.Time `json:"deadline"`
	State             string    `json:"state"`
	CompletedTasks    int       `json:"completed_tasks,omitempty"`
	NextTaskID        string    `json:"next_task_id,omitempty"`
	SourceHead        string    `json:"source_head,omitempty"`
}

type planInterruptStore struct {
	mu         sync.Mutex
	byWorktree map[string]PlanInterruptReceipt
}

func interruptScope(workspace, worktree string) string { return workspace + "\x00" + worktree }

func (r *Runtime) findInterrupt(workspace, worktree string) (PlanInterruptReceipt, bool) {
	r.planInterrupts.mu.Lock()
	defer r.planInterrupts.mu.Unlock()
	record, ok := r.planInterrupts.byWorktree[interruptScope(workspace, worktree)]
	return record, ok
}

func (r *Runtime) publishInterrupt(record PlanInterruptReceipt, operation string) {
	if r.InstructionChanges == nil {
		return
	}
	r.InstructionChanges.Publish(instructioncontext.Change{
		Kind: "plan", Scope: "workspace", WorkspaceID: record.WorkspaceID, WorktreeID: record.WorktreeID,
		Name: record.Name, Operation: operation, Actor: record.Actor, Rationale: record.Rationale,
		TargetContentID: record.ExpectedContentID, ExpiresAt: record.Deadline.UTC().Format(time.RFC3339),
	})
}

func (r *Runtime) requestInterrupt(ctx context.Context, workspace, worktree, reason string, deadline time.Time) (PlanInterruptReceipt, error) {
	if r == nil || r.PlanExecutions == nil || r.PlanInterruptAuthorization == nil {
		return PlanInterruptReceipt{}, errors.New("trusted host interruption authorization is unavailable")
	}
	if planExecutionSessionKey(ctx) == "" {
		return PlanInterruptReceipt{}, errors.New("trusted operator runtime session is required")
	}
	now := time.Now()
	if len([]rune(reason)) < 12 || len([]rune(reason)) > 240 || strings.TrimSpace(reason) != reason || deadline.Sub(now) < 15*time.Second || deadline.Sub(now) > time.Hour {
		return PlanInterruptReceipt{}, errors.New("interrupt reason or host budget is invalid (15 seconds to one hour)")
	}
	bindings := r.PlanExecutions.WorktreeBindings(workspace, worktree)
	if len(bindings) != 1 || bindings[0].Closed {
		return PlanInterruptReceipt{}, errors.New("only one active incumbent V2 phase may receive an interrupt request")
	}
	owner := r.PlanExecutions.WorktreeOwner(workspace, worktree)
	if owner.SchemaVersion != plandoc.V2SchemaVersion || owner.Closed {
		return PlanInterruptReceipt{}, errors.New("cooperative interruption requires active V2 owner")
	}
	decision, err := r.preemptionDecision(owner, false)
	if err != nil {
		return PlanInterruptReceipt{}, err
	}
	if !decision.RequiredAtBoundary || decision.UrgentPlan == "" {
		return PlanInterruptReceipt{}, errors.New("no eligible urgent p0 plan requires an interruption")
	}
	actor, err := r.PlanInterruptAuthorization(ctx, workspace, worktree, owner.PlanName)
	if err != nil || strings.TrimSpace(actor) == "" || strings.TrimSpace(actor) != actor || len(actor) > 128 {
		return PlanInterruptReceipt{}, fmt.Errorf("trusted interruption operator refused: %v", err)
	}
	if current := r.PlanExecutions.WorktreeOwner(workspace, worktree); current != owner {
		return PlanInterruptReceipt{}, errors.New("owner or canonical checkpoint changed during host authorization")
	}
	key := interruptScope(workspace, worktree)
	r.planInterrupts.mu.Lock()
	defer r.planInterrupts.mu.Unlock()
	if existing, ok := r.planInterrupts.byWorktree[key]; ok && existing.State != "released" && existing.State != "cancelled" {
		return PlanInterruptReceipt{}, errors.New("interrupt request already pending or acknowledged")
	}
	nonce := make([]byte, 16)
	if _, err = rand.Read(nonce); err != nil {
		return PlanInterruptReceipt{}, err
	}
	result := PlanInterruptReceipt{
		ID: hex.EncodeToString(nonce), WorkspaceID: workspace, WorktreeID: worktree,
		Name: owner.PlanName, UrgentPlan: decision.UrgentPlan, Actor: actor, Rationale: reason,
		ExpectedContentID: owner.BaselineContentID, Deadline: deadline.UTC(), State: "requested",
	}
	if r.planInterrupts.byWorktree == nil {
		r.planInterrupts.byWorktree = make(map[string]PlanInterruptReceipt)
	}
	r.planInterrupts.byWorktree[key] = result
	r.publishInterrupt(result, "plan_interrupt_requested")
	return result, nil
}

func (r *Runtime) acknowledgeInterrupt(ctx context.Context, workspace, worktree, id string) (PlanInterruptReceipt, error) {
	if r == nil || r.PlanExecutions == nil {
		return PlanInterruptReceipt{}, errors.New("interrupt runtime unavailable")
	}
	session := planExecutionSessionKey(ctx)
	binding, ok := r.PlanExecutions.LookupWorktree(session, workspace, worktree)
	if !ok || binding.Closed || binding.SchemaVersion != plandoc.V2SchemaVersion {
		return PlanInterruptReceipt{}, errors.New("only the active bound V2 agent may acknowledge a cooperative interrupt")
	}
	record, found := r.findInterrupt(workspace, worktree)
	if !found || record.ID != id || record.Name != binding.PlanName || record.State != "requested" {
		return PlanInterruptReceipt{}, errors.New("interrupt receipt is missing, superseded or already acknowledged")
	}
	if !record.Deadline.After(time.Now()) {
		return PlanInterruptReceipt{}, errors.New("interrupt deadline passed; no automatic lease transfer")
	}
	decision, decisionErr := r.preemptionDecision(binding, false)
	if decisionErr != nil {
		return PlanInterruptReceipt{}, decisionErr
	}
	if !decision.RequiredAtBoundary || decision.UrgentPlan != record.UrgentPlan {
		return PlanInterruptReceipt{}, errors.New("urgent target is no longer eligible; operator must reconcile interruption request")
	}
	if r.PlanInterruptSafetyProbe == nil {
		return PlanInterruptReceipt{}, errors.New("trusted host in-flight operation probe is unavailable")
	}
	safe, err := r.PlanInterruptSafetyProbe(ctx, workspace, worktree)
	if err != nil || !safe {
		return PlanInterruptReceipt{}, fmt.Errorf("non-idempotent operation or unsafe host state prevents interrupt: %v", err)
	}
	head, err := r.gitSourceSnapshot(ctx, workspace, worktree)
	if err != nil {
		return PlanInterruptReceipt{}, err
	}
	provider, ok := r.planAuthoringProvider().(interface {
		VerifyInterruptionCheckpoint(context.Context, plandoc.ExecutionBinding) (plandoc.InterruptionCheckpoint, error)
	})
	if !ok {
		return PlanInterruptReceipt{}, errors.New("canonical interruption checkpoint verifier unavailable")
	}
	check, err := provider.VerifyInterruptionCheckpoint(plandoc.WithWorktreeID(ctx, worktree), binding)
	if err != nil {
		return PlanInterruptReceipt{}, err
	}
	if check.ContentID != binding.BaselineContentID {
		return PlanInterruptReceipt{}, errors.New("interrupt checkpoint CAS mismatch")
	}
	if !record.Deadline.After(time.Now()) {
		return PlanInterruptReceipt{}, errors.New("interrupt deadline elapsed before verified acknowledgment")
	}
	if err := r.PlanExecutions.SealInterruption(session, workspace, worktree, binding.PlanName, check.ContentID, id); err != nil {
		return PlanInterruptReceipt{}, err
	}
	record.State = "acknowledged"
	record.ExpectedContentID = check.ContentID
	record.CompletedTasks = check.CompletedTasks
	record.NextTaskID = check.NextTaskID
	record.SourceHead = head
	if err := r.persistInterruptionHandoff(binding, record); err != nil {
		return PlanInterruptReceipt{}, fmt.Errorf("sealed interrupt requires operator recovery after handoff receipt persistence failed: %w", err)
	}
	r.planInterrupts.mu.Lock()
	if existing, ok := r.planInterrupts.byWorktree[interruptScope(workspace, worktree)]; !ok || existing.ID != id || existing.State != "requested" {
		r.planInterrupts.mu.Unlock()
		return PlanInterruptReceipt{}, errors.New("interrupt state changed while sealing epoch")
	}
	r.planInterrupts.byWorktree[interruptScope(workspace, worktree)] = record
	r.planInterrupts.mu.Unlock()
	r.publishInterrupt(record, "plan_interrupt_acknowledged")
	return record, nil
}

func (r *Runtime) guardInterruptTerminal(ctx context.Context, binding plandoc.ExecutionBinding, status string) error {
	record, found := r.findInterrupt(binding.WorkspaceID, binding.WorktreeID)
	if !found || record.State != "acknowledged" {
		return r.guardPreemptionTerminal(ctx, binding, status)
	}
	if record.Name != binding.PlanName || record.ExpectedContentID != binding.BaselineContentID ||
		binding.Closed || status == "completed" || status != "partial" && status != "blocked" && status != "cancelled" {
		return errors.New("acknowledged interruption requires original incomplete V2 binding and partial, blocked or cancelled completion")
	}
	if err := r.PlanExecutions.AssertSealedInterruption(planExecutionSessionKey(ctx), binding.WorkspaceID, binding.WorktreeID, record.ID); err != nil {
		return err
	}
	decision, decisionErr := r.preemptionDecision(binding, false)
	if decisionErr != nil {
		return decisionErr
	}
	if !decision.RequiredAtBoundary || decision.UrgentPlan != record.UrgentPlan {
		return errors.New("urgent target changed after interruption; operator reconciliation required")
	}
	if r.PlanInterruptSafetyProbe == nil {
		return errors.New("trusted host safety probe unavailable")
	}
	safe, err := r.PlanInterruptSafetyProbe(ctx, binding.WorkspaceID, binding.WorktreeID)
	if err != nil || !safe {
		return errors.New("non-idempotent operation still active; cannot release worktree")
	}
	head, err := r.gitSourceSnapshot(ctx, binding.WorkspaceID, binding.WorktreeID)
	if err != nil || head != record.SourceHead {
		return errors.New("source changed after cooperative acknowledgment; explicit reconciliation required")
	}
	return nil
}

func (r *Runtime) recordTerminalInterruption(ctx context.Context, binding plandoc.ExecutionBinding, status string) {
	record, found := r.findInterrupt(binding.WorkspaceID, binding.WorktreeID)
	if !found || record.State != "acknowledged" || record.Name != binding.PlanName {
		return
	}
	if status != "partial" && status != "blocked" && status != "cancelled" {
		return
	}
	key := interruptScope(binding.WorkspaceID, binding.WorktreeID)
	r.planInterrupts.mu.Lock()
	record.State = "released"
	r.planInterrupts.byWorktree[key] = record
	r.planInterrupts.mu.Unlock()
	displacedKey := preemptionKey(binding.WorkspaceID, binding.WorktreeID, binding.PlanName)
	r.phasePreemptions.mu.Lock()
	if r.phasePreemptions.displaced == nil {
		r.phasePreemptions.displaced = make(map[string]deferredPlan)
	}
	r.phasePreemptions.displaced[displacedKey] = deferredPlan{binding: binding, urgent: record.UrgentPlan, sourceHead: record.SourceHead, cooperative: true}
	r.phasePreemptions.mu.Unlock()
	r.publishInterrupt(record, "plan_interrupt_released")
}

func (r *Runtime) cancelInterrupt(ctx context.Context, workspace, worktree, id, reason string) (PlanInterruptReceipt, error) {
	if r == nil || r.PlanInterruptAuthorization == nil || planExecutionSessionKey(ctx) == "" {
		return PlanInterruptReceipt{}, errors.New("trusted operator is required to cancel cooperative request")
	}
	if len([]rune(reason)) < 12 || len([]rune(reason)) > 240 || strings.TrimSpace(reason) != reason {
		return PlanInterruptReceipt{}, errors.New("operator cancellation rationale must be 12-240 trimmed characters")
	}
	record, exists := r.findInterrupt(workspace, worktree)
	if !exists || record.ID != id {
		return PlanInterruptReceipt{}, errors.New("interrupt request not found in trusted worktree")
	}
	if record.State == "acknowledged" || record.State == "released" || record.State == "cancelled" {
		return PlanInterruptReceipt{}, errors.New("acknowledged/released interrupt cannot be silently cancelled or unfenced")
	}
	actor, err := r.PlanInterruptAuthorization(ctx, workspace, worktree, record.Name)
	if err != nil || strings.TrimSpace(actor) == "" || actor != strings.TrimSpace(actor) || len(actor) > 128 {
		return PlanInterruptReceipt{}, errors.New("operator authorization denied")
	}
	key := interruptScope(workspace, worktree)
	r.planInterrupts.mu.Lock()
	current, ok := r.planInterrupts.byWorktree[key]
	if !ok || current.ID != id || current.State == "acknowledged" || current.State == "released" || current.State == "cancelled" {
		r.planInterrupts.mu.Unlock()
		return PlanInterruptReceipt{}, errors.New("interrupt state changed during operator cancellation")
	}
	current.State = "cancelled"
	current.Actor = actor
	current.Rationale = reason
	r.planInterrupts.byWorktree[key] = current
	r.planInterrupts.mu.Unlock()
	r.publishInterrupt(current, "plan_interrupt_cancelled")
	return current, nil
}

func (r *Runtime) inspectedInterrupt(workspace, worktree, plan string) *PlanInterruptReceipt {
	key := interruptScope(workspace, worktree)
	r.planInterrupts.mu.Lock()
	record, exists := r.planInterrupts.byWorktree[key]
	expired := false
	if exists && record.Name == plan && record.State == "requested" && !record.Deadline.After(time.Now()) {
		record.State = "expired"
		r.planInterrupts.byWorktree[key] = record
		expired = true
	}
	r.planInterrupts.mu.Unlock()
	if expired {
		r.publishInterrupt(record, "plan_interrupt_expired")
	}
	if !exists || record.Name != plan || record.State == "released" || record.State == "cancelled" {
		return nil
	}
	return &record
}
