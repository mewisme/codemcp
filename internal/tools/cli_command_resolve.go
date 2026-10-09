package tools

import (
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"sort"
	"strings"

	"go.mewis.me/codemcp/internal/commandcatalog"
)

const (
	CLICommandResolveTool      = "cli_command_resolve"
	cliResolveMaxLimit         = 25
	cliResolveDefaultLimit     = 15
	cliResolveMaxResponseBytes = 96 << 10
	cliResolveMaxCursorLength  = 512
)

// This is the one public tool surface for the CLI resolver. Validation and
// external CLI translation remain separate from read-only semantic lookup.
const cliResolveInputSchema = `{"type":"object","properties":{"mode":{"type":"string","enum":["list","inspect","search","explain","validate","translate"]},"command":{"type":"string","maxLength":256,"description":"Canonical or aliased cm command path, not a shell command."},"intent":{"type":"string","maxLength":1024,"description":"Natural-language or external-CLI intent, separate from a command path."},"namespace":{"type":"string","maxLength":256,"description":"List commands under this canonical or aliased CLI namespace."},"category":{"type":"string","enum":["all","namespace","operation","presentation"],"default":"all"},"limit":{"type":"integer","minimum":1,"maximum":25,"default":15},"cursor":{"type":"string","maxLength":512},"raw_command":{"type":"string","maxLength":4096},"argv":{"type":"array","items":{"type":"string","maxLength":4096},"maxItems":128}},"required":["mode"],"additionalProperties":false}`

const cliResolveOutputSchema = `{"type":"object","properties":{"mode":{"type":"string"},"status":{"type":"string","enum":["ok","error","not_implemented"]},"source":{"type":"object","properties":{"version":{"type":"integer"},"digest":{"type":"string"},"authority":{"type":"string"}},"required":["version","digest","authority"],"additionalProperties":false},"matched":{"type":"object","additionalProperties":true},"commands":{"type":"array","items":{"type":"object","additionalProperties":true},"maxItems":25},"matches":{"type":"array","items":{"type":"object","additionalProperties":true},"maxItems":25},"explanation":{"type":"object","additionalProperties":true},"alternatives":{"type":"array","items":{"type":"string"},"maxItems":10},"total":{"type":"integer"},"next_cursor":{"type":"string"},"validation":{"type":"object","additionalProperties":true},"translation":{"type":"object","additionalProperties":true},"error":{"type":"object","properties":{"code":{"type":"string"},"message":{"type":"string"}},"required":["code","message"],"additionalProperties":false}},"required":["mode","status","source"],"additionalProperties":false}`

type cliResolveSource struct {
	Version   int    `json:"version"`
	Digest    string `json:"digest"`
	Authority string `json:"authority"`
}

type cliResolveError struct {
	Code    string `json:"code"`
	Message string `json:"message"`
}

type cliResolveSummary struct {
	Path           string                        `json:"path"`
	ParentPath     string                        `json:"parent_path,omitempty"`
	Aliases        []string                      `json:"aliases,omitempty"`
	Short          string                        `json:"short,omitempty"`
	Classification commandcatalog.Classification `json:"classification"`
	Runnable       bool                          `json:"runnable"`
	OperationID    string                        `json:"operation_id,omitempty"`
}

type cliResolveResponse struct {
	Mode         string                  `json:"mode"`
	Status       string                  `json:"status"`
	Source       cliResolveSource        `json:"source"`
	Matched      *commandcatalog.Command `json:"matched,omitempty"`
	Commands     []cliResolveSummary     `json:"commands,omitempty"`
	Matches      []cliSemanticMatch      `json:"matches,omitempty"`
	Explanation  *cliCommandExplanation  `json:"explanation,omitempty"`
	Validation   *cliCommandValidation   `json:"validation,omitempty"`
	Translation  *cliCommandTranslation  `json:"translation,omitempty"`
	Alternatives []string                `json:"alternatives,omitempty"`
	Total        int                     `json:"total,omitempty"`
	NextCursor   string                  `json:"next_cursor,omitempty"`
	Error        *cliResolveError        `json:"error,omitempty"`
}

