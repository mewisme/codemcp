//go:build linux

package desktoptransport

import (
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
	mcpnetwork "go.mewis.me/codemcp/internal/network"
	"go.mewis.me/codemcp/internal/runtime/desktopprotocol"
)

func TestDesktopRuntimeReadsAuthenticatedGoOwners(t *testing.T) {
	root := t.TempDir()
	t.Setenv(configformat.EnvConfigDir, root)
	if err := configformat.SetRootPath(root); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if err := configformat.SetRootPath(""); err != nil {
			t.Error(err)
		}
	})
	if err := config.Save(config.Default()); err != nil {
		t.Fatal(err)
	}
	dispatcher := application.NewDispatcher()
	if err := application.BindSystemOperations(dispatcher, application.SystemOperationServices{}); err != nil {
		t.Fatal(err)
	}
	if err := application.BindRemoteOperatorOperations(dispatcher, application.RemoteOperatorServices{}); err != nil {
		t.Fatal(err)
	}
	if err := application.BindTelemetryOperations(dispatcher, application.NewTelemetryService()); err != nil {
		t.Fatal(err)
	}
	operations := []capability.ID{capability.HealthRead, capability.NetworkInterfacesList, capability.VersionAbout, capability.TelemetryShow}
	for _, id := range operations {
		spec, ok := capability.Lookup(id)
		owner, owned := capability.CanonicalOwnerFor(id)
		surface, desktop := spec.Surface(capability.SurfaceDesktop)
		if !ok || !owned || owner == "" || !dispatcher.Bound(id) || !desktop || surface.State == capability.SurfaceExempt || spec.Kind != capability.KindQuery || !spec.Effects.ReadOnly || !spec.Effects.Idempotent || spec.Authorization != capability.AuthorizationOperator || requiresDesktopConfirmation(spec) {
			t.Fatalf("%s lost canonical Desktop read ownership: %+v owner=%s", id, spec, owner)
		}
	}
	registry := testRegistry(t)
	server, err := Start(t.Context(), Options{Root: root, Registry: registry, Operations: dispatcher})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = server.Close() })
	endpoint := endpointByKind(t, server.Discovery(), EndpointUnixSocket)
	control, binding, _ := openControlSession(t, endpoint, registry.RuntimeBinding(), issueServerBootstrap(t, server))
	t.Cleanup(func() { _ = control.Close() })
	if conn, ok := control.(net.Conn); ok {
		_ = conn.SetDeadline(time.Now().Add(15 * time.Second))
	}
	sequence := 0
	call := func(id capability.ID, input any) desktopprotocol.Envelope {
		t.Helper()
		sequence++
		requestID := desktopprotocol.RequestID(fmt.Sprintf("req_%016x", sequence))
		request := desktopprotocol.Envelope{
			Version: binding.Version, Kind: desktopprotocol.KindRequest, Channel: desktopprotocol.ChannelControl,
			RuntimeID: binding.RuntimeID, RunID: binding.RunID, TargetID: binding.TargetID,
			SessionID: binding.SessionID, RequestID: requestID, Name: string(id),
			Payload: mustJSON(t, InvokePayload{Input: mustJSON(t, input)}),
		}
		if err := writeWireFrame(control, wireFrame{Envelope: request}); err != nil {
			t.Fatal(err)
		}
		frame, err := readWireFrame(control)
		if err != nil {
			t.Fatal(err)
		}
		response := frame.Envelope
		if response.Kind != desktopprotocol.KindResponse || response.RequestID != requestID || response.RuntimeID != binding.RuntimeID || response.RunID != binding.RunID || response.TargetID != binding.TargetID || response.SessionID != binding.SessionID {
			t.Fatalf("%s lost authenticated binding: %+v", id, response)
		}
		return response
	}
	success := func(id capability.ID, value any) {
		t.Helper()
		response := call(id, map[string]any{})
		if response.Error != nil {
			t.Fatalf("%s: %+v", id, response.Error)
		}
		if err := json.Unmarshal(response.Payload, value); err != nil {
			t.Fatalf("%s response: %v", id, err)
		}
		for _, secret := range []string{root, "Authorization", "Bearer", "identity_id", "device_id", "endpoint_host"} {
			if strings.Contains(string(response.Payload), secret) {
				t.Fatalf("%s disclosed sensitive runtime metadata", id)
			}
		}
	}
	var health application.HealthStatus
	success(capability.HealthRead, &health)
	if !health.OK {
		t.Fatal("isolated config was not reported healthy")
	}
	var interfaces []mcpnetwork.Interface
	success(capability.NetworkInterfacesList, &interfaces)
	for _, iface := range interfaces {
		if iface.Name == "" {
			t.Fatal("network interface missing owner name")
		}
		for _, address := range iface.Addresses {
			if net.ParseIP(address.Host) == nil || (address.Scope != "lan" && address.Scope != "network") {
				t.Fatalf("invalid discovered address: %+v", address)
			}
		}
	}
	var about desktopVersionAbout
	success(capability.VersionAbout, &about)
	if about.Version == "" || about.RuntimeRunning {
		t.Fatalf("version.about fabricated live runtime readiness: %+v", about)
	}
	var telemetry application.TelemetryStatus
	success(capability.TelemetryShow, &telemetry)
	if telemetry.EnvironmentOverride || telemetry.Source == "" {
		t.Fatalf("telemetry.show did not return Go policy: %+v", telemetry)
	}
	for _, id := range operations {
		t.Run(string(id)+" rejects forged envelope metadata", func(t *testing.T) {
			for _, payload := range []json.RawMessage{
				json.RawMessage(`{"input":{},"workspace_id":"ws_foreign"}`),
				json.RawMessage(`{"input":{},"authorization":"operator"}`),
				json.RawMessage(`{"input":{},"interface":"mcp"}`),
				json.RawMessage(`{"input":{},"confirmed":"true"}`),
			} {
				sequence++
				requestID := desktopprotocol.RequestID(fmt.Sprintf("req_%016x", sequence))
				request := desktopprotocol.Envelope{Version: binding.Version, Kind: desktopprotocol.KindRequest, Channel: desktopprotocol.ChannelControl,
					RuntimeID: binding.RuntimeID, RunID: binding.RunID, TargetID: binding.TargetID, SessionID: binding.SessionID,
					RequestID: requestID, Name: string(id), Payload: payload}
				if err := writeWireFrame(control, wireFrame{Envelope: request}); err != nil {
					t.Fatal(err)
				}
				frame, err := readWireFrame(control)
				if err != nil {
					t.Fatal(err)
				}
				if frame.Envelope.Error == nil || frame.Envelope.Error.Code != desktopprotocol.ErrorInvalidArgument {
					t.Fatalf("forged envelope accepted: %+v", frame.Envelope)
				}
			}
		})
	}
}

