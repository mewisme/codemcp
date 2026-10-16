package app

import (
	"context"
	"errors"
	"testing"
	"time"

	"go.mewis.me/codemcp/internal/runtime/activity"
	"go.mewis.me/codemcp/internal/runtime/statussync"
)

func TestAttachedStatusHubObserveCommittedLifecycleWithoutPolling(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	a := &App{Activity: activity.NewStream()}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	hub, stop, err := a.AttachStatusHub(ctx, "run_bound")
	if err != nil {
		t.Fatal(err)
	}
	defer stop()
	if _, _, err := a.AttachStatusHub(ctx, "run_bound"); err == nil {
		t.Fatal("same App accepted duplicate run hub")
	}
	if _, _, err := a.AttachStatusHub(ctx, "other_run"); err == nil {
		t.Fatal("same App accepted parallel run epoch")
	}
	scope, err := statussync.NewScope(statussync.Grant{SubjectKind: statussync.SubjectRuntimeOperator, PrincipalID: "operator", RunID: "run_bound", AllTargets: true, IncludeGlobal: true})
	if err != nil {
		t.Fatal(err)
	}
	initial, err := hub.Query(ctx, statussync.HubQuery{Scope: scope, RunID: "run_bound", Targets: []statussync.TargetID{"runtime"}})
	if err != nil || len(initial.Targets) != 1 {
		t.Fatalf("initial hub projection %+v %v", initial, err)
	}
	started := make(chan struct{})
	go func() { a.transitionLifecycle(lifecycleStarting, ctx); close(started) }()
	<-started
	changed, err := hub.Query(ctx, statussync.HubQuery{Scope: scope, RunID: "run_bound", Targets: []statussync.TargetID{"runtime"}, Since: initial.Cursor, Wait: time.Second})
	if err != nil || !changed.Changed || len(changed.Targets) != 1 || changed.Targets[0].Phase != statussync.PhaseStarting {
		t.Fatalf("committed owner event not observed: %+v %v", changed, err)
	}
	if changed.Targets[0].Generation == 0 {
		t.Fatal("runtime lifecycle generation missing")
	}
	if hub.RunID() != "run_bound" {
		t.Fatal("run epoch changed")
	}
}

func TestAttachedStatusHubCancellationAndClosedWakeup(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	a := &App{Activity: activity.NewStream()}
	ctx, cancel := context.WithCancel(context.Background())
	hub, stop, err := a.AttachStatusHub(ctx, "run_bound")
	if err != nil {
		t.Fatal(err)
	}
	scope, err := statussync.NewScope(statussync.Grant{SubjectKind: statussync.SubjectRuntimeOperator, PrincipalID: "operator", RunID: "run_bound", AllTargets: true, IncludeGlobal: true})
	if err != nil {
		t.Fatal(err)
	}
	full, err := hub.Query(ctx, statussync.HubQuery{Scope: scope, RunID: "run_bound"})
	if err != nil {
		t.Fatal(err)
	}
	waitErr := make(chan error, 1)
	go func() {
		_, err := hub.Query(context.Background(), statussync.HubQuery{Scope: scope, RunID: "run_bound", Since: full.Cursor, Wait: time.Second})
		waitErr <- err
	}()
	cancel()
	stop()
	stop()
	newCtx, newCancel := context.WithCancel(context.Background())
	defer newCancel()
	next, nextStop, err := a.AttachStatusHub(newCtx, "run_next")
	if err != nil {
		t.Fatalf("closed hub prevented next run: %v", err)
	}
	if next.RunID() != "run_next" {
		t.Fatal("new run re-used old epoch")
	}
	nextStop()
	select {
	case err := <-waitErr:
		if err == nil {
			t.Fatal("closed attachment returned normal unchanged wake")
		}
	case <-time.After(2 * time.Second):
		t.Fatal("hub waiter leaked after stop")
	}
	if _, err := hub.Query(context.Background(), statussync.HubQuery{Scope: scope, RunID: "run_bound"}); err == nil {
		t.Fatal("closed runtime hub exposed stale run")
	}
	if _, _, err := a.AttachStatusHub(ctx, "run_closed"); !errors.Is(err, context.Canceled) {
		t.Fatalf("cancelled hub attach=%v", err)
	}
}
