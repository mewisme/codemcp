package controlserver_test

import (
	"context"
	"io"
	"net/http"
	"os"
	"sort"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"go.mewis.me/codemcp/internal/configformat"
	runtimecontrol "go.mewis.me/codemcp/internal/runtime/control"
	"go.mewis.me/codemcp/internal/runtime/controlserver"
	"go.mewis.me/codemcp/internal/runtime/statussync"
)

func TestSyncStatusHundredPlusHTTPRequestsHaveBoundedAdmissionAndRecover(t *testing.T) {
	t.Setenv(configformat.EnvConfigDir, t.TempDir())
	hub, err := statussync.NewHub("run_phase13", statussync.HubOptions{})
	if err != nil {
		t.Fatal(err)
	}
	defer hub.Close()
	if _, _, err := hub.Apply([]statussync.BoundTarget{{RunID: "run_phase13", Target: statussync.Target{
		ID: "runtime", Kind: statussync.KindRuntime, Owner: "test.owner", Phase: statussync.PhaseReady, Health: statussync.HealthHealthy, Ready: true, ObservedAt: time.Now().UTC(),
	}}}); err != nil {
		t.Fatal(err)
	}
	gate := make(chan struct{})
	entered := make(chan struct{}, 64)
	var scopeReads atomic.Int32
	server, err := controlserver.Start(controlserver.Options{
		RunID: "run_phase13", StatusHub: hub,
		StatusScope: func(ctx context.Context) (statussync.Scope, error) {
			scopeReads.Add(1)
			entered <- struct{}{}
			select {
			case <-gate:
				return statussync.NewScope(statussync.Grant{SubjectKind: statussync.SubjectRuntimeOperator, PrincipalID: "admitted_operator", RunID: "run_phase13", AllTargets: true, IncludeGlobal: true})
			case <-ctx.Done():
				return statussync.Scope{}, ctx.Err()
			}
		},
		Status: func() runtimecontrol.RuntimeStatus {
			return runtimecontrol.RuntimeStatus{PID: os.Getpid(), RunID: "run_phase13"}
		},
		Reload: func(context.Context) (runtimecontrol.ReloadResult, error) {
			return runtimecontrol.ReloadResult{PID: os.Getpid()}, nil
		},
		Shutdown: func() {}, ClearLogs: func() error { return nil },
	})
	if err != nil {
		t.Fatal(err)
	}
	defer server.Close()
	client := &http.Client{Timeout: 8 * time.Second}
	send := func(ctx context.Context) (int, error) {
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, "http://"+server.State().Address+"/sync/status?target=runtime", nil)
		if err != nil {
			return 0, err
		}
		req.Header.Set("Authorization", "Bearer "+server.State().Token)
		response, err := client.Do(req)
		if err != nil {
			return 0, err
		}
		_, _ = io.Copy(io.Discard, response.Body)
		_ = response.Body.Close()
		return response.StatusCode, nil
	}
	const admitted, overflow = 64, 40
	results := make(chan error, admitted)
	var goroutines sync.WaitGroup
	for i := 0; i < admitted; i++ {
		goroutines.Add(1)
		go func() {
			defer goroutines.Done()
			code, err := send(context.Background())
			if err != nil {
				results <- err
			} else if code != http.StatusOK {
				results <- statusCodeError(code)
			} else {
				results <- nil
			}
		}()
	}
	// Every admitted request is held at the authenticated scope provider.
	// None has consumed the hub yet, ensuring deterministic slot saturation.
	deadline := time.NewTimer(4 * time.Second)
	for i := 0; i < admitted; i++ {
		select {
		case <-entered:
		case <-deadline.C:
			close(gate)
			goroutines.Wait()
			t.Fatalf("only %d status reads were admitted", i)
		}
	}
	deadline.Stop()
	for i := 0; i < overflow; i++ {
		code, err := send(t.Context())
		if err != nil || code != http.StatusServiceUnavailable {
			close(gate)
			goroutines.Wait()
			t.Fatalf("overflow request %d status=%d err=%v", i, code, err)
		}
	}
	if scopeReads.Load() != admitted {
		close(gate)
		goroutines.Wait()
		t.Fatalf("rejected requests constructed privileged status scope: count=%d", scopeReads.Load())
	}
	close(gate)
	goroutines.Wait()
	close(results)
	for err := range results {
		if err != nil {
			t.Fatalf("admitted status read did not recover: %v", err)
		}
	}
	code, err := send(t.Context())
	if err != nil || code != http.StatusOK {
		t.Fatalf("read capacity not released: %d %v", code, err)
	}
}

