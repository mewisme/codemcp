package app

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"go.mewis.me/codemcp/internal/capability"
	"go.mewis.me/codemcp/internal/config"
	"go.mewis.me/codemcp/internal/controlguard"
	"go.mewis.me/codemcp/internal/runtime/activity"
	"go.mewis.me/codemcp/internal/runtime/statussync"
	"go.mewis.me/codemcp/internal/tunnel"
)

func targetActionFixture(t *testing.T) (*App, statussync.Scope, ComponentActionRequest, func()) {
	t.Helper()
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	cfg := config.Default()
	cfg.Tunnel.Enabled = true
	a := &App{Config: config.NewRuntimeStore(cfg), Tunnel: tunnel.NewConfigured(tunnel.Config{}, nil), Activity: activity.NewStream()}
	runCtx, cancel := context.WithCancel(context.Background())
	gen := a.transitionLifecycle(lifecycleReady, runCtx)
	_, stop, err := a.AttachStatusHub(runCtx, "run_actions")
	if err != nil {
		cancel()
		t.Fatal(err)
	}
	scope, err := statussync.NewScope(statussync.Grant{SubjectKind: statussync.SubjectRuntimeOperator, PrincipalID: "operator_a", RunID: "run_actions", AllTargets: true, IncludeGlobal: true})
	if err != nil {
		stop()
		cancel()
		t.Fatal(err)
	}
	return a, scope, ComponentActionRequest{RunID: "run_actions", Target: "service:tunnel", Action: statussync.ActionRestart, ExpectedRunGeneration: gen, ConfirmDisruption: true, IdempotencyKey: "request_a"}, func() { stop(); cancel() }
}

func allowRestart(_ context.Context, id capability.ID, target statussync.TargetID) error {
	if id != capability.RuntimeServiceRestart || target != "service:tunnel" {
		return errors.New("wrong canonical permission")
	}
	return nil
}

func approvedActionContext() context.Context {
	return controlguard.WithApproval(context.Background(), controlguard.Approval{RequestID: "reviewed_request", Capability: string(capability.RuntimeServiceRestart), Invocation: controlguard.Invocation{Program: "codemcp", Args: []string{"component", "restart", "service:tunnel"}}})
}

func TestComponentActionLedgerIdempotencyAndOwnerTruthWithoutFakeReady(t *testing.T) {
	a, scope, request, cleanup := targetActionFixture(t)
	defer cleanup()
	started := make(chan struct{})
	release := make(chan struct{})
	var calls atomic.Int32
	invoke := func(ctx context.Context, service string) error {
		if service != "tunnel" {
			t.Fatalf("wrong owner: %s", service)
		}
		calls.Add(1)
		close(started)
		<-release
		return nil
	}
	finished := make(chan struct {
		operation ComponentOperation
		err       error
	}, 1)
	go func() {
		op, err := a.executeComponentAction(approvedActionContext(), scope, request, allowRestart, invoke)
		finished <- struct {
			operation ComponentOperation
			err       error
		}{op, err}
	}()
	select {
	case <-started:
	case <-time.After(3 * time.Second):
		t.Fatal("owner was not dispatched")
	}
	current, ok := a.componentOperation(request.RunID, request.Target)
	if !ok || current.Step != OperationReplacing || current.ID == "" || current.Actor != "operator_a" {
		t.Fatalf("ledger lost in-flight phase: %+v", current)
	}
	candidates, err := a.componentStatusCandidates(request.RunID)
	if err != nil {
		t.Fatal(err)
	}
	visible, err := scope.Select(request.RunID, "", []statussync.TargetID{request.Target}, candidates)
	if err != nil || len(visible) != 1 || visible[0].OperationID != current.ID || visible[0].OperationStep != "replacing" || visible[0].Ready {
		t.Fatalf("status leaked fake readiness or missed operation: %+v %v", visible, err)
	}
	replay, err := a.executeComponentAction(approvedActionContext(), scope, request, allowRestart, invoke)
	if err != nil || replay.ID != current.ID {
		t.Fatalf("idempotent inflight retry executed: %+v %v", replay, err)
	}
	changed := request
	changed.IdempotencyKey = "different_key"
	if _, err := a.executeComponentAction(approvedActionContext(), scope, changed, allowRestart, invoke); err == nil {
		t.Fatal("concurrent same target action was not fenced")
	}
	changed = request
	changed.Action = statussync.ActionReconnect
	if _, err := a.executeComponentAction(approvedActionContext(), scope, changed, allowRestart, invoke); err == nil {
		t.Fatal("different action reused idempotency key")
	}
	close(release)
	result := <-finished
	if result.err != nil || result.operation.Step != OperationDegraded || result.operation.ReasonCode != "not_ready" || calls.Load() != 1 {
		t.Fatalf("ACK was treated as ready or called twice: %+v %v calls=%d", result.operation, result.err, calls.Load())
	}
	replay, err = a.executeComponentAction(approvedActionContext(), scope, request, allowRestart, invoke)
	if err != nil || replay.ID != result.operation.ID || replay.Step != OperationDegraded || calls.Load() != 1 {
		t.Fatalf("terminal idempotent retry changed owner: %+v %v", replay, err)
	}
}

