package tools

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"unicode/utf8"

	"go.mewis.me/codemcp/internal/checkpoint"
	"go.mewis.me/codemcp/internal/rules"
	"go.mewis.me/codemcp/internal/workspace"
)

type rulesBootstrapFixture struct {
	runtime     *Runtime
	workspaceID string
	root        string
	rulesDir    string
}

func TestRulesBootstrapSessionTerminationCleanup(t *testing.T) {
	store := newRulesBootstrapStore(nil)
	first := mcpSessionStateKey("mcp:session-a")
	second := mcpSessionStateKey("mcp:session-b")
	store.sessions[first] = map[string]*rulesBootstrapSession{"ws-a": {strict: true}}
	store.sessions[first+":managed:agent_1111111111111111:1"] = map[string]*rulesBootstrapSession{"ws-b": {strict: true}}
	store.sessions[second] = map[string]*rulesBootstrapSession{"ws-a": {strict: true}}
	store.endSession("mcp:session-a")
	if len(store.sessions) != 1 || store.sessions[second] == nil {
		t.Fatalf("session cleanup removed unrelated state or retained terminated state: %#v", store.sessions)
	}
	store.endSession("mcp:session-a")
}

func TestRulesBootstrapManagedGenerationCleanup(t *testing.T) {
	store := newRulesBootstrapStore(nil)
	base := mcpSessionStateKey("mcp:session-a")
	for _, suffix := range []string{":managed:agent_1111111111111111:1", ":managed:agent_1111111111111111:2", ":managed:agent_2222222222222222:1"} {
		store.sessions[base+suffix] = map[string]*rulesBootstrapSession{"ws-a": {strict: true}}
	}
	store.endManagedAttempt("agent_1111111111111111", 1)
	if len(store.sessions) != 2 || store.sessions[base+":managed:agent_1111111111111111:2"] == nil || store.sessions[base+":managed:agent_2222222222222222:1"] == nil {
		t.Fatalf("managed cleanup crossed generation or agent boundary: %#v", store.sessions)
	}
}

func newRulesBootstrapFixture(t *testing.T) rulesBootstrapFixture {
	t.Helper()
	configRoot := t.TempDir()
	t.Setenv("CM_CONFIG_DIR", configRoot)
	if err := os.WriteFile(filepath.Join(configRoot, "config.json"), []byte(`{"integrations":{"karpathy":{"enabled":false}}}`), 0600); err != nil {
		t.Fatal(err)
	}
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)
	root := t.TempDir()
	manager := workspace.NewManager(filepath.Join(t.TempDir(), "workspaces.json"))
	item, err := manager.Register(root)
	if err != nil {
		t.Fatal(err)
	}
	rulesDir := filepath.Join(root, ".cm", "rules")
	if err := os.MkdirAll(rulesDir, 0755); err != nil {
		t.Fatal(err)
	}
	for name, content := range map[string]string{
		"general.md":     "Always read the full policy",
		"typescript.mdc": "---\nglobs: [\"**/*.ts\"]\n---\nTypeScript policy",
		"golang.mdc":     "---\nglobs: [\"**/*.go\"]\n---\nGo policy",
	} {
		if err := os.WriteFile(filepath.Join(rulesDir, name), []byte(content), 0644); err != nil {
			t.Fatal(err)
		}
	}
	registry := NewRegistry()
	checkpoints := checkpoint.NewStore(filepath.Join(t.TempDir(), "checkpoints"))
	store := newRulesBootstrapStore(nil)
	registerContextTools(registry, manager, checkpoints, ProjectContextProviders{RulesBootstrap: store})
	RegisterFilesystemTools(registry, manager, checkpoints)
	registry.MustRegister("native_mutation_probe", Schema{
		Name:        "native_mutation_probe",
		InputSchema: json.RawMessage(`{"type":"object","properties":{"workspace_id":{"type":"string"}},"required":["workspace_id"],"additionalProperties":false}`),
		Annotations: ToolAnnotations(RiskCommand),
	}, func(context.Context, map[string]any) (Result, error) {
		return TextResult("mutation executed"), nil
	})
	registry.MustRegister("native_read_probe", Schema{
		Name:        "native_read_probe",
		InputSchema: json.RawMessage(`{"type":"object","properties":{"workspace_id":{"type":"string"}},"required":["workspace_id"],"additionalProperties":false}`),
		Annotations: ToolAnnotations(RiskRead),
	}, func(context.Context, map[string]any) (Result, error) {
		return TextResult("read completed"), nil
	})
	return rulesBootstrapFixture{
		runtime:     &Runtime{Registry: registry, Workspaces: manager, Checkpoints: checkpoints, RulesBootstrap: store, SessionAccess: NewSessionWorkspaceAccessManager()},
		workspaceID: item.ID, root: root, rulesDir: rulesDir,
	}
}

func (f rulesBootstrapFixture) call(t *testing.T, ctx context.Context, name string, extra map[string]any) Result {
	t.Helper()
	args := map[string]any{"workspace_id": f.workspaceID}
	for key, value := range extra {
		args[key] = value
	}
	result, err := f.runtime.Call(ctx, name, args)
	if err != nil {
		t.Fatalf("%s: %v", name, err)
	}
	return result
}

