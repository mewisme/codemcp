package statussync

import (
	"context"
	"errors"
	"reflect"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func hubTarget(id, workspace string, ready bool) BoundTarget {
	_, kind, _ := ParseTargetID(string(id))
	phase, health := PhaseRunning, HealthUnknown
	if ready {
		phase, health = PhaseReady, HealthHealthy
	}
	return BoundTarget{RunID: "run_one", WorkspaceID: workspace, Target: Target{
		ID: TargetID(id), Kind: kind, Owner: "test.owner", Phase: phase,
		Health: health, Ready: ready, ObservedAt: time.Now().UTC(),
		Details: map[string]int64{"active_count": 1},
	}}
}

func hubScope(t *testing.T, run, principal string, ws ...string) Scope {
	t.Helper()
	s, err := NewScope(Grant{SubjectKind: SubjectRuntimeOperator, PrincipalID: principal, RunID: run, WorkspaceIDs: ws, AllTargets: true, IncludeGlobal: true})
	if err != nil {
		t.Fatal(err)
	}
	return s
}

func hubRead(t *testing.T, h *Hub, s Scope, since string, selected ...TargetID) Response {
	t.Helper()
	r, err := h.Query(context.Background(), HubQuery{Scope: s, RunID: "run_one", Since: since, Targets: selected})
	if err != nil {
		t.Fatal(err)
	}
	if err := r.Validate(); err != nil {
		t.Fatalf("invalid response %+v: %v", r, err)
	}
	return r
}

func TestHubImmutableFullDeltaAndPerTargetRevision(t *testing.T) {
	h, err := NewHub("run_one", HubOptions{HistoryLimit: 6})
	if err != nil {
		t.Fatal(err)
	}
	operator := hubScope(t, "run_one", "operator", "ws_a")
	a, b := hubTarget("agent:a", "ws_a", false), hubTarget("service:tunnel", "", false)
	if rev, changed, err := h.Apply([]BoundTarget{a, b}); err != nil || rev != 1 || !changed {
		t.Fatalf("initial apply: %d %v %v", rev, changed, err)
	}
	full := hubRead(t, h, operator, "")
	if full.Mode != ModeFull || !full.Changed || full.Revision != 1 || len(full.Targets) != 2 {
		t.Fatalf("initial: %+v", full)
	}
	a.Target.ObservedAt = time.Now().UTC().Add(time.Second)
	if rev, changed, err := h.Apply([]BoundTarget{b, a}); err != nil || changed || rev != 1 {
		t.Fatalf("unchanged re-observation advanced revision: %d %v %v", rev, changed, err)
	}
	unchanged := hubRead(t, h, operator, full.Cursor)
	if unchanged.Mode != ModeDelta || unchanged.Changed || unchanged.Revision != 1 {
		t.Fatalf("unchanged cursor %+v", unchanged)
	}
	// Caller mutation of an input or returned snapshot never changes the hub.
	a.Target.Details["active_count"] = 999
	full.Targets[0].Details["active_count"] = 888
	if next := hubRead(t, h, operator, ""); next.Targets[0].Details["active_count"] != 1 {
		t.Fatal("snapshot alias leaked mutable map")
	}
	a.Target.Details["active_count"] = 1
	a.Target.Ready = true
	a.Target.Phase = PhaseReady
	a.Target.Health = HealthHealthy
	if rev, changed, err := h.Apply([]BoundTarget{a, b}); err != nil || !changed || rev != 2 {
		t.Fatalf("ready transition %d %v %v", rev, changed, err)
	}
	delta := hubRead(t, h, operator, full.Cursor)
	if !delta.Changed || delta.Mode != ModeDelta || len(delta.Targets) != 1 || delta.Targets[0].ID != "agent:a" || delta.Targets[0].Revision != 2 || delta.Targets[0].Generation != 1 {
		t.Fatalf("target-only delta %+v", delta)
	}
	final := hubRead(t, h, operator, "")
	if len(final.Targets) != 2 || final.Targets[1].Revision != 1 {
		t.Fatalf("unchanged target revision changed: %+v", final)
	}
	if rev, changed, err := h.Apply([]BoundTarget{a, b}); err != nil || changed || rev != 2 {
		t.Fatalf("identical ready re-observation: %d %v %v", rev, changed, err)
	}
}

func TestHubTombstoneVisibilityAndScopedDeltas(t *testing.T) {
	h, _ := NewHub("run_one", HubOptions{HistoryLimit: 10})
	a, b := hubTarget("agent:a", "ws_a", true), hubTarget("agent:b", "ws_b", true)
	h.Apply([]BoundTarget{a, b})
	sa := hubScope(t, "run_one", "user", "ws_a")
	sb := hubScope(t, "run_one", "user", "ws_b")
	initialA := hubRead(t, h, sa, "")
	initialB := hubRead(t, h, sb, "")
	if len(initialA.Targets) != 1 || len(initialB.Targets) != 1 {
		t.Fatal("workspace isolation failed")
	}
	a.Target.Health = HealthDegraded
	a.Target.Ready = false
	a.Target.Phase = PhaseRunning
	h.Apply([]BoundTarget{a, b})
	if got := hubRead(t, h, sb, initialB.Cursor); got.Changed || len(got.Targets) != 0 {
		t.Fatalf("cross-scope update woke different workspace: %+v", got)
	}
	updatedA := hubRead(t, h, sa, initialA.Cursor)
	if len(updatedA.Targets) != 1 || updatedA.Targets[0].ID != "agent:a" {
		t.Fatalf("workspace a delta %+v", updatedA)
	}
	targetCursor := hubRead(t, h, sa, "", "agent:a").Cursor
	h.Apply([]BoundTarget{b})
	deleted := hubRead(t, h, sa, updatedA.Cursor)
	if len(deleted.Removed) != 1 || deleted.Removed[0] != "agent:a" || len(deleted.Targets) != 0 {
		t.Fatalf("lost tombstone: %+v", deleted)
	}
	selected := hubRead(t, h, sa, targetCursor, "agent:a")
	if len(selected.Removed) != 1 {
		t.Fatalf("targeted tombstone missing: %+v", selected)
	}
	if _, err := h.Query(context.Background(), HubQuery{Scope: sb, RunID: "run_one", Since: updatedA.Cursor, Targets: []TargetID{"agent:a"}}); err != nil { /* incompatible cursor must resync; forbidden selector = ErrNotFound */
		if !errors.Is(err, ErrNotFound) {
			t.Fatalf("different workspace revealed prior target: %v", err)
		}
	} else {
		t.Fatal("cross-scope tombstone leaked")
	}
}

func TestHubCursorBindingAndRingOverflowFullResync(t *testing.T) {
	h, _ := NewHub("run_one", HubOptions{HistoryLimit: 2})
	item := hubTarget("service:tunnel", "", false)
	h.Apply([]BoundTarget{item})
	s := hubScope(t, "run_one", "person", "ws_a")
	base := hubRead(t, h, s, "")
	for i := int64(2); i <= 6; i++ {
		item.Target.Details["active_count"] = i
		h.Apply([]BoundTarget{item})
	}
	over := hubRead(t, h, s, base.Cursor)
	if over.Mode != ModeFull || !over.ResyncRequired || !over.Changed || len(over.Targets) != 1 {
		t.Fatalf("missed ring gap: %+v", over)
	}
	wrongEnd := "A"
	if strings.HasSuffix(base.Cursor, wrongEnd) {
		wrongEnd = "B"
	}
	tampered := base.Cursor[:len(base.Cursor)-1] + wrongEnd
	if got := hubRead(t, h, s, tampered); !got.ResyncRequired || got.Mode != ModeFull {
		t.Fatal("tampered cursor accepted")
	}
	other := hubScope(t, "run_one", "different_person", "ws_a")
	if got := hubRead(t, h, other, base.Cursor); !got.ResyncRequired {
		t.Fatal("principal cursor transfer accepted")
	}
	changedWorkspace := hubScope(t, "run_one", "person", "ws_b")
	if got := hubRead(t, h, changedWorkspace, base.Cursor); !got.ResyncRequired {
		t.Fatal("workspace grant cursor transfer accepted")
	}
	if got := hubRead(t, h, s, base.Cursor, "service:tunnel"); !got.ResyncRequired {
		t.Fatal("selector scope cursor transfer accepted")
	}
	h2, _ := NewHub("run_one", HubOptions{})
	h2.Apply([]BoundTarget{item})
	if got := hubRead(t, h2, s, base.Cursor); !got.ResyncRequired {
		t.Fatal("new run epoch reused old signature")
	}
	if _, err := h.Query(context.Background(), HubQuery{Scope: s, RunID: "run_other"}); err == nil {
		t.Fatal("wrong run accepted")
	}
}

func TestHubApplyInvalidSnapshotAtomicAndBounded(t *testing.T) {
	h, _ := NewHub("run_one", HubOptions{HistoryLimit: 2, TargetLimit: 2})
	a := hubTarget("service:a", "", false)
	h.Apply([]BoundTarget{a})
	s := hubScope(t, "run_one", "person")
	before := hubRead(t, h, s, "")
	invalid := hubTarget("service:bad", "", true)
	invalid.Target.Details["secret"] = 77
	for label, items := range map[string][]BoundTarget{
		"bad detail": {a, invalid},
		"duplicate":  {a, a},
		"wrong run":  {a, func() BoundTarget { x := invalid; x.Target.Details = map[string]int64{}; x.RunID = "wrong"; return x }()},
		"too many":   {a, hubTarget("service:b", "", false), hubTarget("service:c", "", false)},
	} {
		if _, _, err := h.Apply(items); err == nil {
			t.Fatalf("invalid %s snapshot accepted", label)
		}
	}
	after := hubRead(t, h, s, "")
	if !reflect.DeepEqual(before.Targets, after.Targets) || before.Revision != after.Revision {
		t.Fatal("invalid snapshot partially mutated hub")
	}
}

func TestHubWaitNoLostWakeAndUnrelatedChangesTimeout(t *testing.T) {
	h, _ := NewHub("run_one", HubOptions{})
	a, b := hubTarget("agent:a", "ws_a", false), hubTarget("agent:b", "ws_b", false)
	h.Apply([]BoundTarget{a, b})
	sa := hubScope(t, "run_one", "person", "ws_a")
	initial := hubRead(t, h, sa, "")
	t.Run("relevant", func(t *testing.T) {
		ch := make(chan Response, 1)
		go func() {
			r, _ := h.Query(context.Background(), HubQuery{Scope: sa, RunID: "run_one", Since: initial.Cursor, Wait: time.Second})
			ch <- r
		}()
		a.Target.Ready = true
		a.Target.Phase = PhaseReady
		a.Target.Health = HealthHealthy
		h.Apply([]BoundTarget{a, b})
		select {
		case r := <-ch:
			if !r.Changed || len(r.Targets) != 1 {
				t.Fatalf("missed atomic notify %+v", r)
			}
		case <-time.After(2 * time.Second):
			t.Fatal("waiter missed post-commit change")
		}
	})
	latest := hubRead(t, h, sa, "")
	go func() {
		time.Sleep(15 * time.Millisecond)
		b.Target.Ready = true
		b.Target.Phase = PhaseReady
		b.Target.Health = HealthHealthy
		h.Apply([]BoundTarget{a, b})
	}()
	start := time.Now()
	r, err := h.Query(context.Background(), HubQuery{Scope: sa, RunID: "run_one", Since: latest.Cursor, Wait: 65 * time.Millisecond})
	if err != nil || r.Changed || r.Mode != ModeDelta || time.Since(start) < 40*time.Millisecond {
		t.Fatalf("unrelated change should not count %+v %v", r, err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if _, err := h.Query(ctx, HubQuery{Scope: sa, RunID: "run_one", Since: latest.Cursor, Wait: time.Second}); !errors.Is(err, context.Canceled) {
		t.Fatalf("cancel=%v", err)
	}
	h.Close()
	if _, err := h.Query(context.Background(), HubQuery{Scope: sa, RunID: "run_one"}); err == nil {
		t.Fatal("closed hub still accepted query")
	}
}

func TestHubSlowReconcileCoalescesConcurrentReaders(t *testing.T) {
	var count atomic.Int32
	gate := make(chan struct{})
	h, _ := NewHub("run_one", HubOptions{Read: func(ctx context.Context) ([]BoundTarget, error) {
		count.Add(1)
		select {
		case <-gate:
		case <-ctx.Done():
			return nil, ctx.Err()
		}
		return []BoundTarget{hubTarget("service:tunnel", "", true)}, nil
	}, ReconcileInterval: time.Second})
	s := hubScope(t, "run_one", "person")
	const readers = 24
	var wg sync.WaitGroup
	errs := make(chan error, readers)
	for i := 0; i < readers; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			r, err := h.Query(context.Background(), HubQuery{Scope: s, RunID: "run_one"})
			if err == nil && len(r.Targets) != 1 {
				err = errors.New("missing reconciled target")
			}
			errs <- err
		}()
	}
	for deadline := time.Now().Add(time.Second); count.Load() == 0 && time.Now().Before(deadline); time.Sleep(time.Millisecond) {
	}
	if count.Load() != 1 {
		t.Fatalf("parallel requests launched %d owner reads", count.Load())
	}
	close(gate)
	wg.Wait()
	close(errs)
	for err := range errs {
		if err != nil {
			t.Fatal(err)
		}
	}
	if count.Load() != 1 {
		t.Fatalf("parallel requests duplicated reads=%d", count.Load())
	}
}

func TestHubNoSensitiveCursorAndSelectorCanonicalization(t *testing.T) {
	h, _ := NewHub("run_one", HubOptions{})
	s := hubScope(t, "run_one", "sensitive_principal", "private_workspace")
	h.Apply([]BoundTarget{hubTarget("service:tunnel", "", false)})
	r := hubRead(t, h, s, "")
	if strings.Contains(r.Cursor, "sensitive_principal") || strings.Contains(r.Cursor, "private_workspace") {
		t.Fatal("cursor exposed scope identifiers")
	}
	if _, err := h.Query(context.Background(), HubQuery{Scope: s, RunID: "run_one", Targets: []TargetID{"service:tunnel", "service:tunnel"}}); err == nil {
		t.Fatal("duplicate selector accepted")
	}
	if _, err := h.Query(context.Background(), HubQuery{Scope: s, RunID: "run_one", Wait: time.Minute}); err == nil {
		t.Fatal("unbounded wait accepted")
	}
}

func TestHubOversizedAtomicRevisionForcesCompleteResync(t *testing.T) {
	h, _ := NewHub("run_one", HubOptions{HistoryLimit: 2})
	s := hubScope(t, "run_one", "operator")
	base := hubRead(t, h, s, "")
	items := []BoundTarget{
		hubTarget("service:one", "", true), hubTarget("service:two", "", true),
		hubTarget("service:three", "", true), hubTarget("service:four", "", true),
	}
	if _, _, err := h.Apply(items); err != nil {
		t.Fatal(err)
	}
	r := hubRead(t, h, s, base.Cursor)
	if r.Mode != ModeFull || !r.ResyncRequired || len(r.Targets) != 4 {
		t.Fatalf("partial same-revision ring returned unsafe delta: %+v", r)
	}
	items[0].Target.Details["active_count"]++
	h.Apply(items)
	r = hubRead(t, h, s, r.Cursor)
	if r.ResyncRequired || r.Mode != ModeDelta || len(r.Targets) != 1 || r.Targets[0].ID != "service:one" {
		t.Fatalf("cursor after evicted batch lost intact revision: %+v", r)
	}
}

func TestHubManagedClaimRevocationDuringWaitAndCallbackOutsideLock(t *testing.T) {
	h, _ := NewHub("run_one", HubOptions{})
	item := hubTarget("agent:a", "ws_a", false)
	item.AgentID = "agent_a"
	item.ClaimGeneration = 9
	h.Apply([]BoundTarget{item})
	var active atomic.Bool
	active.Store(true)
	s, err := NewScope(Grant{SubjectKind: SubjectManagedAgent, PrincipalID: "managed_1", RunID: "run_one", WorkspaceIDs: []string{"ws_a"}, TargetIDs: []TargetID{"agent:a"}, AgentID: "agent_a", ClaimGeneration: 9, ClaimActive: true,
		ClaimStillValid: func(string, uint64) bool {
			// A claim owner's state probe must not run under the hub mutex.
			h.mu.Lock()
			valid := active.Load()
			h.mu.Unlock()
			return valid
		}})
	if err != nil {
		t.Fatal(err)
	}
	initial := hubRead(t, h, s, "")
	out := make(chan error, 1)
	go func() {
		_, err := h.Query(context.Background(), HubQuery{Scope: s, RunID: "run_one", Since: initial.Cursor, Wait: time.Second})
		out <- err
	}()
	active.Store(false)
	item.Target.Details["active_count"]++
	h.Apply([]BoundTarget{item})
	select {
	case err := <-out:
		if !errors.Is(err, ErrNotFound) {
			t.Fatalf("revoked claim received delta: %v", err)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("revocation caused callback lock inversion")
	}
	if _, err := h.Query(context.Background(), HubQuery{Scope: s, RunID: "run_one", Since: initial.Cursor}); !errors.Is(err, ErrNotFound) {
		t.Fatalf("revoked full/delta access: %v", err)
	}
}

func TestHubSlowReconciliationCannotOverwriteNewerPublisher(t *testing.T) {
	entered := make(chan struct{})
	release := make(chan struct{})
	var reads atomic.Int32
	h, _ := NewHub("run_one", HubOptions{Read: func(context.Context) ([]BoundTarget, error) {
		if reads.Add(1) == 1 {
			close(entered)
			<-release
			return []BoundTarget{hubTarget("service:tunnel", "", false)}, nil
		}
		return []BoundTarget{hubTarget("service:tunnel", "", true)}, nil
	}})
	s := hubScope(t, "run_one", "operator")
	result := make(chan error, 1)
	go func() { _, err := h.Query(context.Background(), HubQuery{Scope: s, RunID: "run_one"}); result <- err }()
	<-entered
	// A new commit occurs after the old reconcile started, before it applied.
	if _, _, err := h.Apply([]BoundTarget{hubTarget("service:tunnel", "", true)}); err != nil {
		t.Fatal(err)
	}
	close(release)
	select {
	case err := <-result:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("stale reconcile never drained")
	}
	value := hubRead(t, h, s, "")
	if len(value.Targets) != 1 || !value.Targets[0].Ready {
		t.Fatalf("old owner read overwrote newer publisher: %+v", value)
	}
	if reads.Load() < 2 {
		t.Fatalf("stale read was not retried: %d", reads.Load())
	}
}

func TestHubCanceledRequesterDoesNotAbortCoalescedOwnerRead(t *testing.T) {
	entered := make(chan struct{})
	release := make(chan struct{})
	var count atomic.Int32
	h, _ := NewHub("run_one", HubOptions{Read: func(context.Context) ([]BoundTarget, error) {
		if count.Add(1) == 1 {
			close(entered)
			<-release
		}
		return []BoundTarget{hubTarget("service:tunnel", "", true)}, nil
	}})
	s := hubScope(t, "run_one", "operator")
	ctx, cancel := context.WithCancel(context.Background())
	a := make(chan error, 1)
	go func() { _, err := h.Query(ctx, HubQuery{Scope: s, RunID: "run_one"}); a <- err }()
	<-entered
	cancel()
	select {
	case err := <-a:
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("cancel error=%v", err)
		}
	case <-time.After(time.Second):
		t.Fatal("canceled waiter hung behind owner IO")
	}
	b := make(chan error, 1)
	go func() {
		r, err := h.Query(context.Background(), HubQuery{Scope: s, RunID: "run_one"})
		if err == nil && len(r.Targets) != 1 {
			err = errors.New("no owner snapshot")
		}
		b <- err
	}()
	close(release)
	select {
	case err := <-b:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("other waiter lost shared owner read")
	}
	if count.Load() != 1 {
		t.Fatalf("cancellation spawned another owner reader: %d", count.Load())
	}
}

func TestHubExplicitGenerationCannotRegress(t *testing.T) {
	h, _ := NewHub("run_one", HubOptions{})
	item := hubTarget("service:tunnel", "", true)
	item.Target.Generation = 11
	h.Apply([]BoundTarget{item})
	item.Target.Generation = 10
	if _, _, err := h.Apply([]BoundTarget{item}); err == nil {
		t.Fatal("stale generation replaced ready instance")
	}
	s := hubScope(t, "run_one", "operator")
	got := hubRead(t, h, s, "")
	if got.Targets[0].Generation != 11 || got.Revision != 1 {
		t.Fatalf("regressed owner generation %+v", got)
	}
}