type cliResolveCursor struct {
	Version int    `json:"v"`
	Digest  string `json:"d"`
	Filter  string `json:"f"`
	Offset  int    `json:"o"`
}

type cliCommandResolver struct {
	index    *commandcatalog.Index
	manifest commandcatalog.Manifest
	children map[string]map[string][]string
	commands []cliResolveSummary
	semantic []cliSemanticEntry
}

func RegisterCLICommandResolver(registry *Registry) error {
	if registry == nil {
		return fmt.Errorf("CLI command resolver registry is unavailable")
	}
	manifest, err := commandcatalog.Embedded()
	if err != nil {
		return fmt.Errorf("load generated public CLI catalog: %w", err)
	}
	resolver, err := newCLICommandResolver(manifest)
	if err != nil {
		return err
	}
	return registry.Register(CLICommandResolveTool, Schema{
		Name:         CLICommandResolveTool,
		Title:        "Resolve CLI Commands",
		Description:  "Read-only CodeMCP CLI catalog. List/inspect public command paths, search deterministic source-backed keyword matches or explain syntax, effects and runtime constraints. Search is lexical, not an AI translator. Validate checks cm argv without execution; translate remains not_implemented. Never executes commands.",
		InputSchema:  json.RawMessage(cliResolveInputSchema),
		OutputSchema: json.RawMessage(cliResolveOutputSchema),
		Annotations:  ToolAnnotations(RiskRead),
		Capability:   toolCapability(CapabilityDomainCLI),
	}, resolver.handle)
}

func newCLICommandResolver(manifest commandcatalog.Manifest) (*cliCommandResolver, error) {
	index, err := commandcatalog.Open(manifest)
	if err != nil {
		return nil, err
	}
	r := &cliCommandResolver{
		index: index, manifest: manifest, children: make(map[string]map[string][]string),
		commands: make([]cliResolveSummary, 0, len(manifest.Commands)),
	}
	for _, c := range manifest.Commands {
		if c.Visibility != commandcatalog.Public {
			return nil, fmt.Errorf("hidden CLI command in public catalog")
		}
		if c.Path != commandcatalog.RootPath {
			if r.children[c.ParentPath] == nil {
				r.children[c.ParentPath] = make(map[string][]string)
			}
			for _, token := range append([]string{c.Name}, c.Aliases...) {
				r.children[c.ParentPath][token] = append(r.children[c.ParentPath][token], c.Path)
			}
		}
		s := cliResolveSummary{Path: c.Path, ParentPath: c.ParentPath, Aliases: c.Aliases, Short: c.Short,
			Classification: c.Classification, Runnable: c.Runnable}
		if c.Operation != nil {
			s.OperationID = string(c.Operation.ID)
		}
		r.commands = append(r.commands, s)
		r.semantic = append(r.semantic, cliBuildSemanticEntry(c))
	}
	sort.Slice(r.commands, func(i, j int) bool { return r.commands[i].Path < r.commands[j].Path })
	return r, nil
}