func (f rulesBootstrapFixture) strict(t *testing.T, ctx context.Context) {
	t.Helper()
	result := f.call(t, ctx, "project_context", map[string]any{"strict_rules": true, "include_git": false, "include_memory": false, "include_skills": false})
	if result.IsError {
		t.Fatalf("strict project_context failed: %+v", result)
	}
	manifest, ok := result.Meta["rules_bootstrap"].(rulesBootstrapManifest)
	if !ok || !manifest.Strict || manifest.Coverage != "workspace" || manifest.Count != 3 || manifest.Revision == "" {
		t.Fatalf("manifest=%#v", result.Meta)
	}
}

func (f rulesBootstrapFixture) load(t *testing.T, ctx context.Context, path string) rulesSnapshot {
	t.Helper()
	args := map[string]any{}
	if path != "" {
		args["path"] = path
	}
	result := f.call(t, ctx, loadRulesToolName, args)
	if result.IsError {
		t.Fatalf("load_rules: %+v", result)
	}
	snapshot, ok := result.StructuredContent.(rulesSnapshot)
	if !ok || !snapshot.Complete || snapshot.Revision == "" || snapshot.Count != len(snapshot.Rules) {
		t.Fatalf("load_rules result=%#v", result.StructuredContent)
	}
	return snapshot
}

func (f rulesBootstrapFixture) ack(t *testing.T, ctx context.Context, snapshot rulesSnapshot) Result {
	t.Helper()
	args := map[string]any{"revision": snapshot.Revision}
	if snapshot.Coverage == "path" {
		args["path"] = snapshot.Path
	}
	return f.call(t, ctx, ackRulesToolName, args)
}

func (f rulesBootstrapFixture) page(t *testing.T, ctx context.Context, path, cursor string, maxBytes int) rulesPage {
	t.Helper()
	args := map[string]any{"max_bytes": maxBytes}
	if cursor != "" {
		args["cursor"] = cursor
	}
	if path != "" {
		args["path"] = path
	}
	result := f.call(t, ctx, loadRulesToolName, args)
	if result.IsError {
		t.Fatalf("load_rules page: %+v", result)
	}
	page, ok := result.StructuredContent.(rulesPage)
	if !ok || page.Encoding != "json-utf8" || page.ChunkBytes == 0 || len(page.Chunk) != page.ChunkBytes || !utf8.ValidString(page.Chunk) {
		t.Fatalf("invalid rules page: %#v", result.StructuredContent)
	}
	wire, err := json.Marshal(result)
	if err != nil || len(wire) > maxBytes {
		t.Fatalf("page exceeded budget %d: len=%d err=%v", maxBytes, len(wire), err)
	}
	return page
}

func (f rulesBootstrapFixture) allPages(t *testing.T, ctx context.Context, path string, maxBytes int) (rulesPage, int) {
	t.Helper()
	first := f.page(t, ctx, path, "", maxBytes)
	current := first
	var body strings.Builder
	count := 0
	for {
		if current.OffsetBytes != body.Len() || current.Revision != first.Revision || current.TotalBytes != first.TotalBytes || current.Count != first.Count || current.Total != first.Total {
			t.Fatalf("rules page offset/metadata mismatch: %+v", current)
		}
		body.WriteString(current.Chunk)
		count++
		if current.Complete {
			if current.NextCursor != "" || body.Len() != current.TotalBytes {
				t.Fatalf("last rules page incomplete: %+v total=%d", current, body.Len())
			}
			break
		}
		if current.NextCursor == "" {
			t.Fatal("partial rules page did not provide a cursor")
		}
		current = f.page(t, ctx, path, current.NextCursor, maxBytes)
	}
	var received []rules.Rule
	if err := json.Unmarshal([]byte(body.String()), &received); err != nil {
		t.Fatalf("assembled rules JSON invalid: %v", err)
	}
	snapshot, err := buildRulesSnapshot(f.runtime.Workspaces, f.workspaceID, f.runtime.RulesBootstrap.projectRoot(ctx, f.workspaceID, f.root), path)
	if err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(received, snapshot.Rules) || snapshot.Revision != first.Revision {
		t.Fatal("pages omitted or modified rule content")
	}
	return first, count
}

func TestRulesLoadTextOnlyClientReceivesCompleteOrPagedBodies(t *testing.T) {
	f := newRulesBootstrapFixture(t)
	ctx := WithMCPSessionID(context.Background(), "text-only-rules")
	complete := f.call(t, ctx, loadRulesToolName, nil)
	if complete.IsError || len(complete.Content) == 0 || !strings.Contains(complete.Content[0].Text, "Always read the full policy") {
		t.Fatalf("complete rules were unavailable to a text-only client: %+v", complete)
	}
	if err := os.WriteFile(filepath.Join(f.rulesDir, "general.md"), []byte(strings.Repeat("full body policy ", 400)), 0644); err != nil {
		t.Fatal(err)
	}
	paged := f.call(t, ctx, loadRulesToolName, map[string]any{"max_bytes": 2048})
	if paged.IsError || len(paged.Content) == 0 || !strings.Contains(paged.Content[0].Text, "json-utf8") {
		t.Fatalf("paged rules were unavailable to a text-only client: %+v", paged)
	}
	if _, ok := paged.StructuredContent.(rulesPage); !ok {
		t.Fatalf("paged rules lost structured content: %#v", paged.StructuredContent)
	}
}