type statusCodeError int

func (code statusCodeError) Error() string { return http.StatusText(int(code)) }

// Measures the path from a Go hub publication through an authenticated HTTP
// long-poll response, including client transport, signing and serialization.
// The p95 is reported rather than asserted as a wall-clock CI gate, because
// shared runner scheduling and race instrumentation are not latency SLAs.
func BenchmarkSyncStatusPublishedEventToAuthenticatedHTTP(b *testing.B) {
	b.Setenv(configformat.EnvConfigDir, b.TempDir())
	hub, err := statussync.NewHub("run_benchmark", statussync.HubOptions{})
	if err != nil {
		b.Fatal(err)
	}
	defer hub.Close()
	item := statussync.BoundTarget{RunID: "run_benchmark", Target: statussync.Target{ID: "service:tunnel", Kind: statussync.KindService, Owner: "tunnel.Client", Phase: statussync.PhaseRunning, Health: statussync.HealthUnknown, ObservedAt: time.Now().UTC(), Details: map[string]int64{"active_count": 1}}}
	if _, _, err := hub.Apply([]statussync.BoundTarget{item}); err != nil {
		b.Fatal(err)
	}
	server, err := controlserver.Start(controlserver.Options{
		RunID: "run_benchmark", StatusHub: hub,
		StatusScope: func(context.Context) (statussync.Scope, error) {
			return statussync.NewScope(statussync.Grant{SubjectKind: statussync.SubjectRuntimeOperator, PrincipalID: "benchmark_operator", RunID: "run_benchmark", AllTargets: true, IncludeGlobal: true})
		},
		Status: func() runtimecontrol.RuntimeStatus {
			return runtimecontrol.RuntimeStatus{PID: os.Getpid(), RunID: "run_benchmark"}
		},
		Reload: func(context.Context) (runtimecontrol.ReloadResult, error) {
			return runtimecontrol.ReloadResult{PID: os.Getpid()}, nil
		},
		Shutdown: func() {}, ClearLogs: func() error { return nil },
	})
	if err != nil {
		b.Fatal(err)
	}
	defer server.Close()
	root := configformat.RootPath()
	initial, err := runtimecontrol.QuerySyncStatusAt(context.Background(), root, runtimecontrol.SyncStatusQuery{Target: "service:tunnel"})
	if err != nil {
		b.Fatal(err)
	}
	cursor := initial.Cursor
	latencies := make([]time.Duration, 0, min(b.N, 4096))
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		type outcome struct {
			value statussync.Response
			err   error
		}
		result := make(chan outcome, 1)
		go func(since string) {
			value, err := runtimecontrol.QuerySyncStatusAt(context.Background(), root, runtimecontrol.SyncStatusQuery{Target: "service:tunnel", Since: since, Wait: 2 * time.Second})
			result <- outcome{value, err}
		}(cursor)
		item.Target.Details["active_count"] = int64(i + 2)
		published := time.Now()
		if _, _, err := hub.Apply([]statussync.BoundTarget{item}); err != nil {
			b.Fatal(err)
		}
		got := <-result
		if got.err != nil || !got.value.Changed || len(got.value.Targets) != 1 {
			b.Fatalf("published target not delivered: %+v %v", got.value, got.err)
		}
		cursor = got.value.Cursor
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
