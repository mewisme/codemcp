package tools

import (
	"context"
	"errors"
	"fmt"
	"strings"

	managedagent "go.mewis.me/codemcp/internal/agent"
	"go.mewis.me/codemcp/internal/integrations/browser"
	"go.mewis.me/codemcp/internal/integrations/chatgptweb"
	"go.mewis.me/codemcp/internal/runtime/screenshot"
)

func screenshotBrowserTargets(ctx context.Context, runtime *Runtime, workspaceID, target string) ([]screenshot.Target, error) {
	provider, err := runtime.browserScreenshotProvider()
	if err != nil {
		return nil, err
	}
	controller, err := managedAgentMCPController(ctx, runtime, true)
	if err != nil {
		return nil, err
	}
	items, err := runtime.Agents.List(ctx, controller)
	if err != nil {
		return nil, err
	}
	out := make([]screenshot.Target, 0, len(items))
	if target == "webview" {
		if lease, found := provider.ScreenshotLease("primary"); found && lease.State == browser.LeaseActive {
			out = append(out, screenshot.Target{ID: "primary", Name: "Desktop primary ChatGPT WebView", Kind: target})
		}
	}
	for _, item := range items {
		if item.WorkspaceID != workspaceID || item.Backend != chatgptweb.AgentBackendID || item.AttemptGeneration == 0 {
			continue
		}
		key := managedagent.AttemptResourceKey(item.ID, item.AttemptGeneration)
		lease, found := provider.ScreenshotLease(key)
		if !found || lease.State != browser.LeaseActive || lease.TabID == "" {
			continue
		}
		out = append(out, screenshot.Target{ID: lease.TabID, Name: string(item.ID), Kind: target})
		if len(out) >= 128 {
			break
		}
	}
	return out, nil
}

func screenshotCaptureBrowser(ctx context.Context, runtime *Runtime, workspaceID, target string, args map[string]any) ([]byte, error) {
	provider, err := runtime.browserScreenshotProvider()
	if err != nil {
		return nil, err
	}
	controller, err := managedAgentMCPController(ctx, runtime, true)
	if err != nil {
		return nil, err
	}
	agentID, err := requiredString(args, "agent_id")
	if err != nil {
		return nil, err
	}
	key := ""
	if agentID == "primary" {
		if args["target_id"] != "primary" {
			return nil, errors.New("primary screenshot requires explicit target_id=primary and per-call approval")
		}
		key = "primary"
	} else {
		id := managedagent.ID(strings.TrimSpace(agentID))
		if err := managedagent.ValidateID(id); err != nil {
			return nil, err
		}
		item, err := runtime.Agents.Get(ctx, controller, id)
		if err != nil {
			return nil, err
		}
		if item.WorkspaceID != workspaceID || item.Backend != chatgptweb.AgentBackendID || item.AttemptGeneration == 0 {
			return nil, errors.New("browser screenshot target does not belong to an active owned agent in this workspace")
		}
		key = managedagent.AttemptResourceKey(item.ID, item.AttemptGeneration)
	}
	lease, found := provider.ScreenshotLease(key)
	if !found || lease.State != browser.LeaseActive || lease.TabID == "" {
		return nil, errors.New("browser screenshot lease is no longer active")
	}
	if value, exists := args["target_id"]; exists {
		tabID, ok := value.(string)
		if !ok || tabID != lease.TabID {
			return nil, errors.New("browser target_id does not match owned browser tab")
		}
	}
	if _, exists := args["region"]; exists {
		return nil, errors.New("region is not supported for a browser screenshot")
	}
	if value, exists := args["raise_window"]; exists {
		raise, ok := value.(bool)
		if !ok || raise {
			return nil, errors.New("raise_window is only valid for OS windows")
		}
	}
	if value, exists := args["include_cursor"]; exists {
		cursor, ok := value.(bool)
		if !ok || cursor {
			return nil, errors.New("cursor capture is not supported for browser screenshots")
		}
	}
	selector := ""
	if value, exists := args["selector"]; exists {
		text, ok := value.(string)
		if !ok {
			return nil, errors.New("selector must be a string")
		}
		selector = strings.TrimSpace(text)
	}
	fullPage := false
	if value, exists := args["full_page"]; exists {
		flag, ok := value.(bool)
		if !ok {
			return nil, errors.New("full_page must be a boolean")
		}
		fullPage = flag
	}
	switch target {
	case "element":
		if selector == "" || fullPage || len(selector) > 4096 {
			return nil, errors.New("element capture requires a CSS selector and does not support full_page")
		}
	case "webview":
		if selector != "" {
			return nil, errors.New("selector requires target=element")
		}
	default:
		return nil, fmt.Errorf("invalid browser capture target %q", target)
	}
	return provider.CaptureScreenshot(ctx, browser.ScreenshotRequest{
		AgentID: key, TabID: lease.TabID, Selector: selector, FullPage: fullPage,
	})
}
