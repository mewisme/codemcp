package controlserver_test

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/url"
	"os"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"go.mewis.me/codemcp/internal/configformat"
	runtimecontrol "go.mewis.me/codemcp/internal/runtime/control"
	"go.mewis.me/codemcp/internal/runtime/controlserver"
	"go.mewis.me/codemcp/internal/runtime/statussync"
)

func testSyncStatusTarget(id statussync.TargetID, workspace string) statussync.BoundTarget {
	_, kind, err := statussync.ParseTargetID(string(id))
	if err != nil {
		panic(err)
	}
	return statussync.BoundTarget{
		Target: statussync.Target{ID: id, Kind: kind, Owner: "test.owner", Phase: statussync.PhaseUnknown, Health: statussync.HealthUnknown, ObservedAt: time.Now().UTC(), Actions: []statussync.Eligibility{}},
		RunID:  "run_phase7", WorkspaceID: workspace,
	}
}

func setupSyncStatusServer(t *testing.T) (*controlserver.Server, *statussync.Hub, *atomic.Int32) {
	t.Helper()
	t.Setenv(configformat.EnvConfigDir, t.TempDir())
	hub, err := statussync.NewHub("run_phase7", statussync.HubOptions{})
	if err != nil {
		t.Fatal(err)
	}
	if _, _, err := hub.Apply([]statussync.BoundTarget{
		testSyncStatusTarget("runtime", ""),
		testSyncStatusTarget("service:tunnel", ""),
		testSyncStatusTarget("workspace:ws_a", "ws_a"),
		testSyncStatusTarget("agent:agent_a", "ws_a"),
		testSyncStatusTarget("agent:agent_b", "ws_b"),
	}); err != nil {
		t.Fatal(err)
	}
	var scopeCalls atomic.Int32
	server, err := controlserver.Start(controlserver.Options{
		RunID: "run_phase7", StatusHub: hub,
		StatusScope: func(context.Context) (statussync.Scope, error) {
			scopeCalls.Add(1)
			return statussync.NewScope(statussync.Grant{SubjectKind: statussync.SubjectRuntimeOperator, PrincipalID: "auth_control_operator", RunID: "run_phase7", AllTargets: true, IncludeGlobal: true, WorkspaceIDs: []string{"ws_a"}})
		},
		Status: func() runtimecontrol.RuntimeStatus {
			return runtimecontrol.RuntimeStatus{PID: os.Getpid(), RunID: "run_phase7", Lifecycle: "ready"}
		},
		Reload: func(context.Context) (runtimecontrol.ReloadResult, error) {
			return runtimecontrol.ReloadResult{PID: os.Getpid()}, nil
		},
		Shutdown: func() {}, ClearLogs: func() error { return nil },
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = server.Close(); hub.Close() })
	return server, hub, &scopeCalls
}

func syncHTTP(t *testing.T, server *controlserver.Server, method, path, bearer string) (int, []byte, http.Header) {
	t.Helper()
	request, err := http.NewRequest(method, "http://"+server.State().Address+path, nil)
	if err != nil {
		t.Fatal(err)
	}
	if bearer != "" {
		request.Header.Set("Authorization", "Bearer "+bearer)
	}
	client := &http.Client{Timeout: 4 * time.Second}
	response, err := client.Do(request)
	if err != nil {
		t.Fatal(err)
	}
	defer response.Body.Close()
	var raw json.RawMessage
	if err := json.NewDecoder(response.Body).Decode(&raw); err != nil && response.StatusCode == http.StatusOK {
		t.Fatal(err)
	}
	return response.StatusCode, raw, response.Header
}

