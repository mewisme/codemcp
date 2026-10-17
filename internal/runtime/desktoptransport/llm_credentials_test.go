package desktoptransport

import (
	"bytes"
	"encoding/json"
	"testing"

	"go.mewis.me/codemcp/internal/application"
	"go.mewis.me/codemcp/internal/capability"
	"go.mewis.me/codemcp/internal/llm"
	"go.mewis.me/codemcp/internal/secretstore"
)

func TestProtectedDesktopLLMCredentialEntryDoesNotOpenGenericJSON(t *testing.T) {
	restore := secretstore.UseMemoryForTesting()
	defer restore()
	root := t.TempDir()
	dispatcher := application.NewDispatcher()
	if err := application.BindLLMOperations(dispatcher, application.NewLLMService(root)); err != nil {
		t.Fatal(err)
	}
	const secret = "sk-native-protected-credential-NEVER-RETURN"
	protected := func(input string, confirmed bool) (any, error) {
		payload, err := json.Marshal(InvokePayload{Input: json.RawMessage(input), Confirmed: confirmed})
		if err != nil {
			t.Fatal(err)
		}
		return dispatchDesktopLLMCredentialSet(t.Context(), dispatcher, payload)
	}
	for _, tc := range []struct {
		name, input string
		confirmed   bool
	}{
		{"without confirmation", `{"id":"ollama","credential":"secret"}`, false},
		{"missing provider", `{"credential":"secret"}`, true},
		{"missing key", `{"id":"ollama"}`, true},
		{"generic key alias", `{"id":"ollama","api_key":"secret"}`, true},
		{"unknown property", `{"id":"ollama","credential":"secret","extra":true}`, true},
		{"empty", `{"id":"ollama","credential":"   "}`, true},
		{"oversize", `{"id":"ollama","credential":"` + string(bytes.Repeat([]byte("X"), 8193)) + `"}`, true},
		{"unknown provider", `{"id":"missing-llm","credential":"secret"}`, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			result, err := protected(tc.input, tc.confirmed)
			if err == nil {
				t.Fatalf("unsafe secret write succeeded: %#v", result)
			}
			if bytes.Contains([]byte(err.Error()), []byte(secret)) {
				t.Fatal("secret leaked in error")
			}
		})
	}
	value, err := protected(`{"id":"ollama","credential":"`+secret+`"}`, true)
	if err != nil {
		t.Fatal(err)
	}
	encoded, err := json.Marshal(value)
	if err != nil {
		t.Fatal(err)
	}
	if bytes.Contains(encoded, []byte(secret)) || bytes.Contains(encoded, []byte("api_key")) {
		t.Fatalf("raw credential leaked into protected reply: %s", encoded)
	}
	credential, ok := value.(application.LLMCredentialResult)
	if !ok || !credential.Configured || credential.Preview == "" {
		t.Fatalf("invalid credential projection: %#v", value)
	}
	raw, err := llm.LoadCredential(root, "ollama")
	if err != nil || raw != secret {
		t.Fatalf("Go secret storage mismatch: %v", err)
	}
	genericPayload, err := json.Marshal(InvokePayload{
		Input: json.RawMessage(`{"id":"ollama","api_key":"attacker"}`), Confirmed: true,
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := dispatchDesktopOperation(t.Context(), dispatcher, string(capability.LLMProviderCredentialSet), genericPayload); err == nil {
		t.Fatal("generic Desktop operation accepted raw JSON API key")
	}
	raw, err = llm.LoadCredential(root, "ollama")
	if err != nil || raw != secret {
		t.Fatal("generic attack changed credential")
	}
}
