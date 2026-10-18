//go:build linux

package desktoptransport

import (
	"bytes"
	"encoding/json"
	"fmt"
	"net"
	"os"
	"path/filepath"
	"testing"
	"time"

	"go.mewis.me/codemcp/internal/application"
	"go.mewis.me/codemcp/internal/capability"
	"go.mewis.me/codemcp/internal/config"
	"go.mewis.me/codemcp/internal/configbundle"
	"go.mewis.me/codemcp/internal/runtime/desktopprotocol"
)

func TestDesktopConfigurationVerifyAuthenticatedGoOwner(t *testing.T) {
	root := t.TempDir()
	t.Setenv("CM_CONFIG_DIR", root)
	if _, err := application.Initialize(application.InitOptions{}); err != nil {
		t.Fatal(err)
	}
	dispatcher := application.NewDispatcher()
	if err := application.BindRemoteOperatorOperations(dispatcher, application.RemoteOperatorServices{}); err != nil {
		t.Fatal(err)
	}
	spec, exists := capability.Lookup(capability.ConfigVerify)
	if !exists || !dispatcher.Bound(capability.ConfigVerify) || spec.Audience != capability.AudienceOperator ||
		spec.Authorization != capability.AuthorizationOperator || requiresDesktopConfirmation(spec) {
		t.Fatalf("config.verify missing authorized Go read: %+v", spec)
	}
	if _, err := config.VerifyAt(root); err != nil {
		t.Fatalf("local verification fixture invalid: %v", err)
	}
	call := desktopConfigurationControl(t, root, dispatcher)
	reply := call(capability.ConfigVerify, false)
	if reply.Error != nil {
		t.Fatalf("valid configuration denied: %+v", reply.Error)
	}
	var verified config.VerifyResult
	if err := json.Unmarshal(reply.Payload, &verified); err != nil {
		t.Fatal(err)
	}
	if verified.Format == "" || verified.Files < 1 {
		t.Fatalf("invalid canonical verification evidence: %+v", verified)
	}
	if err := os.WriteFile(config.Path(), []byte("{invalid-json"), 0600); err != nil {
		t.Fatal(err)
	}
	reply = call(capability.ConfigVerify, false)
	if reply.Error == nil || len(reply.Payload) != 0 {
		t.Fatalf("invalid configuration was verified or returned sensitive payload: %+v", reply)
	}
}

func TestDesktopConfigurationExportConfirmedSecretExcludedGoOwner(t *testing.T) {
	root := t.TempDir()
	t.Setenv("CM_CONFIG_DIR", root)
	if err := config.Save(config.Default()); err != nil {
		t.Fatal(err)
	}
	const secret = "desktop-configuration-export-sentinel"
	if _, err := application.NewSettingService().Set(t.Context(), "telegram.token", secret); err != nil {
		t.Fatal(err)
	}
	dispatcher := application.NewDispatcher()
	if err := application.BindSettingOperations(dispatcher, application.NewSettingService()); err != nil {
		t.Fatal(err)
	}
	spec, exists := capability.Lookup(capability.ConfigExport)
	if !exists || !dispatcher.Bound(capability.ConfigExport) ||
		spec.Audience != capability.AudienceOperator || spec.Authorization != capability.AuthorizationOperator {
		t.Fatalf("config.export missing authorized Go owner: %+v", spec)
	}
	call := desktopConfigurationControl(t, root, dispatcher)
	unconfirmed := call(capability.ConfigExport, false)
	if requiresDesktopConfirmation(spec) {
		if unconfirmed.Error == nil || unconfirmed.Error.Code != desktopprotocol.ErrorInvalidArgument || len(unconfirmed.Payload) != 0 {
			t.Fatalf("unconfirmed export bypassed mandatory confirmation: %+v", unconfirmed)
		}
	} else if unconfirmed.Error != nil {
		t.Fatalf("unconfirmed export rejected despite canonical optional policy: %+v", unconfirmed.Error)
	}
	reply := call(capability.ConfigExport, true)
	if reply.Error != nil {
		t.Fatalf("confirmed export failed: %+v", reply.Error)
	}
	var document application.ConfigExportDocument
	if err := json.Unmarshal(reply.Payload, &document); err != nil {
		t.Fatal(err)
	}
	var bundle configbundle.Envelope
	if err := json.Unmarshal(document.Data, &bundle); err != nil {
		t.Fatal(err)
	}
	if bundle.SecretPolicy != configbundle.SecretPolicyExcluded || len(bundle.Files) == 0 ||
		filepath.Ext(document.FileName) != ".json" {
		t.Fatalf("invalid safe export metadata: filename=%q policy=%q files=%d", document.FileName, bundle.SecretPolicy, len(bundle.Files))
	}
	if bytes.Contains(reply.Payload, []byte(secret)) || bytes.Contains(document.Data, []byte(secret)) ||
		bytes.Contains(reply.Payload, []byte("token_hash")) {
		t.Fatal("configuration export leaked managed secret material")
	}
	for _, file := range bundle.Files {
		if bytes.Contains(file.Data, []byte(secret)) {
			t.Fatalf("configuration export leaked managed credential in %q", file.Path)
		}
	}
}