func TestRulesSnapshotDeterministicFullRevisionAndPathCoverage(t *testing.T) {
	f := newRulesBootstrapFixture(t)
	ctx := WithMCPSessionID(context.Background(), "snapshot-session")
	first := f.load(t, ctx, "")
	second := f.load(t, ctx, "")
	if first.Revision != second.Revision || first.Count != 3 || first.Total != 3 {
		t.Fatalf("nondeterministic or incomplete snapshot: first=%#v second=%#v", first, second)
	}
	ts := f.load(t, ctx, "example.ts")
	if ts.Coverage != "path" || ts.Count != 2 || ts.Total != 3 || ts.Revision == first.Revision {
		t.Fatalf("path scope=%#v", ts)
	}
	for _, rule := range ts.Rules {
		if strings.Contains(rule.Content, "Go policy") {
			t.Fatalf("nonmatching rule disclosed in path snapshot: %#v", ts.Rules)
		}
	}
	if ts.Path != filepath.Join(f.root, "example.ts") {
		t.Fatalf("unexpected canonical path %s", ts.Path)
	}
	if err := os.WriteFile(filepath.Join(f.rulesDir, "golang.mdc"), []byte(strings.Join([]string{"---", "globs: [\"**/*.go\"]", "---", "Updated Go policy"}, "\n")), 0644); err != nil {
		t.Fatal(err)
	}
	changed := f.load(t, ctx, "example.ts")
	if changed.Count != ts.Count || changed.Revision == ts.Revision {
		t.Fatalf("unmatched rule change did not alter full snapshot revision: previous=%s current=%s", ts.Revision, changed.Revision)
	}
}

func TestRulesAckRequiresCompleteLoadInSameTrustedSession(t *testing.T) {
	f := newRulesBootstrapFixture(t)
	ctx := WithMCPSessionID(context.Background(), "session-a")
	other := WithMCPSessionID(context.Background(), "session-b")
	f.strict(t, ctx)
	for name, args := range map[string]map[string]any{
		"native_mutation_probe": {},
		"write_file":            {"path": "locked.ts", "content": "blocked"},
	} {
		if result := f.call(t, ctx, name, args); !result.IsError || !strings.Contains(result.Content[0].Text, "acknowledgement required") {
			t.Fatalf("%s passed strict gate before acknowledgement: %+v", name, result)
		}
	}
	if result := f.call(t, ctx, ackRulesToolName, map[string]any{"revision": strings.Repeat("a", 64)}); !result.IsError {
		t.Fatal("ack without load unexpectedly succeeded")
	}
	snapshot := f.load(t, ctx, "")
	if result := f.call(t, other, ackRulesToolName, map[string]any{"revision": snapshot.Revision}); !result.IsError {
		t.Fatal("other session acknowledged first session load")
	}
	if result := f.ack(t, ctx, snapshot); result.IsError {
		t.Fatalf("valid acknowledgement failed: %+v", result)
	}
	if result := f.call(t, ctx, "native_mutation_probe", nil); result.IsError {
		t.Fatalf("acknowledged mutation failed: %+v", result)
	}
	f.strict(t, other)
	if result := f.call(t, other, "native_mutation_probe", nil); !result.IsError {
		t.Fatalf("other session reused receipt: %+v", result)
	}
	manifest := f.call(t, ctx, "project_context", map[string]any{"strict_rules": false, "include_git": false}).Meta["rules_bootstrap"].(rulesBootstrapManifest)
	if !manifest.Strict || manifest.Status != "acknowledged" {
		t.Fatalf("strict mode disabled or receipt lost: %+v", manifest)
	}
}

func TestRulesRevisionChangeRequiresReloadAndAck(t *testing.T) {
	f := newRulesBootstrapFixture(t)
	ctx := WithMCPSessionID(context.Background(), "stale-revision")
	f.strict(t, ctx)
	snapshot := f.load(t, ctx, "")
	if err := os.WriteFile(filepath.Join(f.rulesDir, "typescript.mdc"), []byte(strings.Join([]string{"---", "globs: [\"**/*.ts\"]", "---", "Changed"}, "\n")), 0644); err != nil {
		t.Fatal(err)
	}
	if result := f.ack(t, ctx, snapshot); !result.IsError || !strings.Contains(result.Content[0].Text, "revision changed") {
		t.Fatalf("stale acknowledgement accepted: %+v", result)
	}
	newSnapshot := f.load(t, ctx, "")
	if newSnapshot.Revision == snapshot.Revision {
		t.Fatal("rules revision did not update")
	}
	if result := f.ack(t, ctx, newSnapshot); result.IsError {
		t.Fatalf("new acknowledgement: %+v", result)
	}
	if result := f.call(t, ctx, "native_mutation_probe", nil); result.IsError {
		t.Fatalf("mutation denied after reload: %+v", result)
	}
	if err := os.WriteFile(filepath.Join(f.rulesDir, "general.md"), []byte("Changed unconditional rule"), 0644); err != nil {
		t.Fatal(err)
	}
	if result := f.call(t, ctx, "native_mutation_probe", nil); !result.IsError {
		t.Fatalf("mutation accepted stale revision: %+v", result)
	}
	manifest := f.call(t, ctx, "project_context", map[string]any{"include_git": false}).Meta["rules_bootstrap"].(rulesBootstrapManifest)
	if manifest.Status != "stale" {
		t.Fatalf("stale manifest=%+v", manifest)
	}
}

