package desktoptransport

import (
    "bytes"
    "encoding/json"
    "fmt"
    "testing"

    "go.mewis.me/codemcp/internal/application"
    "go.mewis.me/codemcp/internal/capability"
    "go.mewis.me/codemcp/internal/runtime/desktopprotocol"
)

func TestDesktopLLMProviderReadsAuthenticatedAndRedacted(t *testing.T) {
    t.Setenv("CM_CONFIG_DIR", t.TempDir())
    root := t.TempDir()
    dispatcher := application.NewDispatcher()
    if err := application.BindLLMOperations(dispatcher, application.NewLLMServiceWithBackend(root, desktopLLMParityBackend{})); err != nil { t.Fatal(err) }
    registry := testRegistry(t)
    server, err := Start(t.Context(), Options{Root: root, Registry: registry, Operations: dispatcher})
    if err != nil { t.Fatal(err) }
    defer server.Close()
    control, binding, credential := openControlSession(t, endpointByKind(t, server.Discovery(), EndpointUnixSocket), registry.RuntimeBinding(), issueServerBootstrap(t, server))
    defer control.Close()
    if _, err := registry.Authenticate(binding, credential); err != nil { t.Fatal(err) }

    sequence := 0
    invoke := func(operation capability.ID, input any) desktopprotocol.Envelope {
        t.Helper()
        sequence++
        request := desktopprotocol.Envelope{
            Version: binding.Version, Kind: desktopprotocol.KindRequest, Channel: desktopprotocol.ChannelControl,
            RuntimeID: binding.RuntimeID, RunID: binding.RunID, TargetID: binding.TargetID,
            SessionID: binding.SessionID, RequestID: desktopprotocol.RequestID(fmt.Sprintf("req_%016x", sequence)),
            Name: string(operation), Payload: desktopLLMJSON(t, InvokePayload{Input: desktopLLMJSON(t, input)}),
        }
        if err := writeWireFrame(control, wireFrame{Envelope: request}); err != nil { t.Fatal(err) }
        frame, err := readWireFrame(control)
        if err != nil { t.Fatal(err) }
        if frame.Envelope.Kind != desktopprotocol.KindResponse || frame.Envelope.RequestID != request.RequestID { t.Fatalf("wrong response: %#v", frame.Envelope) }
        return frame.Envelope
    }
    const id = "offline-provider-read"
    config := application.NewCustomLLMProviderConfig("Offline Provider Read", "openai", "https://fixture.invalid/v1", "fixture/model", "none", "none")
    added := invoke(capability.LLMProviderAdd, application.LLMProviderWriteInput{ID: id, Config: config})
    if added.Error != nil { t.Fatalf("add: %#v", added.Error) }
    listed := invoke(capability.LLMProviderList, map[string]any{})
    if listed.Error != nil { t.Fatalf("list: %#v", listed.Error) }
    var providers []application.LLMProviderResult
    if err := json.Unmarshal(listed.Payload, &providers); err != nil { t.Fatal(err) }
    found := false
    for _, provider := range providers {
        if provider.ID == id {
            found = true
            if provider.Name != "Offline Provider Read" || provider.Credential.ProviderID != id || provider.Credential.Preview == "" {
                t.Fatalf("typed Go provider list missing canonical detail: %#v", provider)
            }
        }
    }
    if !found { t.Fatal("custom provider absent from typed provider list") }
    fetched := invoke(capability.LLMProviderGet, application.LLMProviderIDInput{ID: id})
    if fetched.Error != nil { t.Fatalf("get: %#v", fetched.Error) }
    var detail application.LLMProviderResult
    if err := json.Unmarshal(fetched.Payload, &detail); err != nil { t.Fatal(err) }
    if detail.ID != id || detail.Name != "Offline Provider Read" || detail.BaseURL != "https://fixture.invalid/v1" || detail.Credential.ProviderID != id {
        t.Fatalf("Go provider detail mismatch: %#v", detail)
    }
    for _, payload := range [][]byte{listed.Payload, fetched.Payload} {
        if bytes.Contains(payload, []byte("api_key")) || bytes.Contains(payload, []byte("sk-fixture")) {
            t.Fatal("provider read exposed credential payload")
        }
    }
    missing := invoke(capability.LLMProviderGet, application.LLMProviderIDInput{ID: "foreign-provider"})
    if missing.Error == nil || missing.Error.Code != desktopprotocol.ErrorNotFound || len(missing.Payload) != 0 {
        t.Fatalf("missing provider was not rejected: %#v", missing)
    }
    for _, operation := range []capability.ID{capability.LLMProviderList, capability.LLMProviderGet} {
        unbound := application.NewDispatcher()
        spec := mustDesktopLLMCapability(t, operation)
        if desktopOperationReadiness(unbound, spec, mustDesktopLLMCapabilitySurface(t, operation)).Ready { t.Fatalf("%s advertised without owner", operation) }
        _, err := dispatchDesktopOperation(t.Context(), unbound, string(operation), desktopLLMJSON(t, InvokePayload{Input: desktopLLMJSON(t, application.LLMProviderIDInput{ID: id})}))
        if application.ErrorCodeOf(err) != application.ErrorUnsupported { t.Fatalf("%s unbound: %v", operation, err) }
    }
}
