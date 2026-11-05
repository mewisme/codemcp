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
	"go.mewis.me/codemcp/internal/cli/catalogsignature"
	"go.mewis.me/codemcp/internal/commandcatalog"
	"go.mewis.me/codemcp/internal/config"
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

func TestExportCommandCatalogCapabilitySecurityParity(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	manifest, err := ExportCommandCatalog()
	if err != nil {
		t.Fatal(err)
	}
	var operations, namespaces, presentations, accepted int
	for _, command := range manifest.Commands {
		switch command.Classification {
		case commandcatalog.Operation:
			operations++
			if command.Operation == nil {
				t.Fatalf("missing operation for %q", command.Path)
			}
			got := command.Operation
			spec, exists := capability.Lookup(got.ID)
			if !exists {
				t.Fatalf("missing canonical capability %q", got.ID)
			}
			owner, owned := capability.CanonicalOwnerFor(spec.ID)
			if !owned || owner == "" {
				t.Fatalf("operation %q has no canonical owner", got.ID)
			}
			canonicalPath := capability.NormalizePath(spec.CLI.CanonicalPath)
			isAccepted := canonicalPath != capability.NormalizePath(command.Path)
			if got.CanonicalPath != canonicalPath || got.AcceptedPath != isAccepted ||
				got.Owner != owner || got.Kind != spec.Kind || got.Audience != spec.Audience ||
				got.Authorization != spec.Authorization || got.Risk != spec.Risk ||
				!reflect.DeepEqual(got.Confirmation, spec.Confirmation) ||
				!reflect.DeepEqual(got.Effects, spec.Effects) ||
				!reflect.DeepEqual(got.MCPTools, sortedAliases(spec.MCPTools)) {
				t.Errorf("security/semantics mismatch for %q (%s): descriptor=%+v; canonical=%+v, owner=%q",
					command.Path, got.ID, got, spec, owner)
			}
			if isAccepted {
				accepted++
			}
		case commandcatalog.Presentation:
			presentations++
			if command.Operation != nil || command.PresentationRole != canonicalNonOperationCommandRoles[command.Path] {
				t.Errorf("presentation %q owns an unintended capability or incorrect role", command.Path)
			}
		case commandcatalog.Namespace:
			namespaces++
			if command.Operation != nil || command.Runnable {
				t.Errorf("namespace %q improperly claims an executable capability", command.Path)
			}
		default:
			t.Fatalf("unclassified CLI record %q", command.Path)
		}
	}
	if operations != 331 || namespaces != 100 || presentations != 4 || accepted == 0 {
		t.Fatalf("classification coverage ops=%d namespaces=%d presentations=%d accepted=%d", operations, namespaces, presentations, accepted)
	}
}

func TestExportCommandCatalogScopedConfigParity(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	manifest, err := ExportCommandCatalog()
	if err != nil {
		t.Fatal(err)
	}
	root := newRootCommand()
	specs := make(map[string]config.FieldSpec)
	for _, spec := range config.Settings() {
		specs[spec.Key] = spec
	}
	var scopedCommands, sensitiveSettings, virtualSettings int
	for _, command := range manifest.Commands {
		cobraCommand := root
		if command.Path != commandcatalog.RootPath {
			cobraCommand = commandByRelativePath(root, command.Path)
		}
		if cobraCommand == nil {
			t.Fatalf("missing Cobra node %q", command.Path)
		}
		expected := make(map[string]bool)
		if cobraCommand.Annotations != nil {
			for _, key := range strings.Split(cobraCommand.Annotations[scopedSettingsAnnotation], ",") {
				if key = strings.TrimSpace(key); key != "" {
					expected[key] = true
				}
			}
		}
		if len(expected) != len(command.ScopedSettings) {
			t.Errorf("scoped settings mismatch at %q: annotation=%v export=%v", command.Path, expected, command.ScopedSettings)
		}
		if len(expected) != 0 {
			scopedCommands++
		}
		for _, setting := range command.ScopedSettings {
			spec, exists := specs[setting.Key]
			if !exists || !expected[setting.Key] || spec.InternalOnly {
				t.Fatalf("invalid or internal scoped setting %q for %q", setting.Key, command.Path)
			}
			sensitive := spec.Secret || spec.Sensitive || spec.Presentation == config.SettingPresentationMaskedPreview
			if setting.Scope != string(spec.Section) || setting.Kind != string(spec.Kind) ||
				setting.Owner != spec.ApplicationOwner || setting.Domain != spec.Domain ||
				setting.Readable != spec.Readable || setting.Writable != spec.Writable ||
				setting.Virtual != spec.Virtual || setting.Derived != spec.Derived ||
				setting.ValueRole != string(spec.ValueRole) || setting.Sensitive != sensitive ||
				!reflect.DeepEqual(setting.Options, sortedAliases(spec.Options)) {
				t.Errorf("scoped setting %q metadata differs from canonical config: %+v vs %+v",
					setting.Key, setting, spec)
			}
			switch {
			case sensitive:
				sensitiveSettings++
				if setting.Default.State != commandcatalog.ValueRedacted || setting.Default.Literal != "" {
					t.Errorf("sensitive default exposed for %q: %+v", setting.Key, setting.Default)
				}
			case spec.Virtual || spec.Derived:
				virtualSettings++
				if setting.Default.State != commandcatalog.ValueDynamic || setting.Default.Literal != "" {
					t.Errorf("virtual default was claimed static for %q: %+v", setting.Key, setting.Default)
				}
			default:
				raw, err := config.RawValue(config.Default(), spec.Key)
				if err == nil && (setting.Default.State != commandcatalog.ValueKnown || setting.Default.Literal != raw) {
					t.Errorf("static default mismatch for %q: %+v; raw=%q", setting.Key, setting.Default, raw)
				}
				if err != nil && setting.Default.State != commandcatalog.ValueUnknown {
					t.Errorf("nonextractable default %q has false known state: %+v", setting.Key, setting.Default)
				}
			}
		}
	}
	if scopedCommands == 0 || sensitiveSettings == 0 || virtualSettings == 0 {
		t.Fatalf("insufficient scoped coverage: commands=%d sensitive=%d virtual=%d", scopedCommands, sensitiveSettings, virtualSettings)
	}
}