func TestRulesPathReceiptCannotBypassWorkspaceMutation(t *testing.T) {
	f := newRulesBootstrapFixture(t)
	ctx := WithMCPSessionID(context.Background(), "path-receipt")
	f.strict(t, ctx)
	snapshot := f.load(t, ctx, "target.ts")
	if result := f.ack(t, ctx, snapshot); result.IsError {
		t.Fatalf("path ack: %+v", result)
	}
	if result := f.call(t, ctx, "write_file", map[string]any{"path": "target.ts", "content": "allowed"}); result.IsError {
		t.Fatalf("file-scoped receipt denied exact target: %+v", result)
	}
	if result := f.call(t, ctx, "write_file", map[string]any{"path": "other.ts", "content": "denied"}); !result.IsError {
		t.Fatal("exact path receipt authorized different file")
	}
	if result := f.call(t, ctx, "native_mutation_probe", nil); !result.IsError {
		t.Fatal("path receipt authorized open-world mutation")
	}
	if _, err := os.Stat(filepath.Join(f.root, "other.ts")); !os.IsNotExist(err) {
		t.Fatalf("denied file unexpectedly created: %v", err)
	}
}

func TestRulesDefaultCompatibilityAndReadOnlyRecovery(t *testing.T) {
	f := newRulesBootstrapFixture(t)
	legacy := WithMCPSessionID(context.Background(), "legacy")
	if result := f.call(t, legacy, "native_mutation_probe", nil); result.IsError {
		t.Fatalf("legacy client blocked without opt-in: %+v", result)
	}
	ctx := WithMCPSessionID(context.Background(), "strict")
	f.strict(t, ctx)
	for _, name := range []string{"load_path_rules", "agent_status", "native_read_probe"} {
		args := map[string]any{}
		if name == "load_path_rules" {
			args["path"] = "target.ts"
		}
		if result := f.call(t, ctx, name, args); result.IsError {
			t.Fatalf("read-only bootstrap path failed: %s: %+v", name, result)
		}
	}
	if result := f.call(t, ctx, "project_context", map[string]any{"include_git": false}); result.IsError {
		t.Fatalf("project context blocked while strict: %+v", result)
	}
}

func TestRulesLargeSingleRulePagedWithoutLossOrPrematureReceipt(t *testing.T) {
	f := newRulesBootstrapFixture(t)
	untrusted := context.Background()
	if result := f.call(t, untrusted, "project_context", map[string]any{"strict_rules": true}); !result.IsError {
		t.Fatal("untrusted request enabled strict rules")
	}
	read := f.call(t, untrusted, loadRulesToolName, nil)
	if read.IsError {
		t.Fatalf("untrusted caller was unable to read rules: %+v", read)
	}
	untrustedSnapshot, ok := read.StructuredContent.(rulesSnapshot)
	if !ok || !untrustedSnapshot.Complete {
		t.Fatalf("untrusted caller received incomplete rules: %+v", read)
	}
	if result := f.call(t, untrusted, ackRulesToolName, map[string]any{"revision": untrustedSnapshot.Revision}); !result.IsError {
		t.Fatal("untrusted rules read granted an acknowledgement receipt")
	}
	ctx := WithMCPSessionID(context.Background(), "oversized-rules")
	f.strict(t, ctx)
	bigRule := filepath.Join(f.rulesDir, "big.md")
	if err := os.WriteFile(bigRule, []byte(strings.Repeat("規", 3*1024*1024+20)), 0644); err != nil {
		t.Fatal(err)
	}
	snapshot, err := buildRulesSnapshot(f.runtime.Workspaces, f.workspaceID, f.root, "")
	if err != nil {
		t.Fatal(err)
	}
	first := f.call(t, ctx, loadRulesToolName, nil)
	initial, ok := first.StructuredContent.(rulesPage)
	if !ok || initial.Complete || initial.NextCursor == "" || initial.TotalBytes <= maxToolResultBytes {
		t.Fatalf("oversized rules not paginated: type=%T", first.StructuredContent)
	}
	if result := f.ack(t, ctx, snapshot); !result.IsError {
		t.Fatal("acknowledged incomplete rules payload")
	}
	if result := f.call(t, ctx, "native_mutation_probe", nil); !result.IsError {
		t.Fatal("mutation accepted after incomplete rules load")
	}
	firstPage, count := f.allPages(t, ctx, "", 2*1024*1024)
	if count < 4 || firstPage.Revision != snapshot.Revision {
		t.Fatalf("large rule not delivered across several pages: count=%d", count)
	}
	if result := f.ack(t, ctx, snapshot); result.IsError {
		t.Fatalf("ack after full paginated load: %+v", result)
	}
	if result := f.call(t, ctx, "native_mutation_probe", nil); result.IsError {
		t.Fatalf("receipt denied after all pages delivered: %+v", result)
	}
}

func TestRulesAggregateOversizePagesAndScopedReceipt(t *testing.T) {
	f := newRulesBootstrapFixture(t)
	ctx := WithMCPSessionID(context.Background(), "aggregate-oversize")
	f.strict(t, ctx)
	for _, name := range []string{"first.md", "second.md", "third.md"} {
		if err := os.WriteFile(filepath.Join(f.rulesDir, name), []byte(strings.Repeat(name, 460000)), 0644); err != nil {
			t.Fatal(err)
		}
	}
	first, count := f.allPages(t, ctx, "", 3*1024*1024)
	if count < 3 || first.Count != 6 || first.TotalBytes <= maxToolResultBytes {
		t.Fatalf("aggregate corpus was not paginated: count=%d total=%d rules=%d", count, first.TotalBytes, first.Count)
	}
	if result := f.call(t, ctx, ackRulesToolName, map[string]any{"revision": first.Revision}); result.IsError {
		t.Fatalf("aggregate full receipt denied: %+v", result)
	}
	if result := f.call(t, ctx, "native_mutation_probe", nil); result.IsError {
		t.Fatalf("aggregate receipt failed strict gate: %+v", result)
	}
}

