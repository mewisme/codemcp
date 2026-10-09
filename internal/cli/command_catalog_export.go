package cli

import (
	"fmt"
	"regexp"
	"strings"

	"github.com/spf13/cobra"
	"github.com/spf13/pflag"

	"go.mewis.me/codemcp/internal/commandcatalog"
)

// Presentation-only runnable commands are explicitly classified because they
// do not own a canonical application capability. Tests and export share this
// single classification contract rather than maintaining separate lists.
var canonicalNonOperationCommandRoles = map[string]string{
	"completion": "shell-completion",
	"config":     "help",
	"tui":        "alternate-ui",
}

// ExportCommandCatalog projects the canonical Cobra tree without dispatching
// CLI commands, hooks, validation callbacks, or completion providers.
func ExportCommandCatalog() (commandcatalog.Manifest, error) {
	return exportCommandCatalogFromRoot(newRootCommand())
}

func exportCommandCatalogFromRoot(root *cobra.Command) (commandcatalog.Manifest, error) {
	if root == nil {
		return commandcatalog.Manifest{}, fmt.Errorf("cannot export nil Cobra root")
	}
	commands := make([]commandcatalog.Command, 0, 350)
	var walk func(*cobra.Command, string) error
	walk = func(command *cobra.Command, parent string) error {
		if command.Hidden {
			return nil
		}
		path := commandcatalog.RootPath
		name := command.Name()
		if command != root {
			if parent == commandcatalog.RootPath {
				path = name
			} else {
				path = parent + " " + name
			}
		}
		entry := commandcatalog.Command{
			ID: path, Path: path, ParentPath: parent, Name: name,
			Use: command.Use, Aliases: append([]string(nil), command.Aliases...),
			Short: command.Short, Long: command.Long, Examples: catalogExamples(command.Example),
			Visibility: commandcatalog.Public, Runnable: command.Runnable(),
			Deprecated:            command.Deprecated,
			HasArgumentCompletion: command.ValidArgsFunction != nil,
			HasOpaqueValidator:    command.Args != nil,
		}
		if command == root {
			entry.ParentPath = ""
		}
		switch {
		case !command.Runnable():
			entry.Classification = commandcatalog.Namespace
		case command.Annotations != nil && command.Annotations[canonicalOperationAnnotation] != "":
			operation, ok := canonicalCommandOperation(command)
			if !ok {
				return fmt.Errorf("unrecognized canonical capability for %q", path)
			}
			entry.Classification = commandcatalog.Operation
			// More detailed operation/security/config joins belong to the
			// canonical capability integration; ID is sufficient here.
			entry.Operation = &commandcatalog.OperationRef{ID: operation}
		case canonicalNonOperationCommandRoles[path] != "":
			entry.Classification = commandcatalog.Presentation
			entry.PresentationRole = canonicalNonOperationCommandRoles[path]
		default:
			return fmt.Errorf("public runnable Cobra command %q has no canonical classification", path)
		}
		entry.Arguments, entry.Arity = catalogPositionalArguments(command)
		if command.Args != nil {
			entry.Validation = commandcatalog.Validation{State: commandcatalog.ValidationRuntime, Reason: "Cobra Args callback is opaque; validate with the canonical CLI"}
		} else if command.Runnable() {
			entry.Validation = commandcatalog.Validation{State: commandcatalog.ValidationUnknown, Reason: "command handler or application may impose runtime constraints"}
		} else {
			entry.Validation = commandcatalog.Validation{State: commandcatalog.ValidationStatic}
		}
		entry.Flags = catalogEffectiveFlags(command, root)
		commands = append(commands, entry)
		for _, child := range command.Commands() {
			if err := walk(child, path); err != nil {
				return err
			}
		}
		return nil
	}
	if err := walk(root, ""); err != nil {
		return commandcatalog.Manifest{}, err
	}
	return commandcatalog.Seal(commandcatalog.Source{
		Kind: "cobra", Path: "internal/cli/root.go:newRootCommand",
	}, commands)
}

// catalogPositionalArguments describes placeholders without pretending to
// understand arbitrary Go Args validators or side-effecting completions.
func catalogPositionalArguments(command *cobra.Command) ([]commandcatalog.Argument, commandcatalog.Arity) {
	if !command.Runnable() {
		return nil, commandcatalog.Arity{Validation: commandcatalog.Validation{State: commandcatalog.ValidationStatic}}
	}
	reason := "positional arity requires inspection of Cobra Args and application validation"
	if command.Args == nil {
		reason = "Cobra command has no explicit Args validator; command handler may inspect arguments"
	}
	arity := commandcatalog.Arity{Min: 0, Max: -1, Validation: commandcatalog.Validation{
		State: commandcatalog.ValidationUnknown, Reason: reason,
	}}
	tokens := strings.Fields(command.Use)
	if len(tokens) < 2 {
		return nil, arity
	}
	args := make([]commandcatalog.Argument, 0, len(tokens)-1)
	minArgs, maxArgs := 0, 0
	for _, token := range tokens[1:] {
		optional := strings.HasPrefix(token, "[")
		term := strings.Trim(token, "[]")
		variadic := strings.HasSuffix(term, "...")
		term = strings.TrimSuffix(term, "...")
		term = strings.Trim(term, "<>")
		if term == "" || !strings.ContainsAny(token, "<[") || strings.HasPrefix(term, "-") ||
			strings.ContainsAny(term, " 	|{}") {
			continue
		}
		if !optional {
			minArgs++
		}
		if variadic {
			maxArgs = -1
		} else if maxArgs != -1 {
			maxArgs++
		}
		args = append(args, commandcatalog.Argument{
			Index: len(args), Name: term, Optional: optional, Variadic: variadic,
			Validation: commandcatalog.Validation{State: commandcatalog.ValidationUnknown, Reason: reason},
		})
	}
	if len(args) > 0 {
		// These are usage hints only: the unknown Validation state prevents
		// callers from treating the inferred bounds as an enforced contract.
		arity.Min, arity.Max = minArgs, maxArgs
	}
	return args, arity
}

