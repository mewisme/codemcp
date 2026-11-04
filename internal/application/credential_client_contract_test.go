package application

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// The active credential clients intentionally continue to consume Go-owned
// application/capability contracts, not the opt-in SQLite staging registry.
// This checks the shipped adapters without adding an unauthenticated client
// entrypoint to the new encrypted credential backend.
func TestCredentialClientsPreserveCanonicalGoMutationBoundary(t *testing.T) {
	root := architectureRepositoryRoot(t)
	for _, fixture := range []struct {
		file     string
		required []string
	}{
		{
			file: "internal/cli/transport.go",
			required: []string{
				"application.SetCloudflareManagedConnectorCredential(",
				"application.ClearCloudflareManagedConnectorCredential(",
				"application.CloudflareManagedConnectorCredentialConfigured(",
			},
		},
		{
			file: "internal/cli/llm.go",
			required: []string{
				"application.NewLLMService(",
				"service.SetCredential(",
				"service.ClearCredential(",
			},
		},
		{
			file: "internal/interface/tui/page/llm.go",
			required: []string{
				"application.NewLLMService(",
				"page.service.SetCredential(",
				"page.service.ClearCredential(",
			},
		},
		{
			file: "internal/telegram/llm.go",
			required: []string{
				"capability.LLMProviderCredentialSet",
				"capability.LLMProviderCredentialClear",
				"SecretInput: true",
			},
		},
		{
			file: "desktop/src/lib/operation-presentation.generated.ts",
			required: []string{
				"\"llm.provider.credential.set\"",
				"\"llm.provider.credential.clear\"",
				"\"input\": \"protected-secret\"",
				"\"secret_policy\": \"protected-input\"",
			},
		},
	} {
		t.Run(fixture.file, func(t *testing.T) {
			data, err := os.ReadFile(filepath.Join(root, filepath.FromSlash(fixture.file)))
			if err != nil {
				t.Fatal(err)
			}
			body := string(data)
			for _, required := range fixture.required {
				if !strings.Contains(body, required) {
					t.Errorf("adapter lost Go-owned credential contract %q", required)
				}
			}
			for _, forbidden := range []string{
				"modernc.org/sqlite",
				"database/sql",
				"state/secrets/",
				"state/credentials.sqlite",
				"NewStagedCredentialService(",
			} {
				if strings.Contains(body, forbidden) {
					t.Errorf("client adapter bypasses the active Go credential boundary through %q", forbidden)
				}
			}
		})
	}
}
