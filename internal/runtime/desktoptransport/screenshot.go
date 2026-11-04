package desktoptransport

import (
	"bytes"
	"context"
	"encoding/base64"
	"errors"
	"fmt"
	"image/png"
	"time"

	"go.mewis.me/codemcp/internal/integrations/browser"
	"go.mewis.me/codemcp/internal/runtime/desktopprotocol"
)

// The native WebSurface host keeps PNG bytes within its owning Desktop session.
// Callbacks transfer only bounded PNG chunks; no large payload enters the control channel.
const (
	SurfaceScreenshotOpenCallback  = "surface.screenshot.open"
	SurfaceScreenshotChunkCallback = "surface.screenshot.chunk"
	SurfaceScreenshotCloseCallback = "surface.screenshot.close"
	webSurfaceScreenshotMaxBytes   = 24 * 1024 * 1024
	webSurfaceScreenshotMaxBase64  = 32 * 1024 * 1024
	webSurfaceScreenshotChunkBytes = 16 * 1024
)

type WebSurfaceScreenshotRequest struct {
	AgentResourceKey  string
	SurfaceID         string
	Selector          string
	FullPage          bool
	Primary           bool
	DebugSessionID    string
	DebugWorkspaceID  string
	DebugOwnerSession string
}

func (bridge *WebSurfaceBridge) ScreenshotLease(agentResourceKey string) (browser.LeaseSnapshot, bool) {
	if agentResourceKey == "primary" {
		return bridge.PrimaryScreenshotLease()
	}
	return bridge.Lease(agentResourceKey)
}

// CaptureScreenshot is the same owned-lease facade as Chromium Manager's
// screenshot API. The application chooses the active provider; an MCP client
// can never select a Desktop session or arbitrary WebView label.
func (bridge *WebSurfaceBridge) CaptureScreenshot(ctx context.Context, request browser.ScreenshotRequest) ([]byte, error) {
	if request.AgentID == "primary" {
		if request.TabID != "primary" {
			return nil, errors.New("primary screenshot target ID is required")
		}
		return bridge.CaptureWebSurfaceScreenshot(ctx, WebSurfaceScreenshotRequest{
			Primary: true, SurfaceID: "primary", Selector: request.Selector, FullPage: request.FullPage,
		})
	}
	return bridge.CaptureWebSurfaceScreenshot(ctx, WebSurfaceScreenshotRequest{
		AgentResourceKey: request.AgentID, SurfaceID: request.TabID,
		Selector: request.Selector, FullPage: request.FullPage,
	})
}

type surfaceScreenshotOpenRequest struct {
	SurfaceID desktopprotocol.SurfaceID `json:"surface_id"`
	Selector  string                    `json:"selector,omitempty"`
	FullPage  bool                      `json:"full_page,omitempty"`
}
type surfaceScreenshotOpenResponse struct {
	CaptureID  string `json:"capture_id"`
	TotalBytes int    `json:"total_bytes"`
	ChunkSize  int    `json:"chunk_size"`
}
type surfaceScreenshotChunkRequest struct {
	SurfaceID desktopprotocol.SurfaceID `json:"surface_id"`
	CaptureID string                    `json:"capture_id"`
	Offset    int                       `json:"offset"`
}
type surfaceScreenshotChunkResponse struct {
	Data       string `json:"data"`
	NextOffset int    `json:"next_offset"`
	TotalBytes int    `json:"total_bytes"`
}
type surfaceScreenshotCloseRequest struct {
	SurfaceID desktopprotocol.SurfaceID `json:"surface_id"`
	CaptureID string                    `json:"capture_id"`
}

func (bridge *WebSurfaceBridge) PrimaryScreenshotLease() (browser.LeaseSnapshot, bool) {
	if bridge == nil {
		return browser.LeaseSnapshot{}, false
	}
	bridge.mu.Lock()
	lease := bridge.onlyPrimaryScreenshotLeaseLocked()
	bridge.mu.Unlock()
	if lease == nil || lease.tab == nil || lease.tab.ensureOpen() != nil {
		return browser.LeaseSnapshot{}, false
	}
	snapshot := lease.snapshot
	snapshot.TabID = "primary"
	return snapshot, true
}