func TestRulesPaginatedPathScopeCannotAuthorizeWorkspaceMutation(t *testing.T) {
	f := newRulesBootstrapFixture(t)
	ctx := WithMCPSessionID(context.Background(), "paged-path-scope")
	f.strict(t, ctx)
	content := "---\nglobs: [\"**/*.ts\"]\n---\n" + strings.Repeat("TS規\n", 50000)
	if err := os.WriteFile(filepath.Join(f.rulesDir, "large-ts.mdc"), []byte(content), 0644); err != nil {
		t.Fatal(err)
	}
	first := f.page(t, ctx, "target.ts", "", 32768)
	if first.Complete || first.Count != 3 || first.Total != 4 || first.Path != filepath.Join(f.root, "target.ts") {
		t.Fatalf("unexpected paged path scope: count=%d total=%d coverage=%s complete=%t", first.Count, first.Total, first.Coverage, first.Complete)
	}
	if result := f.call(t, ctx, ackRulesToolName, map[string]any{"path": "target.ts", "revision": first.Revision}); !result.IsError {
		t.Fatal("path ack accepted partial pages")
	}
	final, count := f.allPages(t, ctx, "target.ts", 32768)
	if count < 2 || final.Revision != first.Revision {
		t.Fatal("paged path was not completed at the same revision")
	}
	if result := f.call(t, ctx, ackRulesToolName, map[string]any{"path": "target.ts", "revision": final.Revision}); result.IsError {
		t.Fatalf("path ack after pages: %+v", result)
	}
	if result := f.call(t, ctx, "write_file", map[string]any{"path": "target.ts", "content": "allowed"}); result.IsError {
		t.Fatalf("path-scoped mutation denied: %+v", result)
	}
	if result := f.call(t, ctx, "native_mutation_probe", nil); !result.IsError {
		t.Fatal("paged path receipt authorized workspace-wide mutation")
	}
}

func TestRulesPaginationRejectsMissingOutOfOrderAndCrossSessionChunks(t *testing.T) {
	f := newRulesBootstrapFixture(t)
	ctx := WithMCPSessionID(context.Background(), "sequential-pages")
	other := WithMCPSessionID(context.Background(), "another-session")
	f.strict(t, ctx)
	f.strict(t, other)
	if err := os.WriteFile(filepath.Join(f.rulesDir, "more.md"), []byte(strings.Repeat("first規second\n", 30000)), 0644); err != nil {
		t.Fatal(err)
	}
	first := f.page(t, ctx, "", "", 2048)
	assertDenied := func(context context.Context, args map[string]any) {
		t.Helper()
		if result := f.call(t, context, loadRulesToolName, args); !result.IsError {
			t.Fatalf("invalid pagination cursor accepted: %+v", result)
		}
	}
	if result := f.call(t, ctx, ackRulesToolName, map[string]any{"revision": first.Revision}); !result.IsError {
		t.Fatal("ack allowed after first page")
	}
	assertDenied(ctx, map[string]any{"cursor": encodeRulesCursor(first.Revision, first.ChunkBytes+1), "max_bytes": 2048})
	assertDenied(ctx, map[string]any{"cursor": encodeRulesCursor(first.Revision, 1), "max_bytes": 2048})
	assertDenied(ctx, map[string]any{"cursor": "not-a-cursor", "max_bytes": 2048})
	assertDenied(other, map[string]any{"cursor": first.NextCursor, "max_bytes": 2048})
	if result := f.call(t, other, ackRulesToolName, map[string]any{"revision": first.Revision}); !result.IsError {
		t.Fatal("cross-session partial receipt authorized")
	}
	second := f.page(t, ctx, "", first.NextCursor, 2048)
	if second.Complete || second.NextCursor == "" {
		t.Fatal("expected additional pages for replay test")
	}
	assertDenied(ctx, map[string]any{"cursor": first.NextCursor, "max_bytes": 2048})
	if result := f.call(t, ctx, ackRulesToolName, map[string]any{"revision": first.Revision}); !result.IsError {
		t.Fatal("ack allowed after missing later pages")
	}
	if result := f.call(t, ctx, "native_mutation_probe", nil); !result.IsError {
		t.Fatal("partial load bypassed strict gate")
	}
	complete, _ := f.allPages(t, ctx, "", 128*1024)
	if result := f.call(t, ctx, ackRulesToolName, map[string]any{"revision": complete.Revision}); result.IsError {
		t.Fatalf("complete restart failed: %+v", result)
	}
	if result := f.call(t, other, "native_mutation_probe", nil); !result.IsError {
		t.Fatal("other session reused full receipt")
	}
}

