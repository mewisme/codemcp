package cli

import (
	"strings"
	"testing"
)

func TestUpstreamManualOAuthCLIRequiresProtectedCallbackInput(t *testing.T) {
	command := upstreamServerAuthCompleteCommand()
	if err := command.Args(command, []string{"alpha"}); err != nil {
		t.Fatalf("OAuth complete command rejected upstream ID: %v", err)
	}
	if err := command.Args(command, []string{"alpha", "https://callback.example/path?code=SECRET"}); err == nil {
		t.Fatal("OAuth callback URL was accepted as a process argument")
	}
	if command.Flags().Lookup("callback-url") != nil || command.Flags().Lookup("code") != nil {
		t.Fatal("OAuth callback URL or code must not be available as command flags")
	}
	if command.Flags().Lookup("redirect-uri") == nil || command.Flags().Lookup("no-open") == nil {
		t.Fatal("OAuth completion lacks provider-redirect and browser fallback controls")
	}
	if !strings.Contains(strings.ToLower(command.Long), "protected input") ||
		!strings.Contains(strings.ToLower(command.Long), "registered uri") {
		t.Fatal("OAuth completion help must explain protected input and provider URI requirement")
	}
}