func TestDesktopRuntimeReadsRejectUnauthenticatedAndStaleRuns(t *testing.T) {
	root := t.TempDir()
	t.Setenv(configformat.EnvConfigDir, root)
	if err := configformat.SetRootPath(root); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = configformat.SetRootPath("") })
	dispatcher := &fakeOperationDispatcher{bound: map[capability.ID]bool{capability.HealthRead: true, capability.NetworkInterfacesList: true, capability.VersionAbout: true, capability.TelemetryShow: true}}
	registry := testRegistry(t)
	server, err := Start(t.Context(), Options{Root: root, Registry: registry, Operations: dispatcher})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = server.Close() })
	endpoint := endpointByKind(t, server.Discovery(), EndpointUnixSocket)
	unauthenticated, err := DialEndpoint(t.Context(), endpoint)
	if err != nil {
		t.Fatal(err)
	}
	defer unauthenticated.Close()
	if err := writeWireFrame(unauthenticated, wireFrame{Auth: "wrong-bootstrap", Envelope: desktopprotocol.Envelope{
		Version: desktopprotocol.Version, Kind: desktopprotocol.KindHello, Channel: desktopprotocol.ChannelControl,
		TargetID: registry.RuntimeBinding().TargetID, Payload: mustJSON(t, testHello(registry.RuntimeBinding().TargetID)),
	}}); err != nil {
		t.Fatal(err)
	}
	if conn, ok := unauthenticated.(net.Conn); ok {
		_ = conn.SetReadDeadline(time.Now().Add(time.Second))
	}
	if _, err := readWireFrame(unauthenticated); err == nil || registry.SessionCount() != 0 || dispatcher.callCount() != 0 {
		t.Fatalf("unauthorized access accepted: %v", err)
	}
	for _, id := range []capability.ID{capability.HealthRead, capability.NetworkInterfacesList, capability.VersionAbout, capability.TelemetryShow} {
		control, binding, _ := openControlSession(t, endpoint, registry.RuntimeBinding(), issueServerBootstrap(t, server))
		request := desktopprotocol.Envelope{Version: binding.Version, Kind: desktopprotocol.KindRequest, Channel: desktopprotocol.ChannelControl,
			RuntimeID: binding.RuntimeID, RunID: "run_ffffffffffffffff", TargetID: binding.TargetID, SessionID: binding.SessionID,
			RequestID: "req_aaaaaaaaaaaaaaaa", Name: string(id), Payload: mustJSON(t, InvokePayload{Input: mustJSON(t, map[string]any{})}),
		}
		if err := writeWireFrame(control, wireFrame{Envelope: request}); err != nil {
			t.Fatal(err)
		}
		if conn, ok := control.(net.Conn); ok {
			_ = conn.SetReadDeadline(time.Now().Add(time.Second))
		}
		if _, err := readWireFrame(control); err == nil {
			t.Fatalf("stale %s request accepted", id)
		}
		_ = control.Close()
	}
	if dispatcher.callCount() != 0 {
		t.Fatalf("rejected reads invoked Go owner %d times", dispatcher.callCount())
	}
}
