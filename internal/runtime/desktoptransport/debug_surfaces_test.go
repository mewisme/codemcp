package desktoptransport

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"testing"
	"time"

	"go.mewis.me/codemcp/internal/integrations/browser"
	"go.mewis.me/codemcp/internal/runtime/desktopprotocol"
)

func TestDebugSurfaceOwnsSeparateTemporaryChatAndFencesCaller(t *testing.T) {
	var created SurfaceCreateRequest
	var navigated SurfaceNavigateRequest
	var closed int
	caller := &fakeWebSurfaceCaller{handler: func(_ context.Context, _ desktopprotocol.SessionID, kind string, data json.RawMessage) (json.RawMessage, error) {
		switch kind {
		case SurfaceCreateCallback:
			if err := json.Unmarshal(data, &created); err != nil {
				return nil, err
			}
			return json.Marshal(SurfaceCreateResponse{Created: true})
		case SurfaceNavigateCallback:
			if err := json.Unmarshal(data, &navigated); err != nil {
				return nil, err
			}
			return json.RawMessage("{}"), nil
		case SurfaceCloseCallback:
			closed++
			return json.RawMessage("{}"), nil
		case SurfaceEvaluateCallback:
			var input SurfaceEvaluateRequest
			if err := json.Unmarshal(data, &input); err != nil {
				return nil, err
			}
			if strings.Contains(input.Expression, "/*codemcp:debug-temporary-chat-proof*/") {
				return json.Marshal(SurfaceEvaluateResponse{Value: json.RawMessage(`{"ready":true}`)})
			}
			return json.Marshal(SurfaceEvaluateResponse{Value: json.RawMessage(`{"ok":true}`)})
		default:
			return nil, errors.New("unrecognized Desktop callback")
		}
	}}
	registry := NewAgentSurfaceRegistry()
	defer registry.Close()
	bridge := newWebSurfaceBridge(nil, registry, caller)
	host := testWebSurfaceSession(2)
	bridge.registerHost(host)
	session, err := bridge.OpenDebug(t.Context(), "ws_debug", "mcp_session_one")
	if err != nil {
		t.Fatal(err)
	}
	if created.Owner != AgentSurfaceOwnerDebugSession || created.WorkspaceID != "ws_debug" || created.AgentID != "" ||
		string(navigated.SurfaceID) != session.SurfaceID || navigated.URL != debugTemporaryURL ||
		session.WorkspaceID != "ws_debug" || session.ExpiresAt.Sub(time.Now()) > debugSurfaceIdleTTL {
		t.Fatalf("debug lease did not create its own Temporary Chat: created=%+v nav=%+v session=%+v", created, navigated, session)
	}
	if _, err := bridge.OpenDebug(t.Context(), "ws_debug", "mcp_session_one"); err == nil {
		t.Fatal("second debug surface bypassed capacity")
	}
	var hits int
	run := func(ctx context.Context, tab browser.BrowserTab) error {
		hits++
		var result struct {
			OK bool `json:"ok"`
		}
		if err := tab.Evaluate(ctx, "({ok:true})", &result); err != nil {
			return err
		}
		if !result.OK {
			return errors.New("debug surface returned invalid evaluation")
		}
		return nil
	}
	for _, tc := range []struct{ workspace, owner string }{
		{"ws_other", "mcp_session_one"},
		{"ws_debug", "mcp_session_other"},
	} {
		if _, err := bridge.RunDebug(t.Context(), session.ID, tc.workspace, tc.owner, run); err == nil {
			t.Fatal("debug surface accepted foreign workspace or MCP session")
		}
	}
	if hits != 0 {
		t.Fatal("foreign access evaluated the authenticated WebView")
	}
	if _, err := bridge.RunDebug(t.Context(), session.ID, "ws_debug", "mcp_session_one", run); err != nil {
		t.Fatal(err)
	}
	if hits != 1 {
		t.Fatal("owner run failed")
	}
	if err := bridge.CloseDebug(t.Context(), session.ID, "ws_debug", "mcp_session_other"); err == nil {
		t.Fatal("foreign caller closed debug session")
	}
	if err := bridge.CloseDebug(t.Context(), session.ID, "ws_debug", "mcp_session_one"); err != nil {
		t.Fatal(err)
	}
	if closed != 1 || len(bridge.debug) != 0 {
		t.Fatalf("debug surface leaked after close: close=%d active=%d", closed, len(bridge.debug))
	}
	if _, err := bridge.RunDebug(t.Context(), session.ID, "ws_debug", "mcp_session_one", run); err == nil {
		t.Fatal("closed debug surface was reused")
	}
}

