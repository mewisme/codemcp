package controlserver_test

import (
	"context"
	"encoding/json"
	"net/http"
	"os"
	"reflect"
	"testing"

	"go.mewis.me/codemcp/internal/configformat"
	runtimecontrol "go.mewis.me/codemcp/internal/runtime/control"
	"go.mewis.me/codemcp/internal/runtime/controlserver"
)

func TestLegacyRuntimeServiceAndStatusRoutesPreserveRunAndBearer(t *testing.T) {
	t.Setenv(configformat.EnvConfigDir, t.TempDir())
	status := runtimecontrol.RuntimeStatus{PID: os.Getpid(), RunID: "run_legacy_owner_contract", Lifecycle: "ready"}
	server, err := controlserver.Start(controlserver.Options{
		RunID: "run_legacy_owner_contract",
		Reload: func(context.Context) (runtimecontrol.ReloadResult, error) {
			return runtimecontrol.ReloadResult{PID: os.Getpid()}, nil
		},
		Status: func() runtimecontrol.RuntimeStatus { return status },
		StatusWait: func(_ context.Context, lifecycle string) runtimecontrol.RuntimeStatus {
			if lifecycle != "ready" {
				t.Errorf("lifecycle selector=%q", lifecycle)
			}
			return status
		},
		StatusUpdateWait: func(_ context.Context, fingerprint string) runtimecontrol.RuntimeStatus {
			if fingerprint != "previous" {
				t.Errorf("fingerprint selector=%q", fingerprint)
			}
			return status
		},
		RestartableServices: func() []string { return []string{"tunnel", "upstream:alpha:beta"} },
		Shutdown:            func() {}, ClearLogs: func() error { return nil },
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = server.Close() })
	base := "http://" + server.State().Address
	client := &http.Client{}
	for _, route := range []string{"/status", "/status/wait?lifecycle=ready", "/status/wait?fingerprint=previous", "/services"} {
		request, err := http.NewRequest(http.MethodGet, base+route, nil)
		if err != nil {
			t.Fatal(err)
		}
		response, err := client.Do(request)
		if err != nil {
			t.Fatal(err)
		}
		response.Body.Close()
		if response.StatusCode != http.StatusUnauthorized {
			t.Fatalf("route %q exposed without bearer: %d", route, response.StatusCode)
		}
	}
	read := func(route string, output any) {
		t.Helper()
		request, err := http.NewRequest(http.MethodGet, base+route, nil)
		if err != nil {
			t.Fatal(err)
		}
		request.Header.Set("Authorization", "Bearer "+server.State().Token)
		response, err := client.Do(request)
		if err != nil {
			t.Fatal(err)
		}
		defer response.Body.Close()
		if response.StatusCode != http.StatusOK {
			t.Fatalf("route %q status %d", route, response.StatusCode)
		}
		if err := json.NewDecoder(response.Body).Decode(output); err != nil {
			t.Fatal(err)
		}
	}
	for _, path := range []string{"/status", "/status/wait?lifecycle=ready", "/status/wait?fingerprint=previous"} {
		var got runtimecontrol.RuntimeStatus
		read(path, &got)
		if got.PID != status.PID || got.RunID != status.RunID || got.Lifecycle != "ready" {
			t.Fatalf("legacy status changed on %s: %#v", path, got)
		}
	}
	var listed struct {
		PID      int      `json:"pid"`
		Services []string `json:"services"`
	}
	read("/services", &listed)
	if listed.PID != os.Getpid() || !reflect.DeepEqual(listed.Services, []string{"tunnel", "upstream:alpha:beta"}) {
		t.Fatalf("legacy service response drifted: %#v", listed)
	}
	// New status protocol must not be accidentally exposed through this
	// compatibility-only server before its scoped auth and query rules exist.
	request, _ := http.NewRequest(http.MethodGet, base+"/sync/status", nil)
	request.Header.Set("Authorization", "Bearer "+server.State().Token)
	response, err := client.Do(request)
	if err != nil {
		t.Fatal(err)
	}
	response.Body.Close()
	if response.StatusCode != http.StatusNotFound {
		t.Fatalf("premature sync status route returned %d", response.StatusCode)
	}
}
