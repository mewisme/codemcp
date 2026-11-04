package application

import (
	"context"
	"errors"

	"go.mewis.me/codemcp/internal/integrations/browser"
	"go.mewis.me/codemcp/internal/integrations/chatgptweb"
)

func (service *ChatGPTWebService) QueryAgentWebViewDebug(ctx context.Context, resourceKey, tabID string, action chatgptweb.DebugAction) (chatgptweb.DebugActionResult, error) {
	if service == nil || (action.Kind != "inspect" && action.Kind != "wait" && action.Kind != "events") {
		return chatgptweb.DebugActionResult{}, errors.New("agent WebView debug attach is read-only")
	}
	var tab browser.BrowserTab
	var lease browser.LeaseSnapshot
	var found bool
	if desktop := service.desktop(); desktop != nil {
		if lease, found = desktop.Lease(resourceKey); found {
			tab, found = desktop.Tab(resourceKey)
		}
	}
	if tab == nil {
		service.browserMu.Lock()
		manager := service.OwnedManager
		service.browserMu.Unlock()
		if manager != nil {
			if lease, found = manager.Lease(resourceKey); found {
				tab, found = manager.Tab(resourceKey)
			}
		}
	}
	if !found || tab == nil || lease.State != browser.LeaseActive || lease.TabID != tabID || tab.ID() != tabID {
		return chatgptweb.DebugActionResult{}, errors.New("active leased managed agent surface is unavailable")
	}
	return chatgptweb.RunDebugAction(ctx, tab, action)
}

func (service *ChatGPTWebService) debugRuntime() (chatgptweb.DebugRuntime, error) {
	if service == nil {
		return nil, errors.New("chatgpt web service is unavailable")
	}
	runtime, ok := service.desktop().(chatgptweb.DebugRuntime)
	if !ok || runtime == nil {
		return nil, errors.New("desktop WebView debug runtime is unavailable")
	}
	return runtime, nil
}

func (service *ChatGPTWebService) OpenWebViewDebug(ctx context.Context, workspaceID, ownerSession string) (chatgptweb.DebugSession, error) {
	runtime, err := service.debugRuntime()
	if err != nil {
		return chatgptweb.DebugSession{}, err
	}
	return runtime.OpenDebug(ctx, workspaceID, ownerSession)
}

func (service *ChatGPTWebService) CloseWebViewDebug(ctx context.Context, id, workspaceID, ownerSession string) error {
	runtime, err := service.debugRuntime()
	if err != nil {
		return err
	}
	return runtime.CloseDebug(ctx, id, workspaceID, ownerSession)
}

func (service *ChatGPTWebService) RunWebViewDebug(ctx context.Context, id, workspaceID, ownerSession string, action chatgptweb.DebugAction) (chatgptweb.DebugSession, chatgptweb.DebugActionResult, error) {
	runtime, err := service.debugRuntime()
	if err != nil {
		return chatgptweb.DebugSession{}, chatgptweb.DebugActionResult{}, err
	}
	var result chatgptweb.DebugActionResult
	session, err := runtime.RunDebug(ctx, id, workspaceID, ownerSession, func(ctx context.Context, tab browser.BrowserTab) error {
		var runErr error
		result, runErr = chatgptweb.RunDebugAction(ctx, tab, action)
		return runErr
	})
	return session, result, err
}

func (service *ChatGPTWebService) CaptureWebViewDebug(ctx context.Context, id, workspaceID, ownerSession, selector string, fullPage bool) ([]byte, error) {
	runtime, err := service.debugRuntime()
	if err != nil {
		return nil, err
	}
	capturer, ok := runtime.(interface {
		CaptureDebugScreenshot(context.Context, string, string, string, string, bool) ([]byte, error)
	})
	if !ok {
		return nil, errors.New("native Desktop debug screenshot is unavailable")
	}
	return capturer.CaptureDebugScreenshot(ctx, id, workspaceID, ownerSession, selector, fullPage)
}