func TestDebugSurfaceHostDisconnectFencesInFlightSession(t *testing.T) {
	caller := &fakeWebSurfaceCaller{handler: func(_ context.Context, _ desktopprotocol.SessionID, kind string, _ json.RawMessage) (json.RawMessage, error) {
		switch kind {
		case SurfaceCreateCallback:
			return json.Marshal(SurfaceCreateResponse{Created: true})
		case SurfaceCloseCallback, SurfaceNavigateCallback:
			return json.RawMessage("{}"), nil
		case SurfaceEvaluateCallback:
			return json.Marshal(SurfaceEvaluateResponse{Value: json.RawMessage(`{"ready":true}`)})
		default:
			return nil, errors.New("unexpected callback")
		}
	}}
	bridge := newWebSurfaceBridge(nil, NewAgentSurfaceRegistry(), caller)
	defer bridge.associations.Close()
	host := testWebSurfaceSession(2)
	bridge.registerHost(host)
	session, err := bridge.OpenDebug(t.Context(), "ws_debug", "caller")
	if err != nil {
		t.Fatal(err)
	}
	bridge.detachHost(host.Binding.SessionID, errors.New("disconnect"))
	if len(bridge.debug) != 0 {
		t.Fatal("debug session survived host disconnection")
	}
	if _, err := bridge.RunDebug(t.Context(), session.ID, "ws_debug", "caller", func(context.Context, browser.BrowserTab) error { return nil }); err == nil {
		t.Fatal("debug session continued after host disconnection")
	}
}

func TestDebugSurfaceRejectsCommandsAfterTemporaryChatNavigation(t *testing.T) {
	ready := true
	caller := &fakeWebSurfaceCaller{handler: func(_ context.Context, _ desktopprotocol.SessionID, kind string, _ json.RawMessage) (json.RawMessage, error) {
		switch kind {
		case SurfaceCreateCallback:
			return json.Marshal(SurfaceCreateResponse{Created: true})
		case SurfaceNavigateCallback, SurfaceCloseCallback:
			return json.RawMessage("{}"), nil
		case SurfaceEvaluateCallback:
			return json.Marshal(SurfaceEvaluateResponse{Value: json.RawMessage(fmt.Sprintf(`{"ready":%t}`, ready))})
		default:
			return nil, errors.New("unexpected callback")
		}
	}}
	bridge := newWebSurfaceBridge(nil, nil, caller)
	bridge.registerHost(testWebSurfaceSession(2))
	lease, err := bridge.OpenDebug(t.Context(), "ws_debug", "owner")
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = bridge.CloseDebug(t.Context(), lease.ID, "ws_debug", "owner") }()
	var executed int
	command := func(context.Context, browser.BrowserTab) error {
		executed++
		return nil
	}
	ready = false
	if _, err := bridge.RunDebug(t.Context(), lease.ID, "ws_debug", "owner", command); err == nil || executed != 0 {
		t.Fatal("debug session executed a command after leaving Temporary Chat")
	}
	ready = true
	if _, err := bridge.RunDebug(t.Context(), lease.ID, "ws_debug", "owner", func(context.Context, browser.BrowserTab) error {
		executed++
		ready = false
		return nil
	}); err == nil || executed != 1 {
		t.Fatal("debug command returned success after navigation during execution")
	}
}

