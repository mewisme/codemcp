package desktoptransport

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"sync"
	"time"

	"go.mewis.me/codemcp/internal/idgen"
	"go.mewis.me/codemcp/internal/integrations/browser"
	"go.mewis.me/codemcp/internal/integrations/chatgptweb"
	"go.mewis.me/codemcp/internal/runtime/desktopprotocol"
)

const (
	debugSurfaceIdleTTL  = 10 * time.Minute
	debugSurfaceMaxAge   = 30 * time.Minute
	debugSurfaceCapacity = 1
	debugTemporaryURL    = "https://chatgpt.com/?temporary-chat=true"
)

type debugWebSurfaceLease struct {
	mu           sync.Mutex
	ownerSession string
	workspaceID  string
	sessionID    desktopprotocol.SessionID
	surfaceID    desktopprotocol.SurfaceID
	tab          *RemoteWebSurfaceTab
	openedAt     time.Time
	expiresAt    time.Time
	timer        *time.Timer
	timerGen     uint64
	associated   bool
}

func (bridge *WebSurfaceBridge) OpenDebug(ctx context.Context, workspaceID, ownerSession string) (chatgptweb.DebugSession, error) {
	if bridge == nil || bridge.caller == nil {
		return chatgptweb.DebugSession{}, ErrWebSurfaceHostUnavailable
	}
	if strings.TrimSpace(workspaceID) == "" || strings.TrimSpace(ownerSession) == "" {
		return chatgptweb.DebugSession{}, errors.New("debug session requires workspace and trusted caller session")
	}
	if ctx == nil {
		ctx = context.Background()
	}
	if err := ctx.Err(); err != nil {
		return chatgptweb.DebugSession{}, err
	}
	bridge.mu.Lock()
	if bridge.closed {
		bridge.mu.Unlock()
		return chatgptweb.DebugSession{}, ErrWebSurfaceHostUnavailable
	}
	if len(bridge.debug) >= debugSurfaceCapacity {
		bridge.mu.Unlock()
		return chatgptweb.DebugSession{}, errors.New("managed WebView debug session capacity reached")
	}
	host, hostErr := bridge.selectDebugHostLocked()
	if hostErr != nil {
		bridge.mu.Unlock()
		return chatgptweb.DebugSession{}, hostErr
	}
	key := idgen.Must("debug", 8)
	surfaceID := desktopprotocol.SurfaceID(idgen.Must("surface", 8))
	now := bridge.now().UTC()
	record := &debugWebSurfaceLease{
		ownerSession: ownerSession, workspaceID: workspaceID,
		sessionID: host.info.Binding.SessionID, surfaceID: surfaceID,
		tab:      newRemoteWebSurfaceTab(surfaceID, host.info.Binding.SessionID, host.info.Host.Surface, bridge.caller),
		openedAt: now, expiresAt: now.Add(debugSurfaceIdleTTL),
	}
	bridge.debug[key] = record
	host.used++
	bridge.mu.Unlock()

	rollback := func(err error) (chatgptweb.DebugSession, error) {
		closeCtx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		_ = bridge.closeDebug(closeCtx, key, workspaceID, ownerSession, true)
		return chatgptweb.DebugSession{}, err
	}
	payload, err := marshalWebSurfacePayload(SurfaceCreateRequest{
		SurfaceID: surfaceID, Owner: AgentSurfaceOwnerDebugSession, WorkspaceID: workspaceID,
	})
	if err != nil {
		return rollback(err)
	}
	responsePayload, err := bridge.caller.call(ctx, record.sessionID, SurfaceCreateCallback, payload)
	if err != nil {
		return rollback(err)
	}
	var created SurfaceCreateResponse
	if err := decodeWebSurfaceResponse(responsePayload, &created); err != nil || !created.Created {
		if err == nil {
			err = errors.New("desktop did not confirm debug surface creation")
		}
		return rollback(err)
	}
	if err := record.tab.Navigate(ctx, debugTemporaryURL); err != nil {
		return rollback(fmt.Errorf("navigate debug Temporary Chat: %w", err))
	}
	if err := chatgptweb.WaitForDebugTemporaryChat(ctx, record.tab); err != nil {
		return rollback(err)
	}
	bridge.mu.Lock()
	if bridge.closed || bridge.debug[key] != record || bridge.hosts[record.sessionID] == nil {
		bridge.mu.Unlock()
		return rollback(ErrWebSurfaceHostUnavailable)
	}
	if bridge.associations != nil {
		if _, err := bridge.associations.AcquireDebug(surfaceID, workspaceID); err != nil {
			bridge.mu.Unlock()
			return rollback(err)
		}
		record.associated = true
	}
	bridge.resetDebugTimerLocked(key, record)
	info := bridge.debugSnapshotLocked(key, record)
	bridge.mu.Unlock()
	return info, nil
}