func TestComponentActionGuardsRejectUntrustedRequestsBeforeOwnerMutation(t *testing.T) {
	a, scope, valid, close := targetActionFixture(t)
	defer close()
	var calls atomic.Int32
	invoke := func(context.Context, string) error { calls.Add(1); return nil }
	for _, tc := range []struct {
		name string
		edit func(*ComponentActionRequest)
		auth ComponentActionAuthorizer
	}{
		{"wrong run", func(v *ComponentActionRequest) { v.RunID = "run_other" }, allowRestart},
		{"stale generation", func(v *ComponentActionRequest) { v.ExpectedRunGeneration++ }, allowRestart},
		{"unsupported target", func(v *ComponentActionRequest) { v.Target = "service:agent-manager" }, allowRestart},
		{"invalid target", func(v *ComponentActionRequest) { v.Target = "service:../secret" }, allowRestart},
		{"unconfirmed disruption", func(v *ComponentActionRequest) { v.ConfirmDisruption = false }, allowRestart},
		{"unsupported action", func(v *ComponentActionRequest) { v.Action = statussync.ActionReset }, allowRestart},
		{"missing capability authorizer", func(v *ComponentActionRequest) {}, nil},
		{"denied canonical capability", func(v *ComponentActionRequest) {}, func(context.Context, capability.ID, statussync.TargetID) error {
			return errors.New("private approval denied")
		}},
		{"unsafe idempotency key", func(v *ComponentActionRequest) { v.IdempotencyKey = "secret\nrequest" }, allowRestart},
		{"wrong owner generation", func(v *ComponentActionRequest) { v.ExpectedTargetGeneration++ }, allowRestart},
	} {
		t.Run(tc.name, func(t *testing.T) {
			item := valid
			tc.edit(&item)
			if _, err := a.executeComponentAction(approvedActionContext(), scope, item, tc.auth, invoke); err == nil {
				t.Fatal("unauthorized action accepted")
			}
		})
	}
	wrongScope, err := statussync.NewScope(statussync.Grant{SubjectKind: statussync.SubjectRuntimeOperator, PrincipalID: "other", RunID: "different_run", AllTargets: true, IncludeGlobal: true})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := a.executeComponentAction(approvedActionContext(), wrongScope, valid, allowRestart, invoke); err == nil {
		t.Fatal("cross-run actor issued operation")
	}
	if calls.Load() != 0 {
		t.Fatalf("unauthorized action reached service owner %d times", calls.Load())
	}
	// The existing review context must match the exact capability, action and
	// target. A merely nonempty or unrelated approval is insufficient.
	for _, approval := range []controlguard.Approval{
		{RequestID: "id", Capability: string(capability.RuntimeServiceRestart)},
		{RequestID: "id", Capability: string(capability.RuntimeRestart), Invocation: controlguard.Invocation{Program: "codemcp", Args: []string{"component", "restart", "service:tunnel"}}},
		{RequestID: "id", Capability: string(capability.RuntimeServiceRestart), Invocation: controlguard.Invocation{Program: "codemcp", Args: []string{"component", "restart", "service:telegram"}}},
		{RequestID: "id", Capability: string(capability.RuntimeServiceRestart), Invocation: controlguard.Invocation{Program: "codemcp", Args: []string{"component", "reconnect", "service:tunnel"}}},
	} {
		ctx := controlguard.WithApproval(context.Background(), approval)
		if _, err := a.executeComponentAction(ctx, scope, valid, allowRestart, invoke); err == nil {
			t.Fatalf("mismatched review admitted: %+v", approval)
		}
	}
	if calls.Load() != 0 {
		t.Fatal("mismatched review reached owner")
	}
	agentScope, err := statussync.NewScope(statussync.Grant{
		SubjectKind: statussync.SubjectManagedAgent, PrincipalID: "agent_principal", RunID: valid.RunID,
		WorkspaceIDs: []string{"ws_scoped"}, TargetIDs: []statussync.TargetID{valid.Target},
		AgentID: "agent_a", ClaimGeneration: 1, ClaimActive: true,
		ClaimStillValid: func(string, uint64) bool { return true },
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := a.executeComponentAction(approvedActionContext(), agentScope, valid, allowRestart, invoke); err == nil {
		t.Fatal("managed-agent status access was promoted into operator mutation permission")
	}
	if calls.Load() != 0 {
		t.Fatal("managed-agent action reached the owner")
	}
}

func TestComponentActionFailedAndStaleGenerationDoNotReplayOrLeakOwnerError(t *testing.T) {
	a, scope, input, close := targetActionFixture(t)
	defer close()
	private := "sensitive owner stack trace and token"
	failed, err := a.executeComponentAction(approvedActionContext(), scope, input, allowRestart, func(context.Context, string) error { return errors.New(private) })
	if err == nil || !strings.Contains(err.Error(), private) || failed.Step != OperationFailed || failed.ReasonCode != "restart_failed" {
		t.Fatalf("owner failure hidden from caller or incorrect ledger: %+v %v", failed, err)
	}
	data, err := json.Marshal(failed)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(data), private) || strings.Contains(string(data), input.IdempotencyKey) {
		t.Fatalf("ledger leaked internal failure or idempotency key: %s", data)
	}
	input.IdempotencyKey = "request_b"
	var called atomic.Int32
	stale, err := a.executeComponentAction(approvedActionContext(), scope, input, allowRestart, func(context.Context, string) error {
		called.Add(1)
		a.transitionLifecycle(lifecycleStopping, context.Background())
		return nil
	})
	if err == nil || stale.Step != OperationDegraded || stale.ReasonCode != "stale" || called.Load() != 1 {
		t.Fatalf("generation fence failed after owner action: %+v %v", stale, err)
	}
	if _, err := a.executeComponentAction(approvedActionContext(), scope, input, allowRestart, func(context.Context, string) error { called.Add(1); return nil }); err == nil || called.Load() != 1 {
		t.Fatal("stale runtime accepted another restart")
	}
}

func TestComponentActionLedgerBoundedAndDoesNotDropInflightOperations(t *testing.T) {
	l := newComponentActionLedger()
	for i := 0; i < 256; i++ {
		r, _, err := l.reserve(ComponentOperation{Actor: "owner", RunID: "run", Target: statussync.TargetID("service:target_" + strings.Repeat("a", i%3) + string(rune('a'+i/3%20))), Action: statussync.ActionRestart, RunGeneration: 1}, "")
		if err != nil {
			t.Fatal(err)
		}
		l.transition(r.ID, OperationFailed, "restart_failed")
	}
	r, _, err := l.reserve(ComponentOperation{Actor: "owner", RunID: "run", Target: "service:final", Action: statussync.ActionRestart, RunGeneration: 1}, "")
	if err != nil || r.ID == "" || len(l.order) != 256 {
		t.Fatalf("terminal operation eviction failed: %d %v", len(l.order), err)
	}
	if l.records[r.ID].Step != OperationAccepted {
		t.Fatal("new operation was not retained")
	}
}

func TestComponentActionCancellationAfterOwnerSideEffectsIsDegradedNotRolledBack(t *testing.T) {
	a, scope, input, close := targetActionFixture(t)
	defer close()
	partialErr := context.DeadlineExceeded
	result, err := a.executeComponentAction(approvedActionContext(), scope, input, allowRestart, func(context.Context, string) error { return partialErr })
	if !errors.Is(err, partialErr) || result.Step != OperationDegraded || result.ReasonCode != "unavailable" {
		t.Fatalf("partial owner mutation was misclassified as rollback: %+v %v", result, err)
	}
}

func TestComponentActionLedgerKeepsAllActiveRecordsAtCapacity(t *testing.T) {
	l := newComponentActionLedger()
	for i := 0; i < 256; i++ {
		target := statussync.TargetID("service:active_" + string(rune('a'+i/26)) + string(rune('a'+i%26)))
		if _, _, err := l.reserve(ComponentOperation{Actor: "operator", RunID: "run", Target: target, Action: statussync.ActionRestart, RunGeneration: 1}, ""); err != nil {
			t.Fatal(err)
		}
	}
	if _, _, err := l.reserve(ComponentOperation{Actor: "operator", RunID: "run", Target: "service:overflow", Action: statussync.ActionRestart, RunGeneration: 1}, ""); err == nil {
		t.Fatal("ledger evicted in-flight action")
	}
	if len(l.active) != 256 || len(l.order) != 256 {
		t.Fatalf("active operations discarded: %d %d", len(l.active), len(l.order))
	}
}

func TestComponentStatusAllowsOnlyDescriptorBoundRestartForReadyRuntime(t *testing.T) {
	a, scope, request, cleanup := targetActionFixture(t)
	defer cleanup()
	allowed := func(targets []statussync.BoundTarget, id statussync.TargetID) []statussync.Eligibility {
		for _, bound := range targets {
			if bound.Target.ID == id {
				return bound.Target.Actions
			}
		}
		t.Fatalf("missing target %s", id)
		return nil
	}
	candidates, err := a.componentStatusCandidates(request.RunID)
	if err != nil {
		t.Fatal(err)
	}
	for _, action := range allowed(candidates, request.Target) {
		if !action.Supported || action.Allowed {
			t.Fatalf("an unconfigured owner must stay supported but denied: %+v", action)
		}
	}
	if _, err := a.Config.Update(func(cfg config.Config) (config.Config, error) {
		cfg.Tunnel.ID, cfg.Tunnel.APIKey = "tunnel_synthetic", "synthetic-key"
		return cfg, nil
	}); err != nil {
		t.Fatal(err)
	}
	candidates, err = a.componentStatusCandidates(request.RunID)
	if err != nil {
		t.Fatal(err)
	}
	for _, action := range allowed(candidates, request.Target) {
		if !action.Supported || !action.Allowed {
			t.Fatalf("descriptor-bound action was not allowed for a ready runtime: %+v", action)
		}
	}
	if got := allowed(candidates, "runtime"); len(got) != 0 {
		t.Fatalf("runtime inspect-only target gained actions: %+v", got)
	}
	for _, bound := range candidates {
		for _, action := range bound.Target.Actions {
			if action.Allowed && (bound.Target.Kind != statussync.KindService && bound.Target.Kind != statussync.KindUpstream) {
				t.Fatalf("non-service target %s allowed %+v", bound.Target.ID, action)
			}
		}
	}
	selected, err := scope.Select(request.RunID, "", []statussync.TargetID{request.Target}, candidates)
	if err != nil || len(selected) != 1 || len(selected[0].Actions) == 0 || !selected[0].Actions[0].Allowed {
		t.Fatalf("operator scope lost projected permission: %+v %v", selected, err)
	}
	_, _, runCtx := a.lifecycleSnapshot()
	a.transitionLifecycle(lifecycleStopping, runCtx)
	stopping, err := a.componentStatusCandidates(request.RunID)
	if err != nil {
		t.Fatal(err)
	}
	for _, bound := range stopping {
		for _, action := range bound.Target.Actions {
			if action.Allowed {
				t.Fatalf("stopping runtime still allows %s %+v", bound.Target.ID, action)
			}
		}
	}
	other, err := a.componentStatusCandidates("run_other")
	if err != nil {
		t.Fatal(err)
	}
	for _, bound := range other {
		for _, action := range bound.Target.Actions {
			if action.Allowed {
				t.Fatalf("foreign run projected permission for %s", bound.Target.ID)
			}
		}
	}
}

func TestDegradedComponentOperationIsPromotedOnlyByOwnerHealthAndOnlyForItself(t *testing.T) {
	a, _, request, cleanup := targetActionFixture(t)
	defer cleanup()
	_, generation, runCtx := a.lifecycleSnapshot()
	ledger := a.componentActionLedger
	reserve := func(key string) ComponentOperation {
		t.Helper()
		record, _, err := ledger.reserve(ComponentOperation{RunID: request.RunID, Target: request.Target, Action: request.Action, Actor: "operator_a", RunGeneration: generation}, key)
		if err != nil {
			t.Fatal(err)
		}
		return ledger.transition(record.ID, OperationDegraded, "not_ready")
	}
	notReady := reserve("promotion_a")
	var healthy atomic.Bool
	done := make(chan struct{})
	go func() {
		a.verifyDegradedComponentAction(runCtx, ledger, notReady, generation, healthy.Load, time.Millisecond, 5*time.Second)
		close(done)
	}()
	time.Sleep(20 * time.Millisecond)
	if current, _ := ledger.current(request.Target); current.Step != OperationDegraded {
		t.Fatalf("operation was promoted without owner health: %+v", current)
	}
	healthy.Store(true)
	select {
	case <-done:
	case <-time.After(3 * time.Second):
		t.Fatal("verification did not finish")
	}
	if current, _ := ledger.current(request.Target); current.ID != notReady.ID || current.Step != OperationReady || current.ReasonCode != "" {
		t.Fatalf("owner health did not promote the same operation: %+v", current)
	}
	failed := ledger.transition(reserve("promotion_b").ID, OperationFailed, "restart_failed")
	if promoted, ok := ledger.promoteVerified(failed.ID); ok || promoted.Step == OperationReady {
		t.Fatalf("a failed operation must never be promoted: %+v", promoted)
	}
	older := reserve("promotion_c")
	newer, _, err := ledger.reserve(ComponentOperation{RunID: request.RunID, Target: request.Target, Action: request.Action, Actor: "operator_a", RunGeneration: generation}, "promotion_d")
	if err != nil {
		t.Fatal(err)
	}
	if _, ok := ledger.promoteVerified(older.ID); !ok {
		t.Fatal("record promotion requires only the degraded/not_ready record itself")
	}
	ledger.mu.Lock()
	active := ledger.active[request.Target]
	ledger.mu.Unlock()
	if active != newer.ID {
		t.Fatalf("promotion disturbed the newer operation's active fence: %q", active)
	}
	ledger.transition(older.ID, OperationDegraded, "not_ready")
	ledger.mu.Lock()
	active = ledger.active[request.Target]
	ledger.mu.Unlock()
	if active != newer.ID {
		t.Fatalf("a late terminal transition of an older operation cleared the newer fence: %q", active)
	}
}
