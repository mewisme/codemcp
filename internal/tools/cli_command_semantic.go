package tools

import (
	"cmp"
	"fmt"
	"slices"
	"strings"
	"unicode"

	"golang.org/x/text/unicode/norm"

	"go.mewis.me/codemcp/internal/commandcatalog"
)

// Semantic search is a deterministic, offline, source-backed lexical search.
// It cannot understand arbitrary natural language or establish equivalence
// with a third-party CLI. The calling agent interprets ranked evidence.
type cliSemanticEntry struct {
	command commandcatalog.Command
	fields  map[string]map[string]bool
}

type cliSemanticEvidence struct {
	Field string   `json:"field"`
	Terms []string `json:"terms"`
}

type cliSemanticMatch struct {
	Command    cliResolveSummary     `json:"command"`
	Score      int                   `json:"score"`
	Confidence string                `json:"confidence"`
	Evidence   []cliSemanticEvidence `json:"evidence"`
	Ambiguous  bool                  `json:"ambiguous,omitempty"`
}

type cliCommandExplanation struct {
	Command                string                         `json:"command"`
	Summary                string                         `json:"summary,omitempty"`
	Selection              string                         `json:"selection"`
	Confidence             string                         `json:"confidence"`
	Evidence               []cliSemanticEvidence          `json:"evidence,omitempty"`
	Arguments              []commandcatalog.Argument      `json:"arguments,omitempty"`
	Arity                  commandcatalog.Arity           `json:"arity"`
	Options                []commandcatalog.Flag          `json:"options,omitempty"`
	Constraints            []commandcatalog.Constraint    `json:"constraints,omitempty"`
	Operation              *commandcatalog.OperationRef   `json:"operation,omitempty"`
	ScopedSettings         []commandcatalog.ScopedSetting `json:"scoped_settings,omitempty"`
	Examples               []string                       `json:"examples,omitempty"`
	Prerequisites          []string                       `json:"prerequisites,omitempty"`
	Limitations            []string                       `json:"limitations"`
	AlternativePaths       []string                       `json:"alternative_paths,omitempty"`
	AlternativesEquivalent bool                           `json:"alternatives_equivalent"`
}

// These phrases simply map common Vietnamese request words to English
// concepts that already occur in source-owned command syntax/metadata.
// They never add CLI aliases, operation IDs or invented command semantics.
var cliVietnameseConcepts = []struct{ from, to string }{
	{"khong gian lam viec", "workspace"},
	{"may chu", "server"},
	{"danh sach", "list"},
	{"liet ke", "list"},
	{"cau hinh", "config"},
	{"them", "add"},
	{"tao", "create"},
	{"xoa", "remove"},
	{"huy", "cancel"},
	{"kiem tra", "check"},
	{"trang thai", "status"},
	{"nhat ky", "logs"},
	{"dang nhap", "login"},
	{"dang xuat", "logout"},
	{"mo hinh", "model"},
	{"nha cung cap", "provider"},
	{"lenh", "command"},
}

var cliSearchStopwords = map[string]bool{
	"a": true, "an": true, "and": true, "are": true, "can": true, "command": true,
	"do": true, "for": true, "from": true, "how": true, "i": true, "in": true,
	"is": true, "it": true, "me": true, "my": true, "of": true, "on": true,
	"please": true, "run": true, "show": false, "the": true, "to": true,
	"use": true, "via": true, "want": true, "what": true, "with": true,
	"ban": true, "cho": true, "cua": true, "de": true, "giup": true, "hay": true,
	"lam": true, "mot": true, "muon": true, "nao": true, "nay": true, "nhu": true,
	"thi": true, "toi": true, "tren": true, "va": true, "voi": true,
}

func cliNormalizeWords(s string) string {
	s = strings.ToLower(norm.NFD.String(s))
	var b strings.Builder
	for _, r := range s {
		if unicode.Is(unicode.Mn, r) {
			continue
		}
		if r == 'đ' {
			r = 'd'
		}
		if unicode.IsLetter(r) || unicode.IsDigit(r) {
			b.WriteRune(r)
		} else {
			b.WriteByte(' ')
		}
	}
	return strings.Join(strings.Fields(b.String()), " ")
}

func cliConceptTokens(query string) []string {
	clean := " " + cliNormalizeWords(query) + " "
	for _, v := range cliVietnameseConcepts {
		clean = strings.ReplaceAll(clean, " "+v.from+" ", " "+v.to+" ")
	}
	words := strings.Fields(clean)
	seen := make(map[string]bool, len(words))
	var result []string
	for _, w := range words {
		if cliSearchStopwords[w] || seen[w] {
			continue
		}
		seen[w] = true
		result = append(result, w)
	}
	return result
}

