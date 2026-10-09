package cli

import (
	"reflect"
	"slices"
	"strings"
	"testing"

	"github.com/spf13/cobra"

	"go.mewis.me/codemcp/internal/capability"
	"go.mewis.me/codemcp/internal/commandcatalog"
)

func TestCommandCatalogConstraintReviewsMatchKnownCLI(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	m, err := ExportCommandCatalog()
	if err != nil {
		t.Fatal(err)
	}
	index, err := commandcatalog.Open(m)
	if err != nil {
		t.Fatal(err)
	}
	tests := []struct {
		path        string
		arity       int
		enums       map[string][]string
		constraints []commandcatalog.ConstraintKind
	}{
		{"upstream server add", 1, map[string][]string{"transport": {"http", "stdio"}, "auth": {"auto", "none", "oauth"}}, []commandcatalog.ConstraintKind{commandcatalog.ConstraintConditional}},
		{"upstream server configure", 1, map[string][]string{"transport": {"http", "stdio"}}, []commandcatalog.ConstraintKind{commandcatalog.ConstraintConditional}},
		{"llm provider add", 1, map[string][]string{"protocol": {"anthropic", "openai"}}, nil},
		{"llm provider configure", 1, map[string][]string{"auth": {"bearer", "none", "x-api-key"}}, nil},
		{"tunnel create", 0, nil, nil},
		{"logs", -1, nil, []commandcatalog.ConstraintKind{commandcatalog.ConstraintMutuallyExclusive}},
	}
	for _, tc := range tests {
		t.Run(tc.path, func(t *testing.T) {
			c, ok := index.Lookup(tc.path)
			if !ok {
				t.Fatalf("missing audited command %q", tc.path)
			}
			if tc.arity >= 0 && (c.Arity.Min != tc.arity || c.Arity.Max != tc.arity || c.Arity.Validation.State != commandcatalog.ValidationStatic) {
				t.Fatalf("incorrect reviewed Args contract at %q: %+v", c.Path, c.Arity)
			}
			for name, choices := range tc.enums {
				found := false
				for _, f := range c.Flags {
					if f.Name == name {
						found = true
						if !reflect.DeepEqual(f.AllowedValues, choices) || f.ValueValidation.State != commandcatalog.ValidationStatic {
							t.Fatalf("invalid reviewed enum %s --%s: %+v", tc.path, name, f)
						}
					}
				}
				if !found {
					t.Fatalf("missing audited flag --%s in %q", name, tc.path)
				}
			}
			for _, kind := range tc.constraints {
				found := false
				for _, constraint := range c.Constraints {
					found = found || constraint.Kind == kind
				}
				if !found {
					t.Fatalf("constraint %q missing at %q: %+v", kind, tc.path, c.Constraints)
				}
			}
		})
	}
}

func TestCommandCatalogExtractsCobraFlagGroups(t *testing.T) {
	root := &cobra.Command{Use: "cm"}
	command := &cobra.Command{
		Use: "status", RunE: func(*cobra.Command, []string) error { return nil },
		Annotations: map[string]string{canonicalOperationAnnotation: string(capability.StatusOverview)},
	}
	root.AddCommand(command)
	for _, name := range []string{"a", "b", "c", "d", "e", "f"} {
		command.Flags().Bool(name, false, "fixture")
	}
	command.MarkFlagsRequiredTogether("a", "b")
	command.MarkFlagsMutuallyExclusive("c", "d")
	command.MarkFlagsOneRequired("e", "f")
	m, err := exportCommandCatalogFromRoot(root)
	if err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		kind   commandcatalog.ConstraintKind
		fields []string
	}{
		{commandcatalog.ConstraintRequiredTogether, []string{"a", "b"}},
		{commandcatalog.ConstraintMutuallyExclusive, []string{"c", "d"}},
		{commandcatalog.ConstraintOneOf, []string{"e", "f"}},
	} {
		var matches int
		for _, c := range m.Commands[1].Constraints {
			if c.Kind == tc.kind && reflect.DeepEqual(c.Fields, tc.fields) && c.Validation.State == commandcatalog.ValidationStatic {
				matches++
			}
		}
		if matches != 1 {
			t.Fatalf("expected exactly one extracted Cobra group %+v, found %d: %+v", tc, matches, m.Commands[1].Constraints)
		}
	}
}

