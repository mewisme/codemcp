package tunnel

import (
	"bytes"
	"context"
	"fmt"
	"io"
	"strings"
	"testing"
	"time"

	sdkmcp "github.com/modelcontextprotocol/go-sdk/mcp"

	"go.mewis.me/codemcp/internal/logger"
	"go.mewis.me/codemcp/internal/tools"
)

func TestPollLogWriterFiltersUnrelatedSDKDebug(t *testing.T) {
	var output bytes.Buffer
	w := &pollLogWriter{next: &output}
	for _, chunk := range []string{
		"time=2026-10-16T01:00:00Z level=DEBUG msg=\"poll cycle sta",
		"rted\" limit=1\ntime=2026-10-16T01:00:00Z level=DEBUG msg=\"dispatcher received response from MCP server\" trace=secret\n",
		"time=2026-10-16T01:00:01Z level=DEBUG msg=\"poll cycle complete\" commands_polled=0 commands_enqueued=0\n",
		"time=2026-10-16T01:00:02Z level=WARN msg=\"poll failed; backing off\" status_code=502\n",
	} {
		if n, err := w.Write([]byte(chunk)); err != nil || n != len(chunk) {
			t.Fatalf("poll writer: n=%d err=%v", n, err)
		}
	}
	got := output.String()
	for _, expected := range []string{"poll cycle started", "poll cycle complete", "poll failed; backing off"} {
		if !strings.Contains(got, expected) {
			t.Fatalf("filtered SDK log missing %q: %q", expected, got)
		}
	}
	if strings.Contains(got, "dispatcher received response") || strings.Contains(got, "secret") {
		t.Fatalf("unrelated SDK debug escaped polling filter: %q", got)
	}
}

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
	if status := c.Status(); !status.Ready || status.PollFailures != 0 || !status.PollFailureSince.IsZero() || status.PollLastSuccess.IsZero() {
		t.Fatalf("poll recovery did not clear health: %+v", status)
	}
}

