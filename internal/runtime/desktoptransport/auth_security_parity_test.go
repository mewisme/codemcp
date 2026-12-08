//go:build linux

package desktoptransport

import (
	"bytes"
	"encoding/json"
	"fmt"
	"strings"
	"testing"

	"go.mewis.me/codemcp/internal/application"
	"go.mewis.me/codemcp/internal/capability"
	"go.mewis.me/codemcp/internal/configformat"
	"go.mewis.me/codemcp/internal/runtime/desktopprotocol"
)

func TestDesktopAuthStatusAndPolicyAuthenticatedGoOwnerParity(t *testing.T) {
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
	if initialized.MCPToken == "" {
		t.Fatal("test setup did not initialize Go MCP credentials")
	}
	dispatcher := application.NewDispatcher()
	if err := application.BindAuthOperations(dispatcher); err != nil {
		t.Fatal(err)
	}
	for _, id := range []capability.ID{capability.AuthStatus, capability.AuthMCPEnable, capability.AuthMCPDisable} {
		spec, ok := capability.Lookup(id)
		if !ok || !dispatcher.Bound(id) || spec.Audience != capability.AudienceOperator || spec.Authorization != capability.AuthorizationOperator {
			t.Fatalf("Go auth operation %s lacks authenticated Desktop owner: %+v", id, spec)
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
	call := func(id capability.ID, input any, confirmed bool) desktopprotocol.Envelope {
		t.Helper()
		sequence++
		requestID := desktopprotocol.RequestID(fmt.Sprintf("req_%016x", sequence))
		request := desktopprotocol.Envelope{
			Version: binding.Version, Kind: desktopprotocol.KindRequest, Channel: desktopprotocol.ChannelControl,
			RuntimeID: binding.RuntimeID, RunID: binding.RunID, TargetID: binding.TargetID,
			SessionID: binding.SessionID, RequestID: requestID, Name: string(id),
			Payload: mustJSON(t, InvokePayload{Input: mustJSON(t, input), Confirmed: confirmed}),
		}
		if err := writeWireFrame(control, wireFrame{Envelope: request}); err != nil {
			t.Fatal(err)
		}
		reply, err := readWireFrame(control)
		if err != nil {
			t.Fatal(err)
		}
		if reply.Envelope.Kind != desktopprotocol.KindResponse || reply.Envelope.RequestID != requestID {
			t.Fatalf("uncorrelated auth operation reply: %+v", reply.Envelope)
		}
		if bytes.Contains(reply.Envelope.Payload, []byte(initialized.MCPToken)) || bytes.Contains(reply.Envelope.Payload, []byte("token_hash")) {
			t.Fatalf("%s leaked confidential Go managed credential material", id)
		}
		return reply.Envelope
	}
	success := func(id capability.ID, input any, confirmed bool) application.AuthStatus {
		t.Helper()
		reply := call(id, input, confirmed)
		if reply.Error != nil {
			t.Fatalf("%s denied: %+v", id, reply.Error)
		}
		var value application.AuthStatus
		if err := json.Unmarshal(reply.Payload, &value); err != nil {
			t.Fatalf("%s returned malformed auth status: %v", id, err)
		}
		if strings.Contains(string(reply.Payload), initialized.MCPToken) {
			t.Fatal("credential returned through status")
		}
		return value
	}
	reject := func(id capability.ID, input any, confirmed bool, expected desktopprotocol.ErrorCode) {
		t.Helper()
		reply := call(id, input, confirmed)
		if reply.Error == nil || reply.Error.Code != expected || len(reply.Payload) != 0 {
			t.Fatalf("%s expected %s, got error=%+v payload=%s", id, expected, reply.Error, reply.Payload)
		}
	}
	rotate, ok := capability.Lookup(capability.AuthMCPRotate)
	if !ok {
		t.Fatal("missing canonical MCP token rotation operation")
	}
	surface, ok := rotate.Surface(capability.SurfaceDesktop)
	if !ok || !desktopOperationReadiness(dispatcher, rotate, surface).Ready {
		t.Fatal("bound MCP token rotation must be advertised through its protected native entry")
	}
	reject(capability.AuthMCPRotate, map[string]any{}, true, desktopprotocol.ErrorUnsupported)
	protectedRotate := capability.ID(ProtectedMCPRotateRequest)
	reject(protectedRotate, map[string]any{}, false, desktopprotocol.ErrorInvalidArgument)
	reject(protectedRotate, map[string]any{"token": "forged"}, true, desktopprotocol.ErrorInvalidArgument)
	rotated := call(protectedRotate, map[string]any{}, true)
	if rotated.Error != nil {
		t.Fatalf("protected rotation denied: %+v", rotated.Error)
	}
	var rotation application.AuthRotationResult
	if err := json.Unmarshal(rotated.Payload, &rotation); err != nil || rotation.Token == "" || rotation.Token == initialized.MCPToken || !rotation.Status.MCPConfigured {
		t.Fatalf("protected rotation returned no new one-time token: err=%v %+v", err, rotation.Status)
	}
	initialized.MCPToken = rotation.Token
	initial := success(capability.AuthStatus, map[string]any{}, false)
	if !initial.MCPEnabled || !initial.MCPConfigured || initial.CleartextHTTP || initial.UnauthenticatedLoopback {
		t.Fatalf("default Go authentication flags not preserved: %+v", initial)
	}
	if injected := success(capability.AuthStatus, map[string]any{"token_hash": "forged"}, false); injected != initial {
		t.Fatalf("extra read-only fields changed Go-authored status: %+v", injected)
	}
	reject(capability.AuthMCPDisable, map[string]any{}, false, desktopprotocol.ErrorInvalidArgument)
	if !success(capability.AuthStatus, map[string]any{}, false).MCPEnabled {
		t.Fatal("unconfirmed disable mutated Go authorization")
	}
	if _, err := application.SetConfigField(t.Context(), "transports.http.mcp.enabled", "true"); err != nil {
		t.Fatalf("enable local HTTP MCP endpoint for auth policy test: %v", err)
	}
	if denied := call(capability.AuthMCPDisable, map[string]any{}, true); denied.Error == nil || len(denied.Payload) != 0 {
		t.Fatalf("Go accepted disabling MCP authentication without a safe loopback policy: %+v", denied.Error)
	}
	if _, err := application.SetConfigField(t.Context(), "transports.http.security.allow_unauthenticated_loopback", "true"); err != nil {
		t.Fatalf("safe local test policy setup: %v", err)
	}
	disabled := success(capability.AuthMCPDisable, map[string]any{}, true)
	if disabled.MCPEnabled || !disabled.MCPConfigured {
		t.Fatalf("Go status incorrect after policy disable: %+v", disabled)
	}
	if disabled.CloudflareEnabled != initial.CloudflareEnabled || disabled.CloudflareConfigured != initial.CloudflareConfigured {
		t.Fatalf("HTTP MCP auth disable changed independent Cloudflare authentication: before=%+v after=%+v", initial, disabled)
	}
	if status := success(capability.AuthStatus, map[string]any{}, false); status.MCPEnabled || !status.MCPConfigured {
		t.Fatalf("Go owner failed to persist disabled policy: %+v", status)
	}
	reject(capability.AuthMCPEnable, map[string]any{}, false, desktopprotocol.ErrorInvalidArgument)
	enabled := success(capability.AuthMCPEnable, map[string]any{}, true)
	if !enabled.MCPEnabled || !enabled.MCPConfigured {
		t.Fatalf("Go status incorrect after policy enable: %+v", enabled)
	}
	if enabled.CloudflareEnabled != initial.CloudflareEnabled || enabled.CloudflareConfigured != initial.CloudflareConfigured {
		t.Fatalf("HTTP MCP auth enable changed independent Cloudflare authentication: before=%+v after=%+v", initial, enabled)
	}
	if status := success(capability.AuthStatus, map[string]any{}, false); !status.MCPEnabled || !status.MCPConfigured {
		t.Fatalf("Go owner failed to persist enabled policy: %+v", status)
	}
}
