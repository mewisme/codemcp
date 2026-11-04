package desktoptransport

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"testing"

	"go.mewis.me/codemcp/internal/integrations/browser"
	"go.mewis.me/codemcp/internal/integrations/chatgptweb"
	"go.mewis.me/codemcp/internal/runtime/desktopprotocol"
)

func TestManagedTraceUsesExistingDesktopAgentSurfaceCallback(t *testing.T) {
	const key = "agent_0123456789abcdef:1"
	session := desktopprotocol.SessionID("session_trace")
	surface := desktopprotocol.SurfaceID("surface_agent_trace")
	called := 0
	caller := &fakeWebSurfaceCaller{handler: func(_ context.Context, gotSession desktopprotocol.SessionID, callback string, body json.RawMessage) (json.RawMessage, error) {
		called++
		if gotSession != session || callback != SurfaceEvaluateCallback {
			return nil, errors.New("trace escaped the existing Desktop surface")
		}
		var request SurfaceEvaluateRequest
		if err := json.Unmarshal(body, &request); err != nil {
			return nil, err
		}
		if request.SurfaceID != surface || !strings.Contains(request.Expression, "/*codemcp:connector-surface-trace*/") {
			return nil, errors.New("trace used an unrelated WebView")
		}
		return json.Marshal(SurfaceEvaluateResponse{Value: json.RawMessage(`{"composer_count":1,"temporary_chat":true,"composer_empty":true,"plus_button_count":1}`)})
	}}
	bridge := newWebSurfaceBridge(nil, nil, caller)
	bridge.hosts[session] = &webSurfaceHost{info: desktopprotocol.SessionInfo{Binding: desktopprotocol.SessionBinding{SessionID: session}}}
	bridge.leases[key] = &webSurfaceLease{
		snapshot:  browser.LeaseSnapshot{AgentID: "agent_0123456789abcdef", TabID: string(surface), State: browser.LeaseActive},
		sessionID: session, surfaceID: surface, tab: newRemoteWebSurfaceTab(surface, session, desktopprotocol.SurfaceCapabilities{Evaluate: true}, caller), counted: true,
	}
	tab, found := bridge.Tab(key)
	if !found {
		t.Fatal("existing managed agent tab missing")
	}
	result, err := chatgptweb.TraceManagedSurface(context.Background(), tab, []string{"Example"}, "plus")
	if err != nil || !result.Passed || result.Surface.PlusButtonCount != 1 || called != 1 {
		t.Fatalf("same-surface trace failed: %+v err=%v callback_count=%d", result, err, called)
	}
	if _, found := bridge.Tab("agent_foreign:1"); found {
		t.Fatal("foreign agent acquired another managed surface")
	}
	bridge.leases[key].snapshot.State = browser.LeaseExpired
	if _, found := bridge.Tab(key); found {
		t.Fatal("expired managed agent lease remained traceable")
	}
}
