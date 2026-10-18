//go:build linux

package desktoptransport

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"strings"
	"testing"
	"time"

	"go.mewis.me/codemcp/internal/app"
	"go.mewis.me/codemcp/internal/capability"
	"go.mewis.me/codemcp/internal/config"
	runtimecontrol "go.mewis.me/codemcp/internal/runtime/control"
	"go.mewis.me/codemcp/internal/runtime/controlserver"
	"go.mewis.me/codemcp/internal/runtime/desktopprotocol"
)

func TestDesktopOverviewAndAboutUseBoundCanonicalGoOwners(t *testing.T) {
	root := t.TempDir()
	t.Setenv("CM_CONFIG_DIR", root)
	cfg := config.Default()
	cfg.HTTP.MCP.Enabled = true
	cfg.Tunnel.Enabled = true
	statusCalls := 0
	owner, err := controlserver.Start(controlserver.Options{
		Status: func() runtimecontrol.RuntimeStatus {
			statusCalls++
			return runtimecontrol.RuntimeStatus{PID: os.Getpid(), ConfigRoot: root, Lifecycle: "running"}
		},
		Reload: func(_ context.Context) (runtimecontrol.ReloadResult, error) {
			t.Fatal("read unexpectedly invoked reload")
			return runtimecontrol.ReloadResult{}, nil
		},
		Shutdown:  func() { t.Error("read unexpectedly invoked shutdown") },
		ClearLogs: func() error { t.Error("read unexpectedly invoked clear logs"); return nil },
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = owner.Close() })
	app, err := app.New(cfg)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { app.Notifications.Stop() })
	registry := testRegistry(t)
	server, err := Start(t.Context(), Options{Root: root, Registry: registry, Operations: app.Operations})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = server.Close() })
	endpoint := endpointByKind(t, server.Discovery(), EndpointUnixSocket)
	control, binding, _ := openControlSession(t, endpoint, registry.RuntimeBinding(), issueServerBootstrap(t, server))
	t.Cleanup(func() { _ = control.Close() })
	for index, id := range []capability.ID{capability.StatusOverview, capability.VersionAbout} {
		if !app.Operations.Bound(id) {
			t.Fatalf("canonical Go owner not bound: %s", id)
		}
		requestID := desktopprotocol.RequestID(fmt.Sprintf("req_%016d", index+1))
		if err := writeWireFrame(control, wireFrame{Envelope: desktopprotocol.Envelope{
			Version: binding.Version, Kind: desktopprotocol.KindRequest, Channel: desktopprotocol.ChannelControl,
			RuntimeID: binding.RuntimeID, RunID: binding.RunID, TargetID: binding.TargetID,
			SessionID: binding.SessionID, RequestID: requestID, Name: string(id),
			Payload: json.RawMessage(`{"input":{}}`),
		}}); err != nil {
			t.Fatal(err)
		}
		response, err := readWireFrame(control)
		if err != nil {
			t.Fatal(err)
		}
		if response.Envelope.RequestID != requestID || response.Envelope.Error != nil {
			t.Fatalf("%s response: %#v", id, response.Envelope)
		}
		var payload map[string]any
		if err := json.Unmarshal(response.Envelope.Payload, &payload); err != nil {
			t.Fatal(err)
		}
		for _, forbidden := range []string{owner.State().Token, root, "Authorization", "Bearer"} {
			if forbidden != "" && strings.Contains(string(response.Envelope.Payload), forbidden) {
				t.Fatalf("%s exposed sensitive transport or config data", id)
			}
		}
		if id == capability.StatusOverview {
			if payload["runtime_running"] != false || payload["mcp_http_enabled"] != true || payload["tunnel_enabled"] != true ||
				payload["tunnel_ready"] != false || payload["telegram_healthy"] != false || payload["approval_notifications_ready"] != false ||
				payload["completion_notifications_ready"] != false {
				t.Fatalf("not-started runtime invented readiness: %#v", payload)
			}
		} else {
			if payload["version"] == nil || payload["runtime_running"] != true {
				t.Fatalf("version.about did not use live Go owner: %#v", payload)
			}
		}
	}
	if statusCalls == 0 {
		t.Fatal("about bypassed authenticated Go runtime status owner")
	}
	stale := binding
	stale.RunID = desktopprotocol.RunID("run_ffffffffffffffff")
	request := desktopprotocol.Envelope{
		Version: stale.Version, Kind: desktopprotocol.KindRequest, Channel: desktopprotocol.ChannelControl,
		RuntimeID: stale.RuntimeID, RunID: stale.RunID, TargetID: stale.TargetID,
		SessionID: stale.SessionID, RequestID: desktopprotocol.RequestID("req_9999999999999999"),
		Name: string(capability.StatusOverview), Payload: json.RawMessage(`{"input":{}}`),
	}
	before := statusCalls
	if err := writeWireFrame(control, wireFrame{Envelope: request}); err != nil {
		t.Fatal(err)
	}
	if conn, ok := control.(interface{ SetReadDeadline(time.Time) error }); ok {
		_ = conn.SetReadDeadline(time.Now().Add(time.Second))
	}
	response, err := readWireFrame(control)
	if err == nil && response.Envelope.Error == nil {
		t.Fatalf("stale binding executed Go operation: %#v", response.Envelope)
	}
	if err != nil && err != io.EOF && !strings.Contains(err.Error(), "closed") {
		t.Logf("stale binding closed connection: %v", err)
	}
	if statusCalls != before {
		t.Fatal("stale binding reached Go owner")
	}
}
