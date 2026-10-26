//go:build linux

package desktoptransport

import (
	"encoding/json"
	"fmt"
	"strings"
	"testing"

	"go.mewis.me/codemcp/internal/application"
	"go.mewis.me/codemcp/internal/capability"
	"go.mewis.me/codemcp/internal/config"
	"go.mewis.me/codemcp/internal/configformat"
	"go.mewis.me/codemcp/internal/runtime/desktopprotocol"
)

func TestDesktopCodeGraphConfigGetAuthenticatedPresentation(t *testing.T) {
	root := t.TempDir()
	t.Setenv("CM_CONFIG_DIR", root)
	if err := configformat.SetRootPath(root); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = configformat.SetRootPath("") })
	if err := config.Save(config.Default()); err != nil {
		t.Fatal(err)
	}
	dispatcher := application.NewDispatcher()
	if err := application.BindSettingOperations(dispatcher, application.NewSettingService()); err != nil {
		t.Fatal(err)
	}
	spec, ok := capability.Lookup(capability.ConfigGet)
	if !ok || !dispatcher.Bound(capability.ConfigGet) || spec.Audience != capability.AudienceOperator || spec.Authorization != capability.AuthorizationOperator {
		t.Fatal("Desktop config.get must be a bound canonical Go operator read")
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
	call := func(input any) desktopprotocol.Envelope {
		t.Helper()
		sequence++
		requestID := desktopprotocol.RequestID(fmt.Sprintf("req_%016x", sequence))
		request := desktopprotocol.Envelope{
			Version: binding.Version, Kind: desktopprotocol.KindRequest, Channel: desktopprotocol.ChannelControl,
			RuntimeID: binding.RuntimeID, RunID: binding.RunID, TargetID: binding.TargetID,
			SessionID: binding.SessionID, RequestID: requestID, Name: string(capability.ConfigGet),
			Payload: mustJSON(t, InvokePayload{Input: mustJSON(t, input)}),
		}
		if err := writeWireFrame(control, wireFrame{Envelope: request}); err != nil {
			t.Fatal(err)
		}
		frame, err := readWireFrame(control)
		if err != nil {
			t.Fatal(err)
		}
		if frame.Envelope.Kind != desktopprotocol.KindResponse || frame.Envelope.RequestID != requestID {
			t.Fatalf("config.get response lost authenticated request identity: %+v", frame.Envelope)
		}
		return frame.Envelope
	}
	response := call(application.ConfigGetInput{Key: "integrations.codegraph.enabled"})
	if response.Error != nil {
		t.Fatalf("Go config owner denied CodeGraph read: %+v", response.Error)
	}
	var result application.SettingResult
	if err := json.Unmarshal(response.Payload, &result); err != nil {
		t.Fatalf("Go typed config.get projection invalid: %v", err)
	}
	if result.Spec.Key != "integrations.codegraph.enabled" || result.Value != "true" || result.Spec.Secret {
		t.Fatalf("CodeGraph setting is not a safe Go-owned boolean: %+v", result)
	}
	if strings.Contains(strings.ToLower(string(response.Payload)), "token_hash") {
		t.Fatal("Go setting presentation included a credential hash")
	}
	for _, invalid := range []application.ConfigGetInput{
		{Key: "nonexistent.phase21.setting"},
		{Key: "integrations.codegraph.enabled", Reveal: true},
	} {
		response := call(invalid)
		if invalid.Reveal {
			if response.Error == nil {
				t.Fatal("Desktop operator revealed a non-secret configured field")
			}
		} else if response.Error == nil || len(response.Payload) != 0 {
			t.Fatalf("Go accepted nonexistent setting: %+v", response)
		}
	}
}
