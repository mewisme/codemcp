package controlserver_test

import (
	"context"
	"encoding/json"
	"net/http"
	"os"
	"reflect"
	"strings"
	"sync/atomic"
	"testing"

	"go.mewis.me/codemcp/internal/configformat"
	runtimecontrol "go.mewis.me/codemcp/internal/runtime/control"
	"go.mewis.me/codemcp/internal/runtime/controlserver"
)

func TestRuntimeServicesCatalogAuthenticatedLocalReadAndPID(t *testing.T) {
	t.Setenv(configformat.EnvConfigDir, t.TempDir())
	want := []string{"tunnel", "upstream:alpha:beta"}
	var reloads, restarts, shutdowns, catalogReads atomic.Int32
	server, err := controlserver.Start(controlserver.Options{
		RunID: "run_service_catalog_transport",
		Reload: func(context.Context) (runtimecontrol.ReloadResult, error) {
			reloads.Add(1)
			return runtimecontrol.ReloadResult{PID: os.Getpid()}, nil
		},
		Status:              func() runtimecontrol.RuntimeStatus { return runtimecontrol.RuntimeStatus{PID: os.Getpid()} },
		Shutdown:            func() { shutdowns.Add(1) },
		Restart:             func() { restarts.Add(1) },
		RestartService:      func(context.Context, string) error { restarts.Add(1); return nil },
		RestartableServices: func() []string { catalogReads.Add(1); return append([]string(nil), want...) },
		ClearLogs:           func() error { return nil },
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = server.Close() })
	state := server.State()
	if state.PID != os.Getpid() || state.Address == "" || state.Token == "" || !strings.HasPrefix(state.Address, "127.0.0.1:") {
		t.Fatalf("invalid local server state: pid=%d address=%q token_set=%t", state.PID, state.Address, state.Token != "")
	}
	var result struct {
		PID      int      `json:"pid"`
		Services []string `json:"services"`
	}
	loaded, err := runtimecontrol.Request(t.Context(), http.MethodGet, "/services", nil, &result)
	if err != nil {
		t.Fatal(err)
	}
	if loaded.PID != state.PID || loaded.Address != state.Address || result.PID != os.Getpid() || !reflect.DeepEqual(result.Services, want) {
		t.Fatalf("catalog drift: state pid=%d result=%+v", loaded.PID, result)
	}
	if err := runtimecontrol.ValidatePID(t.Context(), loaded.PID, result.PID, "service-list"); err != nil {
		t.Fatal(err)
	}

	for _, token := range []string{"", "wrong-token"} {
		request, err := http.NewRequestWithContext(t.Context(), http.MethodGet, "http://"+state.Address+"/services", nil)
		if err != nil {
			t.Fatal(err)
		}
		if token != "" {
			request.Header.Set("Authorization", "Bearer "+token)
		}
		response, err := http.DefaultClient.Do(request)
		if err != nil {
			t.Fatal(err)
		}
		response.Body.Close()
		if response.StatusCode != http.StatusUnauthorized {
			t.Fatalf("token=%q status=%d want=401", token, response.StatusCode)
		}
	}
	if catalogReads.Load() != 1 || reloads.Load() != 0 || restarts.Load() != 0 || shutdowns.Load() != 0 {
		t.Fatalf("unexpected side effects: catalog=%d reload=%d restart=%d shutdown=%d", catalogReads.Load(), reloads.Load(), restarts.Load(), shutdowns.Load())
	}

	state.PID++
	data, err := json.Marshal(state)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(server.Path(), data, 0600); err != nil {
		t.Fatal(err)
	}
	result = struct {
		PID      int      `json:"pid"`
		Services []string `json:"services"`
	}{}
	loaded, err = runtimecontrol.Request(t.Context(), http.MethodGet, "/services", nil, &result)
	if err != nil {
		t.Fatal(err)
	}
	if err := runtimecontrol.ValidatePID(t.Context(), loaded.PID, result.PID, "service-list"); err == nil || !strings.Contains(err.Error(), "PID mismatch") {
		t.Fatalf("PID mismatch accepted: result=%+v err=%v", result, err)
	}
	if catalogReads.Load() != 2 || reloads.Load() != 0 || restarts.Load() != 0 || shutdowns.Load() != 0 {
		t.Fatalf("mismatch caused side effects: catalog=%d reload=%d restart=%d shutdown=%d", catalogReads.Load(), reloads.Load(), restarts.Load(), shutdowns.Load())
	}
}

func TestRuntimeServicesCatalogUnavailableIsNotSuccess(t *testing.T) {
	t.Setenv(configformat.EnvConfigDir, t.TempDir())
	var result struct {
		PID      int      `json:"pid"`
		Services []string `json:"services"`
	}
	if _, err := runtimecontrol.Request(t.Context(), http.MethodGet, "/services", nil, &result); err == nil || !runtimecontrol.IsUnavailable(err) {
		t.Fatalf("unavailable control endpoint accepted: result=%+v err=%v", result, err)
	}
	var restarts atomic.Int32
	server, err := controlserver.Start(controlserver.Options{
		Reload: func(context.Context) (runtimecontrol.ReloadResult, error) {
			return runtimecontrol.ReloadResult{PID: os.Getpid()}, nil
		},
		Status:   func() runtimecontrol.RuntimeStatus { return runtimecontrol.RuntimeStatus{PID: os.Getpid()} },
		Shutdown: func() {}, Restart: func() { restarts.Add(1) },
		RestartService: func(context.Context, string) error { restarts.Add(1); return nil },
		ClearLogs:      func() error { return nil },
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = server.Close() })
	if _, err := runtimecontrol.Request(t.Context(), http.MethodGet, "/services", nil, &result); err == nil || !strings.Contains(err.Error(), "service catalog is unavailable") {
		t.Fatalf("unavailable catalog accepted: result=%+v err=%v", result, err)
	}
	if result.PID != 0 || len(result.Services) != 0 || restarts.Load() != 0 {
		t.Fatalf("unavailable catalog produced result or mutation: result=%+v restarts=%d", result, restarts.Load())
	}
}