func TestExportCommandCatalogSemanticTermsAreSourceDerived(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	manifest, err := ExportCommandCatalog()
	if err != nil {
		t.Fatal(err)
	}
	for _, command := range manifest.Commands {
		want := catalogSemanticTerms(command)
		sort.Strings(want)
		if !reflect.DeepEqual(command.SemanticTerms, want) {
			t.Fatalf("semantic tokens are not source-derived for %q: got %v, want %v", command.Path, command.SemanticTerms, want)
		}
	}
	for _, path := range []string{"config set", "workspace show", "agent spawn", "upstream server add", "tunnel status"} {
		command := manifest.Commands[0]
		for _, item := range manifest.Commands {
			if item.Path == path {
				command = item
				break
			}
		}
		if command.Path != path || len(command.SemanticTerms) == 0 {
			t.Fatalf("missing semantic search terms for %q", path)
		}
	}
}

func TestExportCommandCatalogRejectsUnknownAndInternalScopedSettings(t *testing.T) {
	for _, key := range []string{"unknown.made_up_field", "http.mcp.auth.token_hash"} {
		t.Run(key, func(t *testing.T) {
			t.Setenv("CM_CONFIG_DIR", t.TempDir())
			root := &cobra.Command{Use: "cm"}
			command := &cobra.Command{
				Use:   "status",
				Short: "Status",
				RunE:  func(*cobra.Command, []string) error { return nil },
				Annotations: map[string]string{
					canonicalOperationAnnotation: string(capability.StatusOverview),
					scopedSettingsAnnotation:     key,
				},
			}
			root.AddCommand(command)
			_, err := exportCommandCatalogFromRoot(root)
			if err == nil || !strings.Contains(err.Error(), key) {
				t.Fatalf("export accepted forbidden scoped config key %q: %v", key, err)
			}
		})
	}
}

func TestGeneratedCommandCatalogBytesMatchExporter(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	manifest, err := ExportCommandCatalog()
	if err != nil {
		t.Fatal(err)
	}
	argsDigest, err := catalogsignature.Digest(".")
	if err != nil {
		t.Fatal(err)
	}
	manifest.Source.ArgsSourceDigest = argsDigest
	manifest, err = commandcatalog.Seal(manifest.Source, manifest.Commands)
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
		t.Fatalf("generated public CLI catalog is stale (%s); regenerate from repository root with: go run ./internal/cli/cmd/cataloggen -output internal/commandcatalog/manifest.gen.json.gz", describeGeneratedCatalogDifference(actual, expected))
	}
}

func describeGeneratedCatalogDifference(actual, expected []byte) string {
	var current, source commandcatalog.Manifest
	if err := json.Unmarshal(actual, &current); err != nil {
		return "committed catalog JSON cannot be decoded: " + err.Error()
	}
	if err := json.Unmarshal(expected, &source); err != nil {
		return "source catalog JSON cannot be decoded: " + err.Error()
	}
	if current.Source.ArgsSourceDigest != source.Source.ArgsSourceDigest {
		return "Cobra Args validation source fingerprint differs"
	}
	oldCommands := make(map[string]commandcatalog.Command, len(current.Commands))
	for _, command := range current.Commands {
		oldCommands[command.Path] = command
	}
	for _, command := range source.Commands {
		prior, ok := oldCommands[command.Path]
		if !ok {
			return "new CLI command path " + command.Path
		}
		oldJSON, _ := json.Marshal(prior)
		newJSON, _ := json.Marshal(command)
		if !reflect.DeepEqual(oldJSON, newJSON) {
			return "changed command metadata at " + command.Path + ": " + firstChangedJSONField(oldJSON, newJSON)
		}
		delete(oldCommands, command.Path)
	}
	if len(oldCommands) != 0 {
		removed := make([]string, 0, len(oldCommands))
		for path := range oldCommands {
			removed = append(removed, path)
		}
		sort.Strings(removed)
		return "deleted CLI command path " + removed[0]
	}
	return "catalog source/version/digest differs"
}

func firstChangedJSONField(old, current []byte) string {
	var a, b map[string]json.RawMessage
	if json.Unmarshal(old, &a) != nil || json.Unmarshal(current, &b) != nil {
		return "unreadable command fields"
	}
	keys := make([]string, 0, len(a)+len(b))
	seen := make(map[string]bool)
	for k := range a {
		seen[k] = true
	}
	for k := range b {
		seen[k] = true
	}
	for k := range seen {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	for _, key := range keys {
		if !reflect.DeepEqual(a[key], b[key]) {
			return key
		}
	}
	return "unidentified field"
}
