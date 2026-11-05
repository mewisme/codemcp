package cli

import (
	"strings"
	"testing"

	"github.com/spf13/cobra"
	"github.com/spf13/pflag"
)

// This test fixes the current public CLI classification baseline. The inventory
// is derived from Cobra, not from another hand-maintained command registry.
func TestPublicCLIInventoryBaseline(t *testing.T) {
	root := newRootCommand()
	lines := canonicalCommandTreeInventory(root)
	if got, want := len(lines), 435; got != want {
		t.Fatalf("public CLI paths = %d, want %d; review changes to the canonical tree and its consumer contracts", got, want)
	}
	var namespaces, operations, presentations int
	seen := make(map[string]struct{}, len(lines))
	for _, line := range lines {
		path, classification, ok := strings.Cut(line, " | ")
		if !ok {
			t.Fatalf("invalid inventory entry %q", line)
		}
		if _, duplicate := seen[path]; duplicate {
			t.Fatalf("duplicate public command path %q", path)
		}
		seen[path] = struct{}{}
		switch {
		case classification == "namespace":
			namespaces++
		case strings.HasPrefix(classification, "operation:"):
			operations++
		case strings.HasPrefix(classification, "presentation:"):
			presentations++
		default:
			t.Fatalf("unclassified public CLI path %q: %s", path, classification)
		}
		if strings.HasPrefix(path, "_desktop") || strings.HasPrefix(path, "_service") {
			t.Fatalf("hidden internal command leaked into public inventory: %q", path)
		}
	}
	if namespaces != 100 || operations != 331 || presentations != 4 {
		t.Fatalf("public classification: namespace=%d operation=%d presentation=%d, want 100/331/4",
			namespaces, operations, presentations)
	}
	var topLevel int
	for _, child := range root.Commands() {
		if !child.Hidden {
			topLevel++
		}
	}
	if topLevel != 42 {
		t.Fatalf("public top-level commands = %d, want 42", topLevel)
	}
	for _, hidden := range []string{"_desktop", "_service"} {
		command := findCanonicalCommand(root, hidden)
		if command == nil || !command.Hidden {
			t.Fatalf("internal command %q must remain hidden", hidden)
		}
	}
	for _, path := range []string{"completion", "config", "find", "tui"} {
		command := findCanonicalCommand(root, path)
		if command == nil || !command.Runnable() || canonicalNonOperationCommandRoles[path] == "" {
			t.Fatalf("%q must remain an explicitly classified presentation command", path)
		}
	}
}

// Cobra describes basic flags and command paths, but arbitrary Args callbacks,
// completion callbacks, and validation inside RunE cannot be safely inferred.
// Keep representative boundary cases visible until explicit constraints exist.
func TestPublicCLIConstraintBaseline(t *testing.T) {
	root := newRootCommand()
	for _, name := range []string{"config-dir", "verbose", "debug", "log-format", "color", "no-color"} {
		if root.PersistentFlags().Lookup(name) == nil {
			t.Errorf("missing global persistent flag --%s", name)
		}
	}
	tests := []struct {
		path      string
		local     []string
		inherited []string
		argsHint  string
	}{
		{"upstream server add", []string{"transport", "url", "auth"}, []string{"config-dir", "log-format"}, "<id>"},
		{"llm provider add", []string{"protocol", "base-url"}, []string{"config-dir"}, ""},
		{"logs", []string{"all", "session"}, []string{"config-dir"}, ""},
		{"workspace show", nil, []string{"config-dir"}, "<workspace_id>"},
	}
	for _, tc := range tests {
		t.Run(tc.path, func(t *testing.T) {
			command := findCanonicalCommand(root, tc.path)
			if command == nil || !command.Runnable() {
				t.Fatalf("missing runnable command %q", tc.path)
			}
			for _, name := range tc.local {
				if command.Flags().Lookup(name) == nil {
					t.Errorf("missing local flag --%s", name)
				}
			}
			for _, name := range tc.inherited {
				if command.InheritedFlags().Lookup(name) == nil {
					t.Errorf("missing inherited flag --%s", name)
				}
			}
			if tc.argsHint != "" && !strings.Contains(command.Use, tc.argsHint) {
				t.Errorf("positional argument hint %q not found in %q", tc.argsHint, command.Use)
			}
			if command.Args == nil {
				t.Error("expected explicit Cobra argument validation callback")
			}
		})
	}
	for _, tc := range []struct {
		path     string
		required []string
	}{
		{"upstream server add", []string{"transport"}},
		{"llm provider add", []string{"protocol", "base-url"}},
	} {
		command := findCanonicalCommand(root, tc.path)
		if command == nil {
			t.Fatalf("missing command %q", tc.path)
		}
		// Required flags are Cobra annotations; validation callbacks still require
		// a separately reviewed semantic contract.
		for _, name := range tc.required {
			flag := command.Flags().Lookup(name)
			if flag == nil || len(flag.Annotations[cobra.BashCompOneRequiredFlag]) == 0 {
				t.Errorf("missing required flag annotation for %s --%s", tc.path, name)
			}
		}
	}
}

// This census is diagnostic rather than a second syntax inventory. It enumerates
// every visible node and exposes gaps that cannot be inferred from help text.
func TestPublicCLICommandMetadataCensusBaseline(t *testing.T) {
	root := newRootCommand()
	var paths, aliases, localFlags, persistentFlags, inheritedFlags int
	var positionals, argumentValidators, completionCallbacks, deprecated int
	var walk func(*cobra.Command)
	walk = func(command *cobra.Command) {
		if command.Hidden {
			return
		}
		paths++
		aliases += len(command.Aliases)
		if command != root && strings.TrimSpace(command.Short) == "" {
			t.Errorf("%q is missing short help", command.CommandPath())
		}
		if command.Deprecated != "" {
			deprecated++
		}
		if strings.ContainsAny(command.Use, "<[") {
			positionals++
		}
		if command.Args != nil {
			argumentValidators++
		}
		if command.ValidArgsFunction != nil {
			completionCallbacks++
		}
		command.LocalNonPersistentFlags().VisitAll(func(_ *pflag.Flag) { localFlags++ })
		command.PersistentFlags().VisitAll(func(_ *pflag.Flag) { persistentFlags++ })
		if command != root {
			command.InheritedFlags().VisitAll(func(_ *pflag.Flag) { inheritedFlags++ })
		}
		for _, child := range command.Commands() {
			walk(child)
		}
	}
	walk(root)
	if paths != len(canonicalCommandTreeInventory(newRootCommand())) {
		t.Fatalf("census covered %d nodes, canonical inventory has %d", paths, len(canonicalCommandTreeInventory(newRootCommand())))
	}
	if aliases == 0 || localFlags == 0 || persistentFlags == 0 || inheritedFlags == 0 || positionals == 0 || argumentValidators == 0 || completionCallbacks == 0 {
		t.Fatalf("incomplete metadata census: aliases=%d local=%d persistent=%d inherited=%d positional=%d args=%d completion=%d",
			aliases, localFlags, persistentFlags, inheritedFlags, positionals, argumentValidators, completionCallbacks)
	}
	t.Logf("public nodes=%d, aliases=%d, local flags=%d, persistent flags=%d, inherited flag appearances=%d, positional hints=%d, Args validators=%d, argument completion callbacks=%d, deprecated nodes=%d",
		paths, aliases, localFlags, persistentFlags, inheritedFlags, positionals, argumentValidators, completionCallbacks, deprecated)
}
