package cli

import (
	"encoding/json"
	"strings"
	"testing"

	"github.com/spf13/cobra"
	"github.com/spf13/pflag"

	"go.mewis.me/codemcp/internal/capability"
	"go.mewis.me/codemcp/internal/commandcatalog"
)

func TestCommandCatalogSourceMutationsChangeManifest(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	root := newRootCommand()
	baseline, err := exportCommandCatalogFromRoot(root)
	if err != nil {
		t.Fatal(err)
	}
	mutations := []struct {
		name   string
		mutate func(*cobra.Command)
	}{
		{"new command", func(root *cobra.Command) {
			root.AddCommand(&cobra.Command{Use: "new-catalog-namespace", Short: "Example"})
		}},
		{"removed command", func(root *cobra.Command) {
			root.RemoveCommand(findCanonicalCommand(root, "doctor"))
		}},
		{"renamed command", func(root *cobra.Command) {
			findCanonicalCommand(root, "doctor").Use = "diagnostics"
		}},
		{"added alias", func(root *cobra.Command) {
			cmd := findCanonicalCommand(root, "doctor")
			cmd.Aliases = append(cmd.Aliases, "troubleshoot")
		}},
		{"flag added", func(root *cobra.Command) {
			findCanonicalCommand(root, "doctor").Flags().Bool("new-flag", false, "example")
		}},
		{"flag default", func(root *cobra.Command) {
			findCanonicalCommand(root, "llm provider add").Flags().Lookup("protocol").DefValue = "anthropic"
		}},
		{"flag type", func(root *cobra.Command) {
			fs := pflag.NewFlagSet("new-type", pflag.ContinueOnError)
			fs.Int("protocol", 1, "example")
			findCanonicalCommand(root, "llm provider add").Flags().Lookup("protocol").Value = fs.Lookup("protocol").Value
		}},
		{"required flag", func(root *cobra.Command) {
			cmd := findCanonicalCommand(root, "llm provider configure")
			if err := cmd.MarkFlagRequired("protocol"); err != nil {
				t.Fatal(err)
			}
		}},
		{"opaque args callback removed", func(root *cobra.Command) {
			findCanonicalCommand(root, "upstream server add").Args = nil
		}},
		{"capability binding", func(root *cobra.Command) {
			findCanonicalCommand(root, "doctor").Annotations[canonicalOperationAnnotation] = string(capability.StatusOverview)
		}},
		{"command visibility", func(root *cobra.Command) {
			findCanonicalCommand(root, "_service").Hidden = false
		}},
	}
	for _, tc := range mutations {
		t.Run(tc.name, func(t *testing.T) {
			root := newRootCommand()
			tc.mutate(root)
			updated, err := exportCommandCatalogFromRoot(root)
			if err != nil {
				// Fail-closed export is a valid way to detect invalid CLI changes.
				return
			}
			if updated.Digest == baseline.Digest {
				t.Fatalf("%s was not detected by the generated CLI catalog hash", tc.name)
			}
		})
	}
}

func TestCommandCatalogDriftDifferenceDiagnostics(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	baseline, err := ExportCommandCatalog()
	if err != nil {
		t.Fatal(err)
	}
	before, err := json.Marshal(baseline)
	if err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		name   string
		change func(*commandcatalog.Manifest)
		want   string
	}{
		{"added command", func(m *commandcatalog.Manifest) {
			m.Commands = append(m.Commands, commandcatalog.Command{Path: "zzz", ID: "zzz"})
		}, "new CLI command path zzz"},
		{"removed command", func(m *commandcatalog.Manifest) {
			m.Commands = m.Commands[:len(m.Commands)-1]
		}, "deleted CLI command path"},
		{"alias edit", func(m *commandcatalog.Manifest) {
			for i := range m.Commands {
				if m.Commands[i].Path == "workspace" {
					m.Commands[i].Aliases = []string{"newalias"}
				}
			}
		}, "changed command metadata at workspace: aliases"},
		{"required flag edit", func(m *commandcatalog.Manifest) {
			for i := range m.Commands {
				if m.Commands[i].Path == "upstream server add" {
					for j := range m.Commands[i].Flags {
						if m.Commands[i].Flags[j].Name == "transport" {
							m.Commands[i].Flags[j].Required = false
						}
					}
				}
			}
		}, "changed command metadata at upstream server add: flags"},
		{"args source edit", func(m *commandcatalog.Manifest) {
			m.Source.ArgsSourceDigest = "sha256:changed"
		}, "Cobra Args validation source fingerprint differs"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var modified commandcatalog.Manifest
			if err := json.Unmarshal(before, &modified); err != nil {
				t.Fatal(err)
			}
			tc.change(&modified)
			after, err := json.Marshal(modified)
			if err != nil {
				t.Fatal(err)
			}
			got := describeGeneratedCatalogDifference(before, after)
			if !strings.Contains(got, tc.want) {
				t.Fatalf("drift diagnosis: got %q want %q", got, tc.want)
			}
		})
	}
}

