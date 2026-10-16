package app

import (
	"context"
	"slices"
	"testing"

	"go.mewis.me/codemcp/internal/application"
	"go.mewis.me/codemcp/internal/config"
	"go.mewis.me/codemcp/internal/notification"
	"go.mewis.me/codemcp/internal/telegram"
	"go.mewis.me/codemcp/internal/tunnel"
	"go.mewis.me/codemcp/internal/upstream"
)

func TestLegacyRestartableOwnerInventoryCompatibility(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	manager := upstream.NewManagerWithClient(nil, &restartUpstreamClient{})
	for _, server := range []upstream.Server{
		{ID: "alpha:beta", Enabled: true, Transport: "stdio", Command: "echo"},
		{ID: "disabled", Enabled: false, Transport: "stdio", Command: "echo"},
	} {
		if err := manager.Add(server); err != nil {
			t.Fatal(err)
		}
	}
	a := &App{
		Tunnel:                  tunnel.NewConfigured(tunnel.Config{}, nil),
		Telegram:                telegram.NewRuntime(telegram.Options{}),
		Config:                  config.NewRuntimeStore(config.Default()),
		ApprovalExplain:         application.NewApprovalExplainService(nil, nil, nil),
		ApprovalNotifications:   notification.NewApprovalBridge(nil, nil, notification.ApprovalBridgeOptions{}),
		BackgroundNotifications: notification.NewBackgroundJobBridge(nil, nil, notification.BackgroundJobBridgeOptions{}),
		Upstream:                manager,
	}
	want := []legacyRestartableOwner{
		{"tunnel", "tunnel.Client"},
		{"telegram", "telegram.Runtime"},
		{"approval-explain", "application.ApprovalExplainService"},
		{"approval-notifications", "notification.ApprovalBridge"},
		{"background-notifications", "notification.BackgroundJobBridge"},
		{"upstream:alpha:beta", "upstream.Manager"},
	}
	if got := a.legacyRestartableOwners(); !slices.Equal(got, want) {
		t.Fatalf("legacy owner inventory drifted:\ngot=%#v\nwant=%#v", got, want)
	}
	listed := make([]string, 0, len(want))
	for _, owner := range want {
		listed = append(listed, owner.name)
	}
	if got := a.RestartableServices(); !slices.Equal(got, listed) {
		t.Fatalf("released services list changed: got=%v want=%v", got, listed)
	}
	// A service-list entry is not an authorization or readiness grant. Stopped
	// runtimes must reject every operation, including listed services.
	for _, name := range listed {
		if err := a.RestartService(context.Background(), name); err == nil {
			t.Fatalf("stopped runtime restarted listed service %q", name)
		}
	}
	// Caller mutations to the old response must never alter the owner source.
	listedCopy := a.RestartableServices()
	listedCopy[0] = "malicious"
	if a.RestartableServices()[0] != "tunnel" {
		t.Fatal("caller altered independently produced service inventory")
	}
}
