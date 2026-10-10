package application

import (
	"context"
	"errors"

	"go.mewis.me/codemcp/internal/integrations/browser"
)

type nativeScreenshotProvider interface {
	ScreenshotLease(string) (browser.LeaseSnapshot, bool)
	CaptureScreenshot(context.Context, browser.ScreenshotRequest) ([]byte, error)
}

// ScreenshotLease resolves a browser tab through the current owned manager.
// The caller must separately verify managed-agent and workspace ownership.
func (service *ChatGPTWebService) ScreenshotLease(agentResourceKey string) (browser.LeaseSnapshot, bool) {
	if service == nil {
		return browser.LeaseSnapshot{}, false
	}
	if desktop, ok := service.desktop().(nativeScreenshotProvider); ok {
		if lease, found := desktop.ScreenshotLease(agentResourceKey); found {
			return lease, true
		}
	}
	service.browserMu.Lock()
	manager, ok := service.OwnedManager.(*browser.Manager)
	service.browserMu.Unlock()
	if !ok || manager == nil {
		return browser.LeaseSnapshot{}, false
	}
	return manager.Lease(agentResourceKey)
}

func (service *ChatGPTWebService) CaptureScreenshot(ctx context.Context, req browser.ScreenshotRequest) ([]byte, error) {
	if service == nil {
		return nil, errors.New("browser screenshot host unavailable")
	}
	if desktop, ok := service.desktop().(nativeScreenshotProvider); ok {
		if lease, found := desktop.ScreenshotLease(req.AgentID); found && lease.TabID == req.TabID {
			return desktop.CaptureScreenshot(ctx, req)
		}
	}
	service.browserMu.Lock()
	manager, ok := service.OwnedManager.(*browser.Manager)
	service.browserMu.Unlock()
	if !ok || manager == nil {
		return nil, errors.New("only CodeMCP-owned Chromium tabs support CDP screenshot capture")
	}
	return manager.CaptureScreenshot(ctx, req)
}