func (r *cliCommandResolver) handle(_ context.Context, arguments map[string]any) (Result, error) {
	mode, _ := arguments["mode"].(string)
	response := cliResolveResponse{
		Mode: mode, Status: "error",
		Source: cliResolveSource{Version: r.index.Version(), Digest: r.index.Digest(), Authority: "cobra"},
	}
	failure := func(code, message string) (Result, error) {
		response.Error = &cliResolveError{Code: code, Message: message}
		return JSONResult(response), nil
	}
	if mode != "list" && mode != "inspect" && mode != "search" && mode != "explain" && mode != "validate" && mode != "translate" {
		return failure("invalid_mode", "mode must be list, inspect, search, explain, validate or translate")
	}
	for name, raw := range arguments {
		switch name {
		case "mode", "command", "intent", "namespace", "category", "cursor", "raw_command":
			value, ok := raw.(string)
			if !ok {
				return failure("invalid_argument", name+" must be a string")
			}
			max := 256
			if name == "intent" {
				max = 1024
			}
			if name == "cursor" {
				max = cliResolveMaxCursorLength
			}
			if name == "raw_command" {
				max = 4096
			}
			if len(value) > max {
				return failure("invalid_argument", name+" is too long")
			}
		case "limit":
			n, ok := cliResolveInteger(raw)
			if !ok || n < 1 || n > cliResolveMaxLimit {
				return failure("invalid_argument", "limit must be an integer from 1 to 25")
			}
		case "argv":
			v, ok := cliArgvInput(raw)
			if !ok || len(v) > 128 {
				return failure("invalid_argument", "argv must have at most 128 string tokens of 4096 bytes")
			}
		default:
			return failure("invalid_argument", "unsupported argument "+name)
		}
	}
	command := strings.TrimSpace(cliResolveText(arguments, "command"))
	intent := strings.TrimSpace(cliResolveText(arguments, "intent"))
	namespace := strings.TrimSpace(cliResolveText(arguments, "namespace"))
	category := cliResolveText(arguments, "category")
	if category == "" {
		category = "all"
	}
	if category != "all" && category != "namespace" && category != "operation" && category != "presentation" {
		return failure("invalid_argument", "invalid category filter")
	}
	if command != "" && intent != "" {
		return failure("invalid_argument", "command and intent are distinct inputs and cannot be supplied together")
	}
	if mode != "validate" && mode != "translate" {
		if _, exists := arguments["raw_command"]; exists {
			return failure("invalid_argument", "raw_command is only accepted by validate")
		}
		if _, exists := arguments["argv"]; exists {
			return failure("invalid_argument", "argv is only accepted by validate")
		}
	}
	if mode != "list" && mode != "search" && (namespace != "" || cliResolveText(arguments, "cursor") != "" || category != "all") {
		return failure("invalid_argument", "namespace, category and cursor are only available in list or search mode")
	}
	if mode == "search" || mode == "explain" {
		return r.handleSemantic(response, arguments, command, intent, namespace, category)
	}
	if mode == "validate" {
		return r.handleValidate(response, arguments)
	}
	if mode == "translate" {
		return r.handleTranslate(response, arguments)
	}
	if mode != "list" && mode != "inspect" {
		response.Status = "not_implemented"
		response.Error = &cliResolveError{Code: "not_implemented", Message: mode + " requires a later CLI resolver phase; no command was executed or validated"}
		return JSONResult(response), nil
	}
	if intent != "" {
		return failure("invalid_argument", "intent is not a CLI command path; use a future semantic resolver mode")
	}
	if mode == "inspect" {
		if command == "" {
			return failure("missing_command", "inspect requires the command parameter")
		}
		path, alternatives := r.resolve(command)
		if len(alternatives) > 1 {
			response.Alternatives = alternatives
			return failure("ambiguous_command", "command aliases match multiple public paths")
		}
		if path == "" {
			return failure("command_not_found", "no matching public CLI command path")
		}
		item, ok := r.index.Lookup(path)
		if !ok {
			return failure("command_not_found", "no matching public CLI command path")
		}
		response.Status = "ok"
		response.Matched = &item
		return cliResolveResultBounded(response), nil
	}
	if command != "" {
		return failure("invalid_argument", "list uses namespace, not command")
	}
	prefix := ""
	if namespace != "" {
		resolved, candidates := r.resolve(namespace)
		if len(candidates) > 1 {
			response.Alternatives = candidates
			return failure("ambiguous_namespace", "namespace aliases match multiple public paths")
		}
		if resolved == "" {
			return failure("namespace_not_found", "no matching public CLI namespace")
		}
		prefix = resolved
	}
	limit := cliResolveDefaultLimit
	if raw, exists := arguments["limit"]; exists {
		limit, _ = cliResolveInteger(raw)
	}
	filter := cliResolveFilterKey(prefix, category)
	offset := 0
	if encoded := cliResolveText(arguments, "cursor"); encoded != "" {
		cursor, err := cliParseResolveCursor(encoded)
		if err != nil || cursor.Version != 1 || cursor.Digest != r.index.Digest() || cursor.Filter != filter {
			return failure("invalid_cursor", "cursor is invalid, stale or belongs to a different filter")
		}
		offset = cursor.Offset
	}
	items := make([]cliResolveSummary, 0, limit)
	total := 0
	for _, item := range r.commands {
		if prefix != "" && item.Path != prefix && !strings.HasPrefix(item.Path, prefix+" ") {
			continue
		}
		if category != "all" && string(item.Classification) != category {
			continue
		}
		if total >= offset && len(items) < limit {
			items = append(items, item)
		}
		total++
	}
	if offset > total {
		return failure("invalid_cursor", "cursor offset is outside the filtered catalog")
	}
	response.Status = "ok"
	response.Total = total
	response.Commands = items
	if offset+len(items) < total {
		response.NextCursor = cliEncodeResolveCursor(cliResolveCursor{Version: 1, Digest: r.index.Digest(), Filter: filter, Offset: offset + len(items)})
	}
	return cliResolveResultBounded(response), nil
}

