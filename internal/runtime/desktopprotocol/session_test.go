package desktopprotocol

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func TestBootstrapTicketIsSingleUseAndExpires(t *testing.T) {
	now := time.Date(2026, 10, 5, 5, 30, 0, 0, time.UTC)
	registry := newTestRegistry(t, RegistryOptions{
		BootstrapTTL: 5 * time.Second,
		Now:          func() time.Time { return now },
	})

	secret := issueTestBootstrap(t, registry)
	var credential string
	info, err := registry.Handshake(t.Context(), secret, testHello(), func(_ SessionBinding, value string) error {
		credential = value
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	if credential == "" || info.Binding.SessionID == "" {
		t.Fatal("handshake did not deliver authenticated session material")
	}
	if _, err := registry.Handshake(t.Context(), secret, testHello(), func(SessionBinding, string) error { return nil }); !IsErrorCode(err, ErrorUnauthenticated) {
		t.Fatalf("replayed bootstrap error=%v", err)
	}

	expiring := issueTestBootstrap(t, registry)
	now = now.Add(6 * time.Second)
	if _, err := registry.Handshake(t.Context(), expiring, testHello(), func(SessionBinding, string) error { return nil }); !IsErrorCode(err, ErrorUnauthenticated) {
		t.Fatalf("expired bootstrap error=%v", err)
	}

	rendered := fmt.Sprintf("%#v", registry)
	for _, raw := range []string{secret, expiring, credential} {
		if strings.Contains(rendered, raw) {
			t.Fatalf("registry retained raw credential %q", raw)
		}
	}
}

func TestConcurrentBootstrapReplayHasExactlyOneWinner(t *testing.T) {
	registry := newTestRegistry(t, RegistryOptions{MaxSessions: 32})
	secret := issueTestBootstrap(t, registry)

	var winners atomic.Int32
	var wait sync.WaitGroup
	for range 16 {
		wait.Add(1)
		go func() {
			defer wait.Done()
			_, err := registry.Handshake(context.Background(), secret, testHello(), func(SessionBinding, string) error { return nil })
			if err == nil {
				winners.Add(1)
				return
			}
			if !IsErrorCode(err, ErrorUnauthenticated) {
				t.Errorf("concurrent replay returned unexpected error: %v", err)
			}
		}()
	}
	wait.Wait()
	if got := winners.Load(); got != 1 {
		t.Fatalf("successful bootstrap consumers=%d want=1", got)
	}
}

func TestHandshakeNegotiatesVersionAndTarget(t *testing.T) {
	registry := newTestRegistry(t, RegistryOptions{})

	secret := issueTestBootstrap(t, registry)
	hello := testHello()
	hello.SupportedVersions = []int{Version + 1}
	if _, err := registry.Handshake(t.Context(), secret, hello, func(SessionBinding, string) error { return nil }); !IsErrorCode(err, ErrorUnsupportedVersion) {
		t.Fatalf("unsupported version error=%v", err)
	}

	secret = issueTestBootstrap(t, registry)
	hello = testHello()
	hello.TargetID = TargetID("target_fedcba9876543210")
	if _, err := registry.Handshake(t.Context(), secret, hello, func(SessionBinding, string) error { return nil }); !IsErrorCode(err, ErrorStaleSession) {
		t.Fatalf("wrong target error=%v", err)
	}

	cancelled, cancel := context.WithCancel(t.Context())
	cancel()
	secret = issueTestBootstrap(t, registry)
	if _, err := registry.Handshake(cancelled, secret, testHello(), func(SessionBinding, string) error { return nil }); !IsErrorCode(err, ErrorTimeout) {
		t.Fatalf("cancelled handshake error=%v", err)
	}
}

func TestHandshakeNegotiatesCurrentVersionFromSupportedSet(t *testing.T) {
	registry := newTestRegistry(t, RegistryOptions{})
	secret := issueTestBootstrap(t, registry)
	hello := testHello()
	hello.SupportedVersions = []int{Version + 1, Version, Version - 1, Version}
	info, err := registry.Handshake(t.Context(), secret, hello, func(SessionBinding, string) error { return nil })
	if err != nil {
		t.Fatal(err)
	}
	if info.Binding.Version != Version {
		t.Fatalf("negotiated version=%d want=%d", info.Binding.Version, Version)
	}

	reusable := issueTestBootstrap(t, registry)
	unsupported := testHello()
	unsupported.SupportedVersions = []int{Version + 1}
	if _, err := registry.Handshake(t.Context(), reusable, unsupported, func(SessionBinding, string) error { return nil }); !IsErrorCode(err, ErrorUnsupportedVersion) {
		t.Fatalf("unsupported version error=%v", err)
	}
	if _, err := registry.Handshake(t.Context(), reusable, testHello(), func(SessionBinding, string) error { return nil }); err != nil {
		t.Fatalf("version mismatch unexpectedly consumed bootstrap ticket: %v", err)
	}
}

func TestSessionChannelsPendingRequestsAndRuntimeReplacement(t *testing.T) {
	registry := newTestRegistry(t, RegistryOptions{MaxPending: 2})
	binding, credential := handshakeTestSession(t, registry)
	if _, err := registry.AttachChannel(binding, "wrong-session-credential", ChannelControl); !IsErrorCode(err, ErrorUnauthenticated) {
		t.Fatalf("wrong credential attach error=%v", err)
	}

	control, err := registry.AttachChannel(binding, credential, ChannelControl)
	if err != nil {
		t.Fatal(err)
	}
	defer control.Close()
	stream, err := registry.AttachChannel(binding, credential, ChannelStream)
	if err != nil {
		t.Fatal(err)
	}
	defer stream.Close()
	if _, err := registry.AttachChannel(binding, credential, ChannelControl); !IsErrorCode(err, ErrorConflict) {
		t.Fatalf("duplicate control attach error=%v", err)
	}

	requestID := RequestID("req_0123456789abcdef")
	requestCtx, finish, err := registry.BeginRequest(t.Context(), binding, credential, requestID)
	if err != nil {
		t.Fatal(err)
	}
	defer finish()

	if err := registry.ReplaceRuntime(
		RuntimeID("inst_fedcba9876543210fedcba9876543210"),
		RunID("run_fedcba9876543210"),
		TargetID("target_fedcba9876543210"),
	); err != nil {
		t.Fatal(err)
	}
	select {
	case <-requestCtx.Done():
	case <-time.After(time.Second):
		t.Fatal("runtime replacement did not cancel pending request")
	}
	if _, err := registry.Authenticate(binding, credential); !IsErrorCode(err, ErrorStaleSession) {
		t.Fatalf("stale session authentication error=%v", err)
	}
	if registry.SessionCount() != 0 {
		t.Fatalf("sessions remain after runtime replacement: %d", registry.SessionCount())
	}
}

func TestPendingRequestBoundsCancellationTimeoutAndDisconnectCleanup(t *testing.T) {
	registry := newTestRegistry(t, RegistryOptions{
		MaxPending:     1,
		RequestTimeout: 25 * time.Millisecond,
	})
	binding, credential := handshakeTestSession(t, registry)
	control, err := registry.AttachChannel(binding, credential, ChannelControl)
	if err != nil {
		t.Fatal(err)
	}
	stream, err := registry.AttachChannel(binding, credential, ChannelStream)
	if err != nil {
		t.Fatal(err)
	}
	defer stream.Close()

	first := RequestID("req_1111111111111111")
	firstCtx, firstDone, err := registry.BeginRequest(t.Context(), binding, credential, first)
	if err != nil {
		t.Fatal(err)
	}
	defer firstDone()
	if _, _, err := registry.BeginRequest(t.Context(), binding, credential, RequestID("req_2222222222222222")); !IsErrorCode(err, ErrorUnavailable) {
		t.Fatalf("pending bound error=%v", err)
	}
	if err := registry.CancelRequest(binding, credential, first); err != nil {
		t.Fatal(err)
	}
	select {
	case <-firstCtx.Done():
	case <-time.After(time.Second):
		t.Fatal("cancel did not terminate pending request")
	}

	timeoutID := RequestID("req_3333333333333333")
	timeoutCtx, _, err := registry.BeginRequest(t.Context(), binding, credential, timeoutID)
	if err != nil {
		t.Fatal(err)
	}
	select {
	case <-timeoutCtx.Done():
	case <-time.After(time.Second):
		t.Fatal("request timeout did not fire")
	}
	waitPendingCount(t, registry, binding, credential, 0)

	disconnectID := RequestID("req_4444444444444444")
	disconnectCtx, _, err := registry.BeginRequest(t.Context(), binding, credential, disconnectID)
	if err != nil {
		t.Fatal(err)
	}
	control.Close()
	select {
	case <-disconnectCtx.Done():
	case <-time.After(time.Second):
		t.Fatal("control disconnect did not cancel pending request")
	}
	info, err := registry.Authenticate(binding, credential)
	if err != nil {
		t.Fatal(err)
	}
	if info.ControlAttached || !info.StreamAttached || info.PendingRequests != 0 {
		t.Fatalf("disconnect cleanup drifted: %#v", info)
	}
}

func TestInteractiveRequestTimeoutOverridePreservesRequestCancellation(t *testing.T) {
	registry := newTestRegistry(t, RegistryOptions{RequestTimeout: 30 * time.Millisecond})
	binding, credential := handshakeTestSession(t, registry)
	control, err := registry.AttachChannel(binding, credential, ChannelControl)
	if err != nil {
		t.Fatal(err)
	}
	defer control.Close()
	id := RequestID("req_9999999999999999")
	ctx, finish, err := registry.BeginRequestWithTimeout(t.Context(), binding, credential, id, 5*time.Second)
	if err != nil {
		t.Fatal(err)
	}
	defer finish()
	deadline, ok := ctx.Deadline()
	if !ok || time.Until(deadline) < 4*time.Second {
		t.Fatalf("interactive request deadline=%v, ok=%t", deadline, ok)
	}
	if err := registry.CancelRequest(binding, credential, id); err != nil {
		t.Fatal(err)
	}
	select {
	case <-ctx.Done():
	case <-time.After(time.Second):
		t.Fatal("interactive request ignored normal cancellation")
	}
	ordinary, ordinaryDone, err := registry.BeginRequest(t.Context(), binding, credential, RequestID("req_8888888888888888"))
	if err != nil {
		t.Fatal(err)
	}
	defer ordinaryDone()
	ordinaryDeadline, ok := ordinary.Deadline()
	if !ok || time.Until(ordinaryDeadline) > time.Second {
		t.Fatalf("ordinary request no longer uses the short timeout: %v", ordinaryDeadline)
	}
}

func TestReferenceClientPerformsBidirectionalExchange(t *testing.T) {
	registry := newTestRegistry(t, RegistryOptions{})
	var callbackName string
	client, err := ConnectReferenceClient(t.Context(), registry, testHello(), func(_ context.Context, name string, payload json.RawMessage) (json.RawMessage, error) {
		callbackName = name
		if string(payload) != `{"surface_id":"surface_1"}` {
			t.Fatalf("callback payload=%s", payload)
		}
		return json.RawMessage(`{"focused":true}`), nil
	})
	if err != nil {
		t.Fatal(err)
	}
	defer client.Close()

	response, err := client.Exchange(t.Context(), "status.overview", json.RawMessage(`{"scope":"runtime"}`), func(ctx context.Context, request Envelope, peer *ReferenceClient) (Envelope, error) {
		callback, err := peer.Callback(ctx, "surface.focus", json.RawMessage(`{"surface_id":"surface_1"}`))
		if err != nil {
			return Envelope{}, err
		}
		if callback.Kind != KindCallbackResponse || string(callback.Payload) != `{"focused":true}` {
			t.Fatalf("unexpected callback response: %#v", callback)
		}
		return ReferenceResponse(request, json.RawMessage(`{"ready":true}`), nil)
	})
	if err != nil {
		t.Fatal(err)
	}
	if callbackName != "surface.focus" {
		t.Fatalf("callback name=%q", callbackName)
	}
	if response.Kind != KindResponse || string(response.Payload) != `{"ready":true}` {
		t.Fatalf("unexpected response: %#v", response)
	}
	if err := client.Heartbeat(); err != nil {
		t.Fatal(err)
	}
	if err := client.Close(); err != nil {
		t.Fatal(err)
	}
	if registry.SessionCount() != 0 {
		t.Fatalf("reference client close leaked sessions: %d", registry.SessionCount())
	}
}

func TestReferenceClientReconnectsChannelsAndFailsClosedAfterRuntimeReplacement(t *testing.T) {
	registry := newTestRegistry(t, RegistryOptions{})
	client, err := ConnectReferenceClient(t.Context(), registry, testHello(), nil)
	if err != nil {
		t.Fatal(err)
	}
	defer client.Close()
	binding := client.Binding()

	if err := client.DisconnectChannel(ChannelStream); err != nil {
		t.Fatal(err)
	}
	info, err := registry.Authenticate(binding, client.credential)
	if err != nil {
		t.Fatal(err)
	}
	if !info.ControlAttached || info.StreamAttached {
		t.Fatalf("stream disconnect state=%#v", info)
	}
	if err := client.ReconnectChannel(ChannelStream); err != nil {
		t.Fatal(err)
	}
	if err := client.DisconnectChannel(ChannelControl); err != nil {
		t.Fatal(err)
	}
	info, err = registry.Authenticate(binding, client.credential)
	if err != nil {
		t.Fatal(err)
	}
	if info.ControlAttached || !info.StreamAttached {
		t.Fatalf("control disconnect state=%#v", info)
	}
	if err := client.ReconnectChannel(ChannelControl); err != nil {
		t.Fatal(err)
	}
	if err := client.Heartbeat(); err != nil {
		t.Fatal(err)
	}

	if err := client.DisconnectChannel(ChannelStream); err != nil {
		t.Fatal(err)
	}
	if err := registry.ReplaceRuntime(
		RuntimeID("inst_fedcba9876543210fedcba9876543210"),
		RunID("run_fedcba9876543210"),
		binding.TargetID,
	); err != nil {
		t.Fatal(err)
	}
	if err := client.ReconnectChannel(ChannelStream); !IsErrorCode(err, ErrorStaleSession) {
		t.Fatalf("stale reference reconnect error=%v", err)
	}
}

func TestHeartbeatSweepAndCredentialEphemerality(t *testing.T) {
	root := t.TempDir()
	t.Setenv("CM_CONFIG_DIR", root)
	now := time.Date(2026, 10, 5, 6, 0, 0, 0, time.UTC)
	registry := newTestRegistry(t, RegistryOptions{
		HeartbeatTimeout: 10 * time.Second,
		Now:              func() time.Time { return now },
	})
	binding, credential := handshakeTestSession(t, registry)
	control, err := registry.AttachChannel(binding, credential, ChannelControl)
	if err != nil {
		t.Fatal(err)
	}
	defer control.Close()
	stream, err := registry.AttachChannel(binding, credential, ChannelStream)
	if err != nil {
		t.Fatal(err)
	}
	defer stream.Close()

	now = now.Add(9 * time.Second)
	if err := registry.Heartbeat(binding, credential, ChannelControl); err != nil {
		t.Fatal(err)
	}
	now = now.Add(9 * time.Second)
	if removed := registry.Sweep(now); removed != 0 {
		t.Fatalf("live session swept=%d", removed)
	}
	now = now.Add(11 * time.Second)
	if removed := registry.Sweep(now); removed != 1 {
		t.Fatalf("stale session swept=%d want=1", removed)
	}
	if registry.SessionCount() != 0 {
		t.Fatal("stale session remains after heartbeat sweep")
	}

	entries, err := os.ReadDir(root)
	if err != nil {
		t.Fatal(err)
	}
	if len(entries) != 0 {
		t.Fatalf("desktop credentials unexpectedly persisted under config root: %v", entries)
	}
}

func TestRepeatedDesktopReconnectReleasesSessionsWithoutBackendRestart(t *testing.T) {
	registry := newTestRegistry(t, RegistryOptions{MaxSessions: 2})
	for attempt := range 64 {
		binding, credential := handshakeTestSession(t, registry)
		control, err := registry.AttachChannel(binding, credential, ChannelControl)
		if err != nil {
			t.Fatalf("attempt %d control attach: %v", attempt, err)
		}
		stream, err := registry.AttachChannel(binding, credential, ChannelStream)
		if err != nil {
			t.Fatalf("attempt %d stream attach: %v", attempt, err)
		}
		// A single temporarily disconnected channel must not evict the live
		// authenticated session or break channel reattachment.
		control.Close()
		if count := registry.SessionCount(); count != 1 {
			t.Fatalf("attempt %d lost live stream session, count=%d", attempt, count)
		}
		reconnected, err := registry.AttachChannel(binding, credential, ChannelControl)
		if err != nil {
			t.Fatalf("attempt %d control reconnect: %v", attempt, err)
		}
		stream.Close()
		if count := registry.SessionCount(); count != 1 {
			t.Fatalf("attempt %d lost live control session, count=%d", attempt, count)
		}
		reconnected.Close()
		if count := registry.SessionCount(); count != 0 {
			t.Fatalf("attempt %d leaked closed session, count=%d", attempt, count)
		}
		if _, err := registry.Authenticate(binding, credential); !IsErrorCode(err, ErrorUnauthenticated) {
			t.Fatalf("attempt %d allowed a closed session: %v", attempt, err)
		}
	}
}

func TestHandshakeReclaimsExpiredOrphanSessionsAtCapacity(t *testing.T) {
	now := time.Date(2026, 10, 11, 13, 0, 0, 0, time.UTC)
	registry := newTestRegistry(t, RegistryOptions{
		MaxSessions:      1,
		HeartbeatTimeout: 5 * time.Second,
		Now:              func() time.Time { return now },
	})
	orphan, secret := handshakeTestSession(t, registry)
	if got := registry.SessionCount(); got != 1 {
		t.Fatalf("orphan session count=%d", got)
	}
	now = now.Add(6 * time.Second)
	replacement, _ := handshakeTestSession(t, registry)
	if got := registry.SessionCount(); got != 1 {
		t.Fatalf("expired session was not reclaimed at admission, count=%d", got)
	}
	if _, err := registry.Authenticate(orphan, secret); !IsErrorCode(err, ErrorUnauthenticated) {
		t.Fatalf("expired session remained valid: %v", err)
	}
	if orphan.SessionID == replacement.SessionID {
		t.Fatal("replacement unexpectedly reused a closed session ID")
	}
}

func newTestRegistry(t *testing.T, overrides RegistryOptions) *Registry {
	t.Helper()
	options := RegistryOptions{
		RuntimeID: RuntimeID("inst_0123456789abcdef0123456789abcdef"),
		RunID:     RunID("run_0123456789abcdef"),
		TargetID:  TargetID("target_0123456789abcdef"),
	}
	if overrides.BootstrapTTL != 0 {
		options.BootstrapTTL = overrides.BootstrapTTL
	}
	if overrides.HandshakeTimeout != 0 {
		options.HandshakeTimeout = overrides.HandshakeTimeout
	}
	if overrides.RequestTimeout != 0 {
		options.RequestTimeout = overrides.RequestTimeout
	}
	if overrides.HeartbeatTimeout != 0 {
		options.HeartbeatTimeout = overrides.HeartbeatTimeout
	}
	if overrides.MaxPending != 0 {
		options.MaxPending = overrides.MaxPending
	}
	if overrides.MaxSessions != 0 {
		options.MaxSessions = overrides.MaxSessions
	}
	if overrides.Now != nil {
		options.Now = overrides.Now
	}
	registry, err := NewRegistry(options)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(registry.Close)
	return registry
}

func testHello() Hello {
	return Hello{
		SupportedVersions: []int{Version},
		TargetID:          TargetID("target_0123456789abcdef"),
		Host: HostCapabilities{
			Engine:              "webview2",
			ProfileID:           ProfileID("profile_0123456789abcdef"),
			NativeNotifications: true,
			MaxSurfaces:         8,
			Surface: SurfaceCapabilities{
				Navigate: true,
				Evaluate: true,
				Close:    true,
				Focus:    true,
			},
		},
	}
}

func issueTestBootstrap(t *testing.T, registry *Registry) string {
	t.Helper()
	var secret string
	if err := registry.IssueBootstrap(func(value string, expiresAt time.Time) error {
		if value == "" || expiresAt.IsZero() {
			return fmt.Errorf("invalid bootstrap delivery")
		}
		secret = value
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	return secret
}

func handshakeTestSession(t *testing.T, registry *Registry) (SessionBinding, string) {
	t.Helper()
	secret := issueTestBootstrap(t, registry)
	var (
		binding    SessionBinding
		credential string
	)
	if _, err := registry.Handshake(t.Context(), secret, testHello(), func(value SessionBinding, raw string) error {
		binding = value
		credential = raw
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	if credential == "" {
		t.Fatal("empty session credential")
	}
	return binding, credential
}

func waitPendingCount(t *testing.T, registry *Registry, binding SessionBinding, credential string, want int) {
	t.Helper()
	deadline := time.Now().Add(time.Second)
	for time.Now().Before(deadline) {
		info, err := registry.Authenticate(binding, credential)
		if err != nil {
			t.Fatal(err)
		}
		if info.PendingRequests == want {
			return
		}
		time.Sleep(time.Millisecond)
	}
	info, err := registry.Authenticate(binding, credential)
	if err != nil {
		t.Fatal(err)
	}
	t.Fatalf("pending requests=%d want=%d", info.PendingRequests, want)
}
