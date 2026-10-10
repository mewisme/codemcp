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

// ScreenshotAssetPublisher is invoked only after capture approval and image
// encoding have completed. Failures must not discard the captured MCP image.
type ScreenshotAssetPublisher func(context.Context, string, string, []byte, string) error

type screenshotAssetSlot struct {
	mu        sync.RWMutex
	publisher ScreenshotAssetPublisher
}

func (r *Runtime) SetScreenshotAssetPublisher(publisher ScreenshotAssetPublisher) {
	if r == nil {
		return
	}
	r.screenshotAssets.mu.Lock()
	r.screenshotAssets.publisher = publisher
	r.screenshotAssets.mu.Unlock()
}

func (r *Runtime) screenshotAssetPublisher() ScreenshotAssetPublisher {
	if r == nil {
		return nil
	}
	r.screenshotAssets.mu.RLock()
	defer r.screenshotAssets.mu.RUnlock()
	return r.screenshotAssets.publisher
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
