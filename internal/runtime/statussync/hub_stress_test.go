package statussync

import (
	"context"
	"errors"
	"fmt"
	"sort"
	"sync"
	"testing"
	"time"
)

// A single changed owner must not wake every selective waiter. Concurrency
// stress is deliberately local and uses no network, external process or timer
// polling in the production hub.
func TestHubSingleTargetFanoutAndUnrelatedFlood(t *testing.T) {
	const waiters = 160
	h, err := NewHub("run_one", HubOptions{HistoryLimit: 128, TargetLimit: 4})
	if err != nil {
		t.Fatal(err)
	}
	defer h.Close()
	a, b := hubTarget("service:alpha", "", false), hubTarget("service:beta", "", false)
	if _, _, err := h.Apply([]BoundTarget{a, b}); err != nil {
		t.Fatal(err)
	}
	scope := hubScope(t, "run_one", "stress_operator")
	first := hubRead(t, h, scope, "", a.Target.ID)
	results := make(chan Response, waiters)
	errorsFromWaiters := make(chan error, waiters)
	start := make(chan struct{})
	var started sync.WaitGroup
	started.Add(waiters)
	for i := 0; i < waiters; i++ {
		go func() {
			started.Done()
			<-start
			ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
			defer cancel()
			result, err := h.Query(ctx, HubQuery{Scope: scope, RunID: "run_one", Targets: []TargetID{a.Target.ID}, Since: first.Cursor, Wait: 2 * time.Second})
			if err != nil {
				errorsFromWaiters <- err
				return
			}
			results <- result
		}()
	}
	started.Wait()
	close(start)
	// Wait for the first waiter to subscribe. Others are covered by the
	// snapshot+channel atomicity check even if not yet scheduled.
	deadline := time.Now().Add(time.Second)
	var targeted chan struct{}
	for time.Now().Before(deadline) {
		h.mu.Lock()
		targeted = h.targetWakes[a.Target.ID]
		h.mu.Unlock()
		if targeted != nil {
			break
		}
		time.Sleep(time.Millisecond)
	}
	if targeted == nil {
		t.Fatal("selective waiter failed to register wake")
	}
	// Publish ONLY unrelated changes; selected waiters must not stampede
	// the hub mutex even with a heavily active other target.
	for i := int64(2); i <= 96; i++ {
		b.Target.Details["active_count"] = i
		if _, changed, err := h.Apply([]BoundTarget{a, b}); err != nil || !changed {
			t.Fatalf("unrelated change %d: %v %v", i, changed, err)
		}
	}
	h.mu.Lock()
	stillTargeted := h.targetWakes[a.Target.ID] == targeted
	bounded := len(h.changes) <= h.maxChanges && len(h.targetWakes) <= len(h.items)
	h.mu.Unlock()
	if !stillTargeted || !bounded {
		t.Fatalf("unrelated flood woke target waiters or exceeded hub bounds: targeted=%t bounded=%t", stillTargeted, bounded)
	}
	select {
	case result := <-results:
		t.Fatalf("unrelated change returned selected status: %+v", result)
	default:
	}
	a.Target.Ready, a.Target.Phase, a.Target.Health = true, PhaseReady, HealthHealthy
	startPublish := time.Now()
	if _, changed, err := h.Apply([]BoundTarget{a, b}); err != nil || !changed {
		t.Fatalf("relevant change: %v %v", changed, err)
	}
	latencies := make([]time.Duration, 0, waiters)
	for i := 0; i < waiters; i++ {
		select {
		case result := <-results:
			if err := result.Validate(); err != nil {
				t.Fatalf("unsafe status envelope: %v", err)
			}
			if !result.Changed || result.Mode != ModeDelta || result.ResyncRequired || len(result.Targets) != 1 || result.Targets[0].ID != a.Target.ID || !result.Targets[0].Ready {
				t.Fatalf("waiter %d missed target delta/owner readiness: %+v", i, result)
			}
			latencies = append(latencies, time.Since(startPublish))
		case err := <-errorsFromWaiters:
			t.Fatalf("concurrent waiter %d failed: %v", i, err)
		case <-time.After(4 * time.Second):
			t.Fatal("target-scoped fanout was not bounded")
		}
	}
	sort.Slice(latencies, func(i, j int) bool { return latencies[i] < latencies[j] })
	p95 := latencies[(len(latencies)*95-1)/100]
	t.Logf("160 selective waiters, 95 unrelated updates, bounded history: p95 published-change delivery %s", p95)
}

