package application_test

import (
	"context"
	"encoding/json"
	"os"
	"reflect"
	"strings"
	"sync/atomic"
	"testing"

	"go.mewis.me/codemcp/internal/application"
	"go.mewis.me/codemcp/internal/configformat"
	runtimecontrol "go.mewis.me/codemcp/internal/runtime/control"
	"go.mewis.me/codemcp/internal/runtime/controlserver"
)

func TestListRuntimeServicesAuthenticatedCatalogAndPID(t *testing.T) {
	t.Setenv(configformat.EnvConfigDir, t.TempDir())
	services := []string{"tunnel", "upstream:alpha:beta"}
	var restartCalls, reloadCalls, reads atomic.Int32
	server, err := controlserver.Start(controlserver.Options{
		Reload: func(context.Context) (runtimecontrol.ReloadResult, error) {
			reloadCalls.Add(1)
			return runtimecontrol.ReloadResult{PID: os.Getpid()}, nil
		},
		Status:              func() runtimecontrol.RuntimeStatus { return runtimecontrol.RuntimeStatus{PID: os.Getpid()} },
		Shutdown:            func() {},
		Restart:             func() { restartCalls.Add(1) },
		RestartService:      func(context.Context, string) error { restartCalls.Add(1); return nil },
		RestartableServices: func() []string { reads.Add(1); return services },
		ClearLogs:           func() error { return nil },
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = server.Close() })
	result, err := application.ListRuntimeServices(t.Context())
	if err != nil || result.PID != os.Getpid() || !reflect.DeepEqual(result.Services, services) {
		t.Fatalf("unexpected catalog: result=%+v err=%v", result, err)
	}
	state := server.State()
	state.PID++
	data, err := json.Marshal(state)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(server.Path(), data, 0600); err != nil {
		t.Fatal(err)
	}
	result, err = application.ListRuntimeServices(t.Context())
	if err == nil || !strings.Contains(err.Error(), "PID mismatch") || result.PID != 0 || len(result.Services) != 0 {
		t.Fatalf("stale PID accepted: result=%+v err=%v", result, err)
	}
	if reads.Load() != 2 || restartCalls.Load() != 0 || reloadCalls.Load() != 0 {
		t.Fatalf("unexpected side effects: reads=%d restart=%d reload=%d", reads.Load(), restartCalls.Load(), reloadCalls.Load())
	}
}

func TestListRuntimeServicesUnavailableReturnsNoCatalog(t *testing.T) {
	t.Setenv(configformat.EnvConfigDir, t.TempDir())
	result, err := application.ListRuntimeServices(t.Context())
	if err == nil || !runtimecontrol.IsUnavailable(err) || result.PID != 0 || len(result.Services) != 0 {
		t.Fatalf("unavailable runtime produced catalog: result=%+v err=%v", result, err)
	}
}
