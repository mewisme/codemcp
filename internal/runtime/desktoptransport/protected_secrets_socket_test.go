//go:build linux

package desktoptransport

import (
	"bytes"
	"encoding/json"
	"fmt"
	"testing"

	"go.mewis.me/codemcp/internal/application"
	"go.mewis.me/codemcp/internal/capability"
	"go.mewis.me/codemcp/internal/config"
	"go.mewis.me/codemcp/internal/configformat"
	"go.mewis.me/codemcp/internal/runtime/desktopprotocol"
)

func TestProtectedConfigMutationOverAuthenticatedDesktopChannelAndGenericRejections(t *testing.T) {
	root := t.TempDir()
	t.Setenv("CM_CONFIG_DIR", root)
	if err := configformat.SetRootPath(root); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = configformat.SetRootPath("") })
	initialized, err := application.Initialize(application.InitOptions{})
	if err != nil {
		t.Fatal(err)
	}
	dispatcher := application.NewDispatcher()
	if err := application.BindSettingOperations(dispatcher, application.NewSettingService()); err != nil {
		t.Fatal(err)
	}
	if err := application.BindAuthOperations(dispatcher); err != nil {
		t.Fatal(err)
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
	call := func(name string, input any, confirmed bool) desktopprotocol.Envelope {
		t.Helper()
		sequence++
		requestID := desktopprotocol.RequestID(fmt.Sprintf("req_%016x", sequence))
		request := desktopprotocol.Envelope{
			Version: binding.Version, Kind: desktopprotocol.KindRequest, Channel: desktopprotocol.ChannelControl,
			RuntimeID: binding.RuntimeID, RunID: binding.RunID, TargetID: binding.TargetID,
			SessionID: binding.SessionID, RequestID: requestID, Name: name,
			Payload: mustJSON(t, InvokePayload{Input: mustJSON(t, input), Confirmed: confirmed}),
		}
		if err := writeWireFrame(control, wireFrame{Envelope: request}); err != nil {
			t.Fatal(err)
		}
		reply, err := readWireFrame(control)
		if err != nil {
			t.Fatal(err)
		}
		if bytes.Contains(reply.Envelope.Payload, []byte(initialized.MCPToken)) || bytes.Contains(reply.Envelope.Payload, []byte("token_hash")) {
			t.Fatalf("%s leaked credential material", name)
		}
		return reply.Envelope
	}
	revision, err := config.Revision()
	if err != nil {
		t.Fatal(err)
	}
	key := "transports.http.mcp.port"
	mutate := map[string]any{"operation": "config.set", "key": key, "value": "9331", "expected_revision": revision}

	if reply := call(ProtectedConfigMutateRequest, mutate, false); reply.Error == nil || reply.Error.Code != desktopprotocol.ErrorInvalidArgument {
		t.Fatalf("unconfirmed protected mutation must be rejected: %+v", reply.Error)
	}
	if reply := call(string(capability.ConfigSet), map[string]any{"Key": key, "Value": "1", "CheckRevision": true}, true); reply.Error == nil {
		t.Fatal("generic Desktop config.set accepted a non-CodeGraph key")
	}
	if reply := call(string(capability.ConfigPatch), map[string]any{"Changes": []map[string]any{{"Key": key, "Value": "1"}}}, true); reply.Error == nil {
		t.Fatal("generic Desktop config.patch was served")
	}
	if reply := call(ProtectedTelegramSetupRequest, map[string]any{}, true); reply.Error == nil {
		t.Fatal("reserved protected name without a handler must not fall through to generic dispatch")
	}
	reply := call(ProtectedConfigMutateRequest, mutate, true)
	if reply.Error != nil {
		t.Fatalf("protected mutation denied: %+v", reply.Error)
	}
	var result application.DesktopConfigMutationResult
	if err := json.Unmarshal(reply.Payload, &result); err != nil || result.Revision == nil || *result.Revision != revision+1 {
		t.Fatalf("unexpected receipt: %v %s", err, reply.Payload)
	}
	if stale := call(ProtectedConfigMutateRequest, mutate, true); stale.Error == nil || stale.Error.Code != desktopprotocol.ErrorConflict {
		t.Fatalf("stale revision must conflict: %+v", stale.Error)
	}
	if loaded, _ := config.Load(); loaded.HTTP.MCP.Port != 9331 {
		t.Fatalf("persisted port = %d", loaded.HTTP.MCP.Port)
	}
}
