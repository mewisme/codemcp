package cli

import (
	"compress/gzip"
	"encoding/json"
	"io"
	"os"
	"reflect"
	"sort"
	"strings"
	"testing"

	"github.com/spf13/cobra"
	"github.com/spf13/pflag"

	"go.mewis.me/codemcp/internal/capability"
	"go.mewis.me/codemcp/internal/commandcatalog"
)

func TestCommandCatalogExportCoversCanonicalPublicTree(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	m, err := ExportCommandCatalog()
	if err != nil {
		t.Fatal(err)
	}
	if err := commandcatalog.Verify(m); err != nil {
		t.Fatal(err)
	}
	root := newRootCommand()
	want := canonicalCommandTreeInventory(root)
	if len(m.Commands) != len(want) {
		t.Fatalf("catalog nodes=%d, canonical tree nodes=%d", len(m.Commands), len(want))
	}
	lines := make([]string, 0, len(m.Commands))
	for _, c := range m.Commands {
		if c.Visibility != commandcatalog.Public {
			t.Fatalf("non-public node included: %q", c.Path)
		}
		classification := string(c.Classification)
		if c.Operation != nil {
			classification += ":" + string(c.Operation.ID)
			if spec, ok := capability.Lookup(c.Operation.ID); ok &&
				capability.NormalizePath(spec.CLI.CanonicalPath) != capability.NormalizePath(c.Path) {
				classification += ":accepted-path"
			}
		} else if c.Classification == commandcatalog.Presentation {
			classification += ":" + c.PresentationRole
		}
		lines = append(lines, c.Path+" | "+classification)
	}
	sort.Strings(lines)
	if !reflect.DeepEqual(lines, want) {
		for index := range want {
			if lines[index] != want[index] {
				t.Fatalf("generated command inventory diverges at %d: got %q want %q", index, lines[index], want[index])
			}
		}
		t.Fatal("generated command inventory differs in size from Cobra inventory")
	}
}

func TestCommandCatalogExportFlagsAliasesAndOpaqueArgs(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	m, err := ExportCommandCatalog()
	if err != nil {
		t.Fatal(err)
	}
	i, err := commandcatalog.Open(m)
	if err != nil {
		t.Fatal(err)
	}
	root := newRootCommand()
	for _, c := range m.Commands {
		cmd := root
		if c.Path != commandcatalog.RootPath {
			cmd = commandByRelativePath(root, c.Path)
		}
		if cmd == nil {
			t.Fatalf("missing Cobra command %q", c.Path)
		}
		if !reflect.DeepEqual(c.Aliases, sortedAliases(cmd.Aliases)) {
			t.Fatalf("aliases mismatch for %q: %v vs %v", c.Path, c.Aliases, cmd.Aliases)
		}
		if c.HasOpaqueValidator != (cmd.Args != nil) ||
			c.HasArgumentCompletion != (cmd.ValidArgsFunction != nil) {
			t.Fatalf("callback presence mismatch for %q", c.Path)
		}
		// Collect the source independently from the descriptor exporter so
		// forgotten flags cannot pass a comparison against the same helper.
		expectedFlags := make(map[string]*pflag.Flag)
		for _, source := range []*pflag.FlagSet{cmd.LocalNonPersistentFlags(), cmd.PersistentFlags(), cmd.InheritedFlags()} {
			source.VisitAll(func(f *pflag.Flag) {
				if _, exists := expectedFlags[f.Name]; !exists {
					expectedFlags[f.Name] = f
				}
			})
		}
		if len(expectedFlags) != len(c.Flags) {
			t.Fatalf("effective flag count mismatch for %q: got %d want %d", c.Path, len(c.Flags), len(expectedFlags))
		}
		existing := make(map[string]bool)
		for _, f := range c.Flags {
			if existing[f.Name] {
				t.Fatalf("duplicate flag --%s on %q", f.Name, c.Path)
			}
			existing[f.Name] = true
			original := expectedFlags[f.Name]
			if original == nil || original.Value.Type() != f.Type || original.Shorthand != f.Shorthand ||
				original.Changed != f.Changed ||
				(len(original.Annotations[cobra.BashCompOneRequiredFlag]) != 0) != f.Required {
				t.Fatalf("effective flag metadata mismatch for %q --%s: source=%v descriptor=%+v", c.Path, f.Name, original, f)
			}
			if f.Default.State == "" {
				t.Fatalf("missing explicit default-state marker for %q --%s", c.Path, f.Name)
			}
			if f.Sensitive && f.Default.Literal != "" {
				t.Fatalf("sensitive flag default exposed at %q --%s", c.Path, f.Name)
			}
		}
		if _, ok := i.Lookup(c.Path); !ok {
			t.Fatalf("canonical catalog lookup failed for %q", c.Path)
		}
	}
	upstream, ok := i.Lookup("upstream server add")
	if !ok {
		t.Fatal("missing upstream server add")
	}
	var transport, configDir, argFlag commandcatalog.Flag
	for _, flag := range upstream.Flags {
		switch flag.Name {
		case "transport":
			transport = flag
		case "config-dir":
			configDir = flag
		case "arg":
			argFlag = flag
		}
	}
	if !transport.Required || transport.Scope != commandcatalog.FlagLocal || transport.Type != "string" {
		t.Fatalf("invalid transport contract: %+v", transport)
	}
	if configDir.Scope != commandcatalog.FlagInherited || configDir.DefinedAt != commandcatalog.RootPath ||
		configDir.Default.State != commandcatalog.ValueDynamic {
		t.Fatalf("invalid inherited config flag: %+v", configDir)
	}
	if argFlag.Type != "stringSlice" {
		t.Fatalf("lost typed repeatable flag metadata: %+v", argFlag)
	}
	if upstream.Validation.State == commandcatalog.ValidationStatic || !upstream.HasOpaqueValidator {
		t.Fatalf("opaque argument validator incorrectly reported as statically validated: %+v", upstream)
	}
	if len(upstream.Arguments) != 1 || upstream.Arguments[0].Name != "id" {
		t.Fatalf("positional placeholders lost: %+v", upstream.Arguments)
	}
}