func (bridge *WebSurfaceBridge) selectDebugHostLocked() (*webSurfaceHost, error) {
	var preferred *webSurfaceHost
	var candidate *webSurfaceHost
	var primaryCount, readyCount int
	for sessionID, host := range bridge.hosts {
		if host == nil || !host.info.Host.ProfileReady || !host.info.Host.Surface.SupportsManagedChatGPT() {
			continue
		}
		readyCount++
		candidate = host
		if bridge.primary[sessionID] != nil {
			primaryCount++
			preferred = host
		}
	}
	if primaryCount > 1 || primaryCount == 0 && readyCount > 1 {
		return nil, errors.New("multiple Desktop ChatGPT profiles are available; debug host selection is ambiguous")
	}
	if primaryCount == 0 {
		preferred = candidate
	}
	if preferred == nil {
		return nil, ErrWebSurfaceHostUnavailable
	}
	if preferred.used >= preferred.info.Host.MaxSurfaces {
		return nil, browser.ErrCapacity
	}
	return preferred, nil
}

func (bridge *WebSurfaceBridge) debugSnapshotLocked(id string, record *debugWebSurfaceLease) chatgptweb.DebugSession {
	return chatgptweb.DebugSession{
		ID: id, WorkspaceID: record.workspaceID, SurfaceID: string(record.surfaceID), ExpiresAt: record.expiresAt,
	}
}

func (bridge *WebSurfaceBridge) resetDebugTimerLocked(id string, record *debugWebSurfaceLease) {
	if record.timer != nil {
		record.timer.Stop()
	}
	record.timerGen++
	generation := record.timerGen
	now := bridge.now().UTC()
	record.expiresAt = now.Add(debugSurfaceIdleTTL)
	if maximum := record.openedAt.Add(debugSurfaceMaxAge); record.expiresAt.After(maximum) {
		record.expiresAt = maximum
	}
	delay := record.expiresAt.Sub(now)
	if delay < 0 {
		delay = 0
	}
	record.timer = time.AfterFunc(delay, func() {
		_ = bridge.closeDebugWithGeneration(id, record.workspaceID, record.ownerSession, true, generation)
	})
}

