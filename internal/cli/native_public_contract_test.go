package cli

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/spf13/cobra"
)

func TestPublicRuntimeContractsOmitRetiredCredentialHelpers(t *testing.T) {
	root := cliAdapterRepositoryRoot(t)
	formerEntrypoints := []string{
		"cmd/credentialbroker",
		"cmd/brokerplatform",
		"cmd/brokerprovision",
		"cmd/windowsbroker",
		"cmd/workerhelper",
		"cmd/machelp",
		"internal/credentialbroker",
		"internal/runtime/shell/native_broker_gate.go",
	}
	for _, relative := range formerEntrypoints {
		_, err := os.Lstat(filepath.Join(root, filepath.FromSlash(relative)))
		if !errors.Is(err, os.ErrNotExist) {
			t.Errorf("retired privileged entrypoint still exists: %s (error=%v)", relative, err)
		}
	}

	retiredNames := []string{
		"credentialbroker", "brokerplatform", "brokerprovision",
		"windowsbroker", "workerhelper", "machelp",
	}
	var visit func(*cobra.Command)
	visit = func(cmd *cobra.Command) {
		for _, name := range append([]string{cmd.Name()}, cmd.Aliases...) {
			normalized := strings.ToLower(name)
			for _, forbidden := range retiredNames {
				if strings.Contains(normalized, forbidden) {
					t.Errorf("public CLI still registers retired privileged helper %q", name)
				}
			}
		}
		for _, child := range cmd.Commands() {
			visit(child)
		}
	}
	visit(newRootCommand())

	for _, path := range []string{
		"docs/README.md",
		"docs/security.md",
		"docs/agent-offline-go-cache.md",
		"docs/native-execution-and-credential-boundaries.md",
	} {
		bytes, err := os.ReadFile(filepath.Join(root, filepath.FromSlash(path)))
		if err != nil {
			t.Fatal(err)
		}
		body := strings.ToLower(string(bytes))
		for _, forbidden := range []string{
			"native-execution-protected-credentials",
			"protected credential service architecture",
			"managed linux sandbox tests",
			"internal/credentialbroker",
			"cmd/credentialbroker",
		} {
			if strings.Contains(body, forbidden) {
				t.Errorf("%s advertises retired public authority %q", path, forbidden)
			}
		}
	}
}
