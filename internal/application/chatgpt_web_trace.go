package application

import (
	"context"
	"errors"
	"fmt"

	"go.mewis.me/codemcp/internal/integrations/browser"
	"go.mewis.me/codemcp/internal/integrations/chatgptweb"
)

func (service *ChatGPTWebService) TraceAgentWebView(ctx context.Context, resourceKey, tabID, suite string) (chatgptweb.ManagedSurfaceTrace, error) {
	if service == nil {
		return chatgptweb.ManagedSurfaceTrace{}, errors.New("chatgpt web runtime is unavailable")
	}
	var tab browser.BrowserTab
	var lease browser.LeaseSnapshot
	var found bool
	if desktop := service.desktop(); desktop != nil {
		if lease, found = desktop.Lease(resourceKey); found {
			tab, found = desktop.Tab(resourceKey)
			if !found {
				return chatgptweb.ManagedSurfaceTrace{}, errors.New("desktop managed surface is no longer available")
			}
		}
	}
	if tab == nil {
		service.browserMu.Lock()
		manager := service.OwnedManager
		service.browserMu.Unlock()
		if manager != nil {
			lease, found = manager.Lease(resourceKey)
			if found {
				tab, found = manager.Tab(resourceKey)
			}
		}
	}
	if !found || tab == nil || lease.State != browser.LeaseActive || lease.TabID != tabID || tab.ID() != tabID {
		return chatgptweb.ManagedSurfaceTrace{}, errors.New("active owned managed WebView lease is required; use the separate C# harness only when a Desktop-managed surface is unavailable")
	}
	configured := []string(nil)
	if service.LoadConfig != nil {
		cfg, err := service.LoadConfig()
		if err != nil {
			return chatgptweb.ManagedSurfaceTrace{}, fmt.Errorf("load configured connector names: %w", err)
		}
		configured = cfg.Integrations.ChatGPTWeb.ConnectorName
	}
	return chatgptweb.TraceManagedSurface(ctx, tab, configured, suite)
}
