package desktoptransport

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"testing"
	"time"

	"go.mewis.me/codemcp/internal/application"
	"go.mewis.me/codemcp/internal/capability"
	"go.mewis.me/codemcp/internal/llm"
	"go.mewis.me/codemcp/internal/runtime/desktopprotocol"
	"go.mewis.me/codemcp/internal/secretstore"
	tracepkg "go.mewis.me/codemcp/internal/trace"
)

type desktopLLMParityBackend struct{}

func (desktopLLMParityBackend) Infer(_ context.Context, provider llm.Provider, _ llm.Request) (llm.Result, error) {
	return llm.Result{ProviderID: provider.ID, Model: provider.Model, Text: "fixture"}, nil
}

func (desktopLLMParityBackend) DiscoverModels(_ context.Context, _ llm.Provider) ([]llm.Model, error) {
	return []llm.Model{{ID: "fixture/model-one"}}, nil
}

func TestDesktopLLMAuthenticatedOperatorCredentialParity(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	restoreSecrets := secretstore.UseMemoryForTesting()
	defer restoreSecrets()

	root := t.TempDir()
	dispatcher := application.NewDispatcher()
	if err := application.BindLLMOperations(dispatcher, application.NewLLMServiceWithBackend(root, desktopLLMParityBackend{})); err != nil {
		t.Fatal(err)
	}
	registry, err := desktopprotocol.NewRegistry(desktopprotocol.RegistryOptions{
		RuntimeID: "inst_0123456789abcdef0123456789abcdef",
		RunID:     "run_0123456789abcdef",
		TargetID:  "target_0123456789abcdef",
	})
	if err != nil {
		t.Fatal(err)
	}
	defer registry.Close()
	server, err := Start(t.Context(), Options{Root: root, Registry: registry, Operations: dispatcher})
	if err != nil {
		t.Fatal(err)
	}
	defer server.Close()

	var bootstrap string
	if err := server.IssueBootstrap(func(secret string, expiry time.Time) error {
		if expiry.IsZero() || secret == "" {
			return fmt.Errorf("missing native operator bootstrap")
		}
		bootstrap = secret
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	hello := desktopprotocol.Hello{
		SupportedVersions: []int{desktopprotocol.Version},
		TargetID:          registry.RuntimeBinding().TargetID,
		Host: desktopprotocol.HostCapabilities{
			Engine:      "test-webview",
			ProfileID:   "profile_0123456789abcdef",
			MaxSurfaces: 4,
			Surface:     desktopprotocol.SurfaceCapabilities{Navigate: true, Evaluate: true, Close: true},
		},
	}
	if _, err := registry.Handshake(t.Context(), bootstrap+"-invalid", hello, func(desktopprotocol.SessionBinding, string) error {
		t.Fatal("untrusted bootstrap delivered an operator session")
		return nil
	}); err == nil {
		t.Fatal("untrusted bootstrap was accepted")
	}

	discovery := server.Discovery()
	if len(discovery.Endpoints) == 0 {
		t.Fatal("runtime did not publish a native Desktop endpoint")
	}
	conn, err := DialEndpoint(t.Context(), discovery.Endpoints[0])
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	if err := writeWireFrame(conn, wireFrame{
		Auth: bootstrap,
		Envelope: desktopprotocol.Envelope{
			Version:  desktopprotocol.Version,
			Kind:     desktopprotocol.KindHello,
			Channel:  desktopprotocol.ChannelControl,
			TargetID: hello.TargetID,
			Payload:  desktopLLMJSON(t, hello),
		},
	}); err != nil {
		t.Fatal(err)
	}
	handshake, err := readWireFrame(conn)
	if err != nil {
		t.Fatal(err)
	}
	if handshake.Envelope.Kind != desktopprotocol.KindHandshake || handshake.Envelope.Error != nil || handshake.Auth == "" {
		t.Fatalf("native operator handshake was rejected: %#v", handshake.Envelope)
	}
	binding := bindingFromEnvelope(handshake.Envelope)
	if _, err := registry.Authenticate(binding, handshake.Auth); err != nil {
		t.Fatalf("issued session is not an authentic operator binding: %v", err)
	}
	if _, err := registry.Authenticate(binding, bootstrap); err == nil {
		t.Fatal("bootstrap was incorrectly accepted as a bound session credential")
	}
	forgedBinding := binding
	forgedBinding.SessionID = "dsk_0123456789abcdef"
	if _, err := registry.Authenticate(forgedBinding, handshake.Auth); err == nil {
		t.Fatal("another Desktop session was accepted with the operator credential")
	}

	sequence := 0
	invoke := func(name string, input any, confirmed bool) desktopprotocol.Envelope {
		t.Helper()
		sequence++
		requestID := desktopprotocol.RequestID(fmt.Sprintf("req_%016x", sequence))
		request := desktopprotocol.Envelope{
			Version:   binding.Version,
			Kind:      desktopprotocol.KindRequest,
			Channel:   desktopprotocol.ChannelControl,
			RuntimeID: binding.RuntimeID,
			RunID:     binding.RunID,
			TargetID:  binding.TargetID,
			SessionID: binding.SessionID,
			RequestID: requestID,
			Name:      name,
			Payload:   desktopLLMJSON(t, InvokePayload{Input: desktopLLMJSON(t, input), Confirmed: confirmed}),
		}
		if err := writeWireFrame(conn, wireFrame{Envelope: request}); err != nil {
			t.Fatal(err)
		}
		response, err := readWireFrame(conn)
		if err != nil {
			t.Fatal(err)
		}
		if response.Envelope.RequestID != requestID || response.Envelope.Kind != desktopprotocol.KindResponse {
			t.Fatalf("unexpected Desktop response: %#v", response.Envelope)
		}
		return response.Envelope
	}
	approved := func(name string, input any, confirmed bool) json.RawMessage {
		t.Helper()
		response := invoke(name, input, confirmed)
		if response.Error != nil {
			t.Fatalf("%s denied for authenticated operator: %#v", name, response.Error)
		}
		return response.Payload
	}
	denied := func(name string, input any, confirmed bool, code desktopprotocol.ErrorCode) {
		t.Helper()
		response := invoke(name, input, confirmed)
		if response.Error == nil || response.Error.Code != code || len(response.Payload) != 0 {
			t.Fatalf("%s returned code %v instead of %v (payload bytes=%d)", name, response.Error, code, len(response.Payload))
		}
	}

	const providerID = "offline-fixture"
	const credential = "sk-fixture-only-not-a-real-key-suffix"
	config := application.NewCustomLLMProviderConfig(
		"Offline Fixture", "openai", "https://offline.invalid/v1", "fixture/model-one", "bearer", "none",
	)
	added := approved(string(capability.LLMProviderAdd), application.LLMProviderWriteInput{ID: providerID, Config: config}, false)
	if !bytes.Contains(added, []byte(providerID)) {
		t.Fatalf("provider add did not use canonical Go owner: %s", added)
	}
	modelPage := approved(string(capability.LLMProviderModels), application.LLMProviderModelsInput{ID: providerID}, false)
	if !bytes.Contains(modelPage, []byte("fixture/model-one")) {
		t.Fatalf("in-process model backend was not used: %s", modelPage)
	}
	model := "fixture/model-two"
	configuredProvider := approved(string(capability.LLMProviderConfigure), application.LLMProviderWriteInput{ID: providerID, Model: &model}, false)
	if !bytes.Contains(configuredProvider, []byte(model)) {
		t.Fatalf("model configuration did not reach Go: %s", configuredProvider)
	}
	selectedProvider := approved(string(capability.LLMProviderSelect), application.LLMProviderIDInput{ID: providerID}, false)
	if !bytes.Contains(selectedProvider, []byte(`"selected":true`)) {
		t.Fatalf("active provider was not updated: %s", selectedProvider)
	}
	denied(string(capability.LLMProviderConfigure), map[string]any{
		"id": providerID, "config": map[string]any{"api_key": credential},
	}, false, desktopprotocol.ErrorInvalidArgument)
	denied(string(capability.LLMProviderCredentialSet), map[string]any{"id": providerID, "api_key": credential}, true, desktopprotocol.ErrorInvalidArgument)
	denied("desktop.llm.credential.set", map[string]any{"id": providerID, "credential": credential}, false, desktopprotocol.ErrorInvalidArgument)
	denied("desktop.llm.credential.set", map[string]any{"id": providerID, "credential": credential, "authorization": "operator"}, true, desktopprotocol.ErrorInvalidArgument)
	denied("desktop.llm.credential.set", map[string]any{"id": providerID, "api_key": credential}, true, desktopprotocol.ErrorInvalidArgument)
	denied("desktop.llm.credential.set", map[string]any{"id": providerID, "credential": credential, "extra": true}, true, desktopprotocol.ErrorInvalidArgument)
	denied("desktop.llm.credential.set", map[string]any{"id": "unregistered-fixture", "credential": credential}, true, desktopprotocol.ErrorNotFound)
	notConfigured, err := llm.CredentialConfigured(root, providerID)
	if err != nil || notConfigured {
		t.Fatalf("denied credential writes modified managed secret: configured=%t err=%v", notConfigured, err)
	}
	protected := approved("desktop.llm.credential.set", map[string]string{"id": providerID, "credential": credential}, true)
	expectedPreview := tracepkg.MaskSecret(credential, true)
	var result application.LLMCredentialResult
	if err := json.Unmarshal(protected, &result); err != nil {
		t.Fatal(err)
	}
	if !result.Configured || string(result.ProviderID) != providerID || result.Preview != expectedPreview {
		t.Fatalf("protected result did not expose canonical masking: %#v", result)
	}
	secret, err := llm.LoadCredential(root, providerID)
	if err != nil || secret != credential {
		t.Fatalf("canonical managed secret storage does not match fixture: %v", err)
	}
	catalog, err := llm.NewStore(root).Load()
	if err != nil {
		t.Fatal(err)
	}
	stored, err := json.Marshal(catalog)
	if err != nil {
		t.Fatal(err)
	}
	if bytes.Contains(stored, []byte(credential)) {
		t.Fatal("ordinary LLM provider catalog persisted a managed credential")
	}

	for _, operation := range []capability.ID{capability.LLMStatus, capability.LLMProviderList, capability.LLMProviderGet} {
		input := any(map[string]any{})
		if operation == capability.LLMProviderGet {
			input = application.LLMProviderIDInput{ID: providerID}
		}
		response := approved(string(operation), input, false)
		if bytes.Contains(response, []byte(credential)) || bytes.Contains(response, []byte("api_key")) ||
			!bytes.Contains(response, []byte(expectedPreview)) {
			t.Fatalf("%s leaked or failed to mask managed credential", operation)
		}
	}
	cleared := approved(string(capability.LLMProviderCredentialClear), application.LLMProviderIDInput{ID: providerID}, true)
	if bytes.Contains(cleared, []byte(credential)) || !bytes.Contains(cleared, []byte("not configured")) {
		t.Fatalf("credential clear response not safe: %s", cleared)
	}
	configured, err := llm.CredentialConfigured(root, providerID)
	if err != nil || configured {
		t.Fatalf("authorized clear did not remove the managed secret: configured=%t err=%v", configured, err)
	}
	denied(string(capability.LLMProviderRemove), application.LLMProviderIDInput{ID: providerID}, false, desktopprotocol.ErrorInvalidArgument)
	denied(string(capability.LLMProviderRemove), application.LLMProviderIDInput{ID: providerID}, true, desktopprotocol.ErrorConflict)
	approved(string(capability.LLMProviderSelect), application.LLMProviderIDInput{ID: string(llm.OllamaID)}, false)
	approved(string(capability.LLMProviderRemove), application.LLMProviderIDInput{ID: providerID}, true)
	denied(string(capability.LLMProviderGet), application.LLMProviderIDInput{ID: providerID}, false, desktopprotocol.ErrorNotFound)
}

func desktopLLMJSON(t *testing.T, value any) json.RawMessage {
	t.Helper()
	result, err := json.Marshal(value)
	if err != nil {
		t.Fatal(err)
	}
	return result
}