func TestSyncStatusBearerAndOwnerBoundSingleListAllQueries(t *testing.T) {
	server, _, scopeCalls := setupSyncStatusServer(t)
	for _, tt := range []struct {
		method, path string
		want         int
	}{
		{http.MethodGet, "/sync/status", http.StatusUnauthorized},
		{http.MethodPost, "/sync/status", http.StatusMethodNotAllowed},
	} {
		code, _, _ := syncHTTP(t, server, tt.method, tt.path, "")
		if code != tt.want {
			t.Fatalf("%s %s got %d want %d", tt.method, tt.path, code, tt.want)
		}
	}
	if scopeCalls.Load() != 0 {
		t.Fatal("scope constructed before authentication")
	}
	for _, tc := range []struct {
		query string
		want  []statussync.TargetID
	}{
		{"", []statussync.TargetID{"agent:agent_a", "runtime", "service:tunnel", "workspace:ws_a"}},
		{"?target=runtime", []statussync.TargetID{"runtime"}},
		{"?targets=service:tunnel,agent:agent_a", []statussync.TargetID{"agent:agent_a", "service:tunnel"}},
		{"?workspace_id=ws_a", []statussync.TargetID{"agent:agent_a", "workspace:ws_a"}},
		{"?workspace_id=ws_a&target=agent:agent_a", []statussync.TargetID{"agent:agent_a"}},
	} {
		code, data, headers := syncHTTP(t, server, http.MethodGet, "/sync/status"+tc.query, server.State().Token)
		if code != http.StatusOK || headers.Get("Cache-Control") != "no-store" {
			t.Fatalf("query %q HTTP %d cache %q: %s", tc.query, code, headers.Get("Cache-Control"), data)
		}
		var response statussync.Response
		if err := json.Unmarshal(data, &response); err != nil {
			t.Fatal(err)
		}
		if err := response.Validate(); err != nil {
			t.Fatal(err)
		}
		if response.RunID != server.State().RunID || response.Mode != statussync.ModeFull || len(response.Targets) != len(tc.want) {
			t.Fatalf("query %q mismatch: %+v", tc.query, response)
		}
		for i, target := range response.Targets {
			if target.ID != tc.want[i] {
				t.Fatalf("query %q target %d got %s want %s", tc.query, i, target.ID, tc.want[i])
			}
		}
		for _, forbidden := range []string{"agent_b", "bearer", "auth_control_operator"} {
			if strings.Contains(string(data), forbidden) {
				t.Fatalf("private auth data leaked: %s", forbidden)
			}
		}
	}
	if scopeCalls.Load() != 5 {
		t.Fatalf("scope did not come from authenticated owner: %d", scopeCalls.Load())
	}
}

func TestSyncStatusControlClientUsesExistingBearerAndValidatesRun(t *testing.T) {
	server, _, _ := setupSyncStatusServer(t)
	result, err := runtimecontrol.QuerySyncStatusAt(t.Context(), configformat.RootPath(), runtimecontrol.SyncStatusQuery{Targets: []statussync.TargetID{"agent:agent_a", "service:tunnel"}})
	if err != nil || len(result.Targets) != 2 || result.RunID != server.State().RunID {
		t.Fatalf("existing runtime-control client could not query status: %+v %v", result, err)
	}
	for _, invalid := range []runtimecontrol.SyncStatusQuery{
		{Target: "service:tunnel", Targets: []statussync.TargetID{"runtime"}},
		{Wait: 26 * time.Second},
		{Targets: []statussync.TargetID{"agent:agent_a", "agent:agent_a"}},
		{PageAfter: "../private", PageCursor: "token"},
		{PageCursor: "token"},
	} {
		if _, err := runtimecontrol.QuerySyncStatusAt(t.Context(), configformat.RootPath(), invalid); err == nil {
			t.Fatalf("invalid client query accepted: %+v", invalid)
		}
	}
}

func TestLegacyAndCanonicalStatusRemainDistinctUnderSameAuthenticatedRun(t *testing.T) {
	server, hub, _ := setupSyncStatusServer(t)
	legacyCode, legacyData, _ := syncHTTP(t, server, http.MethodGet, "/status", server.State().Token)
	if legacyCode != http.StatusOK {
		t.Fatalf("legacy /status returned %d: %s", legacyCode, legacyData)
	}
	var legacy runtimecontrol.RuntimeStatus
	if err := json.Unmarshal(legacyData, &legacy); err != nil {
		t.Fatal(err)
	}
	canonicalCode, canonicalData, _ := syncHTTP(t, server, http.MethodGet, "/sync/status?target=runtime", server.State().Token)
	if canonicalCode != http.StatusOK {
		t.Fatalf("canonical /sync/status returned %d: %s", canonicalCode, canonicalData)
	}
	var canonical statussync.Response
	if err := json.Unmarshal(canonicalData, &canonical); err != nil {
		t.Fatal(err)
	}
	if legacy.RunID != canonical.RunID || canonical.RunID != hub.RunID() || legacy.Lifecycle != "ready" {
		t.Fatalf("run or lifecycle drift: legacy=%+v canonical=%+v", legacy, canonical)
	}
	if len(canonical.Targets) != 1 || canonical.Targets[0].ID != "runtime" || canonical.Targets[0].Ready ||
		canonical.Targets[0].Phase != statussync.PhaseUnknown {
		t.Fatalf("canonical owner evidence was incorrectly inferred from legacy readiness: %+v", canonical.Targets)
	}
	if strings.Contains(string(legacyData), "targets") || strings.Contains(string(legacyData), "cursor") ||
		strings.Contains(string(canonicalData), "lifecycle") || strings.Contains(string(canonicalData), "pid") {
		t.Fatalf("legacy and canonical response schemas were merged: legacy=%s canonical=%s", legacyData, canonicalData)
	}
	if code, _, _ := syncHTTP(t, server, http.MethodGet, "/status", ""); code != http.StatusUnauthorized {
		t.Fatalf("legacy bearer bypass: %d", code)
	}
	if code, _, _ := syncHTTP(t, server, http.MethodGet, "/sync/status", ""); code != http.StatusUnauthorized {
		t.Fatalf("canonical bearer bypass: %d", code)
	}
}