func TestCommandCatalogExcludesHiddenChildrenAndRedactsSensitiveDefaults(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	root := newRootCommand()
	child := &cobra.Command{Use: "hidden", Hidden: true, Short: "Internal"}
	child.AddCommand(&cobra.Command{Use: "private", Short: "Internal child"})
	root.AddCommand(child)
	public := findCanonicalCommand(root, "doctor")
	public.Flags().String("api-key", "fixturesecret0123", "example secret")
	public.Flags().String("password", "fixturepassword0123", "example password")
	public.Example = "cm doctor --api-key=fixturesecret0123"
	public.Long = "use --password=fixturepassword0123 to access this fixture"
	manifest, err := exportCommandCatalogFromRoot(root)
	if err != nil {
		t.Fatal(err)
	}
	for _, entry := range manifest.Commands {
		if strings.HasPrefix(entry.Path, "hidden") || strings.HasPrefix(entry.Path, "_service") ||
			strings.HasPrefix(entry.Path, "_desktop") {
			t.Fatalf("internal CLI path appeared in public catalog: %q", entry.Path)
		}
	}
	encoded, err := json.Marshal(manifest)
	if err != nil {
		t.Fatal(err)
	}
	for _, secret := range []string{"fixturesecret0123", "fixturepassword0123"} {
		if strings.Contains(string(encoded), secret) {
			t.Fatalf("CLI descriptor leaked secret fixture %q", secret)
		}
	}
	if manifest.Source.Kind != "cobra" {
		t.Fatal("missing canonical source authority")
	}
}

func TestCommandCatalogCoverageDoesNotConfuseStructureWithSemantics(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	manifest, err := ExportCommandCatalog()
	if err != nil {
		t.Fatal(err)
	}
	coverage := commandcatalog.CoverageOf(manifest)
	if coverage.PublicPaths != 330 || coverage.ClassifiedPaths != coverage.PublicPaths ||
		coverage.RunnablePaths != 256 {
		t.Fatalf("public CLI structural coverage regressed: %+v", coverage)
	}
	if coverage.OpaqueArgsPaths == 0 || coverage.UnknownArityPaths == 0 ||
		coverage.StaticArityPaths == 0 || coverage.WithConstraints == 0 ||
		coverage.RuntimeOrUnknown == 0 {
		t.Fatalf("incorrectly asserted full semantic coverage: %+v", coverage)
	}
	if coverage.FullyStaticPaths+coverage.RuntimeOrUnknown != coverage.RunnablePaths {
		t.Fatalf("runnable semantic classification incomplete: %+v", coverage)
	}
	t.Logf("CLI coverage: structure=%d/%d; runnable=%d; static arity=%d; opaque Args=%d; with constraints=%d; runtime/unknown=%d; fully static=%d",
		coverage.ClassifiedPaths, coverage.PublicPaths, coverage.RunnablePaths,
		coverage.StaticArityPaths, coverage.OpaqueArgsPaths, coverage.WithConstraints,
		coverage.RuntimeOrUnknown, coverage.FullyStaticPaths)
}