// The flag catalog captures the flags available to each command, not only
// locally declared leaf flags. Do not invoke FlagSet.Parse or completion hooks.
func catalogEffectiveFlags(command, root *cobra.Command) []commandcatalog.Flag {
	flags := make([]commandcatalog.Flag, 0)
	seen := make(map[string]bool)
	visit := func(set *pflag.FlagSet, scope commandcatalog.FlagScope, definedAt string) {
		set.VisitAll(func(flag *pflag.Flag) {
			if seen[flag.Name] {
				return
			}
			seen[flag.Name] = true
			sensitive := catalogSensitiveFlag(flag.Name)
			def := commandcatalog.Value{State: commandcatalog.ValueKnown, Literal: flag.DefValue}
			if sensitive {
				def = commandcatalog.Value{State: commandcatalog.ValueRedacted, Reason: "sensitive flag default is not exposed"}
			} else if flag.Name == "config-dir" {
				def = commandcatalog.Value{State: commandcatalog.ValueDynamic, Reason: "CM_CONFIG_DIR environment override"}
			}
			var noOpt *commandcatalog.Value
			if flag.NoOptDefVal != "" {
				value := commandcatalog.Value{State: commandcatalog.ValueKnown, Literal: flag.NoOptDefVal}
				if sensitive {
					value = commandcatalog.Value{State: commandcatalog.ValueRedacted, Reason: "sensitive flag value is not exposed"}
				}
				noOpt = &value
			}
			_, hasCompletion := command.GetFlagCompletionFunc(flag.Name)
			flags = append(flags, commandcatalog.Flag{
				Name: flag.Name, Shorthand: flag.Shorthand, Type: flag.Value.Type(),
				Usage: flag.Usage, Scope: scope, DefinedAt: definedAt,
				Required:   len(flag.Annotations[cobra.BashCompOneRequiredFlag]) != 0,
				Deprecated: flag.Deprecated, Hidden: flag.Hidden, Sensitive: sensitive,
				Changed: flag.Changed, HasCompletion: hasCompletion,
				Default: def, NoOptDefault: noOpt,
				ValueValidation: commandcatalog.Validation{
					State:  commandcatalog.ValidationUnknown,
					Reason: "flag values may require application-level checks",
				},
			})
		})
	}
	visit(command.LocalNonPersistentFlags(), commandcatalog.FlagLocal, catalogPath(command, root))
	visit(command.PersistentFlags(), commandcatalog.FlagPersistent, catalogPath(command, root))
	if command != root {
		command.InheritedFlags().VisitAll(func(flag *pflag.Flag) {
			if seen[flag.Name] {
				return
			}
			owner := command.Parent()
			for owner != nil && owner.PersistentFlags().Lookup(flag.Name) == nil {
				owner = owner.Parent()
			}
			definedAt := commandcatalog.RootPath
			if owner != nil {
				definedAt = catalogPath(owner, root)
			}
			subset := pflag.NewFlagSet("inherited-"+flag.Name, pflag.ContinueOnError)
			subset.AddFlag(flag)
			visit(subset, commandcatalog.FlagInherited, definedAt)
		})
	}
	return flags
}

func catalogPath(command, root *cobra.Command) string {
	if command == root {
		return commandcatalog.RootPath
	}
	return strings.TrimPrefix(command.CommandPath(), root.Name()+" ")
}

var catalogSecretFlagPattern = regexp.MustCompile(`(?i)(?:token|secret|password|credential|api[-_]?key|authorization|^env$|^header$|^bearer)`)
var catalogSecretExamplePattern = regexp.MustCompile(`(?i)(--(?:\w*token\w*|\w*secret\w*|\w*password\w*|\w*key\w*|header|env)(?:=|\s+)\S+|bearer\s+\S+)`)

func catalogSensitiveFlag(name string) bool {
	return catalogSecretFlagPattern.MatchString(name)
}

func catalogExamples(raw string) []string {
	var examples []string
	for _, line := range strings.Split(raw, "\n") {
		line = strings.TrimSpace(line)
		if line != "" {
			examples = append(examples, catalogSecretExamplePattern.ReplaceAllString(line, "[redacted]"))
		}
	}
	return examples
}
