package application

import (
	"context"
	"testing"

	"go.mewis.me/codemcp/internal/config"
	"go.mewis.me/codemcp/internal/integrations/browser"
	"go.mewis.me/codemcp/internal/integrations/chatgptweb"
)

func TestChatGPTWebTraceAttachesExistingDesktopLeaseWithoutNewBrowser(t *testing.T) {
	desktop := newFakeDesktopChatGPTRuntime(chatgptweb.DesktopProfileStatus{Available: true, Ready: true, Capacity: 2})
	key := "agent_test_attempt_1"
	lease, err := desktop.Acquire(context.Background(), key)
	if err != nil {
		t.Fatal(err)
	}
	createdBrowser := false
	service := NewChatGPTWebService()
	service.LoadConfig = func() (config.Config, error) { return config.Config{}, nil }
	service.NewManager = func(browser.ManagerOptions) (chatGPTBrowserRuntime, error) {
		createdBrowser = true
		return nil, nil
	}
	service.SetDesktopRuntime(desktop)
	got, err := service.TraceAgentWebView(context.Background(), key, lease.TabID, "inspect")
	if err != nil {
		t.Fatal(err)
	}
	if createdBrowser || got.Surface.ComposerCount != 0 {
		t.Fatalf("trace launched separate browser or changed fixture: created=%t got=%+v", createdBrowser, got)
	}
	if _, err := service.TraceAgentWebView(context.Background(), key, "other_surface", "inspect"); err == nil {
		t.Fatal("trace accepted a mismatched WebView lease identity")
	}
	if _, err := (*ChatGPTWebService)(nil).TraceAgentWebView(context.Background(), key, lease.TabID, "inspect"); err == nil {
		t.Fatal("missing trace host must fail closed")
	}
}
