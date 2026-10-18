//go:build linux

package desktoptransport

import (
	"bytes"
	"encoding/json"
	"fmt"
	"net"
	"strings"
	"testing"
	"time"

	"go.mewis.me/codemcp/internal/application"
	"go.mewis.me/codemcp/internal/capability"
	"go.mewis.me/codemcp/internal/config"
	"go.mewis.me/codemcp/internal/configformat"
	"go.mewis.me/codemcp/internal/runtime/desktopprotocol"
)

func TestDesktopTunnelManagementOfflineGoOwner(t *testing.T) {
	root := t.TempDir()
	t.Setenv("CM_CONFIG_DIR", root)
	if err := configformat.SetRootPath(root); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = configformat.SetRootPath("") })
	if config.RootPath() != root {
		t.Fatal("tunnel test requires the dedicated temporary configuration root")
	}
	if _, err := application.Initialize(application.InitOptions{}); err != nil {
		t.Fatal(err)
	}
	const runtimeSecret = "tunnel-transport-runtime-private-value"
	const adminSecret = "tunnel-transport-admin-private-value"
	if _, err := application.NewSettingService().Apply(t.Context(), []application.SettingChange{
		{Key: "tunnel.enabled", Value: "false"},
		{Key: "tunnel.api_key", Value: runtimeSecret},
		{Key: "tunnel.admin.key", Value: adminSecret},
	}); err != nil {
		t.Fatal(err)
	}
	dispatcher := application.NewDispatcher()
	if err := application.BindTunnelOperations(dispatcher); err != nil {
		t.Fatal(err)
	}
	if err := application.BindRemoteOperatorOperations(dispatcher, application.RemoteOperatorServices{}); err != nil {
		t.Fatal(err)
	}
	ids := []capability.ID{
		capability.TunnelList, capability.TunnelGet, capability.TunnelStatus, capability.TunnelConfigRead,
		capability.TunnelEnable, capability.TunnelDisable, capability.TunnelConfigure, capability.TunnelUse,
		capability.TunnelUpdate, capability.TunnelAdminKeyStatus, capability.TunnelAdminKeyVerify,
	}
	for _, id := range ids {
		spec, found := capability.Lookup(id)
		contract, surface := spec.Surface(capability.SurfaceDesktop)
		if !found || !surface || contract.State == capability.SurfaceExempt || !dispatcher.Bound(id) ||
			spec.Audience != capability.AudienceOperator || spec.Authorization != capability.AuthorizationOperator {
			t.Fatalf("tunnel operation %s lacks Desktop canonical Go ownership: %+v", id, spec)
		}
	}
	registry := testRegistry(t)
	server, err := Start(t.Context(), Options{Root: root, Registry: registry, Operations: dispatcher})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = server.Close() })
	endpoint := endpointByKind(t, server.Discovery(), EndpointUnixSocket)
	unauthorized, err := DialEndpoint(t.Context(), endpoint)
	if err != nil {
		t.Fatal(err)
	}
	if err := writeWireFrame(unauthorized, wireFrame{
		Auth: "invalid-bootstrap",
		Envelope: desktopprotocol.Envelope{Version: desktopprotocol.Version, Kind: desktopprotocol.KindHello,
			Channel: desktopprotocol.ChannelControl, TargetID: registry.RuntimeBinding().TargetID,
			Payload: mustJSON(t, testHello(registry.RuntimeBinding().TargetID))},
	}); err != nil {
		t.Fatal(err)
	}
	if conn, ok := unauthorized.(net.Conn); ok {
		_ = conn.SetReadDeadline(time.Now().Add(time.Second))
	}
	if _, err := readWireFrame(unauthorized); err == nil {
		t.Fatal("unauthenticated peer acquired Desktop transport")
	}
	_ = unauthorized.Close()
	if registry.SessionCount() != 0 {
		t.Fatal("unauthenticated peer created transport session")
	}
	control, binding, _ := openControlSession(t, endpoint, registry.RuntimeBinding(), issueServerBootstrap(t, server))
	t.Cleanup(func() { _ = control.Close() })
	if conn, ok := control.(net.Conn); ok {
		_ = conn.SetDeadline(time.Now().Add(15 * time.Second))
	}
	seq := 0
	call := func(id capability.ID, input any, confirmed bool) desktopprotocol.Envelope {
		t.Helper()
		seq++
		requestID := desktopprotocol.RequestID(fmt.Sprintf("req_%016x", seq))
		request := desktopprotocol.Envelope{
			Version: binding.Version, Kind: desktopprotocol.KindRequest, Channel: desktopprotocol.ChannelControl,
			RuntimeID: binding.RuntimeID, RunID: binding.RunID, TargetID: binding.TargetID,
			SessionID: binding.SessionID, RequestID: requestID, Name: string(id),
			Payload: mustJSON(t, InvokePayload{Input: mustJSON(t, input), Confirmed: confirmed}),
		}
		if err := writeWireFrame(control, wireFrame{Envelope: request}); err != nil {
			t.Fatal(err)
		}
		frame, err := readWireFrame(control)
		if err != nil {
			t.Fatal(err)
		}
		response := frame.Envelope
		if response.Kind != desktopprotocol.KindResponse || response.RequestID != requestID ||
			response.RuntimeID != binding.RuntimeID || response.RunID != binding.RunID ||
			response.TargetID != binding.TargetID || response.SessionID != binding.SessionID {
			t.Fatalf("%s returned unscoped response: %+v", id, response)
		}
		for _, secret := range []string{runtimeSecret, adminSecret} {
			if bytes.Contains(response.Payload, []byte(secret)) ||
				(response.Error != nil && strings.Contains(response.Error.Message, secret)) {
				t.Fatalf("%s leaked credential through Desktop response", id)
			}
		}
		return response
	}
	for _, id := range []capability.ID{capability.TunnelStatus, capability.TunnelConfigRead} {
		response := call(id, map[string]any{}, false)
		if response.Error != nil {
			t.Fatalf("%s local read failed: %+v", id, response.Error)
		}
		var view application.TunnelView
		if err := json.Unmarshal(response.Payload, &view); err != nil {
			t.Fatal(err)
		}
		if view.Connected || view.Status.Running || view.Status.Ready || !view.RuntimeKeyConfigured || !view.Admin.KeyConfigured ||
			view.RuntimeKeyPreview == runtimeSecret || view.Admin.KeyPreview == adminSecret {
			t.Fatalf("%s fabricated connectivity or disclosed secrets: %+v", id, view)
		}
	}
	status := call(capability.TunnelAdminKeyStatus, map[string]any{}, false)
	if status.Error != nil {
		t.Fatalf("admin status read failed: %+v", status.Error)
	}
	for _, id := range []capability.ID{capability.TunnelList, capability.TunnelGet, capability.TunnelUse, capability.TunnelUpdate, capability.TunnelAdminKeyVerify} {
		input := any(map[string]any{})
		if id == capability.TunnelGet || id == capability.TunnelUse || id == capability.TunnelUpdate {
			input = map[string]any{"ID": "offline-tunnel"}
		}
		response := call(id, input, false)
		if requiresDesktopConfirmation(mustTunnelSpec(t, id)) {
			if response.Error == nil || response.Error.Code != desktopprotocol.ErrorInvalidArgument || len(response.Payload) != 0 {
				t.Fatalf("%s bypassed confirmation: %+v", id, response)
			}
		} else if response.Error == nil || len(response.Payload) != 0 {
			t.Fatalf("%s unexpectedly passed missing offline admin scope: %+v", id, response)
		}
	}
	for _, id := range []capability.ID{capability.TunnelEnable, capability.TunnelDisable, capability.TunnelConfigure} {
		if !requiresDesktopConfirmation(mustTunnelSpec(t, id)) {
			t.Fatalf("%s must require a confirmation", id)
		}
		response := call(id, map[string]any{}, false)
		if response.Error == nil || response.Error.Code != desktopprotocol.ErrorInvalidArgument || len(response.Payload) != 0 {
			t.Fatalf("%s bypassed confirmation: %+v", id, response)
		}
	}
	configBefore, err := config.Load()
	if err != nil {
		t.Fatal(err)
	}
	if configBefore.Tunnel.Enabled {
		t.Fatal("unconfirmed mutation changed persisted tunnel state")
	}
	if configBefore.Tunnel.APIKey != runtimeSecret || configBefore.Tunnel.Admin.Key != adminSecret {
		t.Fatal("test fixture did not persist both configured credentials")
	}
	response := call(capability.TunnelConfigure, map[string]any{"Runtime": map[string]any{"Enabled": true}}, true)
	if response.Error != nil {
		t.Fatalf("confirmed local configuration rejected: %+v", response.Error)
	}
	configured, err := config.Load()
	if err != nil {
		t.Fatal(err)
	}
	if !configured.Tunnel.Enabled {
		t.Fatal("confirmed tunnel configuration did not reach canonical config store")
	}
	if configured.Tunnel.APIKey != runtimeSecret || configured.Tunnel.Admin.Key != adminSecret {
		t.Fatal("partial tunnel configuration erased an existing credential")
	}
	response = call(capability.TunnelDisable, map[string]any{}, true)
	if response.Error != nil {
		t.Fatalf("confirmed tunnel disable failed: %+v", response.Error)
	}
	configured, err = config.Load()
	if err != nil {
		t.Fatal(err)
	}
	if configured.Tunnel.Enabled {
		t.Fatal("confirmed tunnel disable did not persist")
	}
	if configured.Tunnel.APIKey != runtimeSecret || configured.Tunnel.Admin.Key != adminSecret {
		t.Fatal("disabling tunnel erased an existing credential")
	}
	response = call(capability.TunnelEnable, map[string]any{}, true)
	if response.Error != nil {
		t.Fatalf("confirmed tunnel enable failed: %+v", response.Error)
	}
	configured, err = config.Load()
	if err != nil {
		t.Fatal(err)
	}
	if !configured.Tunnel.Enabled {
		t.Fatal("confirmed tunnel enable did not persist")
	}
	if configured.Tunnel.APIKey != runtimeSecret || configured.Tunnel.Admin.Key != adminSecret {
		t.Fatal("enabling tunnel erased an existing credential")
	}
	response = call(capability.TunnelGet, map[string]any{"ID": "../outside"}, false)
	if response.Error == nil || len(response.Payload) != 0 {
		t.Fatalf("path-like managed tunnel identity escaped guard: %+v", response)
	}
	response = call(capability.TunnelUse, map[string]any{"ID": "offline-tunnel", "AutoGenerateRuntimeKey": true}, true)
	if response.Error == nil || len(response.Payload) != 0 {
		t.Fatalf("offline runtime key creation succeeded without admin scope: %+v", response)
	}
	response = call(capability.TunnelUpdate, map[string]any{"ID": "offline-tunnel"}, true)
	if response.Error == nil || len(response.Payload) != 0 {
		t.Fatalf("offline remote update succeeded without admin scope: %+v", response)
	}
	response = call(capability.TunnelAdminKeyVerify, map[string]any{}, true)
	if response.Error == nil || len(response.Payload) != 0 {
		t.Fatalf("offline verification unexpectedly succeeded: %+v", response)
	}
	verified, err := application.TunnelAdminKeyStatus()
	if err != nil {
		t.Fatal(err)
	}
	if verified.Verified || verified.Access.Read || verified.Access.Manage {
		t.Fatalf("offline admin verification fabricated rights: %+v", verified)
	}
}

func mustTunnelSpec(t *testing.T, id capability.ID) capability.Spec {
	t.Helper()
	spec, ok := capability.Lookup(id)
	if !ok {
		t.Fatalf("missing capability %s", id)
	}
	return spec
}
