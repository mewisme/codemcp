//go:build linux

package desktoptransport

import (
	"encoding/json"
	"fmt"
	"net"
	"testing"
	"time"

	"go.mewis.me/codemcp/internal/application"
	"go.mewis.me/codemcp/internal/capability"
	"go.mewis.me/codemcp/internal/config"
	"go.mewis.me/codemcp/internal/configformat"
	"go.mewis.me/codemcp/internal/runtime/desktopprotocol"
	producttelemetry "go.mewis.me/codemcp/internal/telemetry/product"
)

func TestDesktopTelemetryMutationAuthenticatedPersistedOwner(t *testing.T) {
	root := t.TempDir()
	t.Setenv(configformat.EnvConfigDir, root)
	t.Setenv(config.TelemetryEnv, "")
	if err := configformat.SetRootPath(root); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if err := configformat.SetRootPath(""); err != nil {
			t.Error(err)
		}
	})
	initial := config.Default()
	initial.HTTP.MCP.Auth.Enabled = false
	initial.HTTP.Security.AllowUnauthenticatedLoopback = true
	initial.Telemetry.Enabled = true
	if err := config.Save(initial); err != nil {
		t.Fatal(err)
	}
	service := application.NewTelemetryService()
	service.Endpoint = func() string { return "https://telemetry.example/v1/products/codemcp/events" }
	service.Identity = &producttelemetry.IdentityStore{Root: func() string { return root }}
	dispatcher := application.NewDispatcher()
	if err := application.BindTelemetryOperations(dispatcher, service); err != nil {
		t.Fatal(err)
	}
	for _, id := range []capability.ID{capability.TelemetryEnable, capability.TelemetryDisable, capability.TelemetryStatus} {
		spec, ok := capability.Lookup(id)
		surface, available := spec.Surface(capability.SurfaceDesktop)
		if !ok || !available || surface.State == capability.SurfaceExempt || spec.Audience != capability.AudienceOperator || spec.Authorization != capability.AuthorizationOperator || !dispatcher.Bound(id) || requiresDesktopConfirmation(spec) {
			t.Fatalf("%s lacks authenticated Desktop Go ownership: %+v", id, spec)
		}
	}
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
	if err := writeWireFrame(unauthenticated, wireFrame{Auth: "invalid-bootstrap", Envelope: desktopprotocol.Envelope{
		Version: desktopprotocol.Version, Kind: desktopprotocol.KindHello, Channel: desktopprotocol.ChannelControl,
		TargetID: registry.RuntimeBinding().TargetID, Payload: mustJSON(t, testHello(registry.RuntimeBinding().TargetID)),
	}}); err != nil {
		t.Fatal(err)
	}
	if conn, ok := unauthenticated.(net.Conn); ok {
		_ = conn.SetReadDeadline(time.Now().Add(time.Second))
	}
	if _, err := readWireFrame(unauthenticated); err == nil {
		t.Fatal("unauthenticated Desktop telemetry mutation connection accepted")
	}
	_ = unauthenticated.Close()
	if registry.SessionCount() != 0 {
		t.Fatal("unauthorized telemetry peer created session")
	}
	persisted := func(want bool) {
		t.Helper()
		cfg, err := config.Load()
		if err != nil || cfg.Telemetry.Enabled != want {
			t.Fatalf("persisted telemetry=%v, want=%v, err=%v", cfg.Telemetry.Enabled, want, err)
		}
	}
	persisted(true)
	control, binding, credential := openControlSession(t, endpoint, registry.RuntimeBinding(), issueServerBootstrap(t, server))
	defer control.Close()
	if _, err := registry.Authenticate(binding, credential); err != nil {
		t.Fatalf("Desktop telemetry session not authenticated: %v", err)
	}
	if conn, ok := control.(net.Conn); ok {
		_ = conn.SetDeadline(time.Now().Add(10 * time.Second))
	}
	serial := 0
	invoke := func(operation capability.ID, payload json.RawMessage) desktopprotocol.Envelope {
		t.Helper()
		serial++
		id := desktopprotocol.RequestID(fmt.Sprintf("req_%016x", serial))
		request := desktopprotocol.Envelope{Version: binding.Version, Kind: desktopprotocol.KindRequest, Channel: desktopprotocol.ChannelControl,
			RuntimeID: binding.RuntimeID, RunID: binding.RunID, TargetID: binding.TargetID, SessionID: binding.SessionID,
			RequestID: id, Name: string(operation), Payload: payload}
		if err := writeWireFrame(control, wireFrame{Envelope: request}); err != nil {
			t.Fatal(err)
		}
		frame, err := readWireFrame(control)
		if err != nil {
			t.Fatal(err)
		}
		reply := frame.Envelope
		if reply.Kind != desktopprotocol.KindResponse || reply.RequestID != id || reply.RuntimeID != binding.RuntimeID || reply.RunID != binding.RunID || reply.TargetID != binding.TargetID || reply.SessionID != binding.SessionID {
			t.Fatalf("%s returned unbound Desktop response: %+v", operation, reply)
		}
		return reply
	}
	call := func(id capability.ID, confirmed bool) desktopprotocol.Envelope {
		return invoke(id, mustJSON(t, InvokePayload{Input: mustJSON(t, struct{}{}), Confirmed: confirmed}))
	}
	read := func(want bool) {
		t.Helper()
		reply := call(capability.TelemetryStatus, false)
		if reply.Error != nil {
			t.Fatalf("telemetry status read denied: %+v", reply.Error)
		}
		var status application.TelemetryStatus
		if err := json.Unmarshal(reply.Payload, &status); err != nil {
			t.Fatal(err)
		}
		if status.PersistedEnabled != want || status.EffectiveEnabled != want || status.EnvironmentOverride || status.Source != config.TelemetrySourceConfig || !status.EndpointAvailable || status.IdentityPresent {
			t.Fatalf("typed Go readback=%+v, want enabled=%v", status, want)
		}
		persisted(want)
	}
	read(true)
	for _, step := range []struct {
		operation capability.ID
		enabled   bool
	}{{capability.TelemetryDisable, false}, {capability.TelemetryEnable, true}} {
		reply := call(step.operation, false)
		if reply.Error != nil {
			t.Fatalf("%s rejected: %+v", step.operation, reply.Error)
		}
		var ack application.TelemetryStatus
		if err := json.Unmarshal(reply.Payload, &ack); err != nil {
			t.Fatal(err)
		}
		if ack.PersistedEnabled != step.enabled || ack.EffectiveEnabled != step.enabled || ack.Source != config.TelemetrySourceConfig {
			t.Fatalf("%s typed acknowledgement=%+v", step.operation, ack)
		}
		read(step.enabled)
	}
	for _, raw := range []json.RawMessage{
		json.RawMessage(`{"confirmed":"true"}`),
		json.RawMessage(`{"interface":"operator"}`),
		json.RawMessage(`{"authorization":"operator"}`),
	} {
		response := invoke(capability.TelemetryDisable, raw)
		if response.Error == nil || response.Error.Code != desktopprotocol.ErrorInvalidArgument || len(response.Payload) != 0 {
			t.Fatalf("invalid mutation scope accepted: %+v", response)
		}
		persisted(true)
	}
	t.Setenv(config.TelemetryEnv, "1")
	reply := call(capability.TelemetryDisable, false)
	if reply.Error != nil {
		t.Fatalf("override mutation rejected: %+v", reply.Error)
	}
	var overridden application.TelemetryStatus
	if err := json.Unmarshal(reply.Payload, &overridden); err != nil {
		t.Fatal(err)
	}
	if overridden.PersistedEnabled || !overridden.EffectiveEnabled || !overridden.EnvironmentOverride || overridden.Source != config.TelemetrySourceEnv {
		t.Fatalf("environment/persisted telemetry provenance lost: %+v", overridden)
	}
	persisted(false)
	t.Setenv(config.TelemetryEnv, "")
	read(false)
}