func (r *cliCommandResolver) resolve(input string) (string, []string) {
	parts := strings.Fields(input)
	if len(parts) == 0 {
		return "", nil
	}
	if parts[0] == "cm" {
		parts = parts[1:]
	}
	if len(parts) == 0 || (len(parts) == 1 && parts[0] == commandcatalog.RootPath) {
		return commandcatalog.RootPath, nil
	}
	parent := commandcatalog.RootPath
	for _, token := range parts {
		candidates := r.children[parent][token]
		if len(candidates) == 0 {
			return "", nil
		}
		if len(candidates) > 1 {
			candidates = append([]string(nil), candidates...)
			sort.Strings(candidates)
			if len(candidates) > 10 {
				candidates = candidates[:10]
			}
			return "", candidates
		}
		parent = candidates[0]
	}
	return parent, nil
}

func cliResolveText(args map[string]any, key string) string {
	v, _ := args[key].(string)
	return v
}

func cliResolveInteger(raw any) (int, bool) {
	switch v := raw.(type) {
	case int:
		return v, true
	case int64:
		return int(v), int64(int(v)) == v
	case float64:
		i := int(v)
		return i, float64(i) == v
	default:
		return 0, false
	}
}

func cliResolveFilterKey(prefix, category string) string {
	hash := sha256.Sum256([]byte(prefix + "\x00" + category))
	return hex.EncodeToString(hash[:8])
}

func cliEncodeResolveCursor(cursor cliResolveCursor) string {
	data, _ := json.Marshal(cursor)
	return base64.RawURLEncoding.EncodeToString(data)
}

func cliParseResolveCursor(encoded string) (cliResolveCursor, error) {
	var cursor cliResolveCursor
	if len(encoded) > cliResolveMaxCursorLength {
		return cursor, fmt.Errorf("cursor too long")
	}
	data, err := base64.RawURLEncoding.DecodeString(encoded)
	if err != nil {
		return cursor, err
	}
	if err := json.Unmarshal(data, &cursor); err != nil {
		return cursor, err
	}
	if cursor.Offset < 0 {
		return cursor, fmt.Errorf("negative cursor offset")
	}
	return cursor, nil
}

func cliResolveResultBounded(response cliResolveResponse) Result {
	encoded, err := json.Marshal(response)
	if err != nil {
		return ErrorResult(err)
	}
	if len(encoded) <= cliResolveMaxResponseBytes {
		return JSONResult(response)
	}
	response.Status = "error"
	response.Commands = nil
	response.Matched = nil
	response.Matches = nil
	response.Explanation = nil
	response.Validation = nil
	response.Translation = nil
	response.Alternatives = nil
	response.NextCursor = ""
	response.Error = &cliResolveError{Code: "response_too_large", Message: "CLI catalog result exceeds 96 KiB; narrow the request"}
	return JSONResult(response)
}