// The CLI owns command selection and real pflag handling. Preflight accepts
// already parsed occurrences and must agree on typed flags, repeated slices,
// inherited flags, aliases and --flag=value without calling a handler.
func TestCommandCatalogPreflightWithRealCobraFlagParsing(t *testing.T) {
	tests := []struct {
		path       []string
		flags      []string
		wantPath   string
		wantStatus commandcatalog.CheckStatus
	}{
		{[]string{"ups", "server", "add"}, []string{"--transport=http", "--url=https://mcp.example.com", "--arg=one", "--arg", "two", "--verbose", "server-id"}, "upstream server add", commandcatalog.CheckRuntime},
		{[]string{"ups", "server", "add"}, []string{"--transport=http", "server-id"}, "upstream server add", commandcatalog.CheckInvalid},
		{[]string{"ups", "server", "add"}, []string{"--transport=stdio", "--command=example", "server-id"}, "upstream server add", commandcatalog.CheckRuntime},
		{[]string{"ups", "server", "set"}, []string{"--transport=http", "server-id"}, "upstream server configure", commandcatalog.CheckRuntime},
		{[]string{"llm", "provider", "add"}, []string{"--protocol=openai", "--base-url=https://llm.example.com", "provider"}, "llm provider add", commandcatalog.CheckRuntime},
		{[]string{"llm", "provider", "add"}, []string{"--protocol=anthropic", "provider"}, "llm provider add", commandcatalog.CheckInvalid},
		{[]string{"log"}, []string{"--all", "--session=sess"}, "logs", commandcatalog.CheckInvalid},
		{[]string{"ws", "info"}, []string{"--verbose", "ws_123"}, "workspace show", commandcatalog.CheckRuntime},
	}
	for _, tc := range tests {
		t.Run(strings.Join(tc.path, "-"), func(t *testing.T) {
			root := newRootCommand()
			cmd, remaining, err := root.Find(tc.path)
			if err != nil || cmd == nil || len(remaining) != 0 {
				t.Fatalf("Cobra did not resolve %v: cmd=%v rest=%v err=%v", tc.path, cmd, remaining, err)
			}
			path := catalogPath(cmd, root)
			if path != tc.wantPath {
				t.Fatalf("alias resolved as %q, want %q", path, tc.wantPath)
			}
			manifest, err := exportCommandCatalogFromRoot(root)
			if err != nil {
				t.Fatal(err)
			}
			index, err := commandcatalog.Open(manifest)
			if err != nil {
				t.Fatal(err)
			}
			record, ok := index.Lookup(path)
			if !ok {
				t.Fatalf("no descriptor for canonical path %q", path)
			}
			cmd.InheritedFlags()
			if err := cmd.Flags().Parse(tc.flags); err != nil {
				t.Fatal(err)
			}
			occurrences := make(map[string][]string)
			for _, f := range record.Flags {
				parsed := cmd.Flags().Lookup(f.Name)
				if parsed != nil && parsed.Changed {
					occurrences[f.Name] = []string{parsed.Value.String()}
				}
			}
			// pflag merges repeated stringSlice occurrences into one value; the
			// evaluator sees an already parsed value, not a raw shell expression.
			result := commandcatalog.CheckParsedArguments(record, occurrences, len(cmd.Flags().Args()))
			if result.Status != tc.wantStatus {
				t.Fatalf("preflight=%+v; expected %s, parsed=%v args=%v", result, tc.wantStatus, occurrences, cmd.Flags().Args())
			}
			if path == "upstream server add" && slices.Contains(tc.flags, "--arg=one") && !strings.Contains(occurrences["arg"][0], "two") {
				t.Fatalf("repeated --arg was dropped: %+v", occurrences)
			}
		})
	}
}

func TestCommandCatalogPflagSyntaxErrorsDoNotExecuteHandlers(t *testing.T) {
	for _, tc := range []struct {
		path      string
		args      []string
		wantError bool
	}{
		{"upstream server add", []string{"--idle-timeout=invalid", "server"}, true},
		{"upstream server add", []string{"--allow-private-network=maybe", "server"}, true},
		{"upstream server add", []string{"--nonexistent=1", "server"}, true},
		{"upstream server add", []string{"--transport", "http", "--arg", "one", "--arg", "two", "server"}, false},
		{"logs", []string{"-n", "7"}, false},
		{"logs", []string{"--tail=-2"}, false},
		{"logs", []string{"-z", "1"}, true},
		{"logs", []string{"--", "--tail=abc"}, false},
	} {
		t.Run(tc.path+"/"+strings.Join(tc.args, "_"), func(t *testing.T) {
			root := newRootCommand()
			cmd := commandByRelativePath(root, tc.path)
			if cmd == nil {
				t.Fatal("command missing")
			}
			cmd.InheritedFlags()
			err := cmd.Flags().Parse(tc.args) // parse isolated Cobra flags, never Execute()
			if (err != nil) != tc.wantError {
				t.Fatalf("pflag parse error=%v expected error=%v", err, tc.wantError)
			}
			if !tc.wantError && len(tc.args) >= 2 && tc.args[0] == "--" {
				if !slices.Contains(cmd.Flags().Args(), "--tail=abc") {
					t.Fatalf("-- did not terminate flag parsing: %v", cmd.Flags().Args())
				}
			}
		})
	}
}