func cliSemanticWordSet(source string) map[string]bool {
	set := make(map[string]bool)
	for _, word := range strings.Fields(cliNormalizeWords(source)) {
		if len(set) >= 400 {
			break
		}
		if !cliSearchStopwords[word] {
			set[word] = true
		}
	}
	return set
}

func cliBuildSemanticEntry(c commandcatalog.Command) cliSemanticEntry {
	fields := make(map[string]map[string]bool)
	add := func(name, source string) {
		if source == "" {
			return
		}
		if fields[name] == nil {
			fields[name] = make(map[string]bool)
		}
		for token := range cliSemanticWordSet(source) {
			fields[name][token] = true
		}
	}
	add("path", c.Path)
	add("name", c.Name)
	add("aliases", strings.Join(c.Aliases, " "))
	add("summary", c.Short)
	add("description", c.Long)
	add("semantic_terms", strings.Join(c.SemanticTerms, " "))
	if c.Operation != nil {
		add("operation_id", string(c.Operation.ID))
		add("canonical_path", c.Operation.CanonicalPath)
	}
	for _, f := range c.Flags {
		add("flags", f.Name+" "+f.Usage+" "+strings.Join(f.AllowedValues, " "))
	}
	for _, setting := range c.ScopedSettings {
		add("scoped_settings", setting.Key+" "+setting.Domain)
	}
	return cliSemanticEntry{command: c, fields: fields}
}

type cliScoredCommand struct {
	match        cliSemanticMatch
	path         string
	termsMatched int
	exact        bool
}

var cliSemanticFieldWeight = map[string]int{
	"path": 70, "name": 55, "aliases": 62, "operation_id": 57,
	"canonical_path": 55, "semantic_terms": 43, "summary": 34,
	"description": 17, "flags": 13, "scoped_settings": 12,
}

func (r *cliCommandResolver) semanticCandidates(query, category, prefix string) []cliScoredCommand {
	words := cliConceptTokens(query)
	if len(words) == 0 {
		return nil
	}
	exactPath, collisions := r.resolve(query)
	if len(collisions) != 0 {
		exactPath = ""
	}
	queryNormalized := cliNormalizeWords(query)
	queryID := strings.ReplaceAll(queryNormalized, " ", ".")
	var candidates []cliScoredCommand
	for _, e := range r.semantic {
		c := e.command
		if category != "all" && string(c.Classification) != category {
			continue
		}
		if prefix != "" && c.Path != prefix && !strings.HasPrefix(c.Path, prefix+" ") {
			continue
		}
		fields := make([]cliSemanticEvidence, 0)
		matchedTerms := make(map[string]bool)
		score := 0
		for _, field := range []string{"path", "name", "aliases", "operation_id", "canonical_path", "semantic_terms", "summary", "description", "flags", "scoped_settings"} {
			var hits []string
			for _, word := range words {
				if e.fields[field][word] {
					hits = append(hits, word)
					matchedTerms[word] = true
				}
			}
			if len(hits) != 0 {
				score += len(hits) * cliSemanticFieldWeight[field]
				fields = append(fields, cliSemanticEvidence{Field: field, Terms: hits})
			}
		}
		exact := exactPath != "" && exactPath == c.Path
		if exact {
			score += 1800
			fields = append(fields, cliSemanticEvidence{Field: "exact_command_path_or_alias", Terms: words})
		} else if c.Operation != nil && cliNormalizeWords(string(c.Operation.ID)) == queryNormalized ||
			(c.Operation != nil && strings.ReplaceAll(strings.ToLower(string(c.Operation.ID)), "-", " ") == queryID) {
			score += 1300
			fields = append(fields, cliSemanticEvidence{Field: "exact_operation_id", Terms: words})
		}
		if score == 0 || len(matchedTerms) == 0 {
			continue
		}
		// Do not offer a result for a complex request supported by only a
		// single common token. A caller can refine a no-match query.
		if len(words) >= 4 && len(matchedTerms) < 2 && !exact {
			continue
		}
		missing := len(words) - len(matchedTerms)
		score -= missing * 9
		if score <= 0 {
			continue
		}
		confidence := "possible"
		if exact {
			confidence = "exact"
		} else if len(matchedTerms) >= 2 && len(matchedTerms)*4 >= len(words)*3 {
			confidence = "strong"
		}
		candidates = append(candidates, cliScoredCommand{
			path: c.Path, exact: exact, termsMatched: len(matchedTerms),
			match: cliSemanticMatch{
				Command: cliSummary(c), Score: score, Confidence: confidence, Evidence: fields,
			},
		})
	}
	slices.SortFunc(candidates, func(a, b cliScoredCommand) int {
		if n := cmp.Compare(b.match.Score, a.match.Score); n != 0 {
			return n
		}
		return cmp.Compare(a.path, b.path)
	})
	// The tie margin intentionally errs toward ambiguity, not false certainty.
	if len(candidates) > 1 && !candidates[0].exact {
		margin := candidates[0].match.Score - candidates[1].match.Score
		if margin <= max(20, candidates[0].match.Score/10) {
			candidates[0].match.Ambiguous = true
			candidates[0].match.Confidence = "ambiguous"
			candidates[1].match.Ambiguous = true
			candidates[1].match.Confidence = "ambiguous"
		}
	}
	return candidates
}