func desktopConfigurationControl(t *testing.T, root string, dispatcher *application.Dispatcher) func(capability.ID, bool) desktopprotocol.Envelope {
	t.Helper()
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
	hello := testHello(registry.RuntimeBinding().TargetID)
	if err := writeWireFrame(unauthorized, wireFrame{
		Auth: "invalid-bootstrap",
		Envelope: desktopprotocol.Envelope{Version: desktopprotocol.Version, Kind: desktopprotocol.KindHello,
			Channel: desktopprotocol.ChannelControl, TargetID: registry.RuntimeBinding().TargetID,
			Payload: mustJSON(t, hello)},
	}); err != nil {
		t.Fatal(err)
	}
	if conn, ok := unauthorized.(net.Conn); ok {
		_ = conn.SetReadDeadline(time.Now().Add(time.Second))
	}
	if _, err := readWireFrame(unauthorized); err == nil {
		t.Fatal("unauthenticated control connection received handshake")
	}
	_ = unauthorized.Close()
	if registry.SessionCount() != 0 {
		t.Fatal("unauthorized connection acquired a Desktop session")
	}
	control, binding, _ := openControlSession(t, endpoint, registry.RuntimeBinding(), issueServerBootstrap(t, server))
	t.Cleanup(func() { _ = control.Close() })
	if conn, ok := control.(net.Conn); ok {
		_ = conn.SetDeadline(time.Now().Add(10 * time.Second))
	}
	if binding.RunID != registry.RuntimeBinding().RunID ||
		binding.TargetID != registry.RuntimeBinding().TargetID || binding.SessionID == "" {
		t.Fatalf("authenticated control session was bound to wrong runtime: %+v", binding)
	}
	sequence := 0
	return func(operation capability.ID, confirmed bool) desktopprotocol.Envelope {
		t.Helper()
		sequence++
		requestID := desktopprotocol.RequestID(fmt.Sprintf("req_%016x", sequence))
		request := desktopprotocol.Envelope{
			Version: binding.Version, Kind: desktopprotocol.KindRequest, Channel: desktopprotocol.ChannelControl,
			RuntimeID: binding.RuntimeID, RunID: binding.RunID, TargetID: binding.TargetID,
			SessionID: binding.SessionID, RequestID: requestID, Name: string(operation),
			Payload: mustJSON(t, InvokePayload{Input: mustJSON(t, map[string]any{}), Confirmed: confirmed}),
		}
		if err := writeWireFrame(control, wireFrame{Envelope: request}); err != nil {
			t.Fatal(err)
		}
		frame, err := readWireFrame(control)
		if err != nil {
			t.Fatal(err)
		}
		reply := frame.Envelope
		if reply.Kind != desktopprotocol.KindResponse || reply.RequestID != requestID ||
			reply.RunID != binding.RunID || reply.RuntimeID != binding.RuntimeID ||
			reply.TargetID != binding.TargetID || reply.SessionID != binding.SessionID {
			t.Fatalf("%s response not bound to authenticated control session: %+v", operation, reply)
		}
		return reply
	}
}
