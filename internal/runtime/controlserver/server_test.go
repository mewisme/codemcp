package controlserver_test

import (
	"context"
	"net/http"
	"os"
	"strings"
	"testing"
	"time"

	"go.mewis.me/codemcp/internal/configformat"
	runtimecontrol "go.mewis.me/codemcp/internal/runtime/control"
	"go.mewis.me/codemcp/internal/runtime/controlserver"
)

func TestServerCanBeStartedOutsideCLI(t *testing.T) {
	t.Setenv(configformat.EnvConfigDir, t.TempDir())

	server, err := controlserver.Start(controlserver.Options{
		RunID: "run_controlserver_test",
		Reload: func(context.Context) (runtimecontrol.ReloadResult, error) {
			return runtimecontrol.ReloadResult{PID: os.Getpid()}, nil
		},
		Status: func() runtimecontrol.RuntimeStatus {
			return runtimecontrol.RuntimeStatus{PID: os.Getpid(), RunID: "run_controlserver_test"}
		},
		Shutdown:  func() {},
		ClearLogs: func() error { return nil },
	})
	if err != nil {
		t.Fatal(err)
	}

	state := server.State()
	if state.PID != os.Getpid() || state.RunID != "run_controlserver_test" || state.Address == "" || state.Token == "" {
		t.Fatalf("unexpected runtime control state: %#v", state)
	}
	if server.Listener() == nil || server.Handler() == nil {
		t.Fatal("runtime control server hooks are unavailable")
	}
	if server.Path() != runtimecontrol.Path() {
		t.Fatalf("state path=%q want=%q", server.Path(), runtimecontrol.Path())
	}

	var status runtimecontrol.RuntimeStatus
	loaded, err := runtimecontrol.Request(t.Context(), http.MethodGet, "/status", nil, &status)
	if err != nil {
		t.Fatal(err)
	}
	if loaded.PID != state.PID || loaded.Token != state.Token {
		t.Fatalf("runtime control state drifted: loaded=%#v started=%#v", loaded, state)
	}
	if status.PID != os.Getpid() || status.RunID != "run_controlserver_test" {
		t.Fatalf("unexpected status: %#v", status)
	}

	if err := server.Close(); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(runtimecontrol.Path()); !os.IsNotExist(err) {
		t.Fatalf("runtime control state file still exists after close: %v", err)
	}
}

func TestServerPreservesBearerAuthentication(t *testing.T) {
	t.Setenv(configformat.EnvConfigDir, t.TempDir())

	server, err := controlserver.Start(controlserver.Options{
		Reload: func(context.Context) (runtimecontrol.ReloadResult, error) {
			return runtimecontrol.ReloadResult{PID: os.Getpid()}, nil
		},
		Status:    func() runtimecontrol.RuntimeStatus { return runtimecontrol.RuntimeStatus{PID: os.Getpid()} },
		Shutdown:  func() {},
		ClearLogs: func() error { return nil },
	})
	if err != nil {
		t.Fatal(err)
	}
	defer server.Close()

	response, err := http.Get("http://" + server.State().Address + "/status")
	if err != nil {
		t.Fatal(err)
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusUnauthorized {
		t.Fatalf("status=%d want=%d", response.StatusCode, http.StatusUnauthorized)
	}
}

func TestServerIssuesDesktopBootstrapOnlyThroughAuthenticatedControl(t *testing.T) {
	t.Setenv(configformat.EnvConfigDir, t.TempDir())

	server, err := controlserver.Start(controlserver.Options{
		Reload: func(context.Context) (runtimecontrol.ReloadResult, error) {
			return runtimecontrol.ReloadResult{PID: os.Getpid()}, nil
		},
		IssueDesktopBootstrap: func(_ context.Context, targetID string) (runtimecontrol.DesktopBootstrap, error) {
			if targetID != "target_0123456789abcdef" {
				t.Fatalf("target id=%q", targetID)
			}
			return runtimecontrol.DesktopBootstrap{
				TargetID:  targetID,
				RuntimeID: "inst_0123456789abcdef0123456789abcdef",
				RunID:     "run_0123456789abcdef",
				Ticket:    "desktop_bootstrap_fixture",
				ExpiresAt: time.Now().Add(time.Minute).UTC(),
			}, nil
		},
		Status:    func() runtimecontrol.RuntimeStatus { return runtimecontrol.RuntimeStatus{PID: os.Getpid()} },
		Shutdown:  func() {},
		ClearLogs: func() error { return nil },
	})
	if err != nil {
		t.Fatal(err)
	}
	defer server.Close()

	result, err := runtimecontrol.RequestDesktopBootstrapAt(t.Context(), configformat.RootPath(), "target_0123456789abcdef")
	if err != nil {
		t.Fatal(err)
	}
	if result.Ticket != "desktop_bootstrap_fixture" || result.RuntimeID == "" || result.RunID == "" {
		t.Fatalf("unexpected desktop bootstrap: %#v", result)
	}

	request, err := http.NewRequest(http.MethodPost, "http://"+server.State().Address+"/desktop/bootstrap", strings.NewReader(`{"target_id":"target_0123456789abcdef"}`))
	if err != nil {
		t.Fatal(err)
	}
	response, err := http.DefaultClient.Do(request)
	if err != nil {
		t.Fatal(err)
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusUnauthorized {
		t.Fatalf("status=%d want=%d", response.StatusCode, http.StatusUnauthorized)
	}
}