func TestSyncStatusControlClientLongPollExceedsLegacyFifteenSeconds(t *testing.T) {
	_, _, _ = setupSyncStatusServer(t)
	full, err := runtimecontrol.QuerySyncStatusAt(t.Context(), configformat.RootPath(), runtimecontrol.SyncStatusQuery{Target: "runtime"})
	if err != nil {
		t.Fatal(err)
	}
	started := time.Now()
	response, err := runtimecontrol.QuerySyncStatusAt(t.Context(), configformat.RootPath(), runtimecontrol.SyncStatusQuery{
		Target: "runtime", Since: full.Cursor, Wait: 15100 * time.Millisecond,
	})
	if err != nil {
		t.Fatalf("new status client improperly kept legacy 15s timeout: %v", err)
	}
	if response.Changed || response.Mode != statussync.ModeDelta || time.Since(started) < 15*time.Second {
		t.Fatalf("long-poll returned premature/fake change: %+v", response)
	}
}

func TestSyncStatusDeltaTombstonesWaitTimeoutAndResync(t *testing.T) {
	server, hub, _ := setupSyncStatusServer(t)
	_, raw, _ := syncHTTP(t, server, http.MethodGet, "/sync/status?target=service:tunnel", server.State().Token)
	var full statussync.Response
	if err := json.Unmarshal(raw, &full); err != nil {
		t.Fatal(err)
	}
	path := "/sync/status?target=service:tunnel&since=" + url.QueryEscape(full.Cursor) + "&wait_ms=40"
	code, data, _ := syncHTTP(t, server, http.MethodGet, path, server.State().Token)
	var idle statussync.Response
	if err := json.Unmarshal(data, &idle); err != nil || code != http.StatusOK || idle.Changed || idle.Mode != statussync.ModeDelta {
		t.Fatalf("unchanged wait %d %s %v", code, data, err)
	}
	// A visible owner target disappears. Its scoped tombstone must survive.
	if _, _, err := hub.Apply([]statussync.BoundTarget{testSyncStatusTarget("runtime", ""), testSyncStatusTarget("workspace:ws_a", "ws_a")}); err != nil {
		t.Fatal(err)
	}
	code, data, _ = syncHTTP(t, server, http.MethodGet, path, server.State().Token)
	var delta statussync.Response
	if err := json.Unmarshal(data, &delta); err != nil || code != http.StatusOK || len(delta.Removed) != 1 || delta.Removed[0] != "service:tunnel" {
		t.Fatalf("missing scoped tombstone %d %s %v", code, data, err)
	}
	code, data, _ = syncHTTP(t, server, http.MethodGet, "/sync/status?target=runtime&since=tampered", server.State().Token)
	var resync statussync.Response
	if err := json.Unmarshal(data, &resync); err != nil || code != http.StatusOK || !resync.ResyncRequired || resync.Mode != statussync.ModeFull {
		t.Fatalf("tampered cursor did not resync safely: %d %s %v", code, data, err)
	}
}