func (bridge *WebSurfaceBridge) RunDebug(ctx context.Context, id, workspaceID, ownerSession string, fn func(context.Context, browser.BrowserTab) error) (chatgptweb.DebugSession, error) {
	if bridge == nil || fn == nil {
		return chatgptweb.DebugSession{}, errors.New("debug runtime is unavailable")
	}
	if ctx == nil {
		ctx = context.Background()
	}
	bridge.mu.Lock()
	record := bridge.debug[id]
	bridge.mu.Unlock()
	if record == nil {
		return chatgptweb.DebugSession{}, errors.New("debug session is unavailable or expired")
	}
	record.mu.Lock()
	defer record.mu.Unlock()
	bridge.mu.Lock()
	if bridge.closed || bridge.debug[id] != record || record.workspaceID != workspaceID || record.ownerSession != ownerSession {
		bridge.mu.Unlock()
		return chatgptweb.DebugSession{}, errors.New("debug session ownership or runtime lease was rejected")
	}
	if !bridge.now().Before(record.expiresAt) {
		bridge.mu.Unlock()
		return chatgptweb.DebugSession{}, errors.New("debug session expired")
	}
	bridge.resetDebugTimerLocked(id, record)
	info := bridge.debugSnapshotLocked(id, record)
	bridge.mu.Unlock()
	if err := chatgptweb.VerifyDebugTemporaryChat(ctx, record.tab); err != nil {
		return chatgptweb.DebugSession{}, err
	}
	if err := fn(ctx, record.tab); err != nil {
		return info, err
	}
	if err := chatgptweb.VerifyDebugTemporaryChat(ctx, record.tab); err != nil {
		return chatgptweb.DebugSession{}, err
	}
	if err := ctx.Err(); err != nil {
		return chatgptweb.DebugSession{}, err
	}
	bridge.mu.Lock()
	valid := !bridge.closed && bridge.debug[id] == record &&
		bridge.hosts[record.sessionID] != nil && bridge.now().Before(record.expiresAt)
	bridge.mu.Unlock()
	if !valid {
		return chatgptweb.DebugSession{}, errors.New("debug session was released during execution")
	}
	return info, nil
}

func (bridge *WebSurfaceBridge) CloseDebug(ctx context.Context, id, workspaceID, ownerSession string) error {
	return bridge.closeDebug(ctx, id, workspaceID, ownerSession, false)
}

func (bridge *WebSurfaceBridge) closeDebug(ctx context.Context, id, workspaceID, ownerSession string, expired bool) error {
	return bridge.closeDebugWithGeneration(id, workspaceID, ownerSession, expired, 0)
}

func (bridge *WebSurfaceBridge) closeDebugWithGeneration(id, workspaceID, ownerSession string, expired bool, generation uint64) error {
	if bridge == nil {
		return ErrWebSurfaceHostUnavailable
	}
	bridge.mu.Lock()
	record := bridge.debug[id]
	bridge.mu.Unlock()
	if record == nil {
		return errors.New("debug session is unavailable")
	}
	record.mu.Lock()
	defer record.mu.Unlock()
	bridge.mu.Lock()
	if bridge.debug[id] != record || record.workspaceID != workspaceID || record.ownerSession != ownerSession {
		bridge.mu.Unlock()
		return errors.New("debug session ownership was rejected")
	}
	if generation != 0 && (record.timerGen != generation || bridge.now().Before(record.expiresAt)) {
		bridge.mu.Unlock()
		return nil
	}
	delete(bridge.debug, id)
	if record.timer != nil {
		record.timer.Stop()
		record.timer = nil
	}
	if host := bridge.hosts[record.sessionID]; host != nil && host.used > 0 {
		host.used--
	}
	associated := record.associated
	record.associated = false
	bridge.mu.Unlock()
	closeCtx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	closeErr := record.tab.Close(closeCtx)
	if associated && bridge.associations != nil {
		if expired {
			_, _ = bridge.associations.Fail(record.surfaceID, "debug_session_expired")
		} else {
			_, _ = bridge.associations.Release(record.surfaceID)
		}
	}
	return closeErr
}

var _ chatgptweb.DebugRuntime = (*WebSurfaceBridge)(nil)

func (bridge *WebSurfaceBridge) CaptureDebugScreenshot(ctx context.Context, id, workspaceID, ownerSession, selector string, fullPage bool) ([]byte, error) {
	var captured []byte
	_, err := bridge.RunDebug(ctx, id, workspaceID, ownerSession, func(ctx context.Context, tab browser.BrowserTab) error {
		var err error
		captured, err = bridge.CaptureWebSurfaceScreenshot(ctx, WebSurfaceScreenshotRequest{
			DebugSessionID: id, DebugWorkspaceID: workspaceID, DebugOwnerSession: ownerSession,
			SurfaceID: tab.ID(), Selector: selector, FullPage: fullPage,
		})
		return err
	})
	return captured, err
}
