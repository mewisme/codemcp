package tools

import (
	"context"
	"errors"
	"sync"

	"go.mewis.me/codemcp/internal/integrations/browser"
)

// BrowserScreenshotProvider captures only tabs already leased by CodeMCP.
// Arbitrary CDP endpoints are never accepted through this interface.
type BrowserScreenshotProvider interface {
	CaptureScreenshot(context.Context, browser.ScreenshotRequest) ([]byte, error)
	ScreenshotLease(string) (browser.LeaseSnapshot, bool)
}

type browserScreenshotSlot struct {
	mu       sync.RWMutex
	provider BrowserScreenshotProvider
}

func (r *Runtime) SetBrowserScreenshotProvider(provider BrowserScreenshotProvider) {
	if r == nil {
		return
	}
	r.browserScreenshots.mu.Lock()
	r.browserScreenshots.provider = provider
	r.browserScreenshots.mu.Unlock()
}

func (r *Runtime) browserScreenshotProvider() (BrowserScreenshotProvider, error) {
	if r == nil {
		return nil, errors.New("browser screenshot runtime is unavailable")
	}
	r.browserScreenshots.mu.RLock()
	provider := r.browserScreenshots.provider
	r.browserScreenshots.mu.RUnlock()
	if provider == nil {
		return nil, errors.New("CodeMCP-managed browser screenshot host is unavailable")
	}
	return provider, nil
}