func TestRulesPaginationRejectsChangedCorpusAndInvalidBudgets(t *testing.T) {
	f := newRulesBootstrapFixture(t)
	ctx := WithMCPSessionID(context.Background(), "revision-pinned")
	f.strict(t, ctx)
	file := filepath.Join(f.rulesDir, "large.md")
	if err := os.WriteFile(file, []byte(strings.Repeat("A規", 50000)), 0644); err != nil {
		t.Fatal(err)
	}
	for _, budget := range []any{100, maxRulesPageBytes + 1, 2000.5, "2048"} {
		if result := f.call(t, ctx, loadRulesToolName, map[string]any{"max_bytes": budget}); !result.IsError {
			t.Fatalf("invalid max_bytes accepted: %v", budget)
		}
	}
	first := f.page(t, ctx, "", "", 4096)
	if result := f.call(t, ctx, "project_context", map[string]any{"include_git": false}); result.IsError {
		t.Fatalf("manifest inspection: %+v", result)
	} else if manifest := result.Meta["rules_bootstrap"].(rulesBootstrapManifest); manifest.Status != "partial" {
		t.Fatalf("partial manifest status=%q", manifest.Status)
	}
	if err := os.WriteFile(file, []byte(strings.Repeat("B規", 50000)), 0644); err != nil {
		t.Fatal(err)
	}
	if result := f.call(t, ctx, loadRulesToolName, map[string]any{"cursor": first.NextCursor, "max_bytes": 4096}); !result.IsError {
		t.Fatal("changed corpus continued previous revision")
	}
	if result := f.call(t, ctx, ackRulesToolName, map[string]any{"revision": first.Revision}); !result.IsError {
		t.Fatal("changed corpus accepted partial receipt")
	}
	restart, count := f.allPages(t, ctx, "", 64*1024)
	if count < 2 || restart.Revision == first.Revision {
		t.Fatal("corpus revision did not change on restart")
	}
	if result := f.call(t, ctx, ackRulesToolName, map[string]any{"revision": restart.Revision}); result.IsError {
		t.Fatalf("changed corpus full receipt denied: %+v", result)
	}
}

func TestRulesProjectRootSwitchInvalidatesPartialPagination(t *testing.T) {
	f := newRulesBootstrapFixture(t)
	ctx := WithMCPSessionID(context.Background(), "paged-project-root-switch")
	f.strict(t, ctx)
	if err := os.WriteFile(filepath.Join(f.rulesDir, "large.md"), []byte(strings.Repeat("根\n", 50000)), 0644); err != nil {
		t.Fatal(err)
	}
	first := f.page(t, ctx, "", "", 4096)
	if first.Complete {
		t.Fatal("expected a partial load before switching project root")
	}
	nested := filepath.Join(f.root, "nested")
	if err := os.MkdirAll(nested, 0755); err != nil {
		t.Fatal(err)
	}
	for _, path := range []string{nested, f.root} {
		if result := f.call(t, ctx, "project_context", map[string]any{"path": path, "include_git": false, "include_memory": false, "include_skills": false}); result.IsError {
			t.Fatalf("project root switch: %+v", result)
		}
	}
	if result := f.call(t, ctx, loadRulesToolName, map[string]any{"cursor": first.NextCursor, "max_bytes": 4096}); !result.IsError {
		t.Fatal("old cursor resumed after project root round trip")
	}
	if result := f.call(t, ctx, ackRulesToolName, map[string]any{"revision": first.Revision}); !result.IsError {
		t.Fatal("old partial receipt survived project root switch")
	}
	full, _ := f.allPages(t, ctx, "", 64*1024)
	if full.Revision != first.Revision {
		t.Fatal("unchanged corpus unexpectedly altered revision")
	}
	if result := f.call(t, ctx, ackRulesToolName, map[string]any{"revision": full.Revision}); result.IsError {
		t.Fatalf("fresh complete load denied: %+v", result)
	}
}