func cliSummary(c commandcatalog.Command) cliResolveSummary {
	s := cliResolveSummary{
		Path: c.Path, ParentPath: c.ParentPath, Aliases: c.Aliases, Short: c.Short,
		Classification: c.Classification, Runnable: c.Runnable,
	}
	if c.Operation != nil {
		s.OperationID = string(c.Operation.ID)
	}
	return s
}

func (r *cliCommandResolver) handleSemantic(response cliResolveResponse, args map[string]any, command, intent, namespace, category string) (Result, error) {
	returnError := func(code, message string) (Result, error) {
		response.Status = "error"
		response.Error = &cliResolveError{Code: code, Message: message}
		return cliResolveResultBounded(response), nil
	}
	if response.Mode == "search" {
		if command != "" {
			return returnError("invalid_argument", "search requires intent, not a command path")
		}
		if intent == "" {
			return returnError("missing_intent", "search requires a nonempty intent")
		}
		if _, aliases := r.resolve(intent); len(aliases) > 1 {
			response.Alternatives = aliases
			return returnError("ambiguous_intent", "this alias path resolves to multiple public CLI commands")
		}
		prefix := ""
		if namespace != "" {
			path, alternatives := r.resolve(namespace)
			if len(alternatives) > 1 {
				response.Alternatives = alternatives
				return returnError("ambiguous_namespace", "namespace matches multiple public paths")
			}
			if path == "" {
				return returnError("namespace_not_found", "namespace is not in the public CLI catalog")
			}
			prefix = path
		}
		matches := r.semanticCandidates(intent, category, prefix)
		filter := cliResolveFilterKey("semantic\x00"+intent+"\x00"+prefix, category)
		offset := 0
		if cursor := cliResolveText(args, "cursor"); cursor != "" {
			decoded, err := cliParseResolveCursor(cursor)
			if err != nil || decoded.Version != 1 || decoded.Digest != r.index.Digest() || decoded.Filter != filter {
				return returnError("invalid_cursor", "cursor is stale, malformed or belongs to a different search")
			}
			offset = decoded.Offset
		}
		if offset > len(matches) {
			return returnError("invalid_cursor", "search offset is outside the result set")
		}
		response.Total = len(matches)
		if len(matches) == 0 {
			return returnError("no_match", "no public CLI command has enough source-backed evidence for this intent")
		}
		limit := cliResolveDefaultLimit
		if raw, ok := args["limit"]; ok {
			limit, _ = cliResolveInteger(raw)
		}
		end := min(offset+limit, len(matches))
		response.Matches = make([]cliSemanticMatch, 0, end-offset)
		for _, m := range matches[offset:end] {
			response.Matches = append(response.Matches, m.match)
		}
		if end < len(matches) {
			response.NextCursor = cliEncodeResolveCursor(cliResolveCursor{Version: 1, Digest: r.index.Digest(), Filter: filter, Offset: end})
		}
		response.Status = "ok"
		if matches[0].match.Ambiguous {
			for _, m := range matches[:min(len(matches), 10)] {
				if m.match.Score >= matches[0].match.Score-max(20, matches[0].match.Score/10) {
					response.Alternatives = append(response.Alternatives, m.path)
				}
			}
		}
		return cliResolveResultBounded(response), nil
	}
	if namespace != "" || category != "all" || cliResolveText(args, "cursor") != "" {
		return returnError("invalid_argument", "explain does not accept namespace, category or cursor")
	}
	if command == "" && intent == "" {
		return returnError("missing_input", "explain requires command or intent")
	}
	if command != "" && intent != "" {
		return returnError("invalid_argument", "explain accepts command or intent, not both")
	}
	var entry commandcatalog.Command
	var confidence, selection string
	var evidence []cliSemanticEvidence
	var alternatives []string
	if command != "" {
		path, candidates := r.resolve(command)
		if len(candidates) > 1 {
			response.Alternatives = candidates
			return returnError("ambiguous_command", "command aliases match multiple paths")
		}
		if path == "" {
			return returnError("command_not_found", "public CLI path does not exist")
		}
		var ok bool
		entry, ok = r.index.Lookup(path)
		if !ok {
			return returnError("command_not_found", "public CLI path does not exist")
		}
		confidence, selection = "exact", "exact_command"
		evidence = []cliSemanticEvidence{{Field: "exact_command_path_or_alias", Terms: []string{path}}}
	} else {
		if _, aliases := r.resolve(intent); len(aliases) > 1 {
			response.Alternatives = aliases
			return returnError("ambiguous_intent", "this alias path resolves to multiple public CLI commands")
		}
		candidates := r.semanticCandidates(intent, "all", "")
		if len(candidates) == 0 {
			return returnError("no_match", "no public command matches the intent")
		}
		if candidates[0].match.Ambiguous {
			for _, item := range candidates[:min(len(candidates), 10)] {
				if item.match.Score >= candidates[0].match.Score-max(20, candidates[0].match.Score/10) {
					alternatives = append(alternatives, item.path)
				}
			}
			response.Alternatives = alternatives
			return returnError("ambiguous_intent", "multiple public CLI paths have similar evidence; choose a command explicitly")
		}
		var ok bool
		entry, ok = r.index.Lookup(candidates[0].path)
		if !ok {
			return returnError("no_match", "ranked command is absent from the verified catalog")
		}
		confidence, selection = candidates[0].match.Confidence, "lexical_candidate"
		evidence = candidates[0].match.Evidence
		for _, candidate := range candidates[1:min(len(candidates), 6)] {
			alternatives = append(alternatives, candidate.path)
		}
	}
	response.Status = "ok"
	response.Matched = &entry
	response.Explanation = cliExplainEntry(entry, selection, confidence, evidence, alternatives)
	return cliResolveResultBounded(response), nil
}

