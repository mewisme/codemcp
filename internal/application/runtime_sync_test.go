package application

import (
	"context"
	"errors"
	"strings"
	"testing"
	"time"

	"go.mewis.me/codemcp/internal/capability"
	runtimecontrol "go.mewis.me/codemcp/internal/runtime/control"
	"go.mewis.me/codemcp/internal/runtime/statussync"
)

func runtimeSyncTestResponse(run, cursor string, revision uint64, mode statussync.Mode, changed bool, targets ...statussync.Target) statussync.Response {
	return statussync.Response{SchemaVersion: statussync.SchemaVersion, RunID: run, Cursor: cursor, Revision: revision, Mode: mode, Changed: changed,
		Targets: append([]statussync.Target{}, targets...), Removed: []statussync.TargetID{}, Errors: []statussync.StatusError{}}
}

func runtimeSyncTestTarget(ready bool, phase statussync.Phase, health statussync.Health) statussync.Target {
	return statussync.Target{ID: "service:tunnel", Kind: statussync.KindService, Owner: "tunnel.Client", Phase: phase, Health: health, Ready: ready, ObservedAt: time.Now().UTC(), Generation: 1, Revision: 2}
}

func TestRuntimeReadinessWaitRequiresNewOwnerEvidenceNotPreviousReadyOrACK(t *testing.T) {
	previous := runtimeSyncReader
	t.Cleanup(func() { runtimeSyncReader = previous })
	baseline := runtimeSyncTestResponse("run_a", "cursor_a", 1, statussync.ModeFull, true)
	baseline.Targets = []statussync.Target{runtimeSyncTestTarget(true, statussync.PhaseReady, statussync.HealthHealthy)}
	baseline.Targets[0].Revision = 1
	calls := 0
	runtimeSyncReader = func(ctx context.Context, q runtimecontrol.SyncStatusQuery) (statussync.Response, error) {
		calls++
		if q.Target != "service:tunnel" || q.Since == "" || q.Wait <= 0 || q.Wait > 25*time.Second {
			t.Fatalf("unscoped or unbounded wait %+v", q)
		}
		if calls == 1 {
			return runtimeSyncTestResponse("run_a", "cursor_a", 1, statussync.ModeDelta, false), nil
		}
		if calls == 2 {
			return runtimeSyncTestResponse("run_a", "cursor_b", 2, statussync.ModeDelta, true, runtimeSyncTestTarget(false, statussync.PhaseStarting, statussync.HealthUnknown)), nil
		}
		return runtimeSyncTestResponse("run_a", "cursor_c", 3, statussync.ModeDelta, true, runtimeSyncTestTarget(true, statussync.PhaseReady, statussync.HealthHealthy)), nil
	}
	ctx, cancel := context.WithTimeout(t.Context(), time.Second)
	defer cancel()
	ready, err := WaitRuntimeComponentReady(ctx, "service:tunnel", baseline)
	if err != nil || !ready.Ready || calls != 3 {
		t.Fatalf("readiness was not verified: %+v %v calls=%d", ready, err, calls)
	}
}

func TestRuntimeReadinessWaitRejectsChangedRunFailureAndCancellation(t *testing.T) {
	previous := runtimeSyncReader
	t.Cleanup(func() { runtimeSyncReader = previous })
	baseline := runtimeSyncTestResponse("run_a", "cursor_a", 1, statussync.ModeFull, false)
	for _, test := range []struct {
		name   string
		result statussync.Response
		want   string
	}{
		{"run replacement", runtimeSyncTestResponse("run_b", "cursor_b", 2, statussync.ModeDelta, true, runtimeSyncTestTarget(true, statussync.PhaseReady, statussync.HealthHealthy)), "run changed"},
		{"owner failure", runtimeSyncTestResponse("run_a", "cursor_b", 2, statussync.ModeDelta, true, runtimeSyncTestTarget(false, statussync.PhaseFailed, statussync.HealthUnhealthy)), "did not recover"},
	} {
		t.Run(test.name, func(t *testing.T) {
			runtimeSyncReader = func(context.Context, runtimecontrol.SyncStatusQuery) (statussync.Response, error) {
				return test.result, nil
			}
			_, err := WaitRuntimeComponentReady(t.Context(), "service:tunnel", baseline)
			if err == nil || !strings.Contains(err.Error(), test.want) {
				t.Fatalf("unsafe success or missing error: %v", err)
			}
		})
	}
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	if _, err := WaitRuntimeComponentReady(ctx, "service:tunnel", baseline); !errors.Is(err, context.Canceled) {
		t.Fatalf("cancellation ignored: %v", err)
	}
	if _, err := RuntimeServiceTarget("service:../secret"); err == nil {
		t.Fatal("traversal-like service ID accepted")
	}
	if id, err := RuntimeServiceTarget("upstream:remote:one"); err != nil || id != "upstream:remote:one" {
		t.Fatalf("dynamic upstream ID not preserved: %s %v", id, err)
	}
}

func TestRuntimeStatusSyncCanonicalDispatcherPreservesOwnerAuthority(t *testing.T) {
	d := NewDispatcher()
	calls := 0
	if err := BindRuntimeStatusSyncOperations(d, func(_ context.Context, ids []statussync.TargetID) ([]statussync.Target, error) {
		calls++
		if len(ids) != 1 || ids[0] != "runtime" {
			return nil, statussync.ErrNotFound
		}
		return []statussync.Target{runtimeSyncTestTarget(false, statussync.PhaseUnknown, statussync.HealthUnknown)}, nil
	}); err != nil {
		t.Fatal(err)
	}
	result, err := d.Dispatch(t.Context(), DispatchRequest{Operation: capability.RuntimeStatusSync, Input: RuntimeStatusSyncInput{Targets: []statussync.TargetID{"runtime"}}})
	if err != nil || calls != 1 || result.Operation != capability.RuntimeStatusSync {
		t.Fatalf("canonical status query failed: %+v %v", result, err)
	}
	if _, err := d.Dispatch(t.Context(), DispatchRequest{Operation: capability.RuntimeStatusSync, Input: RuntimeStatusSyncInput{Targets: []statussync.TargetID{"agent:untrusted"}}}); !errors.Is(err, statussync.ErrNotFound) {
		t.Fatalf("unapproved target became visible: %v", err)
	}
	if _, err := d.Dispatch(t.Context(), DispatchRequest{Operation: capability.RuntimeStatusSync, Input: "fake operator scope"}); err == nil {
		t.Fatal("client-provided authority accepted")
	}
}
