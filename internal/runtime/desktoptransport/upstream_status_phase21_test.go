//go:build linux

package desktoptransport

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"go.mewis.me/codemcp/internal/application"
	"go.mewis.me/codemcp/internal/capability"
	mcpoauth "go.mewis.me/codemcp/internal/oauth"
	"go.mewis.me/codemcp/internal/runtime/desktopprotocol"
	"go.mewis.me/codemcp/internal/upstream"
)

func TestDesktopUpstreamInspectionAndOAuthOfflineOwner(t *testing.T) {
	root := t.TempDir()
	t.Setenv("CM_CONFIG_DIR", root)
	store := upstream.NewStore(filepath.Join(root, "upstreams.json"))
	manager := upstream.NewManager(store)
	if err := manager.Load(); err != nil {
		t.Fatal(err)
	}
	disabled := upstream.Server{ID: "offline", Name: "Offline MCP", Transport: "http", URL: "https://example.invalid/mcp?token=PRIVATE_SENTINEL", Enabled: false, Auth: upstream.AuthConfig{Type: "oauth"}}
	if err := manager.Add(disabled); err != nil {
		t.Fatal(err)
	}
	oauthStore := mcpoauth.NewStore(filepath.Join(root, "oauth.json"))
	dispatcher := application.NewDispatcher()
	if err := application.BindUpstreamOperations(dispatcher, application.NewUpstreamService(manager)); err != nil {
		t.Fatal(err)
	}
	if err := application.BindRemoteOperatorOperations(dispatcher, application.RemoteOperatorServices{Upstream: manager, OAuth: oauthStore}); err != nil {
		t.Fatal(err)
	}
	operations := []capability.ID{
		capability.UpstreamServerStatus, capability.UpstreamServerTools, capability.UpstreamAuthStatus,
		capability.UpstreamAuthLogin, capability.UpstreamAuthLogout, capability.UpstreamAuthComplete,
	}
	for _, operation := range operations {
		spec, found := capability.Lookup(operation)
		if !found || !dispatcher.Bound(operation) {
			t.Fatalf("%s lacks a Go operation owner", operation)
		}
		contract, present := spec.Surface(capability.SurfaceDesktop)
		if !present || contract.State == capability.SurfaceExempt || spec.Audience != capability.AudienceOperator || spec.Authorization != capability.AuthorizationOperator {
			t.Fatalf("%s lacks an authenticated Desktop contract", operation)
		}
		if !desktopOperationReadiness(dispatcher, spec, contract).Ready {
			t.Fatalf("%s advertised unavailable despite bound Go owner", operation)
		}
	}
	registry := testRegistry(t)
	server, err := Start(t.Context(), Options{Root: root, Registry: registry, Operations: dispatcher})
	if err != nil {
		t.Fatal(err)
	}
	defer server.Close()
	control, binding, credential := openControlSession(t, endpointByKind(t, server.Discovery(), EndpointUnixSocket), registry.RuntimeBinding(), issueServerBootstrap(t, server))
	defer control.Close()
	sequence := 0
	call := func(operation capability.ID, input any, confirmed bool) desktopprotocol.Envelope {
		t.Helper()
		sequence++
		requestID := desktopprotocol.RequestID(fmt.Sprintf("req_%016x", sequence))
		if err := writeWireFrame(control, wireFrame{Envelope: desktopprotocol.Envelope{
			Version: binding.Version, Kind: desktopprotocol.KindRequest, Channel: desktopprotocol.ChannelControl,
			RuntimeID: binding.RuntimeID, RunID: binding.RunID, TargetID: binding.TargetID,
			SessionID: binding.SessionID, RequestID: requestID, Name: string(operation),
			Payload: mustJSON(t, InvokePayload{Input: mustJSON(t, input), Confirmed: confirmed}),
		}}); err != nil {
			t.Fatal(err)
		}
		frame, err := readWireFrame(control)
		if err != nil {
			t.Fatal(err)
		}
		response := frame.Envelope
		if response.Kind != desktopprotocol.KindResponse || response.RequestID != requestID || response.RunID != binding.RunID || response.TargetID != binding.TargetID || response.SessionID != binding.SessionID {
			t.Fatalf("%s reply escaped authenticated binding: %+v", operation, response)
		}
		for _, secret := range []string{credential, "PRIVATE_SENTINEL", "PRIVATE_CALLBACK_CODE", "\"access_token\"", "\"refresh_token\""} {
			if secret != "" && (bytes.Contains(response.Payload, []byte(secret)) || (response.Error != nil && bytes.Contains([]byte(response.Error.Message), []byte(secret)))) {
				t.Fatalf("%s leaked credential material", operation)
			}
		}
		return response
	}
	assertError := func(operation capability.ID, input any, confirmed bool, expected desktopprotocol.ErrorCode) {
		t.Helper()
		response := call(operation, input, confirmed)
		if response.Error == nil || response.Error.Code != expected || (len(response.Payload) != 0 && string(response.Payload) != "null") {
			t.Fatalf("%s expected terminal %s, got error=%+v payload=%s", operation, expected, response.Error, response.Payload)
		}
	}
	var health upstream.Status
	response := call(capability.UpstreamServerStatus, map[string]any{"id": disabled.ID, "refresh": false}, false)
	if response.Error != nil || json.Unmarshal(response.Payload, &health) != nil {
		t.Fatalf("offline status failed: %+v", response)
	}
	if health.ID != disabled.ID || health.Connected || health.Health != upstream.HealthDisabled || health.ToolCount != 0 {
		t.Fatalf("offline status invented a live upstream: %+v", health)
	}
	assertError(capability.UpstreamServerTools, map[string]any{"id": disabled.ID, "refresh": false}, false, desktopprotocol.ErrorInternal)
	assertError(capability.UpstreamServerStatus, map[string]any{"id": "missing", "refresh": false}, false, desktopprotocol.ErrorNotFound)
	assertError(capability.UpstreamServerTools, map[string]any{"id": "missing", "refresh": false}, false, desktopprotocol.ErrorNotFound)
	assertError(capability.UpstreamServerStatus, map[string]any{"id": disabled.ID, "refresh": false, "unexpected": true}, false, desktopprotocol.ErrorInvalidArgument)
	var auth mcpoauth.Status
	response = call(capability.UpstreamAuthStatus, map[string]any{"id": disabled.ID}, false)
	if response.Error != nil || json.Unmarshal(response.Payload, &auth) != nil {
		t.Fatalf("offline OAuth status failed: %+v", response)
	}
	if auth.ServerID != disabled.ID || auth.Configured || auth.Expired || auth.HasRefreshToken {
		t.Fatalf("unconfigured OAuth claimed active authorization: %+v", auth)
	}
	assertError(capability.UpstreamAuthLogin, map[string]any{"id": disabled.ID}, false, desktopprotocol.ErrorInternal)
	assertError(capability.UpstreamAuthLogin, map[string]any{"id": disabled.ID}, true, desktopprotocol.ErrorInternal)
	assertError(capability.UpstreamAuthComplete, map[string]any{"id": disabled.ID, "session_id": "unknown", "callback_url": "http://127.0.0.1/?code=PRIVATE_CALLBACK_CODE"}, false, desktopprotocol.ErrorUnavailable)
	assertError(capability.UpstreamAuthComplete, map[string]any{"id": disabled.ID, "session_id": "", "callback_url": "http://127.0.0.1/?code=PRIVATE_CALLBACK_CODE"}, true, desktopprotocol.ErrorUnavailable)
	response = call(capability.UpstreamAuthLogout, map[string]any{"id": disabled.ID}, false)
	if response.Error != nil || json.Unmarshal(response.Payload, &auth) != nil || auth.Configured {
		t.Fatalf("idempotent offline OAuth logout failed: %+v", response)
	}
	for _, operation := range operations {
		result, err := dispatchDesktopOperation(t.Context(), application.NewDispatcher(), string(operation), mustJSON(t, InvokePayload{Input: mustJSON(t, map[string]any{"id": disabled.ID}), Confirmed: true}))
		if result != nil || application.ErrorCodeOf(err) != application.ErrorUnsupported {
			t.Fatalf("unbound %s must be unavailable: result=%v err=%v", operation, result, err)
		}
	}
	foreign := binding
	foreign.RunID = desktopprotocol.RunID("run_ffffffffffffffff")
	request := desktopprotocol.Envelope{
		Version: foreign.Version, Kind: desktopprotocol.KindRequest, Channel: desktopprotocol.ChannelControl,
		RuntimeID: foreign.RuntimeID, RunID: foreign.RunID, TargetID: foreign.TargetID,
		SessionID: foreign.SessionID, RequestID: desktopprotocol.RequestID("req_ffffffffffffffff"),
		Name:    string(capability.UpstreamServerStatus),
		Payload: mustJSON(t, InvokePayload{Input: mustJSON(t, map[string]any{"id": disabled.ID, "refresh": false})}),
	}
	if err := writeWireFrame(control, wireFrame{Envelope: request}); err != nil {
		t.Fatal(err)
	}
	if connection, ok := control.(interface{ SetReadDeadline(time.Time) error }); ok {
		_ = connection.SetReadDeadline(time.Now().Add(time.Second))
	}
	frame, err := readWireFrame(control)
	if err == nil && frame.Envelope.Error == nil {
		t.Fatalf("foreign runtime executed Go-owned upstream status: %+v", frame.Envelope)
	}
	if err != nil && err != io.EOF && !strings.Contains(err.Error(), "closed") {
		t.Logf("foreign run disconnected with %v", err)
	}
}
