package controlserver_test

import (
	"context"
	"encoding/json"
	"net/http"
	"net/url"
	"os"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"go.mewis.me/codemcp/internal/configformat"
	runtimecontrol "go.mewis.me/codemcp/internal/runtime/control"
	"go.mewis.me/codemcp/internal/runtime/controlserver"
	"go.mewis.me/codemcp/internal/runtime/statussync"
)

func TestDesktopStatusPhase21RunSwitchRejectsPreviousCursor(t *testing.T) {
	t.Setenv(configformat.EnvConfigDir, t.TempDir())
	start := func(run string) (*controlserver.Server, *statussync.Hub) {
		t.Helper()
		hub, err := statussync.NewHub(run, statussync.HubOptions{})
		if err != nil {
			t.Fatal(err)
		}
		target := testSyncStatusTarget("runtime", "")
		target.RunID = run
		if _, _, err := hub.Apply([]statussync.BoundTarget{target}); err != nil {
			t.Fatal(err)
		}
		server, err := controlserver.Start(controlserver.Options{
			RunID: run, StatusHub: hub,
			StatusScope: func(context.Context) (statussync.Scope, error) {
				return statussync.NewScope(statussync.Grant{SubjectKind: statussync.SubjectRuntimeOperator, PrincipalID: "desktop_operator", RunID: run, AllTargets: true, IncludeGlobal: true})
			},
			Status: func() runtimecontrol.RuntimeStatus {
				return runtimecontrol.RuntimeStatus{PID: os.Getpid(), RunID: run}
			},
			Reload:   func(context.Context) (runtimecontrol.ReloadResult, error) { return runtimecontrol.ReloadResult{}, nil },
			Shutdown: func() {}, ClearLogs: func() error { return nil },
		})
		if err != nil {
			hub.Close()
			t.Fatal(err)
		}
		return server, hub
	}
	previous, oldHub := start("run_desktop_old")
	code, raw, _ := syncHTTP(t, previous, http.MethodGet, "/sync/status?target=runtime", previous.State().Token)
	var initial statussync.Response
	if err := json.Unmarshal(raw, &initial); err != nil || code != http.StatusOK {
		t.Fatalf("initial run status: %d %s %v", code, raw, err)
	}
	if err := previous.Close(); err != nil {
		t.Fatal(err)
	}
	oldHub.Close()
	next, nextHub := start("run_desktop_new")
	defer next.Close()
	defer nextHub.Close()
	path := "/sync/status?target=runtime&since=" + url.QueryEscape(initial.Cursor) + "&wait_ms=100"
	code, raw, _ = syncHTTP(t, next, http.MethodGet, path, next.State().Token)
	var recovered statussync.Response
	if err := json.Unmarshal(raw, &recovered); err != nil || code != http.StatusOK {
		t.Fatalf("new run resync: %d %s %v", code, raw, err)
	}
	if recovered.RunID != "run_desktop_new" || recovered.Mode != statussync.ModeFull || !recovered.ResyncRequired ||
		!recovered.Changed || len(recovered.Targets) != 1 || recovered.Targets[0].ID != "runtime" || recovered.Cursor == initial.Cursor {
		t.Fatalf("old-run cursor reused in new run: %+v", recovered)
	}
}

func TestDesktopStatusPhase21ConcurrentHTTPReadsShareSlowOwnerRefresh(t *testing.T) {
	t.Setenv(configformat.EnvConfigDir, t.TempDir())
	const run = "run_desktop_slow"
	entered := make(chan struct{})
	release := make(chan struct{})
	var once sync.Once
	var reads atomic.Int32
	hub, err := statussync.NewHub(run, statussync.HubOptions{
		Read: func(context.Context) ([]statussync.BoundTarget, error) {
			reads.Add(1)
			once.Do(func() { close(entered); <-release })
			item := testSyncStatusTarget("runtime", "")
			item.RunID = run
			return []statussync.BoundTarget{item}, nil
		},
		ReconcileInterval: time.Hour,
	})
	if err != nil {
		t.Fatal(err)
	}
	defer hub.Close()
	server, err := controlserver.Start(controlserver.Options{
		RunID: run, StatusHub: hub,
		StatusScope: func(context.Context) (statussync.Scope, error) {
			return statussync.NewScope(statussync.Grant{SubjectKind: statussync.SubjectRuntimeOperator, PrincipalID: "desktop_operator", RunID: run, AllTargets: true, IncludeGlobal: true})
		},
		Status:   func() runtimecontrol.RuntimeStatus { return runtimecontrol.RuntimeStatus{PID: os.Getpid(), RunID: run} },
		Reload:   func(context.Context) (runtimecontrol.ReloadResult, error) { return runtimecontrol.ReloadResult{}, nil },
		Shutdown: func() {}, ClearLogs: func() error { return nil },
	})
	if err != nil {
		t.Fatal(err)
	}
	defer server.Close()
	var releaseOnce sync.Once
	openRelease := func() { releaseOnce.Do(func() { close(release) }) }
	defer openRelease()
	const clients = 12
	type result struct {
		code int
		raw  []byte
		err  error
	}
	results := make(chan result, clients)
	client := &http.Client{Timeout: 4 * time.Second}
	for i := 0; i < clients; i++ {
		go func() {
			request, err := http.NewRequest(http.MethodGet, "http://"+server.State().Address+"/sync/status?target=runtime", nil)
			if err != nil {
				results <- result{err: err}
				return
			}
			request.Header.Set("Authorization", "Bearer "+server.State().Token)
			response, err := client.Do(request)
			if err != nil {
				results <- result{err: err}
				return
			}
			defer response.Body.Close()
			var payload json.RawMessage
			err = json.NewDecoder(response.Body).Decode(&payload)
			results <- result{code: response.StatusCode, raw: payload, err: err}
		}()
	}
	select {
	case <-entered:
	case <-time.After(2 * time.Second):
		t.Fatal("slow owner read did not begin")
	}
	if got := reads.Load(); got != 1 {
		t.Fatalf("concurrent HTTP requests triggered %d owner reads before release", got)
	}
	openRelease()
	for i := 0; i < clients; i++ {
		select {
		case got := <-results:
			var response statussync.Response
			if got.err != nil || got.code != http.StatusOK || json.Unmarshal(got.raw, &response) != nil ||
				response.RunID != run || len(response.Targets) != 1 {
				t.Fatalf("concurrent client %d: %+v", i, got)
			}
		case <-time.After(5 * time.Second):
			t.Fatal("concurrent status client hung")
		}
	}
	if got := reads.Load(); got != 1 {
		t.Fatalf("Go owner was polled %d times for shared HTTP snapshot", got)
	}
}