func TestDebugSurfaceStaleExpiryCannotCloseRenewedLease(t *testing.T) {
	var closed int
	caller := &fakeWebSurfaceCaller{handler: func(_ context.Context, _ desktopprotocol.SessionID, kind string, _ json.RawMessage) (json.RawMessage, error) {
		switch kind {
		case SurfaceCreateCallback:
			return json.Marshal(SurfaceCreateResponse{Created: true})
		case SurfaceNavigateCallback:
			return json.RawMessage("{}"), nil
		case SurfaceEvaluateCallback:
			return json.Marshal(SurfaceEvaluateResponse{Value: json.RawMessage(`{"ready":true}`)})
		case SurfaceCloseCallback:
			closed++
			return json.RawMessage("{}"), nil
		default:
			return nil, errors.New("unexpected callback")
		}
	}}
	bridge := newWebSurfaceBridge(nil, nil, caller)
	bridge.registerHost(testWebSurfaceSession(2))
	clock := time.Now().UTC()
	bridge.now = func() time.Time { return clock }
	lease, err := bridge.OpenDebug(t.Context(), "ws_clock", "owner")
	if err != nil {
		t.Fatal(err)
	}
	bridge.mu.Lock()
	original := bridge.debug[lease.ID]
	staleGeneration := original.timerGen
	bridge.mu.Unlock()

	clock = clock.Add(2 * time.Minute)
	if _, err := bridge.RunDebug(t.Context(), lease.ID, "ws_clock", "owner", func(context.Context, browser.BrowserTab) error { return nil }); err != nil {
		t.Fatal(err)
	}
	if err := bridge.closeDebugWithGeneration(lease.ID, "ws_clock", "owner", true, staleGeneration); err != nil {
		t.Fatal(err)
	}
	bridge.mu.Lock()
	current := bridge.debug[lease.ID]
	newGeneration := current.timerGen
	expiresAt := current.expiresAt
	bridge.mu.Unlock()
	if current != original || closed != 0 || newGeneration <= staleGeneration {
		t.Fatal("old TTL callback closed a renewed debug session")
	}
	clock = expiresAt.Add(time.Millisecond)
	if err := bridge.closeDebugWithGeneration(lease.ID, "ws_clock", "owner", true, newGeneration); err != nil {
		t.Fatal(err)
	}
	if len(bridge.debug) != 0 || closed != 1 {
		t.Fatal("current TTL callback failed to expire stale debug surface")
	}
}

func TestDebugSurfaceCloseIgnoresCancelledCallerForNativeCleanup(t *testing.T) {
	var closed int
	caller := &fakeWebSurfaceCaller{handler: func(ctx context.Context, _ desktopprotocol.SessionID, kind string, _ json.RawMessage) (json.RawMessage, error) {
		switch kind {
		case SurfaceCreateCallback:
			return json.Marshal(SurfaceCreateResponse{Created: true})
		case SurfaceNavigateCallback:
			return json.RawMessage("{}"), nil
		case SurfaceEvaluateCallback:
			return json.Marshal(SurfaceEvaluateResponse{Value: json.RawMessage(`{"ready":true}`)})
		case SurfaceCloseCallback:
			if err := ctx.Err(); err != nil {
				return nil, err
			}
			closed++
			return json.RawMessage("{}"), nil
		default:
			return nil, errors.New("unexpected callback")
		}
	}}
	bridge := newWebSurfaceBridge(nil, nil, caller)
	bridge.registerHost(testWebSurfaceSession(2))
	lease, err := bridge.OpenDebug(t.Context(), "ws_close", "owner")
	if err != nil {
		t.Fatal(err)
	}
	cancelled, cancel := context.WithCancel(context.Background())
	cancel()
	if err := bridge.CloseDebug(cancelled, lease.ID, "ws_close", "owner"); err != nil {
		t.Fatal(err)
	}
	if closed != 1 || len(bridge.debug) != 0 {
		t.Fatal("cancelled client aborted server-owned Desktop cleanup")
	}
}

func TestDebugSurfaceOpenFailsClosedUntilTemporaryChatIsReady(t *testing.T) {
	ready := false
	var closed int
	caller := &fakeWebSurfaceCaller{handler: func(_ context.Context, _ desktopprotocol.SessionID, kind string, _ json.RawMessage) (json.RawMessage, error) {
		switch kind {
		case SurfaceCreateCallback:
			return json.Marshal(SurfaceCreateResponse{Created: true})
		case SurfaceNavigateCallback:
			return json.RawMessage("{}"), nil
		case SurfaceEvaluateCallback:
			return json.Marshal(SurfaceEvaluateResponse{Value: json.RawMessage(fmt.Sprintf(`{"ready":%t}`, ready))})
		case SurfaceCloseCallback:
			closed++
			return json.RawMessage("{}"), nil
		default:
			return nil, errors.New("unexpected callback")
		}
	}}
	bridge := newWebSurfaceBridge(nil, nil, caller)
	bridge.registerHost(testWebSurfaceSession(2))
	short, cancel := context.WithTimeout(t.Context(), 120*time.Millisecond)
	defer cancel()
	if _, err := bridge.OpenDebug(short, "ws_debug", "caller"); err == nil {
		t.Fatal("debug session opened before Temporary Chat was verified")
	}
	if len(bridge.debug) != 0 || closed != 1 {
		t.Fatal("failed navigation retained an unauthenticated debug surface")
	}
	ready = true
	lease, err := bridge.OpenDebug(t.Context(), "ws_debug", "caller")
	if err != nil {
		t.Fatalf("debug surface couldn't recover after a failed navigation: %v", err)
	}
	if err := bridge.CloseDebug(t.Context(), lease.ID, "ws_debug", "caller"); err != nil {
		t.Fatal(err)
	}
}

