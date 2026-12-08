//go:build linux

package desktoptransport

import (
	"encoding/json"
	"fmt"
	"testing"

	"go.mewis.me/codemcp/internal/application"
	"go.mewis.me/codemcp/internal/capability"
	"go.mewis.me/codemcp/internal/llm"
	"go.mewis.me/codemcp/internal/runtime/desktopprotocol"
)

func TestDesktopLLMProviderActionsAuthenticatedOfflineParity(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	root := t.TempDir()
	dispatcher := application.NewDispatcher()
	if err := application.BindLLMOperations(dispatcher, application.NewLLMServiceWithBackend(root, desktopLLMParityBackend{})); err != nil {
		t.Fatal(err)
	}
	registry := testRegistry(t)
	server, err := Start(t.Context(), Options{Root: root, Registry: registry, Operations: dispatcher})
	if err != nil {
		t.Fatal(err)
	}
	defer server.Close()
	control, binding, credential := openControlSession(t, endpointByKind(t, server.Discovery(), EndpointUnixSocket), registry.RuntimeBinding(), issueServerBootstrap(t, server))
	defer control.Close()
	if _, err := registry.Authenticate(binding, credential); err != nil {
		t.Fatalf("authenticated Desktop socket binding: %v", err)
	}

	sequence := 0
	invoke := func(name string, input any, confirmed bool) desktopprotocol.Envelope {
		t.Helper()
		sequence++
		requestID := desktopprotocol.RequestID(fmt.Sprintf("req_%016x", sequence))
		payload := desktopLLMJSON(t, InvokePayload{Input: desktopLLMJSON(t, input), Confirmed: confirmed})
		request := desktopprotocol.Envelope{
			Version: binding.Version, Kind: desktopprotocol.KindRequest, Channel: desktopprotocol.ChannelControl,
			RuntimeID: binding.RuntimeID, RunID: binding.RunID, TargetID: binding.TargetID,
			SessionID: binding.SessionID, RequestID: requestID, Name: name, Payload: payload,
		}
		if err := writeWireFrame(control, wireFrame{Envelope: request}); err != nil {
			t.Fatal(err)
		}
		frame, err := readWireFrame(control)
		if err != nil {
			t.Fatal(err)
		}
		if frame.Envelope.RequestID != requestID || frame.Envelope.Kind != desktopprotocol.KindResponse {
			t.Fatalf("unexpected socket response: %#v", frame.Envelope)
		}
		return frame.Envelope
	}
	expect := func(name string, input any, confirmed bool, code desktopprotocol.ErrorCode) json.RawMessage {
		t.Helper()
		response := invoke(name, input, confirmed)
		if code == "" {
			if response.Error != nil {
				t.Fatalf("%s denied: %#v", name, response.Error)
			}
			return response.Payload
		}
		if response.Error == nil || response.Error.Code != code || len(response.Payload) != 0 {
			t.Fatalf("%s: got %#v (payload %s), want %s", name, response.Error, response.Payload, code)
		}
		return nil
	}
	status := func() application.LLMStatusResult {
		t.Helper()
		var result application.LLMStatusResult
		if err := json.Unmarshal(expect(string(capability.LLMStatus), map[string]any{}, false, ""), &result); err != nil {
			t.Fatal(err)
		}
		return result
	}
	const providerID = "offline-actions"
	config := application.NewCustomLLMProviderConfig("Offline Actions", "openai", "https://fixture.invalid/v1", "fixture/model", "none", "none")
	expect(string(capability.LLMProviderAdd), application.LLMProviderWriteInput{ID: providerID, Config: config}, false, "")
	t.Run("select_requires_registered_provider", func(t *testing.T) {
		expect(string(capability.LLMProviderSelect), application.LLMProviderIDInput{ID: "unknown-offline"}, false, desktopprotocol.ErrorNotFound)
		if status().ActiveProvider == "unknown-offline" {
			t.Fatal("missing provider became active")
		}
	})
	t.Run("select_is_a_first_class_Go_mutation", func(t *testing.T) {
		var selected application.LLMProviderResult
		if err := json.Unmarshal(expect(string(capability.LLMProviderSelect), application.LLMProviderIDInput{ID: providerID}, false, ""), &selected); err != nil {
			t.Fatal(err)
		}
		if !selected.Selected || selected.ID != llm.ProviderID(providerID) || status().ActiveProvider != llm.ProviderID(providerID) {
			t.Fatalf("provider selection did not persist through Go owner: %#v", selected)
		}
	})
	t.Run("probe_is_in_process_and_preserves_selection", func(t *testing.T) {
		var probe application.LLMProbeResult
		if err := json.Unmarshal(expect(string(capability.LLMProviderProbe), application.LLMProviderIDInput{ID: providerID}, false, ""), &probe); err != nil {
			t.Fatal(err)
		}
		if probe.ProviderID != llm.ProviderID(providerID) || probe.Model != "fixture/model" || probe.Readiness != llm.ReadinessReady {
			t.Fatalf("offline backend probe result: %#v", probe)
		}
		state := status()
		if state.ActiveProvider != llm.ProviderID(providerID) {
			t.Fatalf("probe changed selection: %#v", state)
		}
		for _, provider := range state.Providers {
			if provider.ID == llm.ProviderID(providerID) && (provider.Readiness != llm.ReadinessReady || !provider.Selected) {
				t.Fatalf("Go status did not reflect offline probe readiness: %#v", provider)
			}
		}
		expect(string(capability.LLMProviderProbe), application.LLMProviderIDInput{ID: "unknown-offline"}, false, desktopprotocol.ErrorNotFound)
	})
	t.Run("remove_requires_confirmation_and_cannot_remove_selected", func(t *testing.T) {
		expect(string(capability.LLMProviderRemove), application.LLMProviderIDInput{ID: providerID}, false, desktopprotocol.ErrorInvalidArgument)
		expect(string(capability.LLMProviderRemove), application.LLMProviderIDInput{ID: providerID}, true, desktopprotocol.ErrorConflict)
		if status().ActiveProvider != llm.ProviderID(providerID) {
			t.Fatal("denied removals modified provider selection")
		}
	})
	t.Run("remove_succeeds_after_switching_and_status_is_authoritative", func(t *testing.T) {
		expect(string(capability.LLMProviderSelect), application.LLMProviderIDInput{ID: string(llm.OllamaID)}, false, "")
		var removed application.LLMProviderRemoveResult
		if err := json.Unmarshal(expect(string(capability.LLMProviderRemove), application.LLMProviderIDInput{ID: providerID}, true, ""), &removed); err != nil {
			t.Fatal(err)
		}
		if !removed.Removed || removed.ProviderID != llm.ProviderID(providerID) {
			t.Fatalf("Go did not acknowledge provider removal: %#v", removed)
		}
		state := status()
		if state.ActiveProvider != llm.OllamaID {
			t.Fatalf("unexpected active provider after removal: %#v", state)
		}
		for _, provider := range state.Providers {
			if provider.ID == llm.ProviderID(providerID) {
				t.Fatal("removed provider still appears in Go status")
			}
		}
		expect(string(capability.LLMProviderProbe), application.LLMProviderIDInput{ID: providerID}, false, desktopprotocol.ErrorNotFound)
	})
	t.Run("unbound_operations_are_unavailable", func(t *testing.T) {
		unbound := application.NewDispatcher()
		for _, id := range []capability.ID{capability.LLMStatus, capability.LLMProviderSelect, capability.LLMProviderRemove, capability.LLMProviderProbe} {
			if desktopOperationReadiness(unbound, mustDesktopLLMCapability(t, id), mustDesktopLLMCapabilitySurface(t, id)).Ready {
				t.Fatalf("%s was advertised ready without a Go owner binding", id)
			}
			_, err := dispatchDesktopOperation(t.Context(), unbound, string(id), desktopLLMJSON(t, InvokePayload{Input: desktopLLMJSON(t, application.LLMProviderIDInput{ID: providerID}), Confirmed: true}))
			if application.ErrorCodeOf(err) != application.ErrorUnsupported {
				t.Fatalf("%s unbound dispatch was not unavailable: %v", id, err)
			}
		}
	})
	t.Run("stale_runtime_binding_is_rejected_before_dispatch", func(t *testing.T) {
		sequence++
		request := desktopprotocol.Envelope{
			Version: binding.Version, Kind: desktopprotocol.KindRequest, Channel: desktopprotocol.ChannelControl,
			RuntimeID: binding.RuntimeID, RunID: "run_ffffffffffffffff", TargetID: binding.TargetID,
			SessionID: binding.SessionID, RequestID: desktopprotocol.RequestID(fmt.Sprintf("req_%016x", sequence)),
			Name:    string(capability.LLMProviderSelect),
			Payload: desktopLLMJSON(t, InvokePayload{Input: desktopLLMJSON(t, application.LLMProviderIDInput{ID: providerID})}),
		}
		if err := writeWireFrame(control, wireFrame{Envelope: request}); err != nil {
			t.Fatal(err)
		}
		if _, err := readWireFrame(control); err == nil {
			t.Fatal("stale runtime request was accepted on the control connection")
		}
		fresh, _, _ := openControlSession(t, endpointByKind(t, server.Discovery(), EndpointUnixSocket), registry.RuntimeBinding(), issueServerBootstrap(t, server))
		defer fresh.Close()
		catalog, err := llm.NewStore(root).Load()
		if err != nil {
			t.Fatal(err)
		}
		if catalog.ActiveProvider != llm.OllamaID {
			t.Fatalf("stale request unexpectedly changed Go catalog: %#v", catalog)
		}
	})
}

func mustDesktopLLMCapability(t *testing.T, id capability.ID) capability.Spec {
	t.Helper()
	spec, ok := capability.Lookup(id)
	if !ok {
		t.Fatalf("missing %s capability", id)
	}
	return spec
}

func mustDesktopLLMCapabilitySurface(t *testing.T, id capability.ID) capability.SurfaceContract {
	t.Helper()
	contract, ok := mustDesktopLLMCapability(t, id).Surface(capability.SurfaceDesktop)
	if !ok {
		t.Fatalf("missing Desktop surface %s", id)
	}
	return contract
}
