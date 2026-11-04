package cli

import (
	"bytes"
	"os"
	"path/filepath"
	"testing"

	"github.com/spf13/cobra"

	"go.mewis.me/codemcp/internal/config"
	"go.mewis.me/codemcp/internal/configformat"
	"go.mewis.me/codemcp/internal/secretstore"
	managed "go.mewis.me/codemcp/internal/service"
)

// A developer command and the installed service entrypoint must resolve the
// same pinned identity, regardless of later HOME/CM_CONFIG_DIR changes.
func TestDeveloperAndServiceLauncherShareEncryptedCredentialIdentity(t *testing.T) {
	binary, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	for _, mode := range []string{"environment", "explicit-flag"} {
		t.Run(mode, func(t *testing.T) {
			defer configformat.SetRootPath("")
			home := t.TempDir()
			otherRoot := filepath.Join(t.TempDir(), "other")
			selectedRoot := filepath.Join(t.TempDir(), "selected")
			t.Setenv("HOME", home)
			t.Setenv("USERPROFILE", home)
			t.Setenv(configformat.EnvConfigDir, selectedRoot)
			if err := config.SaveAt(selectedRoot, config.Default()); err != nil {
				t.Fatal(err)
			}
			if err := configformat.MarkRoot(selectedRoot); err != nil {
				t.Fatal(err)
			}

			const credentialValue = "original-installed-credential-value"
			account := secretstore.AccountName(secretstore.DomainTunnel, "runtime-key")
			if err := secretstore.New(selectedRoot).Put(account, credentialValue); err != nil {
				t.Fatal(err)
			}
			registry, err := secretstore.CreateCredentialRegistry(selectedRoot)
			if err != nil {
				t.Fatal(err)
			}
			if _, err := registry.PutCredential(t.Context(), secretstore.DomainTunnel, account,
				credentialValue, 0, "service-identity-request-0001"); err != nil {
				t.Fatal(err)
			}
			if err := registry.Close(); err != nil {
				t.Fatal(err)
			}

			testIdentity := func(root string) error {
				if root != selectedRoot {
					t.Fatalf("selected root drifted: %q, expected %q", root, selectedRoot)
				}
				if got, err := secretstore.New(root).Get(account); err != nil || got != credentialValue {
					t.Fatalf("released file identity changed: value_match=%t err=%v", got == credentialValue, err)
				}
				vault, err := secretstore.OpenCredentialRegistry(root)
				if err != nil {
					return err
				}
				defer vault.Close()
				got, revision, err := vault.GetCredential(t.Context(), secretstore.DomainTunnel, account)
				if err != nil || got != credentialValue || revision != 1 {
					t.Fatalf("SQLite identity mismatch: value_match=%t revision=%d err=%v", got == credentialValue, revision, err)
				}
				return nil
			}

			developer := newRootCommand()
			developer.SetOut(&bytes.Buffer{})
			developer.SetErr(&bytes.Buffer{})
			developer.AddCommand(&cobra.Command{Use: "credential-identity-probe", RunE: func(*cobra.Command, []string) error {
				return testIdentity(config.RootPath())
			}})
			args := []string{"credential-identity-probe"}
			if mode == "explicit-flag" {
				t.Setenv(configformat.EnvConfigDir, otherRoot)
				args = append([]string{"--config-dir", selectedRoot}, args...)
			}
			developer.SetArgs(args)
			if err := developer.Execute(); err != nil {
				t.Fatal(err)
			}
			spec, err := managed.NewSpec(config.RootPath(), binary, managed.ScopeUser, managed.Account{})
			if err != nil {
				t.Fatal(err)
			}
			expectedID := spec.ID
			launcherArgs := managed.Args(spec)
			if len(launcherArgs) < 4 || launcherArgs[0] != "--config-dir" || launcherArgs[1] != selectedRoot {
				t.Fatalf("installed launcher lost selected root: %v", launcherArgs)
			}

			// The installed launcher's explicit config-root must win over its
			// service environment even when the operator's HOME has changed.
			t.Setenv("HOME", t.TempDir())
			t.Setenv("USERPROFILE", t.TempDir())
			t.Setenv(configformat.EnvConfigDir, otherRoot)
			if err := configformat.SetRootPath(""); err != nil {
				t.Fatal(err)
			}
			service := newRootCommand()
			service.SetOut(&bytes.Buffer{})
			service.SetErr(&bytes.Buffer{})
			run, _, err := service.Find([]string{"_service", "run"})
			if err != nil {
				t.Fatal(err)
			}
			run.RunE = func(cmd *cobra.Command, _ []string) error {
				id, err := cmd.Flags().GetString("service-id")
				if err != nil || id != expectedID {
					t.Fatalf("installed service identity drifted: got=%q expected=%q err=%v", id, expectedID, err)
				}
				return testIdentity(config.RootPath())
			}
			service.SetArgs(launcherArgs)
			if err := service.Execute(); err != nil {
				t.Fatal(err)
			}
		})
	}
}
