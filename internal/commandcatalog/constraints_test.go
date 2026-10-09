package commandcatalog

import (
	"strings"
	"testing"
)

func parsedFixture() Command {
	return Command{
		ID: "sample", Path: "sample", Name: "sample", Runnable: true,
		Arity:      Arity{Min: 1, Max: 1, Validation: Validation{State: ValidationStatic}},
		Validation: Validation{State: ValidationRuntime, Reason: "application verifies resource state"},
		Flags: []Flag{
			{Name: "transport", Type: "string", Required: true, AllowedValues: []string{"http", "stdio"}, ValueValidation: Validation{State: ValidationStatic}},
			{Name: "url", Type: "string", ValueValidation: Validation{State: ValidationUnknown, Reason: "URL policy depends on network scope"}},
			{Name: "command", Type: "string", ValueValidation: Validation{State: ValidationUnknown, Reason: "command may need local installation"}},
			{Name: "all", Type: "bool", ValueValidation: Validation{State: ValidationStatic}},
			{Name: "session", Type: "string", ValueValidation: Validation{State: ValidationStatic}},
			{Name: "tail", Type: "int", ValueValidation: Validation{State: ValidationStatic}},
			{Name: "verbose", Type: "bool", Scope: FlagInherited, ValueValidation: Validation{State: ValidationStatic}},
			{Name: "arg", Type: "stringSlice", ValueValidation: Validation{State: ValidationUnknown, Reason: "stdio arguments are domain-specific"}},
		},
		Constraints: []Constraint{
			{Kind: ConstraintConditional, Condition: "transport=http", Fields: []string{"url"}, Validation: Validation{State: ValidationStatic}},
			{Kind: ConstraintConditional, Condition: "transport=stdio", Fields: []string{"command"}, Validation: Validation{State: ValidationRuntime, Reason: "stored upstream executable can supply command"}},
			{Kind: ConstraintMutuallyExclusive, Fields: []string{"all", "session"}, Validation: Validation{State: ValidationStatic}},
		},
	}
}

func TestCheckParsedArgumentsSeparatesSyntaxFromRuntime(t *testing.T) {
	tests := []struct {
		name        string
		options     map[string][]string
		positionals int
		status      CheckStatus
		issue       string
	}{
		{"HTTP complete", map[string][]string{"transport": {"http"}, "url": {"https://mcp.example.com"}}, 1, CheckRuntime, ""},
		{"HTTP missing URL", map[string][]string{"transport": {"http"}}, 1, CheckInvalid, "url"},
		{"stdio uses existing command", map[string][]string{"transport": {"stdio"}}, 1, CheckRuntime, ""},
		{"invalid transport enum", map[string][]string{"transport": {"sse"}}, 1, CheckInvalid, "requires one of"},
		{"missing required", map[string][]string{}, 1, CheckInvalid, "transport"},
		{"missing positional", map[string][]string{"transport": {"http"}, "url": {"https://mcp.example.com"}}, 0, CheckInvalid, "positional"},
		{"extra positional", map[string][]string{"transport": {"http"}, "url": {"https://mcp.example.com"}}, 2, CheckInvalid, "positional"},
		{"bool parse error", map[string][]string{"transport": {"http"}, "url": {"https://mcp.example.com"}, "all": {"maybe"}}, 1, CheckInvalid, "all"},
		{"int parse error", map[string][]string{"transport": {"http"}, "url": {"https://mcp.example.com"}, "tail": {"twelve"}}, 1, CheckInvalid, "tail"},
		{"inherited bool", map[string][]string{"transport": {"http"}, "url": {"https://mcp.example.com"}, "verbose": {"true"}}, 1, CheckRuntime, ""},
		{"repeatable arg", map[string][]string{"transport": {"http"}, "url": {"https://mcp.example.com"}, "arg": {"one", "two"}}, 1, CheckRuntime, ""},
		{"exclusive flags", map[string][]string{"transport": {"http"}, "url": {"https://mcp.example.com"}, "all": {"true"}, "session": {"session_1"}}, 1, CheckInvalid, "mutually exclusive"},
		{"unknown flag", map[string][]string{"transport": {"http"}, "url": {"https://mcp.example.com"}, "no-such-flag": {"a"}}, 1, CheckInvalid, "unknown flag"},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			result := CheckParsedArguments(parsedFixture(), tc.options, tc.positionals)
			if result.Status != tc.status {
				t.Fatalf("status=%q expected %q; result=%+v", result.Status, tc.status, result)
			}
			if tc.issue != "" && !strings.Contains(strings.Join(result.Issues, " "), tc.issue) {
				t.Fatalf("missing expected issue %q: %+v", tc.issue, result)
			}
		})
	}
}

func TestCheckParsedArgumentsStaticAndGroupContracts(t *testing.T) {
	c := parsedFixture()
	c.Validation = Validation{State: ValidationStatic}
	c.Constraints = []Constraint{
		{Kind: ConstraintRequiredTogether, Fields: []string{"all", "session"}, Validation: Validation{State: ValidationStatic}},
		{Kind: ConstraintOneOf, Fields: []string{"transport", "all"}, Validation: Validation{State: ValidationStatic}},
		{Kind: ConstraintRequires, Fields: []string{"session", "all"}, Validation: Validation{State: ValidationStatic}},
	}
	result := CheckParsedArguments(c, map[string][]string{"transport": {"http"}}, 1)
	if result.Status != CheckSyntax {
		t.Fatalf("complete static flags were not marked syntax-validated: %+v", result)
	}
	result = CheckParsedArguments(c, map[string][]string{"transport": {"http"}, "all": {"true"}}, 1)
	if result.Status != CheckInvalid || !strings.Contains(strings.Join(result.Issues, " "), "together") {
		t.Fatalf("expected required-together failure, got %+v", result)
	}
	c.Arity.Validation = Validation{State: ValidationUnknown, Reason: "custom Go callback"}
	if result := CheckParsedArguments(c, map[string][]string{"transport": {"http"}}, 200); result.Status != CheckRuntime {
		t.Fatalf("opaque Args validator incorrectly marked valid/invalid: %+v", result)
	}
}

func TestCheckParsedArgumentsDoesNotAssumeRuntimeConditionalIsSatisfied(t *testing.T) {
	c := parsedFixture()
	result := CheckParsedArguments(c, map[string][]string{"transport": {"stdio"}}, 1)
	if result.Status != CheckRuntime {
		t.Fatalf("runtime-dependent upstream condition must remain advisory: %+v", result)
	}
	if strings.Contains(strings.Join(result.Issues, " "), "command") {
		t.Fatalf("existing upstream command was incorrectly assumed missing: %+v", result)
	}
}
