package tunnel

import (
	"context"
	"fmt"
	"io"
	"testing"
	"time"

	sdkmcp "github.com/modelcontextprotocol/go-sdk/mcp"

	"go.mewis.me/codemcp/internal/logger"
	"go.mewis.me/codemcp/internal/tools"
)

func TestPollHealthSinkTracksFailureAndRecovery(t *testing.T) {
	c := newConfigured(Config{Enabled: true, ID: "tunnel_test", APIKey: "secret"}, &tools.Runtime{Registry: tools.NewRegistry()}, func(Config, sdkmcp.Transport) (backend, error) { return newFakeBackend(), nil })
	parent, cancel := context.WithCancel(context.Background())
	defer cancel()
	if err := c.StartContext(parent); err != nil {
		t.Fatal(err)
	}
	defer c.Stop()
	ready, done := context.WithTimeout(parent, time.Second)
	defer done()
	if err := c.WaitUntilReady(ready); err != nil {
		t.Fatal(err)
	}
	sink := &tunnelPollHealthSink{client: c}
	_ = sink.WriteEvent(logger.Event{Component: "NOT_TUNNEL", Message: "poll failed; backing off"})
	if got := c.Status().PollFailures; got != 0 {
		t.Fatalf("unrelated component changed health: %d", got)
	}
	_ = sink.WriteEvent(logger.Event{Component: "TUNNEL", Message: "poll failed; backing off", Fields: []logger.Field{{Key: "status_code", Value: 503}}})
	if status := c.Status(); status.Ready || status.PollFailures != 1 || status.PollFailureSince.IsZero() {
		t.Fatalf("poll failure did not degrade ready state: %+v", status)
	}
	_ = sink.WriteEvent(logger.Event{Component: "TUNNEL", Message: "poller recovered; polling operational"})
	if status := c.Status(); !status.Ready || status.PollFailures != 0 || !status.PollFailureSince.IsZero() {
		t.Fatalf("poll recovery did not clear health: %+v", status)
	}
}

func TestPollFailuresNeverRestartTunnelGeneration(t *testing.T) {
	cases := []struct {
		name, message, code string
		status              int
	}{
		{"stale server error", "poll timed out; backing off", "server_error", 503},
		{"client not seen", "poll failed; backing off", "tunnel_client_not_seen", 502},
		{"client not connected", "poll failed; backing off", "tunnel_client_not_connected", 502},
		{"authentication error", "poll failed; backing off", "unauthorized", 401},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			log := logger.NewWithWriter(logger.Info, io.Discard)
			c := NewConfiguredWithLogger(Config{Enabled: true, ID: "tunnel_test", APIKey: "secret"}, &tools.Runtime{Registry: tools.NewRegistry()}, log)
			created := make(chan *fakeBackend, 2)
			c.factory = func(Config, sdkmcp.Transport) (backend, error) {
				fake := newFakeBackend()
				created <- fake
				return fake, nil
			}
			c.idleInterval = time.Hour
			parent, cancel := context.WithCancel(context.Background())
			defer cancel()
			if err := c.StartContext(parent); err != nil {
				t.Fatal(err)
			}
			defer c.Stop()
			first := <-created
			ready, done := context.WithTimeout(parent, time.Second)
			defer done()
			if err := c.WaitUntilReady(ready); err != nil {
				t.Fatal(err)
			}
			message := fmt.Sprintf("level=WARN msg=%q error_code=%s status_code=%d\n", tc.message, tc.code, tc.status)
			if _, err := io.WriteString(log.LineWriter("TUNNEL"), message); err != nil {
				t.Fatal(err)
			}
			c.mu.Lock()
			c.pollFailureSince = time.Now().Add(-3 * time.Minute)
			c.mu.Unlock()
			if status := c.Status(); status.Ready || status.PollFailures != 1 || status.Restarting {
				t.Fatalf("poll failure health state: %+v", status)
			}
			select {
			case next := <-created:
				t.Fatalf("poll failure restarted tunnel backend %p -> %p", first, next)
			case <-time.After(50 * time.Millisecond):
			}
			if status := c.Status(); !status.Running || status.Restarting || status.PollFailures != 1 {
				t.Fatalf("poll failure changed tunnel generation: %+v", status)
			}
		})
	}
}
