package cli

import (
	"fmt"
	"sort"
	"strings"

	"github.com/spf13/cobra"
	"github.com/spf13/pflag"

	"go.mewis.me/codemcp/internal/commandcatalog"
)

// Cobra flag group annotations are private upstream implementation constants
// (cobra v1.10.2). Read the metadata, never call ValidateFlagGroups or Parse.
const (
	cobraRequiredTogether  = "cobra_annotation_required_if_others_set"
	cobraOneRequired       = "cobra_annotation_one_required"
	cobraMutuallyExclusive = "cobra_annotation_mutually_exclusive"
)

type catalogConstraintReview struct {
	arity       *int // an audited cobra.ExactArgs count; nil means opaque
	enums       map[string][]string
	conditional []commandcatalog.Constraint
}

// Audited overlays cover only constraints whose declarations exist in the
// named CLI constructors/domain owners. Do not extrapolate to other commands.
var catalogConstraintReviews = map[string]catalogConstraintReview{
	"upstream server add": {
		arity: catalogExactArity(1),
		enums: map[string][]string{
			"transport": {"http", "stdio"},
			"auth":      {"auto", "oauth", "none"},
			"expose":    {"none", "meta_only", "allowlist", "all"},
		},
		conditional: []commandcatalog.Constraint{
			{Kind: commandcatalog.ConstraintConditional, Condition: "transport=http", Fields: []string{"url"}, Validation: commandcatalog.Validation{State: commandcatalog.ValidationStatic}},
			{Kind: commandcatalog.ConstraintConditional, Condition: "transport=stdio", Fields: []string{"command"}, Validation: commandcatalog.Validation{State: commandcatalog.ValidationStatic}},
		},
	},
	"upstream server configure": {
		arity: catalogExactArity(1),
		enums: map[string][]string{
			"transport": {"http", "stdio"}, "auth": {"auto", "oauth", "none"},
			"expose": {"none", "meta_only", "allowlist", "all"},
		},
		conditional: []commandcatalog.Constraint{
			{Kind: commandcatalog.ConstraintConditional, Condition: "transport=http", Fields: []string{"url"}, Validation: commandcatalog.Validation{
				State: commandcatalog.ValidationRuntime, Reason: "existing upstream URL is read from stored server state",
			}},
			{Kind: commandcatalog.ConstraintConditional, Condition: "transport=stdio", Fields: []string{"command"}, Validation: commandcatalog.Validation{
				State: commandcatalog.ValidationRuntime, Reason: "existing upstream command is read from stored server state",
			}},
		},
	},
	"llm provider add": {
		arity: catalogExactArity(1),
		enums: map[string][]string{
			"protocol": {"openai", "anthropic"}, "auth": {"none", "bearer", "x-api-key"},
			"discovery": {"none", "openai-models", "ollama-tags"},
		},
	},
	"llm provider configure": {
		arity: catalogExactArity(1),
		enums: map[string][]string{
			"protocol": {"openai", "anthropic"}, "auth": {"none", "bearer", "x-api-key"},
			"discovery": {"none", "openai-models", "ollama-tags"},
		},
	},
	"tunnel create": {arity: catalogExactArity(0)},
}

func catalogExactArity(n int) *int { return &n }

func catalogApplyConstraints(command *cobra.Command, entry *commandcatalog.Command) error {
	groups := []struct {
		annotation string
		kind       commandcatalog.ConstraintKind
	}{
		{cobraRequiredTogether, commandcatalog.ConstraintRequiredTogether},
		{cobraOneRequired, commandcatalog.ConstraintOneOf},
		{cobraMutuallyExclusive, commandcatalog.ConstraintMutuallyExclusive},
	}
	seen := make(map[string]bool)
	flagSet := command.Flags()
	flagSet.VisitAll(func(f *pflag.Flag) {
		for _, group := range groups {
			for _, raw := range f.Annotations[group.annotation] {
				fields := strings.Fields(raw)
				sort.Strings(fields)
				key := string(group.kind) + ":" + strings.Join(fields, " ")
				if len(fields) < 2 || seen[key] {
					continue
				}
				seen[key] = true
				entry.Constraints = append(entry.Constraints, commandcatalog.Constraint{
					Kind: group.kind, Fields: fields,
					Validation: commandcatalog.Validation{State: commandcatalog.ValidationStatic},
				})
			}
		}
	})

	review, audited := catalogConstraintReviews[entry.Path]
	if audited {
		if review.arity != nil {
			entry.Arity = commandcatalog.Arity{Min: *review.arity, Max: *review.arity,
				Validation: commandcatalog.Validation{State: commandcatalog.ValidationStatic}}
			for i := range entry.Arguments {
				entry.Arguments[i].Validation = commandcatalog.Validation{State: commandcatalog.ValidationStatic}
			}
		}
		for name, values := range review.enums {
			found := false
			for i := range entry.Flags {
				if entry.Flags[i].Name != name {
					continue
				}
				entry.Flags[i].AllowedValues = append([]string(nil), values...)
				entry.Flags[i].ValueValidation = commandcatalog.Validation{State: commandcatalog.ValidationStatic}
				found = true
				break
			}
			if !found {
				return fmt.Errorf("reviewed CLI constraint for %q refers to missing flag --%s", entry.Path, name)
			}
		}
		entry.Constraints = append(entry.Constraints, review.conditional...)
	}
	// pflag handles literal primitive type validation; application-specific
	// meaning remains separately unknown or requires runtime validation.
	for i := range entry.Flags {
		f := &entry.Flags[i]
		switch f.Type {
		case "bool", "int", "int8", "int16", "int32", "int64", "uint", "uint8", "uint16", "uint32", "uint64",
			"float32", "float64", "duration":
			f.ValueValidation = commandcatalog.Validation{State: commandcatalog.ValidationStatic}
		}
	}
	return nil
}