func cliExplainEntry(c commandcatalog.Command, selection, confidence string, evidence []cliSemanticEvidence, alternatives []string) *cliCommandExplanation {
	explanation := &cliCommandExplanation{
		Command: "cm " + c.Path, Summary: c.Short, Selection: selection,
		Confidence: confidence, Evidence: evidence, Arguments: c.Arguments,
		Arity: c.Arity, Options: c.Flags, Constraints: c.Constraints,
		Operation: c.Operation, ScopedSettings: c.ScopedSettings, Examples: c.Examples,
		AlternativePaths: alternatives, AlternativesEquivalent: false,
		Limitations: []string{"Catalog lookup is read-only; it does not execute commands or authorize an operation."},
	}
	if c.Path == commandcatalog.RootPath {
		explanation.Command = "cm"
	}
	for _, flag := range c.Flags {
		if flag.Required {
			explanation.Prerequisites = append(explanation.Prerequisites, "required flag --"+flag.Name)
		}
	}
	if c.Arity.Validation.State == commandcatalog.ValidationStatic && c.Arity.Min > 0 {
		explanation.Prerequisites = append(explanation.Prerequisites, fmt.Sprintf("at least %d positional arguments", c.Arity.Min))
	}
	if c.HasOpaqueValidator || c.Validation.State != commandcatalog.ValidationStatic || c.Arity.Validation.State != commandcatalog.ValidationStatic {
		explanation.Limitations = append(explanation.Limitations, "Command or positional validation contains runtime-dependent or opaque Go logic; syntax does not prove application readiness.")
	}
	for _, constraint := range c.Constraints {
		if constraint.Validation.State != commandcatalog.ValidationStatic {
			explanation.Limitations = append(explanation.Limitations, "Conditional requirements may depend on stored runtime state.")
			break
		}
	}
	if selection == "lexical_candidate" {
		explanation.Limitations = append(explanation.Limitations, "This is a ranked lexical candidate, not a proven natural-language interpretation or an external CLI translation.")
	}
	if len(alternatives) > 0 {
		explanation.Limitations = append(explanation.Limitations, "Alternative paths are search candidates; they are not verified to be semantically equivalent.")
	}
	return explanation
}