func TestSyncStatusRejectsMalformedAndUnauthorizedQueriesWithoutDisclosure(t *testing.T) {
	server, _, calls := setupSyncStatusServer(t)
	for _, path := range []string{
		"/sync/status?target=runtime&targets=runtime", "/sync/status?target=invalid", "/sync/status?targets=runtime,runtime",
		"/sync/status?wait_ms=25001", "/sync/status?wait_ms=-1", "/sync/status?wait_ms=abc",
		"/sync/status?since=", "/sync/status?target=", "/sync/status?workspace_id=",
		"/sync/status?workspace_id=..%2Fsecret",
		"/sync/status?target=runtime&target=runtime", "/sync/status?bogus=a",
		"/sync/status?targets=" + strings.Repeat("runtime,", 101),
	} {
		code, data, _ := syncHTTP(t, server, http.MethodGet, path, server.State().Token)
		if code != http.StatusBadRequest || !strings.Contains(string(data), "invalid_query") {
			t.Fatalf("malformed %q returned %d %s", path, code, data)
		}
	}
	for _, path := range []string{"/sync/status?target=agent:agent_b", "/sync/status?target=agent:missing", "/sync/status?workspace_id=ws_b"} {
		code, data, _ := syncHTTP(t, server, http.MethodGet, path, server.State().Token)
		if code != http.StatusNotFound || !strings.Contains(string(data), "target_unavailable") {
			t.Fatalf("cross scope %q returned %d %s", path, code, data)
		}
	}
	if calls.Load() != 3 {
		t.Fatalf("invalid query unexpectedly consulted owner scope: %d", calls.Load())
	}
	code, _, _ := syncHTTP(t, server, http.MethodGet, "/sync/status", "definitely-wrong")
	if code != http.StatusUnauthorized {
		t.Fatalf("bad bearer status=%d", code)
	}
}

func TestSyncStatusBoundsEnumerationAndRejectsHubRunMismatch(t *testing.T) {
	server, hub, _ := setupSyncStatusServer(t)
	items := make([]statussync.BoundTarget, 0, 520)
	for i := 0; i < 520; i++ {
		items = append(items, testSyncStatusTarget(statussync.TargetID(fmt.Sprintf("service:item_%03d", i)), ""))
	}
	if _, _, err := hub.Apply(items); err != nil {
		t.Fatal(err)
	}
	code, data, _ := syncHTTP(t, server, http.MethodGet, "/sync/status", server.State().Token)
	var first statussync.Response
	if err := json.Unmarshal(data, &first); err != nil || code != http.StatusOK || len(first.Targets) != 512 || first.NextPage == "" {
		t.Fatalf("first bounded catalog page %d: %s, %v", code, data, err)
	}
	next := "/sync/status?page_after=" + url.QueryEscape(string(first.NextPage)) + "&page_cursor=" + url.QueryEscape(first.Cursor)
	code, data, _ = syncHTTP(t, server, http.MethodGet, next, server.State().Token)
	var second statussync.Response
	if err := json.Unmarshal(data, &second); err != nil || code != http.StatusOK || len(second.Targets) != 8 || second.NextPage != "" {
		t.Fatalf("second bounded catalog page %d: %s, %v", code, data, err)
	}
	if second.Targets[0].ID <= first.Targets[len(first.Targets)-1].ID {
		t.Fatal("catalog pagination repeated a target")
	}
	clientPage, err := runtimecontrol.QuerySyncStatusAt(t.Context(), configformat.RootPath(), runtimecontrol.SyncStatusQuery{
		PageAfter: first.NextPage, PageCursor: first.Cursor,
	})
	if err != nil || len(clientPage.Targets) != len(second.Targets) || clientPage.Revision != first.Revision {
		t.Fatalf("typed control client could not continue signed page: %+v %v", clientPage, err)
	}
	code, data, _ = syncHTTP(t, server, http.MethodGet, next+"tampered", server.State().Token)
	if code != http.StatusConflict || !strings.Contains(string(data), "page_snapshot_changed") {
		t.Fatalf("tampered page cursor accepted: %d %s", code, data)
	}
	if _, _, err := hub.Apply([]statussync.BoundTarget{testSyncStatusTarget("runtime", "")}); err != nil {
		t.Fatal(err)
	}
	code, data, _ = syncHTTP(t, server, http.MethodGet, next, server.State().Token)
	if code != http.StatusConflict || !strings.Contains(string(data), "page_snapshot_changed") {
		t.Fatalf("stale pagination was accepted: %d %s", code, data)
	}
	_, err = controlserver.Start(controlserver.Options{RunID: "run_other", StatusHub: hub, StatusScope: func(context.Context) (statussync.Scope, error) { return statussync.Scope{}, nil }, Reload: func(context.Context) (runtimecontrol.ReloadResult, error) { return runtimecontrol.ReloadResult{}, nil }, Status: func() runtimecontrol.RuntimeStatus { return runtimecontrol.RuntimeStatus{} }, Shutdown: func() {}, ClearLogs: func() error { return nil }})
	if err == nil {
		t.Fatal("cross-run status hub accepted by control server")
	}
}
