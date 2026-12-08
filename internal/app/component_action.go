package app

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"strings"
	"sync"
	"time"

	"go.mewis.me/codemcp/internal/capability"
	"go.mewis.me/codemcp/internal/controlguard"
	"go.mewis.me/codemcp/internal/runtime/statussync"
)

// ComponentActionRequest is accepted only by trusted Go operator adapters.
// Run and generation are mandatory optimistic fences, not source authority.
type ComponentActionRequest struct {
	RunID                    string
	Target                   statussync.TargetID
	Action                   statussync.Action
	ExpectedRunGeneration    uint64
	ExpectedTargetGeneration uint64 // zero is an explicit unknown owner generation
	IdempotencyKey           string
	ConfirmDisruption        bool
}

type ComponentOperationStep string

const (
	OperationAccepted  ComponentOperationStep = "accepted"
	OperationPreflight ComponentOperationStep = "preflight"
	OperationDraining  ComponentOperationStep = "draining"
	OperationReplacing ComponentOperationStep = "replacing"
	OperationVerifying ComponentOperationStep = "verifying"
	OperationReady     ComponentOperationStep = "ready"
	OperationDegraded  ComponentOperationStep = "degraded"
	OperationFailed    ComponentOperationStep = "failed"
	OperationCancelled ComponentOperationStep = "cancelled"
)

// ComponentOperation deliberately has no arbitrary owner error, command,
// workspace path, approval payload or serialized capability grant.
type ComponentOperation struct {
	ID               string                 `json:"id"`
	RunID            string                 `json:"run_id"`
	Target           statussync.TargetID    `json:"target"`
	Action           statussync.Action      `json:"action"`
	Capability       capability.ID          `json:"capability"`
	Actor            string                 `json:"actor"`
	RunGeneration    uint64                 `json:"run_generation"`
	TargetGeneration uint64                 `json:"target_generation"`
	Step             ComponentOperationStep `json:"step"`
	ReasonCode       string                 `json:"reason_code,omitempty"`
	AcceptedAt       time.Time              `json:"accepted_at"`
	UpdatedAt        time.Time              `json:"updated_at"`
}

type componentActionLedger struct {
	mu      sync.Mutex
	records map[string]ComponentOperation
	keys    map[string]string
	active  map[statussync.TargetID]string
	order   []string
}

func newComponentActionLedger() *componentActionLedger {
	return &componentActionLedger{records: make(map[string]ComponentOperation), keys: make(map[string]string), active: make(map[statussync.TargetID]string)}
}