func TestDebugSurfaceRequiresUnambiguousDesktopProfile(t *testing.T) {
	var selected desktopprotocol.SessionID
	caller := &fakeWebSurfaceCaller{handler: func(_ context.Context, sessionID desktopprotocol.SessionID, kind string, _ json.RawMessage) (json.RawMessage, error) {
		switch kind {
		case SurfaceCreateCallback:
			selected = sessionID
			return json.Marshal(SurfaceCreateResponse{Created: true})
		case SurfaceNavigateCallback, SurfaceCloseCallback:
			return json.RawMessage("{}"), nil
		case SurfaceEvaluateCallback:
			return json.Marshal(SurfaceEvaluateResponse{Value: json.RawMessage(`{"ready":true}`)})
		default:
			return nil, errors.New("unexpected callback")
		}
	}}
	bridge := newWebSurfaceBridge(nil, nil, caller)
	first, second := testWebSurfaceSession(2), testWebSurfaceSession(2)
	bridge.registerHost(first)
	bridge.registerHost(second)
	if _, err := bridge.OpenDebug(t.Context(), "ws_debug", "owner"); err == nil || selected != "" {
		t.Fatal("ambiguous Desktop profiles admitted debug surface")
	}
	bridge.mu.Lock()
	bridge.primary[second.Binding.SessionID] = &webSurfaceLease{
		sessionID: second.Binding.SessionID, snapshot: browser.LeaseSnapshot{State: browser.LeaseActive},
	}
	bridge.hosts[second.Binding.SessionID].used = 1
	bridge.mu.Unlock()
	lease, err := bridge.OpenDebug(t.Context(), "ws_debug", "owner")
	if err != nil {
		t.Fatal(err)
	}
	if selected != second.Binding.SessionID {
		t.Fatal("debug surface was not bound to Desktop primary profile")
	}
	if err := bridge.CloseDebug(t.Context(), lease.ID, "ws_debug", "owner"); err != nil {
		t.Fatal(err)
	}
}

func TestDebugSurfaceOperationRejectsHostLostWhileCommandRan(t *testing.T) {
	caller := &fakeWebSurfaceCaller{handler: func(_ context.Context, _ desktopprotocol.SessionID, kind string, _ json.RawMessage) (json.RawMessage, error) {
		switch kind {
		case SurfaceCreateCallback:
			return json.Marshal(SurfaceCreateResponse{Created: true})
		case SurfaceNavigateCallback, SurfaceCloseCallback:
			return json.RawMessage("{}"), nil
		case SurfaceEvaluateCallback:
			return json.Marshal(SurfaceEvaluateResponse{Value: json.RawMessage(`{"ready":true}`)})
		default:
			return nil, errors.New("unexpected callback")
		}
	}}
	bridge := newWebSurfaceBridge(nil, nil, caller)
	host := testWebSurfaceSession(2)
	bridge.registerHost(host)
	lease, err := bridge.OpenDebug(t.Context(), "ws_debug", "owner")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := bridge.RunDebug(t.Context(), lease.ID, "ws_debug", "owner", func(context.Context, browser.BrowserTab) error {
		bridge.detachHost(host.Binding.SessionID, errors.New("Desktop disconnected"))
		return nil
	}); err == nil {
		t.Fatal("debug operation returned success after losing its owning Desktop host")
	}
	if len(bridge.debug) != 0 {
		t.Fatal("lost host retained a stale debug session")
	}
}
