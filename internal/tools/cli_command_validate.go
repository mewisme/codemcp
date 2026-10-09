package tools

import (
	"fmt"
	"strings"
	"unicode"
	"unicode/utf8"

	"go.mewis.me/codemcp/internal/commandcatalog"
)

type cliCommandValidation struct {
	Status               string   `json:"status"`
	Command              string   `json:"command,omitempty"`
	CanonicalArgv        []string `json:"canonical_argv,omitempty"`
	Display              string   `json:"display,omitempty"`
	Issues               []string `json:"issues,omitempty"`
	RuntimePrerequisites []string `json:"runtime_prerequisites,omitempty"`
	Alternatives         []string `json:"alternatives,omitempty"`
}

func cliArgvInput(v any) ([]string, bool) {
	var out []string
	switch data := v.(type) {
	case []string:
		out = append(out, data...)
	case []any:
		for _, x := range data {
			s, ok := x.(string)
			if !ok {
				return nil, false
			}
			out = append(out, s)
		}
	default:
		return nil, false
	}
	if len(out) > 128 {
		return nil, false
	}
	for _, s := range out {
		if len(s) > 4096 || !utf8.ValidString(s) || strings.ContainsRune(s, 0) {
			return nil, false
		}
	}
	return out, true
}

// cliLexCommand only recognizes a conservative, literal shell-like subset.
// It neither interpolates nor executes anything; unsupported operators fail.
func cliLexCommand(raw string) ([]string, error) {
	if len(raw) > 4096 || !utf8.ValidString(raw) {
		return nil, fmt.Errorf("command exceeds limits or invalid UTF-8")
	}
	if strings.ContainsRune(raw, 0) {
		return nil, fmt.Errorf("NUL bytes are unsupported")
	}
	if strings.ContainsAny(raw, "\r\n") {
		return nil, fmt.Errorf("multiline commands are unsupported")
	}
	var tokens []string
	var buf strings.Builder
	var quote rune
	escaped := false
	active := false
	flush := func() {
		if active {
			tokens = append(tokens, buf.String())
			buf.Reset()
			active = false
		}
	}
	for _, r := range raw {
		if escaped {
			if r != '\\' && r != '"' && r != '\'' && !unicode.IsSpace(r) {
				return nil, fmt.Errorf("unsupported escape sequence")
			}
			buf.WriteRune(r)
			active = true
			escaped = false
			continue
		}
		if r == '\\' && quote != '\'' {
			escaped = true
			active = true
			continue
		}
		if quote != 0 {
			if r == quote {
				quote = 0
				continue
			}
			if (r == '$' || r == '`') && quote == '"' {
				return nil, fmt.Errorf("shell expansion is unsupported")
			}
			buf.WriteRune(r)
			active = true
			continue
		}
		switch {
		case r == '\'' || r == '"':
			quote = r
			active = true
		case unicode.IsSpace(r):
			flush()
		case strings.ContainsRune("|&;<>", r):
			return nil, fmt.Errorf("shell operators, pipelines and redirections are unsupported")
		case r == '$' || r == '`':
			return nil, fmt.Errorf("shell expansion is unsupported")
		case r == '*' || r == '?' || r == '[' || r == ']' || r == '{' || r == '}':
			return nil, fmt.Errorf("shell globbing and brace syntax are unsupported")
		default:
			buf.WriteRune(r)
			active = true
		}
		if len(tokens) > 128 {
			return nil, fmt.Errorf("too many tokens")
		}
	}
	if quote != 0 || escaped {
		return nil, fmt.Errorf("unterminated quotation or escape")
	}
	flush()
	if len(tokens) > 128 {
		return nil, fmt.Errorf("too many tokens")
	}
	return tokens, nil
}

func cliSafeDisplay(argv []string) string {
	out := make([]string, 0, len(argv))
	for _, v := range argv {
		if v != "" && strings.IndexFunc(v, func(r rune) bool {
			return !(unicode.IsLetter(r) || unicode.IsDigit(r) || strings.ContainsRune("-_./:=+@%,", r))
		}) < 0 {
			out = append(out, v)
		} else {
			out = append(out, "'"+strings.ReplaceAll(v, "'", "'\"'\"'")+"'")
		}
	}
	return strings.Join(out, " ")
}