func (l *componentActionLedger) current(target statussync.TargetID) (ComponentOperation, bool) {
	if l == nil {
		return ComponentOperation{}, false
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	for i := len(l.order) - 1; i >= 0; i-- {
		record := l.records[l.order[i]]
		if record.Target == target {
			return record, true
		}
	}
	return ComponentOperation{}, false
}

func (l *componentActionLedger) replay(record ComponentOperation, key string) (ComponentOperation, bool, error) {
	if key == "" {
		return ComponentOperation{}, false, nil
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	id := l.keys[record.Actor+"\x00"+key]
	if id == "" {
		return ComponentOperation{}, false, nil
	}
	previous := l.records[id]
	if previous.RunID != record.RunID || previous.Target != record.Target || previous.Action != record.Action || previous.RunGeneration != record.RunGeneration || previous.TargetGeneration != record.TargetGeneration {
		return ComponentOperation{}, false, errors.New("idempotency key belongs to a different operation")
	}
	return previous, true, nil
}

func (l *componentActionLedger) reserve(record ComponentOperation, key string) (ComponentOperation, bool, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if key != "" {
		if id := l.keys[record.Actor+"\x00"+key]; id != "" {
			previous := l.records[id]
			if previous.RunID != record.RunID || previous.Target != record.Target || previous.Action != record.Action || previous.RunGeneration != record.RunGeneration || previous.TargetGeneration != record.TargetGeneration {
				return ComponentOperation{}, false, errors.New("idempotency key belongs to a different operation")
			}
			return previous, true, nil
		}
	}
	if l.active[record.Target] != "" {
		return ComponentOperation{}, false, errors.New("target already has an operation in progress")
	}
	// Never drop a running record; bounded terminal retention per runtime.
	for len(l.order) >= 256 {
		removed := false
		for i, id := range l.order {
			old := l.records[id]
			if l.active[old.Target] == id {
				continue
			}
			delete(l.records, id)
			l.order = append(l.order[:i], l.order[i+1:]...)
			for k, v := range l.keys {
				if v == id {
					delete(l.keys, k)
				}
			}
			removed = true
			break
		}
		if !removed {
			return ComponentOperation{}, false, errors.New("operation history is at capacity")
		}
	}
	var token [12]byte
	if _, err := rand.Read(token[:]); err != nil {
		return ComponentOperation{}, false, errors.New("operation identity unavailable")
	}
	record.ID = "op_" + hex.EncodeToString(token[:])
	record.Step = OperationAccepted
	record.AcceptedAt = time.Now().UTC()
	record.UpdatedAt = record.AcceptedAt
	l.records[record.ID] = record
	l.order = append(l.order, record.ID)
	l.active[record.Target] = record.ID
	if key != "" {
		l.keys[record.Actor+"\x00"+key] = record.ID
	}
	return record, false, nil
}

func (l *componentActionLedger) transition(id string, step ComponentOperationStep, reason string) ComponentOperation {
	l.mu.Lock()
	defer l.mu.Unlock()
	record := l.records[id]
	record.Step = step
	record.ReasonCode = reason
	record.UpdatedAt = time.Now().UTC()
	l.records[id] = record
	switch step {
	case OperationReady, OperationDegraded, OperationFailed, OperationCancelled:
		if l.active[record.Target] == id {
			delete(l.active, record.Target)
		}
	}
	return record
}

func (l *componentActionLedger) stillDegradedNotReady(id string) bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	record, ok := l.records[id]
	return ok && record.Step == OperationDegraded && record.ReasonCode == "not_ready"
}

// promoteVerified upgrades only a degraded/not_ready record. It never touches
// the active-target fence, which a newer operation may already own.
func (l *componentActionLedger) promoteVerified(id string) (ComponentOperation, bool) {
	l.mu.Lock()
	defer l.mu.Unlock()
	record, ok := l.records[id]
	if !ok || record.Step != OperationDegraded || record.ReasonCode != "not_ready" {
		return ComponentOperation{}, false
	}
	record.Step = OperationReady
	record.ReasonCode = ""
	record.UpdatedAt = time.Now().UTC()
	l.records[id] = record
	return record, true
}

// ComponentActionAuthorizer is provided ONLY by an authenticated host adapter.
// It must authorize the existing canonical capability and handle the existing
// application/controlguard review and risk policy. A nil authorizer denies.
type ComponentActionAuthorizer func(context.Context, capability.ID, statussync.TargetID) error

func (a *App) ExecuteComponentAction(ctx context.Context, scope statussync.Scope, input ComponentActionRequest, authorize ComponentActionAuthorizer) (ComponentOperation, error) {
	return a.executeComponentAction(ctx, scope, input, authorize, func(ctx context.Context, owner string) error { return a.RestartService(ctx, owner) })
}

func (a *App) executeComponentAction(ctx context.Context, scope statussync.Scope, input ComponentActionRequest, authorize ComponentActionAuthorizer, invoke func(context.Context, string) error) (ComponentOperation, error) {
	if a == nil || authorize == nil || invoke == nil || ctx == nil {
		return ComponentOperation{}, errors.New("authenticated component action authority unavailable")
	}
	if err := ctx.Err(); err != nil {
		return ComponentOperation{}, err
	}
	actor, err := scope.OperatorIdentity(input.RunID)
	if err != nil {
		return ComponentOperation{}, err
	}
	if _, _, err := statussync.ParseTargetID(string(input.Target)); err != nil {
		return ComponentOperation{}, errors.New("invalid target action identity")
	}
	if input.ExpectedRunGeneration == 0 || len(input.IdempotencyKey) > 128 || strings.ContainsAny(input.IdempotencyKey, " /\\\r\n\t") || strings.Contains(input.IdempotencyKey, "..") {
		return ComponentOperation{}, errors.New("invalid action fence or idempotency key")
	}
	a.componentActionMu.Lock()
	ledger := a.componentActionLedger
	runID := a.componentActionRun
	a.componentActionMu.Unlock()
	if ledger == nil || runID == "" || runID != input.RunID {
		return ComponentOperation{}, errors.New("target action run is unavailable")
	}
	phase, generation, runCtx := a.lifecycleSnapshot()
	if phase != lifecycleReady || runCtx == nil || runCtx.Err() != nil || generation != input.ExpectedRunGeneration {
		return ComponentOperation{}, errors.New("target action runtime generation changed")
	}
	descriptors, err := a.ComponentDescriptors()
	if err != nil {
		return ComponentOperation{}, err
	}
	var selected *ComponentDescriptor
	for i := range descriptors {
		if descriptors[i].ID == input.Target {
			selected = &descriptors[i]
			break
		}
	}
	if selected == nil {
		return ComponentOperation{}, statussync.ErrNotFound
	}
	// The hub owns both client-visible generation and bound scope selection.
	// A separate preflight projection could race and disagree with the
	// generation the client actually observed.
	a.statusHubMu.Lock()
	hub := a.statusHub
	a.statusHubMu.Unlock()
	if hub == nil || hub.RunID() != input.RunID {
		return ComponentOperation{}, errors.New("canonical status authority unavailable")
	}
	hubResult, err := hub.Query(ctx, statussync.HubQuery{Scope: scope, RunID: input.RunID, Targets: []statussync.TargetID{input.Target}})
	if err != nil || len(hubResult.Targets) != 1 {
		return ComponentOperation{}, statussync.ErrNotFound
	}
	status := hubResult.Targets[0]
	if selected.State != ComponentSupported || selected.LegacyService == "" {
		return ComponentOperation{}, errors.New("target does not support independent action")
	}
	var capabilityID capability.ID
	var actionMeta ComponentAction
	for _, action := range selected.Actions {
		if action.Name == input.Action && action.Supported {
			capabilityID = action.Operation
			actionMeta = action
			break
		}
	}
	if capabilityID != capability.RuntimeServiceRestart || actionMeta.RequiresResource || actionMeta.RequiresWorkspace {
		return ComponentOperation{}, errors.New("target action is not bound to a safe owner handler")
	}
	if actionMeta.Disruptive && !input.ConfirmDisruption {
		return ComponentOperation{}, errors.New("disruptive action confirmation required")
	}
	spec, ok := capability.Lookup(capabilityID)
	if !ok || spec.Authorization != capability.AuthorizationOperator || spec.Kind != capability.KindRuntime {
		return ComponentOperation{}, errors.New("canonical capability does not authorize this action kind")
	}
	if spec.Confirmation.ControlApproval || spec.Confirmation.Mode == capability.ConfirmationRequired || spec.Confirmation.Mode == capability.ConfirmationReview {
		approval, ok := controlguard.ApprovalFromContext(ctx)
		expected := controlguard.Invocation{Program: "codemcp", Args: []string{"component", string(input.Action), string(input.Target)}}
		if !ok || approval.Capability != string(capabilityID) || !controlguard.SameInvocation(approval.Invocation, expected) {
			return ComponentOperation{}, errors.New("canonical action review is required")
		}
	}
	if err := authorize(ctx, capabilityID, input.Target); err != nil {
		return ComponentOperation{}, errors.New("component action authorization denied")
	}
	record := ComponentOperation{RunID: input.RunID, Target: input.Target, Action: input.Action, Capability: capabilityID, Actor: actor, RunGeneration: generation, TargetGeneration: status.Generation}
	record.TargetGeneration = input.ExpectedTargetGeneration
	if replayed, ok, err := ledger.replay(record, input.IdempotencyKey); ok || err != nil {
		return replayed, err
	}
	if status.Generation != input.ExpectedTargetGeneration {
		return ComponentOperation{}, errors.New("target generation changed")
	}
	record, replay, err := ledger.reserve(record, input.IdempotencyKey)
	if err != nil {
		return ComponentOperation{}, err
	}
	if replay {
		return record, nil
	}
	step := func(next ComponentOperationStep, code string) {
		record = ledger.transition(record.ID, next, code)
		a.publishComponentStatusActivity("runtime.action", string(input.Target))
	}
	step(OperationPreflight, "")
	phase, gen, ctxNow := a.lifecycleSnapshot()
	if phase != lifecycleReady || gen != generation || ctxNow == nil || ctxNow.Err() != nil || ctx.Err() != nil {
		step(OperationCancelled, "stale")
		return record, errors.New("component action generation changed before disruption")
	}
	step(OperationDraining, "")
	step(OperationReplacing, "")
	err = invoke(ctx, selected.LegacyService)
	if err != nil {
		// An invoked handler may already have stopped or replaced its owner.
		// Cancellation is not proof of side-effect-free rollback.
		if errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded) {
			step(OperationDegraded, "unavailable")
		} else {
			step(OperationFailed, "restart_failed")
		}
		return record, err
	}
	step(OperationVerifying, "")
	phase, gen, ctxNow = a.lifecycleSnapshot()
	if phase != lifecycleReady || gen != generation || ctxNow == nil || ctxNow.Err() != nil {
		// Do not claim a safe cancellation after owner mutation has begun.
		step(OperationDegraded, "stale")
		return record, errors.New("component action generation changed during execution")
	}
	post, err := a.componentStatusCandidates(input.RunID)
	if err != nil {
		step(OperationDegraded, "unavailable")
		return record, nil
	}
	for _, item := range post {
		if item.Target.ID == input.Target && item.Target.Ready && item.Target.Health == statussync.HealthHealthy && item.Target.Phase == statussync.PhaseReady {
			step(OperationReady, "")
			return record, nil
		}
	}
	// Restart ACKs of asynchronous owners (e.g. the tunnel) precede readiness.
	// Never forge Ready here; the same operation is promoted later ONLY if the
	// owner itself proves health, without replaying the disruptive action.
	step(OperationDegraded, "not_ready")
	go a.verifyDegradedComponentAction(ctxNow, ledger, record, generation, func() bool {
		post, err := a.componentStatusCandidates(input.RunID)
		if err != nil {
			return false
		}
		for _, item := range post {
			if item.Target.ID == input.Target {
				return item.Target.Ready && item.Target.Health == statussync.HealthHealthy && item.Target.Phase == statussync.PhaseReady && !item.Target.Stale
			}
		}
		return false
	}, componentVerifyInterval, componentVerifyWindow)
	return record, nil
}

