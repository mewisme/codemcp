package desktoptransport

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"image"
	"image/color"
	"image/png"
	"testing"
	"time"

	"go.mewis.me/codemcp/internal/integrations/browser"
	"go.mewis.me/codemcp/internal/runtime/desktopprotocol"
)

type screenshotStubCaller struct {
	session                           desktopprotocol.SessionID
	surface                           desktopprotocol.SurfaceID
	data                              string
	corrupt                           bool
	openCount, chunkCount, closeCount int
}

func (s *screenshotStubCaller) call(_ context.Context, session desktopprotocol.SessionID, name string, payload json.RawMessage) (json.RawMessage, error) {
	if session != s.session {
		return nil, errors.New("callback escaped owning session")
	}
	switch name {
	case SurfaceEvaluateCallback:
		return json.Marshal(SurfaceEvaluateResponse{Value: json.RawMessage(`{"ready":true}`)})
	case SurfaceScreenshotOpenCallback:
		var input surfaceScreenshotOpenRequest
		if err := json.Unmarshal(payload, &input); err != nil || input.SurfaceID != s.surface {
			return nil, errors.New("invalid screenshot open")
		}
		s.openCount++
		return json.Marshal(surfaceScreenshotOpenResponse{CaptureID: "capture_test_12345678", TotalBytes: len(s.data), ChunkSize: webSurfaceScreenshotChunkBytes})
	case SurfaceScreenshotChunkCallback:
		var input surfaceScreenshotChunkRequest
		if err := json.Unmarshal(payload, &input); err != nil || input.SurfaceID != s.surface || input.CaptureID != "capture_test_12345678" {
			return nil, errors.New("invalid screenshot chunk")
		}
		if input.Offset < 0 || input.Offset >= len(s.data) {
			return nil, errors.New("invalid offset")
		}
		end := min(input.Offset+webSurfaceScreenshotChunkBytes, len(s.data))
		if s.corrupt {
			end++
		}
		s.chunkCount++
		return json.Marshal(surfaceScreenshotChunkResponse{Data: s.data[input.Offset:min(end, len(s.data))], NextOffset: end, TotalBytes: len(s.data)})
	case SurfaceScreenshotCloseCallback:
		var input surfaceScreenshotCloseRequest
		if err := json.Unmarshal(payload, &input); err != nil || input.SurfaceID != s.surface || input.CaptureID != "capture_test_12345678" {
			return nil, errors.New("invalid screenshot close")
		}
		s.closeCount++
		return json.RawMessage("{}"), nil
	}
	return nil, errors.New("unexpected callback")
}

func screenshotBridgeFixture(t *testing.T, corrupt bool) (*WebSurfaceBridge, *screenshotStubCaller, []byte) {
	t.Helper()
	img := image.NewRGBA(image.Rect(0, 0, 256, 128))
	var noise uint32 = 12345
	for y := 0; y < 128; y++ {
		for x := 0; x < 256; x++ {
			noise = noise*1664525 + 1013904223
			img.Set(x, y, color.RGBA{R: uint8(noise), G: uint8(noise >> 8), B: uint8(noise >> 16), A: 255})
		}
	}
	var raw bytes.Buffer
	if err := png.Encode(&raw, img); err != nil {
		t.Fatal(err)
	}
	session := desktopprotocol.SessionID("session_screenshot")
	surface := desktopprotocol.SurfaceID("surface_1234567890abcdef")
	caller := &screenshotStubCaller{session: session, surface: surface, data: base64.StdEncoding.EncodeToString(raw.Bytes()), corrupt: corrupt}
	bridge := newWebSurfaceBridge(nil, nil, caller)
	host := &webSurfaceHost{info: desktopprotocol.SessionInfo{Binding: desktopprotocol.SessionBinding{SessionID: session}, Host: desktopprotocol.HostCapabilities{
		ProfileReady: true, Surface: desktopprotocol.SurfaceCapabilities{Navigate: true, Evaluate: true, Close: true},
	}}}
	bridge.hosts[session] = host
	bridge.primary[session] = &webSurfaceLease{
		snapshot:  browser.LeaseSnapshot{TabID: string(surface), State: browser.LeaseActive},
		sessionID: session, surfaceID: surface, tab: newRemoteWebSurfaceTab(surface, session, host.info.Host.Surface, caller), counted: true,
	}
	return bridge, caller, raw.Bytes()
}