func sortedAliases(values []string) []string {
	if len(values) == 0 {
		return nil
	}
	out := append([]string(nil), values...)
	// The manifest sorts aliases; Cobra uses declared ordering.
	for i := 0; i < len(out); i++ {
		for j := i + 1; j < len(out); j++ {
			if out[j] < out[i] {
				out[i], out[j] = out[j], out[i]
			}
		}
	}
	return out
}

func TestCommandCatalogExportNeverRunsCommandHooksOrCompletion(t *testing.T) {
	panicOnCall := func() { panic("export invoked a command handler or callback") }
	root := &cobra.Command{
		Use:               "cm",
		PersistentPreRunE: func(*cobra.Command, []string) error { panicOnCall(); return nil },
	}
	root.PersistentFlags().String("config-dir", "", "config root")
	command := &cobra.Command{
		Use:   "status <item>",
		Short: "Inspect status",
		Args:  func(*cobra.Command, []string) error { panicOnCall(); return nil },
		RunE:  func(*cobra.Command, []string) error { panicOnCall(); return nil },
		ValidArgsFunction: func(*cobra.Command, []string, string) ([]string, cobra.ShellCompDirective) {
			panicOnCall()
			return nil, cobra.ShellCompDirectiveNoFileComp
		},
		Annotations: map[string]string{canonicalOperationAnnotation: string(capability.StatusOverview)},
	}
	command.Flags().String("choice", "", "dynamic choice")
	if err := command.RegisterFlagCompletionFunc("choice", func(*cobra.Command, []string, string) ([]string, cobra.ShellCompDirective) {
		panicOnCall()
		return nil, cobra.ShellCompDirectiveNoFileComp
	}); err != nil {
		t.Fatal(err)
	}
	hidden := &cobra.Command{Use: "_secret", Hidden: true, RunE: func(*cobra.Command, []string) error {
		panicOnCall()
		return nil
	}}
	root.AddCommand(command, hidden)
	manifest, err := exportCommandCatalogFromRoot(root)
	if err != nil {
		t.Fatal(err)
	}
	if len(manifest.Commands) != 2 {
		t.Fatalf("expected root and public child only, got %d entries", len(manifest.Commands))
	}
	for _, entry := range manifest.Commands {
		if strings.Contains(entry.Path, "_secret") {
			t.Fatalf("internal command leaked: %s", entry.Path)
		}
	}
	if !manifest.Commands[1].HasArgumentCompletion {
		t.Fatal("completion callback presence was lost")
	}
	for _, flag := range manifest.Commands[1].Flags {
		if flag.Name == "choice" && !flag.HasCompletion {
			t.Fatal("flag completion callback presence was lost")
		}
	}
}

func TestCommandCatalogUseHintsRemainUntrusted(t *testing.T) {
	for _, testCase := range []struct {
		use      string
		names    []string
		min, max int
	}{
		{use: "add <id>", names: []string{"id"}, min: 1, max: 1},
		{use: "show [<id>]", names: []string{"id"}, min: 0, max: 1},
		{use: "create <id> [<values>...]", names: []string{"id", "values"}, min: 1, max: -1},
		{use: "run [--flags]", names: nil, min: 0, max: -1},
	} {
		command := &cobra.Command{Use: testCase.use, RunE: func(*cobra.Command, []string) error { return nil }}
		arguments, arity := catalogPositionalArguments(command)
		names := make([]string, 0, len(arguments))
		for _, arg := range arguments {
			names = append(names, arg.Name)
		}
		if len(names) == 0 {
			names = nil
		}
		if !reflect.DeepEqual(names, testCase.names) {
			t.Fatalf("use=%q: argument names=%v want %v", testCase.use, names, testCase.names)
		}
		if arity.Min != testCase.min || arity.Max != testCase.max || arity.Validation.State != commandcatalog.ValidationUnknown {
			t.Fatalf("use=%q: untrusted arity=%+v", testCase.use, arity)
		}
	}
}

func TestGeneratedCommandCatalogBytesMatchExporter(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	manifest, err := ExportCommandCatalog()
	if err != nil {
		t.Fatal(err)
	}
	expected, err := json.MarshalIndent(manifest, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	expected = append(expected, '\n')
	file, err := os.Open("../commandcatalog/manifest.gen.json.gz")
	if err != nil {
		t.Fatal(err)
	}
	defer file.Close()
	reader, err := gzip.NewReader(file)
	if err != nil {
		t.Fatal(err)
	}
	actual, err := io.ReadAll(reader)
	if err != nil {
		t.Fatal(err)
	}
	if err := reader.Close(); err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(actual, expected) {
		t.Fatalf("committed generated command manifest is stale; run: go run ./internal/cli/cmd/cataloggen -output internal/commandcatalog/manifest.gen.json.gz")
	}
}
