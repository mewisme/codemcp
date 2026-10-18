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
	"go.mewis.me/codemcp/internal/configformat"
	mcpoauth "go.mewis.me/codemcp/internal/oauth"
	"go.mewis.me/codemcp/internal/runtime/desktopprotocol"
	"go.mewis.me/codemcp/internal/upstream"
)

func TestDesktopUpstreamOAuthOfflineLogoutAndCallbackScope(t *testing.T) {
	root := t.TempDir()
	configformat.SetRootPath(root)
	t.Cleanup(func() { configformat.SetRootPath("") })
	store := upstream.NewStore(filepath.Join(root, "upstreams.json"))
	manager := upstream.NewManager(store)
	if err := manager.Load(); err != nil {
		t.Fatal(err)
	}
	for _, id := range []string{"alpha", "beta"} {
		if err := manager.Add(upstream.Server{ID: id, Name: id, Transport: "http", URL: "https://example.invalid/" + id, Enabled: false, Auth: upstream.AuthConfig{Type: "oauth"}}); err != nil {
			t.Fatal(err)
		}
	}
	oauthStore := mcpoauth.NewStore(filepath.Join(root, "oauth.json"))
	dispatcher := application.NewDispatcher()
	if err := application.BindRemoteOperatorOperations(dispatcher, application.RemoteOperatorServices{Upstream: manager, OAuth: oauthStore}); err != nil {
		t.Fatal(err)
	}
	registry := testRegistry(t)
	server, err := Start(t.Context(), Options{Root: root, Registry: registry, Operations: dispatcher})
	if err != nil {
		t.Fatal(err)
	}
	defer server.Close()
	control, binding, secret := openControlSession(t, endpointByKind(t, server.Discovery(), EndpointUnixSocket), registry.RuntimeBinding(), issueServerBootstrap(t, server))
	defer control.Close()
	call := func(sequence int, op capability.ID, input any, confirmed bool) desktopprotocol.Envelope {
		t.Helper()
		id := desktopprotocol.RequestID(fmt.Sprintf("req_%016x", sequence))
		if err := writeWireFrame(control, wireFrame{Envelope: desktopprotocol.Envelope{
			Version: binding.Version, Kind: desktopprotocol.KindRequest, Channel: desktopprotocol.ChannelControl,
			RuntimeID: binding.RuntimeID, RunID: binding.RunID, TargetID: binding.TargetID,
			SessionID: binding.SessionID, RequestID: id, Name: string(op),
			Payload: mustJSON(t, InvokePayload{Input: mustJSON(t, input), Confirmed: confirmed}),
		}}); err != nil {
			t.Fatal(err)
		}
		frame, err := readWireFrame(control)
		if err != nil {
			t.Fatal(err)
		}
		response := frame.Envelope
		if response.Kind != desktopprotocol.KindResponse || response.RequestID != id || response.RunID != binding.RunID || response.TargetID != binding.TargetID || response.SessionID != binding.SessionID {
			t.Fatalf("unscoped OAuth response: %+v", response)
		}
		for _, forbidden := range []string{secret, "CALLBACK_SECRET", "callback_url", "\"access_token\"", "\"refresh_token\""} {
			if bytes.Contains(response.Payload, []byte(forbidden)) || (response.Error != nil && bytes.Contains([]byte(response.Error.Message), []byte(forbidden))) {
				t.Fatalf("OAuth %s response exposed credential material", op)
			}
		}
		return response
	}
	sequence := 0
	reject := func(op capability.ID, input any, confirmed bool, code desktopprotocol.ErrorCode) {
		t.Helper()
		sequence++
		response := call(sequence, op, input, confirmed)
		if response.Error == nil || response.Error.Code != code || len(response.Payload) > 0 && string(response.Payload) != "null" {
			t.Fatalf("%s expected %s without payload; code=%v, got %+v", op, code, func() any {
				if response.Error != nil {
					return response.Error.Code
				}
				return nil
			}(), response)
		}
	}
	for _, serverID := range []string{"alpha", "beta"} {
		sequence++
		response := call(sequence, capability.UpstreamAuthStatus, map[string]any{"id": serverID}, false)
		var state mcpoauth.Status
		if response.Error != nil || json.Unmarshal(response.Payload, &state) != nil || state.ServerID != serverID || state.Configured || state.HasRefreshToken || state.Expired {
			t.Fatalf("%s unexpectedly authorized: %+v %+v", serverID, state, response.Error)
		}
	}
	reject(capability.UpstreamAuthComplete, map[string]any{"id": "alpha", "session_id": "not-a-session", "callback_url": "http://127.0.0.1/callback?code=CALLBACK_SECRET"}, true, desktopprotocol.ErrorUnavailable)
	reject(capability.UpstreamAuthComplete, map[string]any{"id": "beta", "session_id": "not-a-session", "callback_url": "http://127.0.0.1/callback?code=CALLBACK_SECRET"}, false, desktopprotocol.ErrorUnavailable)
	reject(capability.UpstreamAuthComplete, map[string]any{"id": "alpha", "session_id": "not-a-session", "callback_url": "http://127.0.0.1/callback?code=CALLBACK_SECRET", "extra": "unsafe"}, true, desktopprotocol.ErrorInvalidArgument)
	for _, serverID := range []string{"alpha", "beta"} {
		sequence++
		response := call(sequence, capability.UpstreamAuthLogout, map[string]any{"id": serverID}, true)
		var state mcpoauth.Status
		if response.Error != nil || json.Unmarshal(response.Payload, &state) != nil || state.ServerID != serverID || state.Configured || state.HasRefreshToken {
			t.Fatalf("%s offline logout was not idempotent: %+v %+v", serverID, state, response.Error)
		}
		stored, err := oauthStore.Status(serverID)
		if err != nil || stored.Configured || stored.HasRefreshToken {
			t.Fatalf("%s offline store mutated: %+v %v", serverID, stored, err)
		}
	}
}
