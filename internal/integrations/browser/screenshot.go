package browser

import (
	"context"
	"errors"
	"fmt"
	"strings"

	"github.com/chromedp/chromedp"
)

// MaxScreenshotPNGBytes is the maximum accepted encoded browser screenshot.
const MaxScreenshotPNGBytes = 24 << 20

// ScreenshotRequest identifies an existing managed lease, never an arbitrary CDP endpoint.
type ScreenshotRequest struct {
	AgentID  string
	TabID    string
	Selector string
	FullPage bool
}

// CaptureScreenshot captures a PNG from the tab already leased to the agent.
// Selector and FullPage are mutually exclusive; selectors use CDP DOM queries,
// not injected page JavaScript.
func (manager *Manager) CaptureScreenshot(ctx context.Context, request ScreenshotRequest) ([]byte, error) {
	if manager == nil {
		return nil, errors.New("browser manager is unavailable")
	}
	if ctx == nil {
		return nil, errors.New("screenshot context is required")
	}
	if strings.TrimSpace(request.AgentID) == "" || strings.TrimSpace(request.TabID) == "" {
		return nil, errors.New("agent and tab identity are required")
	}
	if request.FullPage && request.Selector != "" {
		return nil, errors.New("full-page and element capture cannot be combined")
	}
	if len(request.Selector) > 4096 {
		return nil, errors.New("selector is too long")
	}
	manager.mu.Lock()
	record := manager.leases[request.AgentID]
	if record == nil || record.snapshot.State != LeaseActive || record.snapshot.TabID != request.TabID {
		manager.mu.Unlock()
		return nil, ErrLeaseNotFound
	}
	tab, ok := record.tab.(*chromedpBrowserTab)
	manager.mu.Unlock()
	if !ok {
		return nil, errors.New("leased browser tab does not support CDP screenshots")
	}
	var png []byte
	var action chromedp.Action
	switch {
	case request.Selector != "":
		action = chromedp.Screenshot(request.Selector, &png, chromedp.NodeVisible)
	case request.FullPage:
		action = chromedp.FullScreenshot(&png, 100)
	default:
		action = chromedp.CaptureScreenshot(&png)
	}
	if err := tab.run(ctx, action); err != nil {
		return nil, fmt.Errorf("capture browser screenshot: %w", err)
	}
	if len(png) == 0 || len(png) > MaxScreenshotPNGBytes {
		return nil, fmt.Errorf("browser screenshot PNG size outside allowed range (1..%d bytes)", MaxScreenshotPNGBytes)
	}
	return png, nil
}
