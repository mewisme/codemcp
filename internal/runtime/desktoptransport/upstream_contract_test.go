//go:build linux

package desktoptransport

import (
	"bytes"
	"encoding/json"
	"fmt"
	"path/filepath"
	"testing"

	"go.mewis.me/codemcp/internal/application"
	"go.mewis.me/codemcp/internal/capability"
	"go.mewis.me/codemcp/internal/runtime/desktopprotocol"
	"go.mewis.me/codemcp/internal/upstream"
)

func TestDesktopUpstreamAuthenticatedOfflineOwnerParity(t *testing.T) {
	root := t.TempDir()
	t.Setenv("CM_CONFIG_DIR", root)
	store := upstream.NewStore(filepath.Join(root, "upstreams.json"))
	manager := upstream.NewManager(store)
	if err := manager.Load(); err != nil {
		t.Fatal(err)
	}
	dispatcher := application.NewDispatcher()
	if err := application.BindUpstreamOperations(dispatcher, application.NewUpstreamService(manager)); err != nil {
		t.Fatal(err)
	}
	operations := []capability.ID{
		capability.UpstreamServerList, capability.UpstreamServerShow, capability.UpstreamServerAdd,
		capability.UpstreamServerConfigure, capability.UpstreamServerRemove,
		capability.UpstreamServerEnable, capability.UpstreamServerDisable,
	}
	for _, id := range operations {
		spec, exists := capability.Lookup(id)
		contract, available := spec.Surface(capability.SurfaceDesktop)
		if !exists || !dispatcher.Bound(id) || !available || contract.State == capability.SurfaceExempt ||
			spec.Audience != capability.AudienceOperator || spec.Authorization != capability.AuthorizationOperator {
			t.Fatalf("operation %s lacks authorized Desktop Go owner", id)
		}
	}
	registry := testRegistry(t)
	server, err := Start(t.Context(), Options{Root: root, Registry: registry, Operations: dispatcher})
	if err != nil {
		t.Fatal(err)
	}
	defer server.Close()
	control, binding, _ := openControlSession(t, endpointByKind(t, server.Discovery(), EndpointUnixSocket), registry.RuntimeBinding(), issueServerBootstrap(t, server))
	defer control.Close()

	sequence := 0
	call := func(operation capability.ID, input any, confirmed bool) desktopprotocol.Envelope {
		t.Helper()
		sequence++
		requestID := desktopprotocol.RequestID(fmt.Sprintf("req_%016x", sequence))
		request := desktopprotocol.Envelope{
			Version: binding.Version, Kind: desktopprotocol.KindRequest, Channel: desktopprotocol.ChannelControl,
			RuntimeID: binding.RuntimeID, RunID: binding.RunID, TargetID: binding.TargetID,
			SessionID: binding.SessionID, RequestID: requestID, Name: string(operation),
			Payload: mustJSON(t, InvokePayload{Input: mustJSON(t, input), Confirmed: confirmed}),
		}
		if err := writeWireFrame(control, wireFrame{Envelope: request}); err != nil {
			t.Fatal(err)
		}
		frame, err := readWireFrame(control)
		if err != nil {
			t.Fatal(err)
		}
		if frame.Envelope.RequestID != requestID || frame.Envelope.Kind != desktopprotocol.KindResponse {
			t.Fatalf("uncorrelated upstream response for %s: %+v", operation, frame.Envelope)
		}
		return frame.Envelope
	}
	ok := func(operation capability.ID, input any, confirmed bool, target any) {
		t.Helper()
		response := call(operation, input, confirmed)
		if response.Error != nil {
			t.Fatalf("%s rejected: %+v", operation, response.Error)
		}
		if bytes.Contains(response.Payload, []byte("PRIVATE_SENTINEL")) {
			t.Fatalf("%s exposed upstream server secret over Desktop transport", operation)
		}
		if err := json.Unmarshal(response.Payload, target); err != nil {
			t.Fatalf("%s invalid typed payload: %v", operation, err)
		}
	}
	reject := func(operation capability.ID, input any, confirmed bool, code desktopprotocol.ErrorCode) {
		t.Helper()
		response := call(operation, input, confirmed)
		if response.Error == nil || response.Error.Code != code || (len(response.Payload) != 0 && string(response.Payload) != "null") {
			t.Fatalf("%s negative path: got error=%+v payload=%s, want %s", operation, response.Error, response.Payload, code)
		}
	}
	fixture := upstream.Server{ID: "offline-fixture", Name: "Offline Fixture", Transport: "stdio", Command: "unused-offline-fixture-command", Enabled: false, Auth: upstream.AuthConfig{Type: "none"}, Env: map[string]string{"API_TOKEN": "PRIVATE_SENTINEL"}}
	var servers []upstream.Server
	ok(capability.UpstreamServerList, map[string]any{}, false, &servers)
	if len(servers) != 0 {
		t.Fatalf("expected isolated empty Go upstream store: %+v", servers)
	}
	reject(capability.UpstreamServerShow, application.UpstreamIDInput{ID: fixture.ID}, false, desktopprotocol.ErrorNotFound)
	reject(capability.UpstreamServerShow, map[string]any{"ID": fixture.ID, "Unknown": true}, false, desktopprotocol.ErrorInvalidArgument)
	reject(capability.UpstreamServerAdd, application.UpstreamServerInput{Server: upstream.Server{ID: "invalid", Transport: "stdio"}}, true, desktopprotocol.ErrorInvalidArgument)
	var added upstream.Server
	ok(capability.UpstreamServerAdd, application.UpstreamServerInput{Server: fixture}, true, &added)
	if added.ID != fixture.ID || added.Enabled || added.Transport != "stdio" || added.Command != fixture.Command {
		t.Fatalf("Go-owned upstream add mismatch: %+v", added)
	}
	if added.Env["API_TOKEN"] != "<redacted>" {
		t.Fatalf("Desktop add did not redact the managed environment field: %+v", added.Env)
	}
	reject(capability.UpstreamServerAdd, application.UpstreamServerInput{Server: fixture}, true, desktopprotocol.ErrorConflict)
	var shown upstream.Server
	ok(capability.UpstreamServerShow, application.UpstreamIDInput{ID: fixture.ID}, false, &shown)
	if shown.ID != added.ID || shown.Command != fixture.Command {
		t.Fatalf("Go-owned upstream show mismatch: %+v", shown)
	}
	if shown.Env["API_TOKEN"] != "<redacted>" {
		t.Fatalf("Desktop show did not redact the managed environment field: %+v", shown.Env)
	}
	ownerPrecondition := func() string {
		t.Helper()
		var detail struct {
			ExpectedFingerprint string `json:"expected_fingerprint"`
		}
		ok(capability.UpstreamServerShow, application.UpstreamIDInput{ID: fixture.ID}, false, &detail)
		if len(detail.ExpectedFingerprint) != 64 || detail.ExpectedFingerprint == application.UpstreamFingerprint(shown) {
			t.Fatalf("Desktop precondition missing, invalid or unkeyed")
		}
		return detail.ExpectedFingerprint
	}
	ok(capability.UpstreamServerList, map[string]any{}, false, &servers)
	if len(servers) != 1 || servers[0].ID != fixture.ID {
		t.Fatalf("Go-owned list did not reflect add: %+v", servers)
	}
	modified := shown
	modified.Name = "Offline Updated"
	reject(capability.UpstreamServerConfigure, map[string]any{"ID": fixture.ID, "Server": modified, "Unknown": true}, true, desktopprotocol.ErrorInvalidArgument)
	reject(capability.UpstreamServerConfigure, application.UpstreamUpdateInput{ID: fixture.ID, Server: modified}, true, desktopprotocol.ErrorInvalidArgument)
	reject(capability.UpstreamServerConfigure, application.UpstreamUpdateInput{ID: fixture.ID, Server: modified, ExpectedFingerprint: "stale"}, true, desktopprotocol.ErrorConflict)
	ok(capability.UpstreamServerConfigure, application.UpstreamUpdateInput{ID: fixture.ID, Server: modified, ExpectedFingerprint: ownerPrecondition()}, true, &shown)
	if shown.Name != modified.Name {
		t.Fatalf("Go-owned update was not applied: %+v", shown)
	}
	reject(capability.UpstreamServerEnable, application.UpstreamIDInput{ID: "missing-offline", ExpectedFingerprint: "stale"}, false, desktopprotocol.ErrorNotFound)
	reject(capability.UpstreamServerEnable, application.UpstreamIDInput{ID: fixture.ID}, true, desktopprotocol.ErrorInvalidArgument)
	var enabled upstream.Server
	ok(capability.UpstreamServerEnable, application.UpstreamIDInput{ID: fixture.ID, ExpectedFingerprint: ownerPrecondition()}, true, &enabled)
	if !enabled.Enabled {
		t.Fatalf("Go owner did not enable offline configuration: %+v", enabled)
	}
	reject(capability.UpstreamServerDisable, application.UpstreamIDInput{ID: "missing-offline", ExpectedFingerprint: "stale"}, false, desktopprotocol.ErrorNotFound)
	var disabled upstream.Server
	ok(capability.UpstreamServerDisable, application.UpstreamIDInput{ID: fixture.ID, ExpectedFingerprint: ownerPrecondition()}, true, &disabled)
	if disabled.Enabled {
		t.Fatalf("Go owner did not disable offline configuration: %+v", disabled)
	}
	persisted, err := store.Load()
	if err != nil || len(persisted) != 1 || persisted[0].Name != modified.Name || persisted[0].Enabled || persisted[0].Env["API_TOKEN"] != "PRIVATE_SENTINEL" {
		t.Fatalf("persisted offline fixture mismatch: servers=%+v err=%v", persisted, err)
	}
	reject(capability.UpstreamServerRemove, application.UpstreamIDInput{ID: "missing-offline"}, false, desktopprotocol.ErrorInvalidArgument)
	reject(capability.UpstreamServerRemove, application.UpstreamIDInput{ID: "missing-offline", ExpectedFingerprint: "stale"}, true, desktopprotocol.ErrorNotFound)
	reject(capability.UpstreamServerRemove, application.UpstreamIDInput{ID: fixture.ID, ExpectedFingerprint: "stale"}, true, desktopprotocol.ErrorConflict)
	var removed upstream.Server
	ok(capability.UpstreamServerRemove, application.UpstreamIDInput{ID: fixture.ID, ExpectedFingerprint: ownerPrecondition()}, true, &removed)
	if removed.ID != fixture.ID {
		t.Fatalf("Go owner removed wrong upstream: %+v", removed)
	}
	reject(capability.UpstreamServerShow, application.UpstreamIDInput{ID: fixture.ID}, false, desktopprotocol.ErrorNotFound)
	ok(capability.UpstreamServerList, map[string]any{}, false, &servers)
	if len(servers) != 0 {
		t.Fatalf("Go owner retained removed upstream: %+v", servers)
	}
	final, err := store.Load()
	if err != nil || len(final) != 0 {
		t.Fatalf("removed fixture still persisted: %+v err=%v", final, err)
	}
	for _, id := range operations {
		unbound := application.NewDispatcher()
		result, err := dispatchDesktopOperation(t.Context(), unbound, string(id), mustJSON(t, InvokePayload{Input: mustJSON(t, application.UpstreamIDInput{ID: fixture.ID}), Confirmed: true}))
		if result != nil || application.ErrorCodeOf(err) != application.ErrorUnsupported {
			t.Fatalf("unbound %s was permitted: result=%+v err=%v", id, result, err)
		}
	}
}
