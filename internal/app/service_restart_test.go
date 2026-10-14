package app

import (
	"context"
	"errors"
	"slices"
	"testing"

	"go.mewis.me/codemcp/internal/config"
	"go.mewis.me/codemcp/internal/tools"
	"go.mewis.me/codemcp/internal/upstream"
)

type restartUpstreamClient struct {
	closed    []string
	connected []string
	refreshed []string
}

func (c *restartUpstreamClient) Connect(_ context.Context, server upstream.Server) error {
	c.connected = append(c.connected, server.ID)
	return nil
}
func (c *restartUpstreamClient) Close(_ context.Context, id string) error {
	c.closed = append(c.closed, id)
	return nil
}
func (c *restartUpstreamClient) Tools(_ context.Context, id string) ([]upstream.Tool, error) {
	c.refreshed = append(c.refreshed, id)
	return nil, nil
}
func (*restartUpstreamClient) Call(context.Context, string, string, map[string]any) (upstream.CallResult, error) {
	return upstream.CallResult{}, nil
}
func (*restartUpstreamClient) PID(string) int { return 0 }

func TestRestartServicesUnavailableAndCancelled(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	var absent *App
	if got := absent.RestartableServices(); len(got) != 0 {
		t.Fatalf("nil app services: %v", got)
	}
	if err := absent.RestartService(context.Background(), "tunnel"); err == nil {
		t.Fatal("nil app accepted restart")
	}
	a := &App{}
	if got := a.RestartableServices(); len(got) != 0 {
		t.Fatalf("empty app services: %v", got)
	}
	if err := a.RestartService(context.Background(), "tunnel"); err == nil {
		t.Fatal("stopped runtime accepted restart")
	}
	a.running = true
	a.runtimeCtx = context.Background()
	cancelled, cancel := context.WithCancel(context.Background())
	cancel()
	if err := a.RestartService(cancelled, "tunnel"); !errors.Is(err, context.Canceled) {
		t.Fatalf("cancelled request: %v", err)
	}
	for _, name := range []string{"tunnel", "telegram", "approval-explain", "approval-notifications", "background-notifications", "upstream:missing", "invalid", "upstream:"} {
		if err := a.RestartService(context.Background(), name); err == nil {
			t.Fatalf("unexpected restart of %q", name)
		}
	}
}

func TestRestartUpstreamForcesNewConnectionWithExactID(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	client := &restartUpstreamClient{}
	manager := upstream.NewManagerWithClient(nil, client)
	for _, server := range []upstream.Server{
		{ID: "alpha:beta", Name: "Nested ID", Transport: "stdio", Command: "echo", Enabled: true},
		{ID: "disabled", Transport: "stdio", Command: "echo", Enabled: false},
	} {
		if err := manager.Add(server); err != nil {
			t.Fatal(err)
		}
	}
	a := &App{Upstream: manager, Tools: &tools.Runtime{Registry: tools.NewRegistry()}, running: true, runtimeCtx: context.Background()}
	if got := a.RestartableServices(); !slices.Equal(got, []string{"upstream:alpha:beta"}) {
		t.Fatalf("list=%v", got)
	}
	if err := a.RestartService(context.Background(), "upstream:alpha:beta"); err != nil {
		t.Fatal(err)
	}
	if !slices.Equal(client.closed, []string{"alpha:beta"}) || !slices.Equal(client.connected, []string{"alpha:beta"}) || !slices.Equal(client.refreshed, []string{"alpha:beta"}) {
		t.Fatalf("close/connect/refresh=%v/%v/%v", client.closed, client.connected, client.refreshed)
	}
	if err := a.RestartService(context.Background(), "upstream:disabled"); err == nil {
		t.Fatal("disabled upstream restarted")
	}
}

func TestRestartNotificationsReadinessOnFailure(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	a := &App{running: true, runtimeCtx: context.Background()}
	a.approvalNotificationsReady.Store(true)
	a.completionNotificationsReady.Store(true)
	if err := a.RestartService(context.Background(), "approval-notifications"); err == nil {
		t.Fatal("missing bridge accepted")
	}
	if !a.approvalNotificationsReady.Load() {
		t.Fatal("unavailable restart changed prior readiness")
	}
	if err := a.RestartService(context.Background(), "background-notifications"); err == nil {
		t.Fatal("missing background bridge accepted")
	}
	if !a.completionNotificationsReady.Load() {
		t.Fatal("unavailable restart changed prior readiness")
	}
	a.Config = config.NewRuntimeStore(config.Default())
	if err := a.RestartService(context.Background(), "telegram"); err == nil {
		t.Fatal("nil Telegram runtime accepted")
	}
}
