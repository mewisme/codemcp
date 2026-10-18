//go:build linux

package desktoptransport

import (
	"context"
	"encoding/json"
	"fmt"
	"net"
	"path/filepath"
	"testing"
	"time"

	"go.mewis.me/codemcp/internal/application"
	"go.mewis.me/codemcp/internal/capability"
	"go.mewis.me/codemcp/internal/config"
	"go.mewis.me/codemcp/internal/runtime/desktopprotocol"
)

func TestDesktopTypeSafeMutationsAreConfirmedPersistedAndOffline(t *testing.T) {
	root := t.TempDir()
	t.Setenv("CM_CONFIG_DIR", root)
	t.Setenv("PATH", t.TempDir())
	current := config.Default()
	current.Integrations.TypeSafe.Enabled = false
	current.Integrations.TypeSafe.Model = "offline-only-model"
	current.Integrations.TypeSafe.TimeoutMS = 15000
	writes := 0
	service := &application.TypeSafeService{
		LoadConfig: func() (config.Config, error) { return current, nil },
		Root:       func() string { return filepath.Join(root, "credentials") },
		SetField: func(_ context.Context, key, value string) (application.SettingResult, error) {
			updated := current
			if err := config.SetValue(&updated, key, value); err != nil {
				return application.SettingResult{}, err
			}
			current = updated
			writes++
			return application.SettingResult{}, nil
		},
	}
	dispatcher := application.NewDispatcher()
	if err := application.BindTypeSafeOperations(dispatcher, service); err != nil {
		t.Fatal(err)
	}
	for _, operation := range []capability.ID{
		capability.IntegrationTypeSafeStatus,
		capability.IntegrationTypeSafeEnable,
		capability.IntegrationTypeSafeDisable,
	} {
		spec, found := capability.Lookup(operation)
		if !found || !dispatcher.Bound(operation) || spec.Authorization != capability.AuthorizationOperator {
			t.Fatalf("missing authenticated operator operation %s", operation)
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
	if conn, ok := control.(net.Conn); ok {
		if err := conn.SetDeadline(time.Now().Add(10 * time.Second)); err != nil {
			t.Fatal(err)
		}
	}
	sequence := 0
	invoke := func(operation capability.ID, confirmed bool, input any) desktopprotocol.Envelope {
		t.Helper()
		sequence++
		requestID := desktopprotocol.RequestID(fmt.Sprintf("req_%016x", sequence))
		request := desktopprotocol.Envelope{
			Version: binding.Version, Kind: desktopprotocol.KindRequest,
			Channel: desktopprotocol.ChannelControl, RuntimeID: binding.RuntimeID,
			RunID: binding.RunID, TargetID: binding.TargetID, SessionID: binding.SessionID,
			RequestID: requestID, Name: string(operation),
			Payload: mustJSON(t, InvokePayload{Confirmed: confirmed, Input: mustJSON(t, input)}),
		}
		if err := writeWireFrame(control, wireFrame{Envelope: request}); err != nil {
			t.Fatal(err)
		}
		response, err := readWireFrame(control)
		if err != nil {
			t.Fatal(err)
		}
		if response.Envelope.Kind != desktopprotocol.KindResponse ||
			response.Envelope.RequestID != requestID ||
			response.Envelope.SessionID != binding.SessionID ||
			response.Envelope.TargetID != binding.TargetID ||
			response.Envelope.RunID != binding.RunID {
			t.Fatalf("unscoped response for %s: %+v", operation, response.Envelope)
		}
		return response.Envelope
	}
	status := func() application.TypeSafeStatus {
		t.Helper()
		response := invoke(capability.IntegrationTypeSafeStatus, false, map[string]any{})
		if response.Error != nil {
			t.Fatalf("status denied: %+v", response.Error)
		}
		var value application.TypeSafeStatus
		if err := json.Unmarshal(response.Payload, &value); err != nil {
			t.Fatal(err)
		}
		return value
	}
	initial := status()
	if initial.Enabled || initial.State != application.TypeSafeDisabled || initial.APIKeyConfigured {
		t.Fatalf("offline disabled state incorrect: %+v", initial)
	}
	for _, operation := range []capability.ID{
		capability.IntegrationTypeSafeEnable,
		capability.IntegrationTypeSafeDisable,
	} {
		spec, _ := capability.Lookup(operation)
		if !spec.Confirmation.ControlApproval {
			t.Fatalf("%s lacks canonical operator approval classification", operation)
		}
		if denied := invoke(operation, false, map[string]any{}); denied.Error == nil || denied.Error.Code != desktopprotocol.ErrorInvalidArgument {
			t.Fatalf("%s accepted an unconfirmed mutation: %+v", operation, denied)
		}
		if denied := invoke(operation, true, map[string]any{"unexpected": true}); denied.Error == nil || denied.Error.Code != desktopprotocol.ErrorInvalidArgument {
			t.Fatalf("%s accepted unknown mutation fields: %+v", operation, denied)
		}
	}
	if writes != 0 {
		t.Fatalf("denied TypeSafe mutations reached Go owner: %d", writes)
	}
	enabled := invoke(capability.IntegrationTypeSafeEnable, true, map[string]any{})
	if enabled.Error != nil {
		t.Fatalf("confirmed enable denied: %+v", enabled.Error)
	}
	var receipt application.TypeSafeStatus
	if err := json.Unmarshal(enabled.Payload, &receipt); err != nil {
		t.Fatal(err)
	}
	if !receipt.Enabled || receipt.State != application.TypeSafeMisconfigured || receipt.APIKeyConfigured ||
		!current.Integrations.TypeSafe.Enabled || writes != 1 {
		t.Fatalf("enable implied remote readiness or did not persist: receipt=%+v writes=%d", receipt, writes)
	}
	if observed := status(); observed != receipt {
		t.Fatalf("status not persisted after enable: got=%+v receipt=%+v", observed, receipt)
	}
	disabled := invoke(capability.IntegrationTypeSafeDisable, true, map[string]any{})
	if disabled.Error != nil {
		t.Fatalf("confirmed disable denied: %+v", disabled.Error)
	}
	if err := json.Unmarshal(disabled.Payload, &receipt); err != nil {
		t.Fatal(err)
	}
	if receipt.Enabled || receipt.State != application.TypeSafeDisabled ||
		current.Integrations.TypeSafe.Enabled || writes != 2 {
		t.Fatalf("disable did not persist disabled status: receipt=%+v writes=%d", receipt, writes)
	}
	if observed := status(); observed != receipt {
		t.Fatalf("status not persisted after disable: got=%+v receipt=%+v", observed, receipt)
	}
	for _, operation := range []capability.ID{
		capability.IntegrationTypeSafeEnable,
		capability.IntegrationTypeSafeDisable,
	} {
		response := invoke(operation, true, map[string]any{})
		if response.Error != nil {
			t.Fatalf("repeat %s denied: %+v", operation, response.Error)
		}
		if observed := status(); observed.Enabled != (operation == capability.IntegrationTypeSafeEnable) {
			t.Fatalf("repeat %s did not preserve expected state: %+v", operation, observed)
		}
	}
	if writes != 4 {
		t.Fatalf("expected four canonical state mutation calls, got %d", writes)
	}
}
