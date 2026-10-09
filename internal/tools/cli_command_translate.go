package tools

import (
	"strings"

	"go.mewis.me/codemcp/internal/commandcatalog"
)

// Foreign syntax is an optional, narrowly reviewed source-side adapter.
// Target flags and paths are always checked against the current CLI catalog.
type cliCommandTranslation struct {
	Status               string   `json:"status"`
	SourceCLI            string   `json:"source_cli,omitempty"`
	SourceIntent         string   `json:"source_intent,omitempty"`
	TargetOperation      string   `json:"target_operation,omitempty"`
	TargetCommand        string   `json:"target_command,omitempty"`
	CanonicalArgv        []string `json:"canonical_argv,omitempty"`
	Display              string   `json:"display,omitempty"`
	PreservedOperands    []string `json:"preserved_operands,omitempty"`
	UnsupportedFlags     []string `json:"unsupported_flags,omitempty"`
	MissingInformation   []string `json:"missing_information,omitempty"`
	Differences          []string `json:"differences,omitempty"`
	RuntimePrerequisites []string `json:"runtime_prerequisites,omitempty"`
	Alternatives         []string `json:"alternatives,omitempty"`
}

type cliForeignIntent struct {
	provider, operation string
	operands            []string
	flags               map[string][]string
	unknown             []string
	differences         []string
}

func parseForeignCLI(tokens []string) (cliForeignIntent, bool) {
	out := cliForeignIntent{flags: map[string][]string{}}
	if len(tokens) < 2 {
		return out, false
	}
	out.provider = tokens[0]
	var optionTokens []string
	switch {
	case tokens[0] == "claude" && len(tokens) >= 3 && tokens[1] == "mcp" && tokens[2] == "add":
		out.operation = "upstream server add"
		optionTokens = tokens[3:]
	case tokens[0] == "claude" && len(tokens) == 3 && tokens[1] == "mcp" && tokens[2] == "list":
		out.operation = "upstream server list"
	case tokens[0] == "claude" && len(tokens) >= 3 && tokens[1] == "config" && tokens[2] == "get":
		out.operation = "config get"
		optionTokens = tokens[3:]
		out.differences = append(out.differences, "Source configuration scope/key semantics may differ from CodeMCP; verify the key against the target config catalog.")
	default:
		return out, false
	}
	for i := 0; i < len(optionTokens); i++ {
		token := optionTokens[i]
		if token == "--" {
			out.operands = append(out.operands, optionTokens[i+1:]...)
			break
		}
		if strings.HasPrefix(token, "-") {
			name, val, inline := strings.Cut(strings.TrimLeft(token, "-"), "=")
			if name == "" {
				out.unknown = append(out.unknown, token)
				continue
			}
			if !inline {
				if i+1 < len(optionTokens) && !strings.HasPrefix(optionTokens[i+1], "-") {
					i++
					val = optionTokens[i]
				} else {
					out.unknown = append(out.unknown, token)
					continue
				}
			}
			if out.operation == "upstream server add" && name == "transport" {
				out.flags["transport"] = append(out.flags["transport"], val)
			} else {
				out.unknown = append(out.unknown, token)
			}
		} else {
			out.operands = append(out.operands, token)
		}
	}
	return out, true
}