func TestHubSingleTargetWaiterDetectsUnrelatedHistoryOverflowOnNextTargetWake(t *testing.T) {
	h, _ := NewHub("run_one", HubOptions{HistoryLimit: 8, TargetLimit: 2})
	defer h.Close()
	a, b := hubTarget("service:alpha", "", false), hubTarget("service:beta", "", false)
	if _, _, err := h.Apply([]BoundTarget{a, b}); err != nil {
		t.Fatal(err)
	}
	scope := hubScope(t, "run_one", "resync_operator")
	baseline := hubRead(t, h, scope, "", a.Target.ID)
	type outcome struct {
		response Response
		err      error
	}
	result := make(chan outcome, 1)
	go func() {
		response, err := h.Query(context.Background(), HubQuery{Scope: scope, RunID: "run_one", Targets: []TargetID{a.Target.ID}, Since: baseline.Cursor, Wait: time.Second})
		result <- outcome{response, err}
	}()
	deadline := time.Now().Add(time.Second)
	for {
		h.mu.Lock()
		_, ok := h.targetWakes[a.Target.ID]
		h.mu.Unlock()
		if ok {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("waiter failed to subscribe")
		}
		time.Sleep(time.Millisecond)
	}
	for i := int64(2); i < 42; i++ {
		b.Target.Details["active_count"] = i
		if _, _, err := h.Apply([]BoundTarget{a, b}); err != nil {
			t.Fatal(err)
		}
	}
	select {
	case premature := <-result:
		t.Fatalf("unrelated overflow returned before relevant wake: %+v", premature)
	default:
	}
	a.Target.Ready, a.Target.Phase, a.Target.Health = true, PhaseReady, HealthHealthy
	if _, _, err := h.Apply([]BoundTarget{a, b}); err != nil {
		t.Fatal(err)
	}
	select {
	case got := <-result:
		if got.err != nil || !got.response.ResyncRequired || got.response.Mode != ModeFull || len(got.response.Targets) != 1 || !got.response.Targets[0].Ready {
			t.Fatalf("overflow resync missed: %+v", got)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("selected wait did not recover after history overflow")
	}
}

func TestHubTargetWakeDeletionAndCloseDoNotLeakOrLoseTombstone(t *testing.T) {
	h, _ := NewHub("run_one", HubOptions{TargetLimit: 2})
	a, b := hubTarget("service:alpha", "", false), hubTarget("service:beta", "", false)
	if _, _, err := h.Apply([]BoundTarget{a, b}); err != nil {
		t.Fatal(err)
	}
	scope := hubScope(t, "run_one", "tombstone_operator")
	baseline := hubRead(t, h, scope, "", a.Target.ID)
	type outcome struct {
		response Response
		err      error
	}
	result := make(chan outcome, 1)
	go func() {
		response, err := h.Query(context.Background(), HubQuery{Scope: scope, RunID: "run_one", Targets: []TargetID{a.Target.ID}, Since: baseline.Cursor, Wait: time.Second})
		result <- outcome{response, err}
	}()
	deadline := time.Now().Add(time.Second)
	for {
		h.mu.Lock()
		_, ok := h.targetWakes[a.Target.ID]
		h.mu.Unlock()
		if ok {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("waiter did not subscribe")
		}
		time.Sleep(time.Millisecond)
	}
	if _, _, err := h.Apply([]BoundTarget{b}); err != nil {
		t.Fatal(err)
	}
	select {
	case got := <-result:
		if got.err != nil || len(got.response.Removed) != 1 || got.response.Removed[0] != a.Target.ID {
			t.Fatalf("lost target deletion: %+v", got)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("tombstone failed to wake selected waiter")
	}
	h.mu.Lock()
	_, exists := h.targetWakes[a.Target.ID]
	count := len(h.targetWakes)
	h.mu.Unlock()
	if exists || count > 1 {
		t.Fatal("removed target retained a wake channel")
	}
	if _, err := h.Query(context.Background(), HubQuery{Scope: scope, RunID: "run_one", Targets: []TargetID{a.Target.ID}}); !errors.Is(err, ErrNotFound) {
		t.Fatalf("removed owner became visible: %v", err)
	}
	h.Close()
	h.mu.Lock()
	remaining := len(h.targetWakes)
	h.mu.Unlock()
	if remaining != 0 {
		t.Fatalf("closed hub retained %d target wake channels", remaining)
	}
}

func BenchmarkHubPublishedChangeLatency(b *testing.B) {
	h, err := NewHub("run_one", HubOptions{TargetLimit: 4, HistoryLimit: 128})
	if err != nil {
		b.Fatal(err)
	}
	defer h.Close()
	item := hubTarget("service:tunnel", "", false)
	if _, _, err := h.Apply([]BoundTarget{item}); err != nil {
		b.Fatal(err)
	}
	scope, err := NewScope(Grant{SubjectKind: SubjectRuntimeOperator, PrincipalID: "benchmark", RunID: "run_one", AllTargets: true, IncludeGlobal: true})
	if err != nil {
		b.Fatal(err)
	}
	initial, err := h.Query(context.Background(), HubQuery{Scope: scope, RunID: "run_one", Targets: []TargetID{item.Target.ID}})
	if err != nil {
		b.Fatal(err)
	}
	cursor := initial.Cursor
	latencies := make([]time.Duration, 0, min(b.N, 4096))
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		type outcome struct {
			response Response
			err      error
		}
		result := make(chan outcome, 1)
		go func(since string) {
			response, err := h.Query(context.Background(), HubQuery{Scope: scope, RunID: "run_one", Targets: []TargetID{item.Target.ID}, Since: since, Wait: time.Second})
			result <- outcome{response, err}
		}(cursor)
		item.Target.Details["active_count"] = int64(i + 2)
		published := time.Now()
		if _, _, err := h.Apply([]BoundTarget{item}); err != nil {
			b.Fatal(err)
		}
		got := <-result
		if got.err != nil || !got.response.Changed || len(got.response.Targets) != 1 {
			b.Fatalf("published change not delivered: %+v %v", got.response, got.err)
		}
		cursor = got.response.Cursor
		if len(latencies) < cap(latencies) {
			latencies = append(latencies, time.Since(published))
		}
	}
	b.StopTimer()
	sort.Slice(latencies, func(i, j int) bool { return latencies[i] < latencies[j] })
	if len(latencies) > 0 {
		b.ReportMetric(float64(latencies[(len(latencies)*95-1)/100].Microseconds()), "p95-us")
	}
}

func BenchmarkHubFullSnapshotByTargetCount(b *testing.B) {
	for _, targetCount := range []int{128, 1024, 8192} {
		b.Run(fmt.Sprintf("target_%d", targetCount), func(b *testing.B) {
			h, err := NewHub("run_one", HubOptions{TargetLimit: targetCount})
			if err != nil {
				b.Fatal(err)
			}
			defer h.Close()
			items := make([]BoundTarget, 0, targetCount)
			for i := 0; i < targetCount; i++ {
				items = append(items, hubTarget(fmt.Sprintf("service:component_%05d", i), "", false))
			}
			if _, _, err := h.Apply(items); err != nil {
				b.Fatal(err)
			}
			scope, err := NewScope(Grant{SubjectKind: SubjectRuntimeOperator, PrincipalID: "benchmark", RunID: "run_one", AllTargets: true, IncludeGlobal: true})
			if err != nil {
				b.Fatal(err)
			}
			b.Run("single", func(b *testing.B) {
				query := HubQuery{Scope: scope, RunID: "run_one", Targets: []TargetID{items[targetCount/2].Target.ID}}
				b.ReportAllocs()
				b.ResetTimer()
				for i := 0; i < b.N; i++ {
					response, err := h.Query(context.Background(), query)
					if err != nil || len(response.Targets) != 1 {
						b.Fatalf("single target read invalid: %v", err)
					}
				}
			})
			b.Run("all", func(b *testing.B) {
				query := HubQuery{Scope: scope, RunID: "run_one"}
				b.ReportAllocs()
				b.ResetTimer()
				for i := 0; i < b.N; i++ {
					response, err := h.Query(context.Background(), query)
					if err != nil || len(response.Targets) != targetCount {
						b.Fatalf("full target read invalid: %v", err)
					}
				}
			})
		})
	}
}