func (r *cliCommandResolver) handleValidate(response cliResolveResponse, args map[string]any) (Result, error) {
	fail := func(code, issue string) (Result, error) {
		response.Status = "error"
		response.Error = &cliResolveError{Code: code, Message: issue}
		response.Validation = &cliCommandValidation{Status: "unsupported", Issues: []string{issue}}
		return cliResolveResultBounded(response), nil
	}
	if cliResolveText(args, "intent") != "" || cliResolveText(args, "namespace") != "" || cliResolveText(args, "cursor") != "" || cliResolveText(args, "category") != "" || args["limit"] != nil {
		return fail("invalid_argument", "validate only accepts raw_command or argv")
	}
	raw, hasRaw := args["raw_command"]
	structured, hasArgv := args["argv"]
	if hasRaw == hasArgv || cliResolveText(args, "command") != "" {
		return fail("invalid_argument", "provide exactly one of raw_command or argv")
	}
	var tokens []string
	var err error
	if hasRaw {
		tokens, err = cliLexCommand(raw.(string))
	} else {
		var ok bool
		tokens, ok = cliArgvInput(structured)
		if !ok {
			return fail("invalid_argument", "invalid argv tokens")
		}
	}
	if err != nil {
		return fail("unsupported_syntax", err.Error())
	}
	if len(tokens) == 0 {
		return fail("empty_command", "no command supplied")
	}
	if tokens[0] != "cm" {
		return fail("unsupported_command", "only cm commands can be validated")
	}
	tokens = tokens[1:]
	path := commandcatalog.RootPath
	consumed := 0
	var prefixFlags []string
	for consumed < len(tokens) {
		tok := tokens[consumed]
		if strings.HasPrefix(tok, "-") {
			current, ok := r.index.Lookup(path)
			if !ok {
				break
			}
			key := strings.TrimPrefix(strings.TrimPrefix(tok, "--"), "-")
			key, _, hasValue := strings.Cut(key, "=")
			found := false
			isBool := false
			for _, flag := range current.Flags {
				if key == flag.Name || (len(key) == 1 && key == flag.Shorthand) {
					found = true
					isBool = flag.Type == "bool"
					break
				}
			}
			if !found || tok == "--" {
				break
			}
			prefixFlags = append(prefixFlags, tok)
			consumed++
			if !hasValue && !isBool && consumed < len(tokens) {
				prefixFlags = append(prefixFlags, tokens[consumed])
				consumed++
			}
			continue
		}
		possibilities := r.children[path][tok]
		if len(possibilities) == 0 {
			break
		}
		if len(possibilities) > 1 {
			response.Status = "error"
			response.Alternatives = append([]string(nil), possibilities...)
			response.Validation = &cliCommandValidation{Status: "ambiguous", Alternatives: response.Alternatives}
			response.Error = &cliResolveError{Code: "ambiguous_command", Message: "CLI token matches multiple commands"}
			return cliResolveResultBounded(response), nil
		}
		path = possibilities[0]
		consumed++
	}
	item, ok := r.index.Lookup(path)
	if !ok || !item.Runnable {
		return fail("unknown_command", "no runnable public command matched")
	}
	tokens = append(prefixFlags, tokens[consumed:]...)
	consumed = 0
	options := map[string][]string{}
	known := map[string]commandcatalog.Flag{}
	short := map[string]string{}
	for _, f := range item.Flags {
		known[f.Name] = f
		if f.Shorthand != "" {
			short[f.Shorthand] = f.Name
		}
	}
	canonical := append([]string{"cm"}, strings.Fields(path)...)
	positionals := 0
	positionalMode := false
	issues := []string{}
	for i := consumed; i < len(tokens); i++ {
		tok := tokens[i]
		if !positionalMode && tok == "--" {
			positionalMode = true
			canonical = append(canonical, tok)
			continue
		}
		if !positionalMode && strings.HasPrefix(tok, "--") {
			key, value, hasValue := strings.Cut(strings.TrimPrefix(tok, "--"), "=")
			flag, exists := known[key]
			if !exists {
				issues = append(issues, "unknown flag --"+key)
				continue
			}
			if !hasValue {
				if flag.Type == "bool" {
					value = "true"
				} else if i+1 < len(tokens) {
					if strings.HasPrefix(tokens[i+1], "--") {
						issues = append(issues, "missing value for --"+key)
						continue
					}
					i++
					value = tokens[i+0]
				} else {
					issues = append(issues, "missing value for --"+key)
					continue
				}
			}
			options[key] = append(options[key], value)
			canonical = append(canonical, "--"+key+"="+value)
		} else if !positionalMode && strings.HasPrefix(tok, "-") && tok != "-" {
			key, value, hasValue := strings.Cut(strings.TrimPrefix(tok, "-"), "=")
			long, exists := short[key]
			if !exists {
				issues = append(issues, "unknown shorthand -"+key)
				continue
			}
			flag := known[long]
			if !hasValue {
				if flag.Type == "bool" {
					value = "true"
				} else if i+1 < len(tokens) {
					if strings.HasPrefix(tokens[i+1], "--") {
						issues = append(issues, "missing value for -"+key)
						continue
					}
					i++
					value = tokens[i]
				} else {
					issues = append(issues, "missing value for -"+key)
					continue
				}
			}
			options[long] = append(options[long], value)
			canonical = append(canonical, "--"+long+"="+value)
		} else {
			positionals++
			canonical = append(canonical, tok)
		}
	}
	checked := commandcatalog.CheckParsedArguments(item, options, positionals)
	issues = append(issues, checked.Issues...)
	status := "requires_runtime_validation"
	if len(issues) > 0 {
		status = "invalid"
	} else if checked.Status == commandcatalog.CheckSyntax {
		status = "syntax_validated"
	}
	if status == "invalid" {
		canonical = nil // rejected flags/options must never yield a partial runnable argv
	}
	response.Status = "ok"
	safeArgv := cliSanitizeArgv(canonical, &item)
	response.Validation = &cliCommandValidation{
		Status: status, Command: path, CanonicalArgv: safeArgv,
		Display: cliSafeDisplay(safeArgv), Issues: issues, RuntimePrerequisites: checked.Warnings,
	}
	return cliResolveResultBounded(response), nil
}
