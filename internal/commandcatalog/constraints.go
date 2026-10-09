package commandcatalog

import (
	"fmt"
	"slices"
	"strconv"
	"strings"
	"time"
)

// CheckStatus distinguishes proven static failures from an incomplete
// preflight check. A successful static preflight is never an authorization
// decision or evidence that a command handler is safe to execute.
type CheckStatus string

const (
	CheckInvalid CheckStatus = "invalid"
	CheckRuntime CheckStatus = "requires_runtime_validation"
	CheckSyntax  CheckStatus = "syntax_validated"
)

type CheckResult struct {
	Status   CheckStatus `json:"status"`
	Issues   []string    `json:"issues,omitempty"`
	Warnings []string    `json:"warnings,omitempty"`
}

// CheckParsedArguments checks already-tokenized flag occurrences and
// positional count without parsing a shell string, invoking Cobra, executing a
// command, or consulting runtime state. The future CLI argv resolver owns
// command selection, quoting, shorthands and flag tokenization.
func CheckParsedArguments(cmd Command, options map[string][]string, positionals int) CheckResult {
	result := CheckResult{Status: CheckSyntax}
	if !cmd.Runnable {
		result.Issues = append(result.Issues, "command is not runnable")
	}
	if positionals < 0 {
		result.Issues = append(result.Issues, "positional argument count cannot be negative")
	} else if cmd.Arity.Validation.State == ValidationStatic {
		if positionals < cmd.Arity.Min || (cmd.Arity.Max != -1 && positionals > cmd.Arity.Max) {
			result.Issues = append(result.Issues,
				fmt.Sprintf("expected %d..%d positional arguments, got %d", cmd.Arity.Min, cmd.Arity.Max, positionals))
		}
	} else {
		markRuntime(&result, cmd.Arity.Validation.Reason)
	}
	flags := make(map[string]Flag, len(cmd.Flags))
	for _, f := range cmd.Flags {
		flags[f.Name] = f
		if f.Required && len(options[f.Name]) == 0 {
			result.Issues = append(result.Issues, "--"+f.Name+" is required")
		}
	}
	for name, values := range options {
		flag, exists := flags[name]
		if !exists {
			result.Issues = append(result.Issues, "unknown flag --"+name)
			continue
		}
		for _, value := range values {
			if len(flag.AllowedValues) != 0 && !slices.Contains(flag.AllowedValues, value) {
				result.Issues = append(result.Issues, fmt.Sprintf("--%s requires one of %s", name, strings.Join(flag.AllowedValues, ", ")))
				continue
			}
			if err := checkLiteralFlagValue(flag, value); err != nil {
				result.Issues = append(result.Issues, fmt.Sprintf("--%s: %v", name, err))
			}
		}
		if flag.ValueValidation.State != ValidationStatic {
			markRuntime(&result, flag.ValueValidation.Reason)
		}
	}
	for _, c := range cmd.Constraints {
		setCount := 0
		for _, name := range c.Fields {
			if len(options[name]) != 0 {
				setCount++
			}
		}
		switch c.Kind {
		case ConstraintRequiredTogether:
			if setCount != 0 && setCount != len(c.Fields) {
				result.Issues = append(result.Issues, "flags must be provided together: "+strings.Join(c.Fields, ", "))
			}
		case ConstraintMutuallyExclusive:
			if setCount > 1 {
				result.Issues = append(result.Issues, "flags are mutually exclusive: "+strings.Join(c.Fields, ", "))
			}
		case ConstraintOneOf:
			if setCount == 0 {
				result.Issues = append(result.Issues, "at least one flag required: "+strings.Join(c.Fields, ", "))
			}
		case ConstraintRequires:
			if len(c.Fields) >= 2 && len(options[c.Fields[0]]) != 0 && setCount != len(c.Fields) {
				result.Issues = append(result.Issues, "flag dependencies missing: "+strings.Join(c.Fields, ", "))
			}
		case ConstraintConditional:
			key, expected, ok := strings.Cut(c.Condition, "=")
			if !ok || key == "" {
				result.Issues = append(result.Issues, "invalid conditional contract")
				continue
			}
			if slices.Contains(options[key], expected) && setCount != len(c.Fields) {
				if c.Validation.State == ValidationStatic {
					result.Issues = append(result.Issues, "when "+c.Condition+" flags are required: "+strings.Join(c.Fields, ", "))
				} else {
					markRuntime(&result, c.Validation.Reason)
				}
			}
		}
		if c.Validation.State != ValidationStatic {
			markRuntime(&result, c.Validation.Reason)
		}
	}
	if cmd.Validation.State != ValidationStatic {
		markRuntime(&result, cmd.Validation.Reason)
	}
	if len(result.Issues) != 0 {
		result.Status = CheckInvalid
	}
	return result
}

func markRuntime(result *CheckResult, reason string) {
	if result.Status == CheckSyntax {
		result.Status = CheckRuntime
	}
	if reason != "" && !slices.Contains(result.Warnings, reason) {
		result.Warnings = append(result.Warnings, reason)
	}
}

func checkLiteralFlagValue(f Flag, value string) error {
	switch f.Type {
	case "bool":
		_, err := strconv.ParseBool(value)
		return err
	case "int", "int8", "int16", "int32", "int64":
		bits := 64
		switch f.Type {
		case "int8":
			bits = 8
		case "int16":
			bits = 16
		case "int32":
			bits = 32
		}
		_, err := strconv.ParseInt(value, 10, bits)
		return err
	case "uint", "uint8", "uint16", "uint32", "uint64":
		bits := 64
		switch f.Type {
		case "uint8":
			bits = 8
		case "uint16":
			bits = 16
		case "uint32":
			bits = 32
		}
		_, err := strconv.ParseUint(value, 10, bits)
		return err
	case "float32", "float64":
		bits := 64
		if f.Type == "float32" {
			bits = 32
		}
		_, err := strconv.ParseFloat(value, bits)
		return err
	case "duration":
		_, err := time.ParseDuration(value)
		return err
	default:
		return nil // unknown custom pflag validation remains advisory
	}
}