func TestPollHealthSinkObservesSuccessfulEmptyPollAndStructuredFailures(t *testing.T) {
	log := logger.NewWithWriter(logger.Info, io.Discard)
	c := newConfigured(Config{Enabled: true, ID: "tunnel_test", APIKey: "secret"}, &tools.Runtime{Registry: tools.NewRegistry()}, func(Config, sdkmcp.Transport) (backend, error) { return newFakeBackend(), nil })
	log.AddSink(&tunnelPollHealthSink{client: c})
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	if err := c.StartContext(ctx); err != nil {
		t.Fatal(err)
	}
	defer c.Stop()
	ready, done := context.WithTimeout(ctx, time.Second)
	defer done()
	if err := c.WaitUntilReady(ready); err != nil {
		t.Fatal(err)
	}
	writer := log.LineWriter("TUNNEL")
	if _, err := io.WriteString(writer, "level=DEBUG msg=\"poll cycle started\" limit=1\nlevel=DEBUG msg=\"poll cycle complete\" commands_polled=0 commands_enqueued=0\n"); err != nil {
		t.Fatal(err)
	}
	first := c.Status()
	if first.PollLastAttempt.IsZero() || first.PollLastSuccess.IsZero() || !first.Ready {
		t.Fatalf("completed empty poll not observed: %+v", first)
	}
	if _, err := io.WriteString(writer, "level=WARN msg=\"poll failed; backing off\" error_code=tunnel_client_not_seen status_code=502 tunnel_request_id=req_123\n"); err != nil {
		t.Fatal(err)
	}
	failure := c.Status()
	if failure.Ready || failure.PollFailures != 1 || failure.PollErrorCode != "tunnel_client_not_seen" || failure.PollHTTPStatus != 502 || failure.PollRequestID != "req_123" || failure.PollLastSuccess != first.PollLastSuccess {
		t.Fatalf("poll failure diagnostics inaccurate: %+v", failure)
	}
	if _, err := io.WriteString(writer, "level=INFO msg=\"poller recovered; polling operational\" tunnel_request_id=req_124\n"); err != nil {
		t.Fatal(err)
	}
	recovered := c.Status()
	if !recovered.Ready || recovered.PollFailures != 0 || recovered.PollErrorCode != "" || recovered.PollRequestID != "" || recovered.PollLastSuccess.Before(first.PollLastSuccess) {
		t.Fatalf("poll recovery diagnostics inaccurate: %+v", recovered)
	}
	if err := c.Stop(); err != nil {
		t.Fatal(err)
	}
	if stopped := c.Status(); !stopped.PollLastSuccess.IsZero() || !stopped.PollLastAttempt.IsZero() {
		t.Fatalf("poll timestamps retained after stop: %+v", stopped)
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

func TestPersistentRemoteClientDisconnectRestartsTunnelGeneration(t *testing.T) {
	log := logger.NewWithWriter(logger.Info, io.Discard)
	c := NewConfiguredWithLogger(Config{Enabled: true, ID: "tunnel_test", APIKey: "secret"}, &tools.Runtime{Registry: tools.NewRegistry()}, log)
	created := make(chan *fakeBackend, 3)
	c.factory = func(Config, sdkmcp.Transport) (backend, error) {
		fake := newFakeBackend()
		created <- fake
		return fake, nil
	}
	c.restartDelay = func(int) time.Duration { return time.Millisecond }
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	if err := c.StartContext(ctx); err != nil {
		t.Fatal(err)
	}
	defer c.Stop()
	first := waitBackendCreated(t, created)
	readyCtx, readyCancel := context.WithTimeout(ctx, time.Second)
	defer readyCancel()
	if err := c.WaitUntilReady(readyCtx); err != nil {
		t.Fatal(err)
	}
	for i := 0; i < pollLostClientRecoveryFailures; i++ {
		if _, err := io.WriteString(log.LineWriter("TUNNEL"), "level=WARN msg=\"poll failed; backing off\" error_code=tunnel_client_not_connected status_code=502\n"); err != nil {
			t.Fatal(err)
		}
		if i == 0 {
			c.mu.Lock()
			c.pollRemoteSince = time.Now().Add(-pollLostClientRecoveryDelay - time.Second)
			c.mu.Unlock()
		}
	}
	second := waitBackendCreated(t, created)
	if first == second {
		t.Fatal("remote disconnected client reused previous backend")
	}
	first.mu.Lock()
	stopped := first.stopped
	first.mu.Unlock()
	if !stopped {
		t.Fatal("recovery left prior backend running")
	}
	deadline := time.Now().Add(time.Second)
	for !c.Status().Ready {
		if time.Now().After(deadline) {
			t.Fatalf("recovered backend did not become ready: %+v", c.Status())
		}
		time.Sleep(time.Millisecond)
	}
}

func TestPersistentAuthorizationFailuresDoNotRestartTunnel(t *testing.T) {
	c := newConfigured(Config{Enabled: true, ID: "tunnel_test", APIKey: "secret"}, &tools.Runtime{Registry: tools.NewRegistry()}, nil)
	created := make(chan *fakeBackend, 2)
	c.factory = func(Config, sdkmcp.Transport) (backend, error) {
		fake := newFakeBackend()
		created <- fake
		return fake, nil
	}
	if err := c.Start(); err != nil {
		t.Fatal(err)
	}
	defer c.Stop()
	waitBackendCreated(t, created)
	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	if err := c.WaitUntilReady(ctx); err != nil {
		t.Fatal(err)
	}
	c.mu.Lock()
	c.pollFailureSince = time.Now().Add(-pollLostClientRecoveryDelay - time.Second)
	c.mu.Unlock()
	for i := 0; i < pollLostClientRecoveryFailures+1; i++ {
		c.observePollFailure(time.Now(), "unauthorized", 401, "")
	}
	select {
	case <-created:
		t.Fatal("authentication failures restarted backend instead of preserving diagnostics")
	case <-time.After(60 * time.Millisecond):
	}
}