func (r *cliCommandResolver) handleTranslate(response cliResolveResponse, args map[string]any) (Result, error) {
	tr := &cliCommandTranslation{Status: "unsupported"}
	response.Translation = tr
	reply := func(code, message string) (Result, error) {
		response.Status = "ok"
		response.Error = &cliResolveError{Code: code, Message: message}
		return cliResolveResultBounded(response), nil
	}
	if cliResolveText(args, "command") != "" || cliResolveText(args, "namespace") != "" || cliResolveText(args, "category") != "" || cliResolveText(args, "cursor") != "" || args["limit"] != nil || cliResolveText(args, "intent") != "" {
		return reply("invalid_argument", "translate accepts exactly one foreign raw_command or argv; structured semantic matching is not proven")
	}
	_, rawProvided := args["raw_command"]
	_, argvProvided := args["argv"]
	if rawProvided == argvProvided {
		return reply("invalid_argument", "provide exactly one of raw_command or argv")
	}
	var tokens []string
	if rawProvided {
		parsed, err := cliLexCommand(cliResolveText(args, "raw_command"))
		if err != nil {
			return reply("unsupported_syntax", err.Error())
		}
		tokens = parsed
	} else {
		var valid bool
		tokens, valid = cliArgvInput(args["argv"])
		if !valid {
			return reply("invalid_argument", "invalid tokenized argv")
		}
	}
	intent, ok := parseForeignCLI(tokens)
	if !ok {
		return reply("unsupported_source", "unknown source CLI or unreviewed source command")
	}
	tr.SourceCLI = intent.provider
	tr.SourceIntent = intent.operation
	tr.UnsupportedFlags = append(tr.UnsupportedFlags, cliSanitizeArgv(intent.unknown, nil)...)
	tr.PreservedOperands = append(tr.PreservedOperands, cliSanitizeArgv(intent.operands, nil)...)
	tr.Differences = append(tr.Differences, intent.differences...)
	path, alternatives := r.resolve(intent.operation)
	if len(alternatives) > 1 {
		tr.Status = "ambiguous"
		tr.Alternatives = alternatives
		return reply("ambiguous_target", "catalog has multiple matching target paths")
	}
	cmd, found := r.index.Lookup(path)
	if !found || cmd.Operation == nil || cmd.Classification != commandcatalog.Operation {
		return reply("unsupported_target", "source intent has no canonical CodeMCP operation")
	}
	tr.TargetCommand = cmd.Path
	tr.TargetOperation = string(cmd.Operation.ID)
	available := make(map[string]bool, len(cmd.Flags))
	for _, f := range cmd.Flags {
		available[f.Name] = true
	}
	targetArgs := []string{"cm"}
	targetArgs = append(targetArgs, strings.Fields(cmd.Path)...)
	for _, name := range []string{"transport"} {
		for _, value := range intent.flags[name] {
			if !available[name] {
				tr.UnsupportedFlags = append(tr.UnsupportedFlags, "--"+name)
				continue
			}
			targetArgs = append(targetArgs, "--"+name+"="+value)
		}
	}
	if cmd.Path == "upstream server add" {
		if len(intent.operands) < 1 {
			tr.MissingInformation = append(tr.MissingInformation, "server ID")
		}
		if len(intent.operands) > 0 {
			targetArgs = append(targetArgs, intent.operands[0])
		}
		if len(intent.operands) > 1 {
			// Claude's add URL is a positional, but CodeMCP uses --url.
			if len(intent.flags["transport"]) == 1 && intent.flags["transport"][0] == "http" && available["url"] {
				targetArgs = append(targetArgs, "--url="+intent.operands[1])
			} else {
				tr.Differences = append(tr.Differences, "Additional source operands cannot be assumed to map to target options.")
			}
		}
		if len(intent.operands) > 2 {
			tr.Differences = append(tr.Differences, "Extra source operands are not mapped.")
		}
	} else if cmd.Path == "config get" {
		if len(intent.operands) != 1 {
			tr.MissingInformation = append(tr.MissingInformation, "single canonical CodeMCP config key")
		}
		if len(intent.operands) == 1 {
			targetArgs = append(targetArgs, intent.operands[0])
		}
	} else if len(intent.operands) > 0 {
		tr.Differences = append(tr.Differences, "Unexpected source operands are not mapped.")
	}
	if len(tr.UnsupportedFlags) > 0 || len(tr.MissingInformation) > 0 || len(tr.Differences) > 0 {
		tr.Status = "partial"
		return cliResolveResultBounded(responseAsTranslation(response, tr)), nil
	}
	// Reuse the same pure validation entrypoint to keep canonical argv authority
	// grounded in the generated descriptor, never in source-adapter syntax.
	check, err := r.handleValidate(cliResolveResponse{
		Mode: "validate", Status: "error", Source: response.Source,
	}, map[string]any{"argv": targetArgs})
	if err != nil {
		return Result{}, err
	}
	verified, ok := check.StructuredContent.(cliResolveResponse)
	if !ok || verified.Validation == nil || verified.Validation.Status == "invalid" || verified.Validation.Status == "unsupported" {
		tr.Status = "partial"
		tr.MissingInformation = append(tr.MissingInformation, "target argv failed static validation")
		return cliResolveResultBounded(responseAsTranslation(response, tr)), nil
	}
	tr.CanonicalArgv = verified.Validation.CanonicalArgv
	tr.Display = verified.Validation.Display
	tr.RuntimePrerequisites = verified.Validation.RuntimePrerequisites
	tr.Status = "partial"
	tr.Differences = append(tr.Differences, "Foreign CLI behavior, scopes and authorization are not proven equivalent to CodeMCP; review before use.")
	return cliResolveResultBounded(responseAsTranslation(response, tr)), nil
}

func responseAsTranslation(response cliResolveResponse, tr *cliCommandTranslation) cliResolveResponse {
	response.Status = "ok"
	response.Translation = tr
	return response
}
