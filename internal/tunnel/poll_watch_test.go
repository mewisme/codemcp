package tunnel

import (
	"context"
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

func TestTunnelWatchdogHardRestartsAfterStalePollFailures(t *testing.T) {
	created := make(chan *fakeBackend, 3)
	c := newConfigured(Config{Enabled: true, ID: "tunnel_test", APIKey: "secret"}, &tools.Runtime{Registry: tools.NewRegistry()}, func(Config, sdkmcp.Transport) (backend, error) {
		fake := newFakeBackend()
		created <- fake
		return fake, nil
	})
	c.restartDelay = func(int) time.Duration { return time.Millisecond }
	c.pollStaleAfter = time.Minute
	c.pollWatchInterval = time.Millisecond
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
	(&tunnelPollHealthSink{client: c}).WriteEvent(logger.Event{Component: "TUNNEL", Message: "poll timed out; backing off"})
	c.mu.Lock()
	c.pollFailureSince = time.Now().Add(-2 * time.Minute)
	c.mu.Unlock()
	select {
	case second := <-created:
		if first == second {
			t.Fatal("stale poll restarted with the same backend")
		}
	case <-ready.Done():
		t.Fatal("watchdog did not restart an unhealthy tunnel")
	}
}

func TestTunnelWatchdogDoesNotRestartOnAuthError(t *testing.T) {
	created := make(chan *fakeBackend, 2)
	c := newConfigured(Config{Enabled: true, ID: "tunnel_test", APIKey: "secret"}, &tools.Runtime{Registry: tools.NewRegistry()}, func(Config, sdkmcp.Transport) (backend, error) {
		fake := newFakeBackend()
		created <- fake
		return fake, nil
	})
	c.pollWatchInterval = time.Millisecond
	c.restartDelay = func(int) time.Duration { return time.Millisecond }
	parent, cancel := context.WithCancel(context.Background())
	defer cancel()
	if err := c.StartContext(parent); err != nil {
		t.Fatal(err)
	}
	defer c.Stop()
	<-created
	(&tunnelPollHealthSink{client: c}).WriteEvent(logger.Event{Component: "TUNNEL", Message: "poll failed; backing off", Fields: []logger.Field{{Key: "status_code", Value: 401}}})
	c.mu.Lock()
	c.pollFailureSince = time.Now().Add(-5 * time.Minute)
	c.mu.Unlock()
	select {
	case <-created:
		t.Fatal("authorization error triggered automatic restart")
	case <-time.After(30 * time.Millisecond):
	}
}

func TestTunnelWatchdogRestartsOnExplicitOpenAIClientNotSeen(t *testing.T) {
	log := logger.NewWithWriter(logger.Info, io.Discard)
	c := NewConfiguredWithLogger(Config{Enabled: true, ID: "tunnel_test", APIKey: "secret"}, &tools.Runtime{Registry: tools.NewRegistry()}, log)
	created := make(chan *fakeBackend, 2)
	c.factory = func(Config, sdkmcp.Transport) (backend, error) {
		fake := newFakeBackend()
		created <- fake
		return fake, nil
	}
	c.restartDelay = func(int) time.Duration { return time.Millisecond }
	parent, cancel := context.WithCancel(context.Background())
	defer cancel()
	if err := c.StartContext(parent); err != nil {
		t.Fatal(err)
	}
	defer c.Stop()
	<-created
	ready, done := context.WithTimeout(parent, time.Second)
	defer done()
	if err := c.WaitUntilReady(ready); err != nil {
		t.Fatal(err)
	}
	if _, err := io.WriteString(log.LineWriter("TUNNEL"), "level=WARN msg=\"poll failed; backing off\" error_code=tunnel_client_not_seen status_code=502\n"); err != nil {
		t.Fatal(err)
	}
	select {
	case <-created:
	case <-ready.Done():
		t.Fatal("control-plane rejection did not trigger tunnel hard restart")
	}
}