func TestDesktopNativeScreenshotChunksAndCleanup(t *testing.T) {
	bridge, caller, want := screenshotBridgeFixture(t, false)
	lease, ok := bridge.ScreenshotLease("primary")
	if !ok || lease.TabID != "primary" {
		t.Fatalf("primary lease=%#v found=%t", lease, ok)
	}
	got, err := bridge.CaptureScreenshot(context.Background(), browser.ScreenshotRequest{AgentID: "primary", TabID: "primary"})
	if err != nil || !bytes.Equal(got, want) {
		t.Fatalf("capture bytes=%d want=%d err=%v", len(got), len(want), err)
	}
	if caller.openCount != 1 || caller.chunkCount < 2 || caller.closeCount != 1 {
		t.Fatalf("callback lifecycle %#v", caller)
	}
}

func TestDesktopDebugScreenshotRequiresExactSessionAndWorkspace(t *testing.T) {
	bridge, caller, want := screenshotBridgeFixture(t, false)
	delete(bridge.primary, caller.session)
	id := "debug_0123456789abcdef"
	now := time.Now().UTC()
	bridge.debug[id] = &debugWebSurfaceLease{
		ownerSession: "trusted-session", workspaceID: "ws_capture",
		sessionID: caller.session, surfaceID: caller.surface,
		tab: newRemoteWebSurfaceTab(caller.surface, caller.session,
			bridge.hosts[caller.session].info.Host.Surface, caller),
		openedAt: now, expiresAt: now.Add(debugSurfaceIdleTTL),
	}
	t.Cleanup(func() {
		bridge.mu.Lock()
		if record := bridge.debug[id]; record != nil && record.timer != nil {
			record.timer.Stop()
		}
		bridge.mu.Unlock()
	})
	for _, tc := range []struct{ workspace, owner string }{
		{"ws_other", "trusted-session"},
		{"ws_capture", "other-session"},
	} {
		if _, err := bridge.CaptureDebugScreenshot(t.Context(), id, tc.workspace, tc.owner, "", false); err == nil {
			t.Fatalf("foreign debug screenshot session was accepted: %+v", tc)
		}
	}
	if caller.openCount != 0 {
		t.Fatal("foreign caller reached native screenshot callback")
	}
	image, err := bridge.CaptureDebugScreenshot(t.Context(), id, "ws_capture", "trusted-session", "", false)
	if err != nil || !bytes.Equal(image, want) || caller.openCount != 1 || caller.closeCount != 1 {
		t.Fatalf("owned debug screenshot failed: length=%d open=%d close=%d err=%v",
			len(image), caller.openCount, caller.closeCount, err)
	}
}

func TestDesktopNativeScreenshotRejectsForeignSurfaceAndWrongChunk(t *testing.T) {
	bridge, caller, _ := screenshotBridgeFixture(t, false)
	if _, err := bridge.CaptureScreenshot(context.Background(), browser.ScreenshotRequest{AgentID: "primary", TabID: "surface_foreign"}); err == nil {
		t.Fatal("foreign surface accepted")
	}
	if _, err := bridge.CaptureWebSurfaceScreenshot(context.Background(), WebSurfaceScreenshotRequest{AgentResourceKey: "agent_foreign", SurfaceID: string(caller.surface)}); err == nil {
		t.Fatal("foreign agent accepted")
	}
	caller.corrupt = true
	if _, err := bridge.CaptureScreenshot(context.Background(), browser.ScreenshotRequest{AgentID: "primary", TabID: "primary"}); err == nil {
		t.Fatal("malformed chunk accepted")
	}
	if caller.closeCount != 1 {
		t.Fatalf("close not attempted on corrupt screenshot: %d", caller.closeCount)
	}
}

func TestDesktopPrimaryScreenshotAmbiguityFailsClosed(t *testing.T) {
	bridge, _, _ := screenshotBridgeFixture(t, false)
	other := desktopprotocol.SessionID("session_other")
	bridge.hosts[other] = &webSurfaceHost{info: desktopprotocol.SessionInfo{Binding: desktopprotocol.SessionBinding{SessionID: other}}}
	bridge.primary[other] = &webSurfaceLease{snapshot: browser.LeaseSnapshot{State: browser.LeaseActive}}
	if _, ok := bridge.ScreenshotLease("primary"); ok {
		t.Fatal("ambiguous primary screenshot exposed")
	}
	if _, err := bridge.CaptureScreenshot(context.Background(), browser.ScreenshotRequest{AgentID: "primary", TabID: "primary"}); err == nil {
		t.Fatal("ambiguous primary screenshot captured")
	}
}