// A generic MCP caller does not identify a particular Desktop host session.
// When several primary WebViews exist, refuse rather than capture an
// unpredictable logged-in user's conversation.
func (bridge *WebSurfaceBridge) onlyPrimaryScreenshotLeaseLocked() *webSurfaceLease {
	var selected *webSurfaceLease
	for session, lease := range bridge.primary {
		if lease == nil || bridge.hosts[session] == nil || lease.snapshot.State != browser.LeaseActive {
			continue
		}
		if selected != nil {
			return nil
		}
		selected = lease
	}
	return selected
}

// CaptureWebSurfaceScreenshot enforces the lifetime of a server-owned
// session/surface lease and does not permit caller-chosen Desktop session IDs.
func (bridge *WebSurfaceBridge) CaptureWebSurfaceScreenshot(ctx context.Context, request WebSurfaceScreenshotRequest) ([]byte, error) {
	if bridge == nil || bridge.caller == nil {
		return nil, ErrWebSurfaceHostUnavailable
	}
	if ctx == nil {
		return nil, errors.New("screenshot context is required")
	}
	if request.FullPage && request.Selector != "" {
		return nil, errors.New("full-page and selector cannot be combined")
	}
	if len(request.Selector) > 4096 {
		return nil, errors.New("CSS selector exceeds size limit")
	}
	if !request.Primary && request.AgentResourceKey == "" && request.DebugSessionID == "" {
		return nil, errors.New("managed agent screenshot lease is required")
	}
	if request.Primary && (request.AgentResourceKey != "" || request.DebugSessionID != "") ||
		request.DebugSessionID != "" && request.AgentResourceKey != "" {
		return nil, errors.New("primary screenshot cannot reference an agent resource")
	}

	var session desktopprotocol.SessionID
	var surface desktopprotocol.SurfaceID
	var original *webSurfaceLease
	var originalDebug *debugWebSurfaceLease
	bridge.mu.Lock()
	if bridge.closed {
		bridge.mu.Unlock()
		return nil, ErrWebSurfaceHostUnavailable
	}
	if request.DebugSessionID != "" {
		originalDebug = bridge.debug[request.DebugSessionID]
		if originalDebug == nil || originalDebug.workspaceID != request.DebugWorkspaceID ||
			originalDebug.ownerSession != request.DebugOwnerSession ||
			originalDebug.tab == nil || bridge.hosts[originalDebug.sessionID] == nil ||
			!bridge.now().Before(originalDebug.expiresAt) ||
			request.SurfaceID != string(originalDebug.surfaceID) {
			bridge.mu.Unlock()
			return nil, errors.New("debug screenshot session is unavailable or belongs to another caller")
		}
		session, surface = originalDebug.sessionID, originalDebug.surfaceID
	} else if request.Primary {
		original = bridge.onlyPrimaryScreenshotLeaseLocked()
	} else {
		original = bridge.leases[request.AgentResourceKey]
	}
	if request.DebugSessionID == "" && (original == nil || original.tab == nil || !original.counted ||
		original.snapshot.State != browser.LeaseActive ||
		bridge.hosts[original.sessionID] == nil) {
		bridge.mu.Unlock()
		return nil, errors.New("requested Desktop screenshot WebSurface is unavailable")
	}
	if request.DebugSessionID != "" {
		// The debug lease has already been validated independently.
	} else if request.Primary {
		if request.SurfaceID != "" && request.SurfaceID != "primary" && request.SurfaceID != string(original.surfaceID) {
			bridge.mu.Unlock()
			return nil, errors.New("primary surface ID does not match active Desktop session")
		}
	} else if request.SurfaceID != string(original.surfaceID) {
		bridge.mu.Unlock()
		return nil, errors.New("surface ID does not match managed agent lease")
	}
	if request.DebugSessionID == "" {
		session, surface = original.sessionID, original.surfaceID
	}
	bridge.mu.Unlock()

	captureCtx, cancel := context.WithTimeout(ctx, 85*time.Second)
	defer cancel()
	open, err := marshalWebSurfacePayload(surfaceScreenshotOpenRequest{SurfaceID: surface, Selector: request.Selector, FullPage: request.FullPage})
	if err != nil {
		return nil, err
	}
	response, err := bridge.caller.call(captureCtx, session, SurfaceScreenshotOpenCallback, open)
	if err != nil {
		return nil, fmt.Errorf("native WebSurface screenshot open: %w", err)
	}
	var meta surfaceScreenshotOpenResponse
	if err := decodeWebSurfaceResponse(response, &meta); err != nil {
		return nil, err
	}
	if len(meta.CaptureID) < 8 || len(meta.CaptureID) > 128 ||
		meta.TotalBytes <= 0 || meta.TotalBytes > webSurfaceScreenshotMaxBase64 ||
		meta.TotalBytes%4 != 0 ||
		meta.ChunkSize <= 0 || meta.ChunkSize > webSurfaceScreenshotChunkBytes ||
		meta.ChunkSize%4 != 0 {
		return nil, errors.New("invalid native WebSurface screenshot metadata")
	}
	defer func() {
		closeCtx, closeCancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer closeCancel()
		payload, marshalErr := marshalWebSurfacePayload(surfaceScreenshotCloseRequest{SurfaceID: surface, CaptureID: meta.CaptureID})
		if marshalErr == nil {
			_, _ = bridge.caller.call(closeCtx, session, SurfaceScreenshotCloseCallback, payload)
		}
	}()
	out := make([]byte, 0, meta.TotalBytes)
	for offset := 0; offset < meta.TotalBytes; {
		if err := captureCtx.Err(); err != nil {
			return nil, err
		}
		payload, err := marshalWebSurfacePayload(surfaceScreenshotChunkRequest{SurfaceID: surface, CaptureID: meta.CaptureID, Offset: offset})
		if err != nil {
			return nil, err
		}
		chunkPayload, err := bridge.caller.call(captureCtx, session, SurfaceScreenshotChunkCallback, payload)
		if err != nil {
			return nil, fmt.Errorf("native WebSurface screenshot chunk: %w", err)
		}
		var chunk surfaceScreenshotChunkResponse
		if err := decodeWebSurfaceResponse(chunkPayload, &chunk); err != nil {
			return nil, err
		}
		count := chunk.NextOffset - offset
		if chunk.TotalBytes != meta.TotalBytes || count < 1 || count > meta.ChunkSize ||
			chunk.NextOffset > meta.TotalBytes || len(chunk.Data) > meta.ChunkSize {
			return nil, errors.New("invalid native WebSurface screenshot chunk offsets")
		}
		if len(chunk.Data) != count {
			return nil, errors.New("invalid native WebSurface screenshot chunk encoding")
		}
		out = append(out, chunk.Data...)
		offset = chunk.NextOffset
	}
	decoded := make([]byte, base64.StdEncoding.DecodedLen(len(out)))
	size, err := base64.StdEncoding.Decode(decoded, out)
	if err != nil || size <= 0 || size > webSurfaceScreenshotMaxBytes {
		return nil, errors.New("invalid or oversized native WebSurface screenshot base64")
	}
	out = decoded[:size]
	if !bytes.HasPrefix(out, []byte("\x89PNG\r\n\x1a\n")) {
		return nil, errors.New("native WebSurface screenshot returned invalid PNG bytes")
	}
	config, err := png.DecodeConfig(bytes.NewReader(out))
	if err != nil || config.Width < 1 || config.Height < 1 || int64(config.Width)*int64(config.Height) > 32_000_000 {
		return nil, errors.New("native WebSurface screenshot dimensions are invalid")
	}
	// Check lease again after potentially slow asynchronous CDP / chunk transfer.
	bridge.mu.Lock()
	var current *webSurfaceLease
	if request.DebugSessionID != "" {
		valid := !bridge.closed && bridge.debug[request.DebugSessionID] == originalDebug &&
			bridge.hosts[session] != nil && originalDebug.workspaceID == request.DebugWorkspaceID &&
			originalDebug.ownerSession == request.DebugOwnerSession
		bridge.mu.Unlock()
		if !valid {
			return nil, errors.New("debug screenshot lease expired during capture")
		}
		return out, nil
	} else if request.Primary {
		current = bridge.primary[session]
	} else {
		current = bridge.leases[request.AgentResourceKey]
	}
	valid := !bridge.closed && current == original && current != nil &&
		bridge.hosts[session] != nil && original.snapshot.State == browser.LeaseActive
	bridge.mu.Unlock()
	if !valid {
		return nil, errors.New("native WebSurface screenshot lease expired during capture")
	}
	return out, nil
}
