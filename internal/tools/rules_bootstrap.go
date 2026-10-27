package tools

import (
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"unicode/utf8"

	managedagent "go.mewis.me/codemcp/internal/agent"
	"go.mewis.me/codemcp/internal/instructionpolicy"
	"go.mewis.me/codemcp/internal/rules"
	"go.mewis.me/codemcp/internal/workspace"
)

const (
	loadRulesToolName     = "load_rules"
	ackRulesToolName      = "ack_rules"
	defaultRulesPageBytes = 1024 * 1024
	minRulesPageBytes     = 1024
	maxRulesPageBytes     = maxToolResultBytes / 2
)

type rulesSnapshot struct {
	WorkspaceID   string       `json:"workspace_id"`
	Revision      string       `json:"revision"`
	Coverage      string       `json:"coverage"`
	Path          string       `json:"path,omitempty"`
	Rules         []rules.Rule `json:"rules"`
	Count         int          `json:"count"`
	Total         int          `json:"total"`
	Complete      bool         `json:"complete"`
	workspaceRoot string
	projectRoot   string
}

type rulesBootstrapManifest struct {
	Revision string `json:"revision"`
	Count    int    `json:"count"`
	Coverage string `json:"coverage"`
	Strict   bool   `json:"strict"`
	Status   string `json:"status"`
	Next     string `json:"next,omitempty"`
}

type rulesBootstrapSession struct {
	strict      bool
	projectRoot string
	loaded      map[string]string
	acked       map[string]string
	pending     map[string]rulesPageProgress
}

type rulesPageProgress struct {
	revision   string
	nextCursor string
}

type rulesPageCursor struct {
	Revision string `json:"revision"`
	Offset   int    `json:"offset"`
}

type rulesPage struct {
	WorkspaceID string `json:"workspace_id"`
	Revision    string `json:"revision"`
	Coverage    string `json:"coverage"`
	Path        string `json:"path,omitempty"`
	Count       int    `json:"count"`
	Total       int    `json:"total"`
	Complete    bool   `json:"complete"`
	Encoding    string `json:"encoding"`
	Chunk       string `json:"chunk"`
	OffsetBytes int    `json:"offset_bytes"`
	ChunkBytes  int    `json:"chunk_bytes"`
	TotalBytes  int    `json:"total_bytes"`
	NextCursor  string `json:"next_cursor,omitempty"`
}

type rulesBootstrapStore struct {
	mu       sync.Mutex
	agents   *managedagent.Manager
	sessions map[string]map[string]*rulesBootstrapSession
}

func newRulesBootstrapStore(agents *managedagent.Manager) *rulesBootstrapStore {
	return &rulesBootstrapStore{agents: agents, sessions: map[string]map[string]*rulesBootstrapSession{}}
}

func (s *rulesBootstrapStore) endSession(identity string) {
	if s == nil || identity == "" {
		return
	}
	key := mcpSessionStateKey(identity)
	s.mu.Lock()
	defer s.mu.Unlock()
	delete(s.sessions, key)
	for candidate := range s.sessions {
		if strings.HasPrefix(candidate, key+":managed:") {
			delete(s.sessions, candidate)
		}
	}
}

func (s *rulesBootstrapStore) endManagedAttempt(agentID string, generation uint64) {
	if s == nil || agentID == "" || generation == 0 {
		return
	}
	suffix := fmt.Sprintf(":managed:%s:%d", agentID, generation)
	s.mu.Lock()
	defer s.mu.Unlock()
	for key := range s.sessions {
		if strings.HasSuffix(key, suffix) {
			delete(s.sessions, key)
		}
	}
}

func (s *rulesBootstrapStore) identity(ctx context.Context) string {
	key := RuntimeStateKey(ctx)
	if key == "" {
		return ""
	}
	if s != nil && s.agents != nil {
		if binding, ok := s.agents.SessionBinding(RuntimeStateIdentity(ctx)); ok {
			if !binding.Active {
				return ""
			}
			return fmt.Sprintf("%s:managed:%s:%d", key, binding.AgentID, binding.AttemptGeneration)
		}
	}
	return key
}