func TestRulesReceiptWorkspaceIsolation(t *testing.T) {
	f := newRulesBootstrapFixture(t)
	other, err := f.runtime.Workspaces.Register(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	ctx := WithMCPSessionID(context.Background(), "cross-workspace")
	f.strict(t, ctx)
	snapshot := f.load(t, ctx, "")
	if result := f.ack(t, ctx, snapshot); result.IsError {
		t.Fatalf("first workspace ack failed: %+v", result)
	}
	if result := f.call(t, ctx, "native_mutation_probe", nil); result.IsError {
		t.Fatalf("first workspace mutation failed: %+v", result)
	}
	args := map[string]any{"workspace_id": other.ID, "include_git": false, "strict_rules": true}
	if result, err := f.runtime.Call(ctx, "project_context", args); err != nil || result.IsError {
		t.Fatalf("second workspace strict context: %+v err=%v", result, err)
	}
	if result, err := f.runtime.Call(ctx, "native_mutation_probe", map[string]any{"workspace_id": other.ID}); err != nil || !result.IsError {
		t.Fatalf("first workspace receipt authorized second: %+v err=%v", result, err)
	}
	if result, err := f.runtime.Call(ctx, ackRulesToolName, map[string]any{"workspace_id": other.ID, "revision": snapshot.Revision}); err != nil || !result.IsError {
		t.Fatalf("cross-workspace ack unexpectedly succeeded: %+v err=%v", result, err)
	}
}

func TestRulesGateRejectsPlanBindingBeforeAcknowledgement(t *testing.T) {
	f := newRulesBootstrapFixture(t)
	ctx := WithMCPSessionID(context.Background(), "plan-gating")
	first := f.call(t, ctx, "project_context", map[string]any{"strict_rules": true, "plan_execution": true, "include_git": false})
	if !first.IsError || !strings.Contains(first.Content[0].Text, "must first be enabled") {
		t.Fatalf("plan execution accepted while enabling strict rules: %+v", first)
	}
	f.strict(t, ctx)
	result := f.call(t, ctx, "project_context", map[string]any{"plan_execution": true, "include_git": false})
	if !result.IsError || !strings.Contains(result.Content[0].Text, "rules acknowledgement required") {
		t.Fatalf("plan execution bypassed strict pre-dispatch gate: %+v", result)
	}
}

func TestRulesAdmissionFailsClosedForUnknownAndMislabelledActions(t *testing.T) {
	f := newRulesBootstrapFixture(t)
	ctx := WithMCPSessionID(context.Background(), "classifier-hardening")
	f.strict(t, ctx)
	for _, tc := range []struct {
		name string
		args map[string]any
	}{
		{"native_mutation_probe", map[string]any{"action": "list"}},
		{"native_read_probe", map[string]any{"action": "delete"}},
		{"native_read_probe", map[string]any{"payload": map[string]any{"action": "delete"}}},
	} {
		if result := f.call(t, ctx, tc.name, tc.args); !result.IsError {
			t.Fatalf("%s with %#v bypassed admission", tc.name, tc.args)
		}
	}
	if rulesBootstrapExempt("missing_tool", f.runtime.Registry, nil) {
		t.Fatal("unknown tool unexpectedly exempt")
	}
	for _, tc := range []struct {
		name    string
		args    map[string]any
		allowed bool
	}{
		{"git_branch", nil, true},
		{"git_branch", map[string]any{"action": "create"}, false},
		{"git_stash", map[string]any{"action": "pop"}, false},
		{"rewind", map[string]any{"action": "preview"}, true},
		{"rewind", map[string]any{"action": "restore"}, false},
		{"node_repl", nil, false},
		{"node_repl", map[string]any{"action": "status"}, true},
		{"node_repl", map[string]any{"action": "eval", "code": "1+1"}, false},
		{"git_branch", map[string]any{"action": "unknown"}, false},
	} {
		if got := rulesBootstrapExempt(tc.name, f.runtime.Registry, tc.args); got != tc.allowed {
			t.Errorf("%s %#v exemption=%t, want %t", tc.name, tc.args, got, tc.allowed)
		}
	}
	if rulesBootstrapExempt("unknown", f.runtime.Registry, nil) || rulesBootstrapExempt("native_read_probe", nil, nil) {
		t.Fatal("missing registry or unknown schema permitted")
	}
}

func TestRulesAdmissionOpenWorldAndMultiTargetRequireWorkspaceReceipt(t *testing.T) {
	f := newRulesBootstrapFixture(t)
	ctx := WithMCPSessionID(context.Background(), "open-world")
	f.strict(t, ctx)
	path := f.load(t, ctx, "target.ts")
	if result := f.ack(t, ctx, path); result.IsError {
		t.Fatalf("path ack: %+v", result)
	}
	for _, tc := range []struct {
		name string
		args map[string]any
	}{
		{"native_mutation_probe", map[string]any{"path": "target.ts"}},
		{"write_file", map[string]any{"path": "target.ts", "paths": []string{"target.ts", "other.ts"}, "content": "x"}},
	} {
		if result := f.call(t, ctx, tc.name, tc.args); !result.IsError {
			t.Fatalf("%s bypassed workspace receipt with %#v", tc.name, tc.args)
		}
	}
	if err := f.runtime.rulesMutationPreflight(ctx, "run_command", f.workspaceID, map[string]any{"command": "true", "path": "target.ts"}); err == nil {
		t.Fatal("open-world shell authorized by path receipt")
	}
	if _, ok := rulesMutationExactPath("multi_edit", map[string]any{"path": "target.ts", "paths": []string{"other.ts"}}); ok {
		t.Fatal("multi-target mutation treated as a single-file mutation")
	}
}

func TestRulesNestedProjectContextAndSnapshotProviderParity(t *testing.T) {
	f := newRulesBootstrapFixture(t)
	ctx := WithMCPSessionID(context.Background(), "nested-provider-parity")
	nested := filepath.Join(f.root, "nested")
	provider := filepath.Join(nested, ".agents", "rules")
	if err := os.MkdirAll(provider, 0755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(provider, "always.md"), []byte("Nested provider policy"), 0644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(provider, "path.mdc"), []byte("---\nglobs: [\"**/*.ts\"]\n---\nNested TypeScript policy"), 0644); err != nil {
		t.Fatal(err)
	}
	args := map[string]any{"path": nested, "strict_rules": true, "include_git": false, "include_memory": false, "include_skills": false}
	result := f.call(t, ctx, "project_context", args)
	if result.IsError {
		t.Fatalf("nested project_context: %+v", result)
	}
	project := result.StructuredContent.(ProjectContextResult)
	if project.Root != nested {
		t.Fatalf("resolved project root=%q want %q", project.Root, nested)
	}
	contextProvider := false
	for _, rule := range project.InstructionContext.Rules {
		if rule.Content == "Nested provider policy" {
			contextProvider = true
		}
		if rule.Content == "Nested TypeScript policy" {
			t.Fatal("path-scoped provider rule leaked into unconditional project context")
		}
	}
	if !contextProvider {
		t.Fatal("project_context omitted nested provider policy")
	}
	workspace := f.load(t, ctx, "")
	if workspace.Count != 5 || workspace.Total != 5 || workspace.Revision != result.Meta["rules_bootstrap"].(rulesBootstrapManifest).Revision {
		t.Fatalf("nested workspace parity: snapshot=%+v manifest=%+v", workspace, result.Meta)
	}
	contextProvider = false
	var unconditional []string
	for _, rule := range workspace.Rules {
		if rule.Content == "Nested provider policy" {
			contextProvider = true
		}
		if rule.AlwaysApply || len(rule.Patterns) == 0 {
			unconditional = append(unconditional, rule.Content)
		}
	}
	if !contextProvider {
		t.Fatal("load_rules omitted nested provider rule")
	}
	if len(unconditional) != len(project.InstructionContext.Rules) {
		t.Fatalf("unconditional rule count differs: snapshot=%d project_context=%d", len(unconditional), len(project.InstructionContext.Rules))
	}
	for i, rule := range project.InstructionContext.Rules {
		if rule.Content != unconditional[i] {
			t.Fatalf("rule order/content mismatch at %d: project_context=%q load_rules=%q", i, rule.Content, unconditional[i])
		}
	}
	path := f.load(t, ctx, filepath.Join(nested, "sample.ts"))
	if path.Coverage != "path" || path.Count != 4 {
		t.Fatalf("nested path rule coverage=%+v", path)
	}
	if ack := f.ack(t, ctx, path); ack.IsError {
		t.Fatalf("nested path receipt: %+v", ack)
	}
	if result := f.call(t, ctx, "write_file", map[string]any{"path": filepath.Join(nested, "sample.ts"), "content": "ok"}); result.IsError {
		t.Fatalf("nested path receipt denied: %+v", result)
	}
	if result := f.call(t, ctx, "native_mutation_probe", nil); !result.IsError {
		t.Fatal("nested path receipt bypassed workspace-scoped mutation gate")
	}
	if ack := f.ack(t, ctx, workspace); ack.IsError {
		t.Fatalf("nested workspace receipt: %+v", ack)
	}
	if result := f.call(t, ctx, "native_mutation_probe", nil); result.IsError {
		t.Fatalf("nested workspace receipt denied: %+v", result)
	}
	if err := os.WriteFile(filepath.Join(provider, "always.md"), []byte("Changed nested provider policy"), 0644); err != nil {
		t.Fatal(err)
	}
	if result := f.call(t, ctx, "native_mutation_probe", nil); !result.IsError {
		t.Fatal("nested provider edit left a stale workspace receipt authorized")
	}
	if result := f.call(t, ctx, "write_file", map[string]any{"path": filepath.Join(nested, "sample.ts"), "content": "denied"}); !result.IsError {
		t.Fatal("nested provider edit left a stale path receipt authorized")
	}
	if result := f.call(t, ctx, "project_context", args); result.IsError {
		t.Fatalf("nested manifest refresh: %+v", result)
	} else if manifest := result.Meta["rules_bootstrap"].(rulesBootstrapManifest); manifest.Status != "stale" || manifest.Revision == workspace.Revision {
		t.Fatalf("nested provider change did not invalidate manifest: %+v", manifest)
	}
}

func TestRulesSwitchingProjectRootsInvalidatesReceipts(t *testing.T) {
	f := newRulesBootstrapFixture(t)
	ctx := WithMCPSessionID(context.Background(), "project-root-switch")
	nested := filepath.Join(f.root, "nested")
	if err := os.MkdirAll(nested, 0755); err != nil {
		t.Fatal(err)
	}
	baseContext := map[string]any{"strict_rules": true, "include_git": false, "include_memory": false, "include_skills": false}
	if result := f.call(t, ctx, "project_context", baseContext); result.IsError {
		t.Fatalf("root context: %+v", result)
	}
	root := f.load(t, ctx, "")
	if result := f.ack(t, ctx, root); result.IsError {
		t.Fatalf("root receipt: %+v", result)
	}
	if result := f.call(t, ctx, "native_mutation_probe", nil); result.IsError {
		t.Fatalf("root receipt denied: %+v", result)
	}
	args := map[string]any{"path": nested, "include_git": false, "include_memory": false, "include_skills": false}
	if result := f.call(t, ctx, "project_context", args); result.IsError {
		t.Fatalf("nested context: %+v", result)
	} else if manifest := result.Meta["rules_bootstrap"].(rulesBootstrapManifest); !manifest.Strict || manifest.Status != "not_loaded" || manifest.Revision == root.Revision {
		t.Fatalf("root switch retained stale receipt: %+v", manifest)
	}
	if result := f.ack(t, ctx, root); !result.IsError {
		t.Fatal("old root revision acknowledged after switching to nested project")
	}
	if result := f.call(t, ctx, "native_mutation_probe", nil); !result.IsError {
		t.Fatal("root acknowledgement authorized nested context")
	}
	nestedSnapshot := f.load(t, ctx, "")
	if nestedSnapshot.Revision == root.Revision {
		t.Fatal("different project root yielded same full rules revision")
	}
	if result := f.ack(t, ctx, nestedSnapshot); result.IsError {
		t.Fatalf("nested receipt: %+v", result)
	}
	if result := f.call(t, ctx, "native_mutation_probe", nil); result.IsError {
		t.Fatalf("nested receipt denied: %+v", result)
	}
	invalid := map[string]any{"path": filepath.Join(f.rulesDir, "general.md"), "include_git": false}
	if result := f.call(t, ctx, "project_context", invalid); !result.IsError {
		t.Fatal("file path unexpectedly accepted as project root")
	}
	if result := f.call(t, ctx, "native_mutation_probe", nil); result.IsError {
		t.Fatalf("failed context request invalidated valid nested receipt: %+v", result)
	}
	if result := f.call(t, ctx, "project_context", baseContext); result.IsError {
		t.Fatalf("restore workspace root: %+v", result)
	} else if manifest := result.Meta["rules_bootstrap"].(rulesBootstrapManifest); manifest.Status != "not_loaded" {
		t.Fatalf("old root receipt survived round trip: %+v", manifest)
	}
	if result := f.call(t, ctx, "native_mutation_probe", nil); !result.IsError {
		t.Fatal("old workspace acknowledgement survived nested project round trip")
	}
}