func (a *App) componentOperation(runID string, target statussync.TargetID) (ComponentOperation, bool) {
	a.componentActionMu.Lock()
	ledger := a.componentActionLedger
	valid := runID == a.componentActionRun
	a.componentActionMu.Unlock()
	if !valid || ledger == nil {
		return ComponentOperation{}, false
	}
	return ledger.current(target)
}

const (
	componentVerifyInterval = 500 * time.Millisecond
	componentVerifyWindow   = 60 * time.Second
)

// verifyDegradedComponentAction watches ONE degraded/not_ready operation for
// a bounded window. It stops on runtime stop/generation change or when a
// newer operation supersedes the record, and only promotes the same
// operation after the owner reports healthy readiness.
func (a *App) verifyDegradedComponentAction(runCtx context.Context, ledger *componentActionLedger, operation ComponentOperation, generation uint64, ready func() bool, interval, window time.Duration) {
	if runCtx == nil || ledger == nil {
		return
	}
	ticker := time.NewTicker(interval)
	defer ticker.Stop()
	deadline := time.NewTimer(window)
	defer deadline.Stop()
	for {
		select {
		case <-runCtx.Done():
			return
		case <-deadline.C:
			return
		case <-ticker.C:
		}
		phase, gen, _ := a.lifecycleSnapshot()
		if phase != lifecycleReady || gen != generation {
			return
		}
		if !ledger.stillDegradedNotReady(operation.ID) {
			return
		}
		if !ready() {
			continue
		}
		if _, promoted := ledger.promoteVerified(operation.ID); promoted {
			a.publishComponentStatusActivity("runtime.action", string(operation.Target))
		}
		return
	}
}

// projectComponentActionPermissions marks an action Allowed only when the
// canonical descriptor binds it to the existing safe restart owner handler.
// Allowed is an upper bound for an authenticated operator scope: the status
// scope clears it for non-operator subjects, and execution rechecks
// confirmation, review, run and generation fences.
func projectComponentActionPermissions(desc ComponentDescriptor, status statussync.Target) []statussync.Eligibility {
	actions := make([]statussync.Eligibility, len(status.Actions))
	copy(actions, status.Actions)
	if desc.State != ComponentSupported || desc.LegacyService == "" || status.Stale ||
		status.Health == statussync.HealthDisabled || status.Health == statussync.HealthUnsupported ||
		(desc.Enabled != nil && !*desc.Enabled) || (desc.Configured != nil && !*desc.Configured) {
		return actions
	}
	for i := range actions {
		for _, meta := range desc.Actions {
			if meta.Name == actions[i].Action && meta.Supported && actions[i].Supported &&
				meta.Operation == capability.RuntimeServiceRestart && !meta.RequiresResource && !meta.RequiresWorkspace {
				actions[i].Allowed = true
			}
		}
	}
	return actions
}