func (s *rulesBootstrapStore) session(ctx context.Context, workspaceID string, create bool) *rulesBootstrapSession {
	key := s.identity(ctx)
	if key == "" {
		return nil
	}
	workspaces := s.sessions[key]
	if workspaces == nil && create {
		workspaces = map[string]*rulesBootstrapSession{}
		s.sessions[key] = workspaces
	}
	state := workspaces[workspaceID]
	if state == nil && create {
		state = &rulesBootstrapSession{loaded: map[string]string{}, acked: map[string]string{}, pending: map[string]rulesPageProgress{}}
		workspaces[workspaceID] = state
	}
	return state
}

func (s *rulesBootstrapStore) projectRoot(ctx context.Context, workspaceID, fallback string) string {
	if s == nil {
		return fallback
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	state := s.session(ctx, workspaceID, false)
	if state != nil && state.projectRoot != "" {
		return state.projectRoot
	}
	return fallback
}

func (s *rulesBootstrapStore) activate(ctx context.Context, workspaceID, workspaceRoot, projectRoot string, strict bool) error {
	if s == nil || s.identity(ctx) == "" {
		if strict {
			return errors.New("strict_rules requires a trusted session identity")
		}
		return nil
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	state := s.session(ctx, workspaceID, true)
	oldRoot := state.projectRoot
	if oldRoot == "" {
		oldRoot = workspaceRoot
	}
	if oldRoot != projectRoot {
		state.loaded = map[string]string{}
		state.acked = map[string]string{}
		state.pending = map[string]rulesPageProgress{}
	}
	state.projectRoot = projectRoot
	state.strict = state.strict || strict
	return nil
}

func (s *rulesBootstrapStore) recordLoad(ctx context.Context, snapshot rulesSnapshot) error {
	if s == nil || s.identity(ctx) == "" {
		return errors.New("load_rules requires a trusted session identity")
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	state := s.session(ctx, snapshot.WorkspaceID, true)
	activeRoot := state.projectRoot
	if activeRoot == "" {
		activeRoot = snapshot.workspaceRoot
	}
	if activeRoot != snapshot.projectRoot {
		return errors.New("rules project root changed: call load_rules again for the active project_context root")
	}
	key := rulesScopeKey(snapshot.Coverage, snapshot.Path)
	state.loaded[key] = snapshot.Revision
	delete(state.acked, key)
	delete(state.pending, key)
	return nil
}

func (s *rulesBootstrapStore) recordPage(ctx context.Context, snapshot rulesSnapshot, cursor, nextCursor string) error {
	if s == nil || s.identity(ctx) == "" {
		return errors.New("load_rules requires a trusted session identity")
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	state := s.session(ctx, snapshot.WorkspaceID, true)
	root := state.projectRoot
	if root == "" {
		root = snapshot.workspaceRoot
	}
	if root != snapshot.projectRoot {
		return errors.New("rules project root changed: restart load_rules for the active project_context root")
	}
	key := rulesScopeKey(snapshot.Coverage, snapshot.Path)
	if cursor != "" {
		progress, ok := state.pending[key]
		if !ok || progress.revision != snapshot.Revision || progress.nextCursor != cursor {
			return errors.New("rules pagination cursor is stale or out of order: restart load_rules without a cursor")
		}
	}
	delete(state.loaded, key)
	delete(state.acked, key)
	if nextCursor == "" {
		state.loaded[key] = snapshot.Revision
		delete(state.pending, key)
	} else {
		state.pending[key] = rulesPageProgress{revision: snapshot.Revision, nextCursor: nextCursor}
	}
	return nil
}

func (s *rulesBootstrapStore) acknowledge(ctx context.Context, snapshot rulesSnapshot, expected string) error {
	if s == nil || s.identity(ctx) == "" {
		return errors.New("ack_rules requires a trusted session identity")
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	state := s.session(ctx, snapshot.WorkspaceID, false)
	if state != nil && state.projectRoot != "" && state.projectRoot != snapshot.projectRoot {
		return errors.New("rules project root changed: reload full rules for the active project_context root")
	}
	key := rulesScopeKey(snapshot.Coverage, snapshot.Path)
	if state == nil || state.loaded[key] == "" {
		if state != nil && state.pending[key].nextCursor != "" {
			return errors.New("rules not fully loaded: continue load_rules with its next_cursor before ack_rules")
		}
		return errors.New("rules not loaded: call load_rules for the same workspace and path before ack_rules")
	}
	if snapshot.Revision != expected || state.loaded[key] != expected {
		return errors.New("rules revision changed: reload full rules and acknowledge the new revision")
	}
	state.acked[key] = expected
	return nil
}

func (s *rulesBootstrapStore) manifest(ctx context.Context, snapshot rulesSnapshot) rulesBootstrapManifest {
	value := rulesBootstrapManifest{Revision: snapshot.Revision, Count: snapshot.Total, Coverage: "workspace", Status: "not_loaded", Next: "Call load_rules, then ack_rules with its revision; project_context(strict_rules=true) enables pre-dispatch enforcement for this trusted session and workspace."}
	if s == nil {
		return value
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	state := s.session(ctx, snapshot.WorkspaceID, false)
	if state == nil {
		return value
	}
	value.Strict = state.strict
	if state.projectRoot != "" && state.projectRoot != snapshot.projectRoot {
		value.Status = "stale"
		return value
	}
	key := rulesScopeKey("workspace", "")
	switch {
	case state.acked[key] == snapshot.Revision:
		value.Status = "acknowledged"
		value.Next = ""
	case state.acked[key] != "":
		value.Status = "stale"
	case state.loaded[key] == snapshot.Revision:
		value.Status = "loaded"
	case state.pending[key].revision == snapshot.Revision:
		value.Status = "partial"
		value.Next = "Continue load_rules with the returned next_cursor until complete=true, then call ack_rules."
	case state.loaded[key] != "":
		value.Status = "stale"
	case state.pending[key].revision != "":
		value.Status = "stale"
	}
	return value
}

func (s *rulesBootstrapStore) receipt(ctx context.Context, snapshot rulesSnapshot) (bool, bool) {
	if s == nil {
		return false, false
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	state := s.session(ctx, snapshot.WorkspaceID, false)
	if state == nil || !state.strict {
		return false, false
	}
	if state.projectRoot != "" && state.projectRoot != snapshot.projectRoot {
		return true, false
	}
	return true, state.acked[rulesScopeKey(snapshot.Coverage, snapshot.Path)] == snapshot.Revision
}

func (s *rulesBootstrapStore) strict(ctx context.Context, workspaceID string) bool {
	if s == nil {
		return false
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	state := s.session(ctx, workspaceID, false)
	return state != nil && state.strict
}

func rulesScopeKey(coverage, path string) string {
	if coverage == "path" {
		return "path:" + filepath.Clean(path)
	}
	return "workspace"
}

func buildRulesSnapshot(workspaces *workspace.Manager, workspaceID, projectRoot, target string) (rulesSnapshot, error) {
	if workspaces == nil {
		return rulesSnapshot{}, errors.New("workspace manager unavailable")
	}
	item, err := workspaces.Get(workspaceID)
	if err != nil {
		return rulesSnapshot{}, err
	}
	if strings.TrimSpace(projectRoot) == "" {
		projectRoot = item.Path
	}
	projectRoot, err = workspaces.ResolvePath(item.ID, item.Path, projectRoot, true)
	if err != nil {
		return rulesSnapshot{}, fmt.Errorf("rules project root: %w", err)
	}
	info, err := os.Stat(projectRoot)
	if err != nil {
		return rulesSnapshot{}, fmt.Errorf("rules project root: %w", err)
	}
	if !info.IsDir() {
		return rulesSnapshot{}, errors.New("rules project root must be a directory")
	}
	scope := "workspace"
	if strings.TrimSpace(target) != "" {
		target, err = workspaces.ResolvePath(item.ID, item.Path, target, false)
		if err != nil {
			return rulesSnapshot{}, err
		}
		if !withinDirectory(item.Path, target) {
			return rulesSnapshot{}, errors.New("rules path coverage must remain inside the registered workspace")
		}
		scope = "path"
	}
	home, _ := os.UserHomeDir()
	all, err := rules.DiscoverWithUserForWorkspace(projectRoot, item.Path, home, instructionpolicy.DefaultConfig())
	if err != nil {
		return rulesSnapshot{}, err
	}
	if all == nil {
		all = []rules.Rule{}
	}
	identity := struct {
		Version     int          `json:"version"`
		WorkspaceID string       `json:"workspace_id"`
		Root        string       `json:"root"`
		Coverage    string       `json:"coverage"`
		Path        string       `json:"path"`
		Rules       []rules.Rule `json:"rules"`
	}{1, item.ID, filepath.Clean(projectRoot), scope, target, all}
	data, err := json.Marshal(identity)
	if err != nil {
		return rulesSnapshot{}, err
	}
	sum := sha256.Sum256(data)
	matched := all
	if scope == "path" {
		matched = make([]rules.Rule, 0)
		for _, rule := range all {
			if rules.Match(rule, projectRoot, target) {
				matched = append(matched, rule)
			}
		}
	}
	return rulesSnapshot{WorkspaceID: item.ID, workspaceRoot: item.Path, projectRoot: projectRoot, Revision: "sha256:" + hex.EncodeToString(sum[:]), Coverage: scope, Path: target, Rules: matched, Count: len(matched), Total: len(all), Complete: true}, nil
}

func rulesPageBudget(args map[string]any) (int, bool, error) {
	value, exists := args["max_bytes"]
	if !exists {
		return defaultRulesPageBytes, false, nil
	}
	var bytes int
	switch typed := value.(type) {
	case int:
		bytes = typed
	case int64:
		if typed < minRulesPageBytes || typed > maxRulesPageBytes {
			return 0, true, fmt.Errorf("max_bytes must be between %d and %d", minRulesPageBytes, maxRulesPageBytes)
		}
		bytes = int(typed)
	case float64:
		if typed < minRulesPageBytes || typed > maxRulesPageBytes || typed != float64(int(typed)) {
			return 0, true, fmt.Errorf("max_bytes must be an integer between %d and %d", minRulesPageBytes, maxRulesPageBytes)
		}
		bytes = int(typed)
	case json.Number:
		parsed, err := strconv.Atoi(string(typed))
		if err != nil {
			return 0, true, errors.New("max_bytes must be an integer")
		}
		bytes = parsed
	default:
		return 0, true, errors.New("max_bytes must be an integer")
	}
	if bytes < minRulesPageBytes || bytes > maxRulesPageBytes {
		return 0, true, fmt.Errorf("max_bytes must be between %d and %d", minRulesPageBytes, maxRulesPageBytes)
	}
	return bytes, true, nil
}

func encodeRulesCursor(revision string, offset int) string {
	return base64.RawURLEncoding.EncodeToString([]byte(revision + ":" + strconv.Itoa(offset)))
}

func decodeRulesCursor(cursor, revision string, total int) (int, error) {
	data, err := base64.RawURLEncoding.DecodeString(cursor)
	if err != nil {
		return 0, errors.New("invalid rules pagination cursor")
	}
	separator := strings.LastIndexByte(string(data), ':')
	if separator < 0 || string(data[:separator]) != revision {
		return 0, errors.New("rules revision changed: restart load_rules without a cursor")
	}
	offset, err := strconv.Atoi(string(data[separator+1:]))
	if err != nil || offset <= 0 || offset >= total {
		return 0, errors.New("invalid rules pagination offset")
	}
	return offset, nil
}

func buildRulesPage(snapshot rulesSnapshot, body []byte, offset, budget int) (rulesPage, error) {
	page := rulesPage{
		WorkspaceID: snapshot.WorkspaceID, Revision: snapshot.Revision, Coverage: snapshot.Coverage,
		Path: snapshot.Path, Count: snapshot.Count, Total: snapshot.Total, Encoding: "json-utf8",
		OffsetBytes: offset, TotalBytes: len(body),
	}
	upper := min(len(body), offset+budget)
	best := 0
	for low, high := offset+1, upper; low <= high; {
		mid := low + (high-low)/2
		end := mid
		for end < len(body) && end > offset && !utf8.RuneStart(body[end]) {
			end--
		}
		if end <= offset {
			low = mid + 1
			continue
		}
		page.Chunk = string(body[offset:end])
		page.ChunkBytes = end - offset
		page.Complete = end == len(body)
		page.NextCursor = ""
		if !page.Complete {
			page.NextCursor = encodeRulesCursor(snapshot.Revision, end)
		}
		candidate, err := json.Marshal(JSONResult(page))
		if err != nil {
			return rulesPage{}, err
		}
		if len(candidate) <= budget && len(candidate) <= maxToolResultBytes {
			best = end
			low = mid + 1
		} else {
			high = mid - 1
		}
	}
	if best <= offset {
		return rulesPage{}, errors.New("max_bytes too small to deliver a rules chunk; no receipt issued")
	}
	page.Chunk = string(body[offset:best])
	page.ChunkBytes = best - offset
	page.Complete = best == len(body)
	page.NextCursor = ""
	if !page.Complete {
		page.NextCursor = encodeRulesCursor(snapshot.Revision, best)
	}
	return page, nil
}

func registerRulesBootstrapTools(registry *Registry, workspaces *workspace.Manager, state *rulesBootstrapStore) {
	registry.MustRegister(loadRulesToolName, coreSchema(CapabilityDomainRules, loadRulesToolName,
		"Load the complete revision-pinned rules corpus for the active project_context root and optional path. Normal responses include rules. Oversized responses include a bounded chunk of the JSON-UTF8 rules array; concatenate chunks in offset order, passing next_cursor until complete=true before calling ack_rules. max_bytes bounds each entire paged response (1024-4194304).",
		`{"type":"object","properties":{"workspace_id":{"type":"string"},"path":{"type":"string"},"cursor":{"type":"string","minLength":1,"maxLength":512},"max_bytes":{"type":"integer","minimum":1024,"maximum":4194304}},"required":["workspace_id"],"additionalProperties":false}`,
		`{"type":"object","properties":{"workspace_id":{"type":"string"},"revision":{"type":"string"},"coverage":{"type":"string"},"path":{"type":"string"},"rules":{"type":"array","items":{"type":"object","additionalProperties":true}},"count":{"type":"integer"},"total":{"type":"integer"},"complete":{"type":"boolean"},"encoding":{"const":"json-utf8"},"chunk":{"type":"string"},"offset_bytes":{"type":"integer"},"chunk_bytes":{"type":"integer"},"total_bytes":{"type":"integer"},"next_cursor":{"type":"string"}},"required":["workspace_id","revision","coverage","count","total","complete"],"oneOf":[{"required":["rules"]},{"required":["encoding","chunk","offset_bytes","chunk_bytes","total_bytes"]}],"additionalProperties":false}`, RiskRead), func(ctx context.Context, args map[string]any) (Result, error) {
		item, err := workspaceFromArgs(workspaces, args)
		if err != nil {
			return Result{}, err
		}
		budget, limited, err := rulesPageBudget(args)
		if err != nil {
			return Result{}, err
		}
		cursor, err := optionalString(args, "cursor")
		if err != nil {
			return Result{}, err
		}
		path, err := optionalString(args, "path")
		if err != nil {
			return Result{}, err
		}
		snapshot, err := buildRulesSnapshot(workspaces, item.ID, state.projectRoot(ctx, item.ID, item.Path), path)
		if err != nil {
			return Result{}, err
		}
		if cursor == "" {
			result := JSONResult(snapshot)
			if result.StructuredContent != nil && len(result.Content) > 0 && !strings.HasPrefix(result.Content[0].Text, "Structured result available;") {
				wire, err := json.Marshal(result)
				if err != nil {
					return Result{}, err
				}
				if !limited || len(wire) <= budget {
					if state.identity(ctx) != "" {
						if err := state.recordLoad(ctx, snapshot); err != nil {
							return Result{}, err
						}
					}
					return result, nil
				}
			}
		}
		body, err := json.Marshal(snapshot.Rules)
		if err != nil {
			return Result{}, err
		}
		offset := 0
		if cursor != "" {
			offset, err = decodeRulesCursor(cursor, snapshot.Revision, len(body))
			if err != nil {
				return Result{}, err
			}
		}
		page, err := buildRulesPage(snapshot, body, offset, budget)
		if err != nil {
			return Result{}, err
		}
		result := JSONResult(page)
		if result.IsError || result.StructuredContent == nil || len(result.Content) == 0 || strings.HasPrefix(result.Content[0].Text, "Structured result available;") {
			return Result{}, errors.New("rules page exceeded the tool response limit; no receipt issued")
		}
		if state.identity(ctx) != "" {
			if err := state.recordPage(ctx, snapshot, cursor, page.NextCursor); err != nil {
				return Result{}, err
			}
		}
		return result, nil
	})
	registry.MustRegister(ackRulesToolName, coreSchema(CapabilityDomainRules, ackRulesToolName,
		"Acknowledge exactly a complete load_rules revision for the same trusted session, managed attempt generation, workspace, active project_context root and optional path. Stale, switched-root or partial loads are rejected.",
		`{"type":"object","properties":{"workspace_id":{"type":"string"},"revision":{"type":"string","pattern":"^sha256:[0-9a-f]{64}$"},"path":{"type":"string"}},"required":["workspace_id","revision"],"additionalProperties":false}`,
		`{"type":"object","properties":{"workspace_id":{"type":"string"},"revision":{"type":"string"},"coverage":{"type":"string"},"path":{"type":"string"},"acknowledged":{"const":true}},"required":["workspace_id","revision","coverage","acknowledged"],"additionalProperties":false}`, RiskEdit), func(ctx context.Context, args map[string]any) (Result, error) {
		item, err := workspaceFromArgs(workspaces, args)
		if err != nil {
			return Result{}, err
		}
		revision, err := requiredString(args, "revision")
		if err != nil {
			return Result{}, err
		}
		path, err := optionalString(args, "path")
		if err != nil {
			return Result{}, err
		}
		snapshot, err := buildRulesSnapshot(workspaces, item.ID, state.projectRoot(ctx, item.ID, item.Path), path)
		if err != nil {
			return Result{}, err
		}
		if err := state.acknowledge(ctx, snapshot, revision); err != nil {
			return Result{}, err
		}
		return JSONResult(struct {
			WorkspaceID  string `json:"workspace_id"`
			Revision     string `json:"revision"`
			Coverage     string `json:"coverage"`
			Path         string `json:"path,omitempty"`
			Acknowledged bool   `json:"acknowledged"`
		}{item.ID, revision, snapshot.Coverage, snapshot.Path, true}), nil
	})
}

func (r *Runtime) rulesMutationPreflight(ctx context.Context, name, workspaceID string, args map[string]any) error {
	if r == nil || r.RulesBootstrap == nil || r.Registry == nil {
		return nil
	}
	if !r.RulesBootstrap.strict(ctx, workspaceID) || rulesBootstrapExempt(name, r.Registry, args) {
		return nil
	}
	item, err := r.Workspaces.Get(workspaceID)
	if err != nil {
		return fmt.Errorf("rules workspace verification: %w", err)
	}
	projectRoot := r.RulesBootstrap.projectRoot(ctx, workspaceID, item.Path)
	snapshot, err := buildRulesSnapshot(r.Workspaces, workspaceID, projectRoot, "")
	if err != nil {
		return fmt.Errorf("rules bootstrap unavailable: %w", err)
	}
	_, authorized := r.RulesBootstrap.receipt(ctx, snapshot)
	if authorized {
		return nil
	}
	if path, ok := rulesMutationExactPath(name, args); ok {
		scoped, pathErr := buildRulesSnapshot(r.Workspaces, workspaceID, projectRoot, path)
		if pathErr != nil {
			return fmt.Errorf("rules path verification: %w", pathErr)
		}
		_, pathAuthorized := r.RulesBootstrap.receipt(ctx, scoped)
		if pathAuthorized {
			return nil
		}
	}
	return fmt.Errorf("rules acknowledgement required or stale for %s: call load_rules and ack_rules for workspace %s (or exact file path), then retry", name, workspaceID)
}

func rulesBootstrapExempt(name string, registry *Registry, args map[string]any) bool {
	switch name {
	case "project_context":
		planExecution, _ := args["plan_execution"].(bool)
		return !planExecution
	case loadRulesToolName, ackRulesToolName, "agent_claim", "agent_complete",
		"recover_plan_execution_lease", "inspect_plan_interrupt", "request_plan_interrupt",
		"cancel_plan_interrupt", "acknowledge_plan_interrupt", "agent_cancel", "agent_checkpoint",
		"agent_reasoning", "agent_reasoning_read":
		return true
	case "git_branch", "git_stash":
		return rulesBootstrapReadAction(args, "list")
	case "rewind":
		return rulesBootstrapReadAction(args, "list", "status", "preview")
	case "node_repl":
		return rulesBootstrapReadAction(args, "eval", "status") && toolAction(args, "eval") == "status"
	}
	if registry == nil {
		return false
	}
	schema, ok := registry.Schema(name)
	if !ok || schema.Annotations == nil {
		return false
	}
	if rulesBootstrapHasAction(args) {
		return false
	}
	readOnly, readOK := schema.Annotations["readOnlyHint"].(bool)
	destructive, destructiveOK := schema.Annotations["destructiveHint"].(bool)
	openWorld, openWorldOK := schema.Annotations["openWorldHint"].(bool)
	return readOK && destructiveOK && openWorldOK && readOnly && !destructive && !openWorld
}

func rulesBootstrapHasAction(value any) bool {
	switch typed := value.(type) {
	case map[string]any:
		for key, child := range typed {
			if key == "action" || rulesBootstrapHasAction(child) {
				return true
			}
		}
	case []any:
		for _, child := range typed {
			if rulesBootstrapHasAction(child) {
				return true
			}
		}
	}
	return false
}

func rulesBootstrapReadAction(args map[string]any, actions ...string) bool {
	action := ""
	if value, exists := args["action"]; exists {
		provided, ok := value.(string)
		if !ok {
			return false
		}
		action = strings.TrimSpace(provided)
	} else {
		action = actions[0]
	}
	for _, allowed := range actions {
		if action == allowed {
			return true
		}
	}
	return false
}

func rulesMutationExactPath(name string, args map[string]any) (string, bool) {
	for _, key := range []string{"paths", "files", "source", "destination", "targets", "operations"} {
		if _, exists := args[key]; exists {
			return "", false
		}
	}
	switch name {
	case "write_file", "write_file_base64", "edit_file", "multi_edit", "replace_regex", "delete_file":
		path, ok := args["path"].(string)
		return path, ok && strings.TrimSpace(path) != ""
	}
	return "", false
}
