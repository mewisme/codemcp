package tools

import (
	"context"
	"encoding/json"
	"errors"
	"os/exec"
	"path/filepath"
	"reflect"
	"strings"
	"testing"

	managedagent "go.mewis.me/codemcp/internal/agent"
	"go.mewis.me/codemcp/internal/integrations"
	"go.mewis.me/codemcp/internal/integrations/caveman"
	"go.mewis.me/codemcp/internal/integrations/fanout"
	"go.mewis.me/codemcp/internal/integrations/ponytail"
	"go.mewis.me/codemcp/internal/workspace"
)

func newAdvancedRuntime(t *testing.T) (*Runtime, string, string) {
	t.Helper()
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	root := t.TempDir()
	workspaces := workspace.NewManager(filepath.Join(t.TempDir(), "workspaces.json"))
	item, err := workspaces.Register(root)
	if err != nil {
		t.Fatal(err)
	}
	registry := NewRegistry()
	RegisterWorkspaceTools(registry, workspaces)
	RegisterAdvancedTools(registry, workspaces)
	runtime := &Runtime{Registry: registry, Workspaces: workspaces, ponytailManager: ponytail.NewManager(true, ponytail.Full), cavemanManager: caveman.NewManager(true, caveman.Full), fanoutManager: fanout.NewManager(true, fanout.Auto)}
	if err := runtime.SyncIntegrations(integrations.Default()); err != nil {
		t.Fatal(err)
	}
	return runtime, item.ID, item.Path
}

func TestAdvancedToolCatalog(t *testing.T) {
	runtime, _, _ := newAdvancedRuntime(t)
	names := map[string]bool{}
	for _, schema := range runtime.List() {
		names[schema.Name] = true
	}
	for _, name := range []string{"node_repl", "ponytail_turn", "caveman_turn", "caveman_local_read", "fanout_turn"} {
		if !names[name] {
			t.Fatalf("missing tool %q", name)
		}
	}
}

func TestFanoutToolIsolatesTrustedSessionsAndWorkspaces(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	runtime := NewRuntime()
	first, err := runtime.Workspaces.Register(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	second, err := runtime.Workspaces.Register(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	ctxA := WithMCPSessionID(context.Background(), "fanout-session-a")
	ctxB := WithMCPSessionID(context.Background(), "fanout-session-b")
	call := func(ctx context.Context, workspaceID, prompt string) fanout.Result {
		t.Helper()
		result, callErr := runtime.Call(ctx, "fanout_turn", map[string]any{"workspace_id": workspaceID, "prompt": prompt})
		if callErr != nil || result.IsError {
			t.Fatalf("fanout call err=%v result=%#v", callErr, result)
		}
		return result.StructuredContent.(fanout.Result)
	}
	if value := call(ctxA, first.ID, "/fanout aggressive"); value.Mode != fanout.Aggressive {
		t.Fatalf("session A first=%#v", value)
	}
	if value := call(ctxB, first.ID, "continue"); value.Mode != fanout.Auto {
		t.Fatalf("session B leaked state=%#v", value)
	}
	if value := call(ctxA, second.ID, "/fanout conservative"); value.Mode != fanout.Conservative {
		t.Fatalf("second workspace=%#v", value)
	}
	if value := call(ctxA, first.ID, "continue"); value.Mode != fanout.Aggressive {
		t.Fatalf("first workspace lost state=%#v", value)
	}
	if value := call(ctxA, first.ID, "/fanout off"); value.Active || value.Mode != fanout.Off || value.ActiveInstructions != "" {
		t.Fatalf("fanout off=%#v", value)
	}
	for _, name := range []string{AgentSpawnToolName, AgentListToolName, AgentWaitToolName, AgentSendToolName, AgentCancelToolName} {
		if _, ok := runtime.Registry.Schema(name); !ok {
			t.Fatalf("%s disappeared after /fanout off", name)
		}
	}
	if value := call(ctxB, first.ID, "continue"); value.Mode != fanout.Auto || !value.Active {
		t.Fatalf("fanout off leaked to another session=%#v", value)
	}
	missing, err := runtime.Call(context.Background(), "fanout_turn", map[string]any{"workspace_id": first.ID, "prompt": "continue"})
	if err != nil {
		t.Fatal(err)
	}
	if !missing.IsError || !strings.Contains(missing.Content[0].Text, "trusted controller identity") {
		t.Fatalf("missing-session result=%#v", missing)
	}
	spoofed, err := runtime.Call(ctxA, "fanout_turn", map[string]any{"workspace_id": first.ID, "prompt": "continue", "controller_id": "caller-value"})
	if err != nil {
		t.Fatal(err)
	}
	if !spoofed.IsError || !strings.Contains(spoofed.Content[0].Text, "unsupported fanout controller argument") {
		t.Fatalf("caller-controlled identity result=%#v", spoofed)
	}
}

func TestFanoutToolReloadInactiveSchemaAndAgentLifecycle(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	runtime := NewRuntime()
	item, err := runtime.Workspaces.Register(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	if err := runtime.Agents.RegisterBackend(claimToolBackend{}); err != nil {
		t.Fatal(err)
	}
	spawned, err := runtime.Agents.Spawn(t.Context(), managedagent.OperatorController(), managedagent.ManagedSpawnRequest{Input: managedagent.SpawnInput{WorkspaceID: item.ID, Prompt: "keep running", Backend: "claim-test"}})
	if err != nil {
		t.Fatal(err)
	}
	cfg := integrations.Default()
	cfg.Fanout.Active = false
	cfg.Fanout.Mode = "conservative"
	if err := runtime.SyncIntegrations(cfg); err != nil {
		t.Fatal(err)
	}
	if _, ok := runtime.Registry.Schema("fanout_turn"); !ok {
		t.Fatal("fanout controller tool disappeared while inactive")
	}
	ctx := WithMCPSessionID(context.Background(), "fanout-reload")
	result, err := runtime.Call(ctx, "fanout_turn", map[string]any{"workspace_id": item.ID, "prompt": "continue"})
	if err != nil || result.IsError {
		t.Fatalf("inactive fanout call err=%v result=%#v", err, result)
	}
	if value := result.StructuredContent.(fanout.Result); value.Active || value.Mode != fanout.Off {
		t.Fatalf("inactive fanout=%#v", value)
	}
	current, err := runtime.Agents.Get(context.Background(), managedagent.OperatorController(), spawned.ID)
	if err != nil || current.State != managedagent.StateWorking {
		t.Fatalf("reload changed managed agent=%#v err=%v", current, err)
	}
	cfg.Fanout.Active = true
	if err := runtime.SyncIntegrations(cfg); err != nil {
		t.Fatal(err)
	}
	result, err = runtime.Call(ctx, "fanout_turn", map[string]any{"workspace_id": item.ID, "prompt": "continue"})
	if err != nil || result.IsError {
		t.Fatalf("reactivated fanout call err=%v result=%#v", err, result)
	}
	if value := result.StructuredContent.(fanout.Result); !value.Active || value.Mode != fanout.Conservative {
		t.Fatalf("reactivated fanout=%#v", value)
	}
}

func TestFanoutToolSuppressesClaimedChild(t *testing.T) {
	runtime, workspaceID, _, spawned, credential := newClaimToolRuntime(t)
	childCtx := WithTrustedControllerID(context.Background(), "openai:fanout-managed-child")
	if MCPSessionID(childCtx) != "" {
		t.Fatal("controller-only managed child unexpectedly has MCP session identity")
	}
	claimed, err := runtime.Call(childCtx, AgentClaimToolName, map[string]any{"agent_id": string(spawned.ID), "token": credential.Token()})
	if err != nil || claimed.IsError {
		t.Fatalf("claim err=%v result=%#v", err, claimed)
	}
	result, err := runtime.Call(childCtx, "fanout_turn", map[string]any{"workspace_id": workspaceID, "prompt": "/fanout aggressive"})
	if err != nil || result.IsError {
		t.Fatalf("child fanout err=%v result=%#v", err, result)
	}
	value := result.StructuredContent.(fanout.Result)
	if value.Active || value.Mode != fanout.Off || value.ActiveInstructions != "" || value.RefreshHint != "" {
		t.Fatalf("claimed child fanout=%#v", value)
	}
	nested, err := runtime.Call(childCtx, AgentSpawnToolName, map[string]any{"workspace_id": workspaceID, "prompt": "nested work"})
	if err != nil {
		t.Fatal(err)
	}
	if !nested.IsError || len(nested.Content) == 0 || !strings.Contains(nested.Content[0].Text, "nested managed-agent delegation is disabled") {
		t.Fatalf("claimed child nested spawn=%#v", nested)
	}
}

func TestFanoutModesDoNotMutateManagedAgentToolContracts(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	runtime := NewRuntime()
	item, err := runtime.Workspaces.Register(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	names := []string{AgentSpawnToolName, AgentListToolName, AgentWaitToolName, AgentSendToolName, AgentCancelToolName}
	type contract struct {
		description string
		input       string
		output      string
	}
	baseline := map[string]contract{}
	for _, name := range names {
		schema, ok := runtime.Registry.Schema(name)
		if !ok {
			t.Fatalf("missing baseline tool %s", name)
		}
		baseline[name] = contract{description: schema.Description, input: string(schema.InputSchema), output: string(schema.OutputSchema)}
	}
	ctx := WithMCPSessionID(context.Background(), "fanout-contracts")
	for _, mode := range []string{"auto", "conservative", "aggressive", "off"} {
		result, callErr := runtime.Call(ctx, "fanout_turn", map[string]any{"workspace_id": item.ID, "prompt": "/fanout " + mode})
		if callErr != nil || result.IsError {
			t.Fatalf("fanout %s err=%v result=%#v", mode, callErr, result)
		}
		for _, name := range names {
			schema, ok := runtime.Registry.Schema(name)
			if !ok {
				t.Fatalf("%s disappeared in Fanout mode %s", name, mode)
			}
			got := contract{description: schema.Description, input: string(schema.InputSchema), output: string(schema.OutputSchema)}
			if got != baseline[name] {
				t.Fatalf("%s contract changed in Fanout mode %s", name, mode)
			}
		}
	}
}

func TestFanoutAggressiveCannotOverrideAgentManagerCapacity(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	runtime := NewRuntime()
	item, err := runtime.Workspaces.Register(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	if err := runtime.Agents.RegisterBackend(claimToolBackend{}); err != nil {
		t.Fatal(err)
	}
	if err := runtime.Agents.Configure("claim-test", managedagent.Capacity{MaxParallel: 1}); err != nil {
		t.Fatal(err)
	}
	ctx := WithMCPSessionID(context.Background(), "fanout-capacity")
	result, err := runtime.Call(ctx, "fanout_turn", map[string]any{"workspace_id": item.ID, "prompt": "/fanout aggressive"})
	if err != nil || result.IsError || result.StructuredContent.(fanout.Result).Mode != fanout.Aggressive {
		t.Fatalf("aggressive Fanout err=%v result=%#v", err, result)
	}
	request := managedagent.ManagedSpawnRequest{Input: managedagent.SpawnInput{WorkspaceID: item.ID, Prompt: "capacity one", Backend: "claim-test"}}
	if _, err := runtime.Agents.Spawn(t.Context(), managedagent.OperatorController(), request); err != nil {
		t.Fatal(err)
	}
	if _, err := runtime.Agents.Spawn(t.Context(), managedagent.OperatorController(), request); !errors.Is(err, managedagent.ErrCapacityReached) {
		t.Fatalf("aggressive Fanout bypassed capacity: %v", err)
	}
}

func TestFeatureToolsStayRegisteredWhileActiveStateChanges(t *testing.T) {
	runtime, workspaceID, _ := newAdvancedRuntime(t)
	first, err := runtime.Call(context.Background(), "caveman_turn", map[string]any{"workspace_id": workspaceID, "prompt": "continue"})
	if err != nil || first.IsError {
		t.Fatalf("default caveman call = %#v %v", first, err)
	}
	if value, ok := first.StructuredContent.(caveman.Result); !ok || !value.Active {
		t.Fatalf("default caveman result = %#v", first.StructuredContent)
	}
	integrationConfig := integrations.Default()
	integrationConfig.Ponytail.Active = false
	integrationConfig.Caveman.Active = false
	if err := runtime.SyncIntegrations(integrationConfig); err != nil {
		t.Fatal(err)
	}
	if _, ok := runtime.Registry.Schema("ponytail_turn"); !ok {
		t.Fatal("ponytail controller tool disappeared")
	}
	if _, ok := runtime.Registry.Schema("caveman_turn"); !ok {
		t.Fatal("caveman controller tool disappeared")
	}
	second, err := runtime.Call(context.Background(), "caveman_turn", map[string]any{"workspace_id": workspaceID, "prompt": "continue"})
	if err != nil || second.IsError {
		t.Fatalf("inactive caveman call = %#v %v", second, err)
	}
	if value, ok := second.StructuredContent.(caveman.Result); !ok || value.Active {
		t.Fatalf("inactive caveman result = %#v", second.StructuredContent)
	}
	integrationConfig.Caveman.Active = true
	if err := runtime.SyncIntegrations(integrationConfig); err != nil {
		t.Fatal(err)
	}
	third, err := runtime.Call(context.Background(), "caveman_turn", map[string]any{"workspace_id": workspaceID, "prompt": "continue"})
	if err != nil || third.IsError {
		t.Fatalf("reactivated caveman call = %#v %v", third, err)
	}
	if value, ok := third.StructuredContent.(caveman.Result); !ok || !value.Active {
		t.Fatalf("reactivated caveman result = %#v", third.StructuredContent)
	}
}

func TestCavemanToolReturnsBuiltInInstructions(t *testing.T) {
	runtime, workspaceID, _ := newAdvancedRuntime(t)
	integrationConfig := integrations.Default()
	integrationConfig.Caveman.Mode = "wenyan-full"
	if err := runtime.SyncIntegrations(integrationConfig); err != nil {
		t.Fatal(err)
	}
	result, err := runtime.Call(context.Background(), "caveman_turn", map[string]any{"workspace_id": workspaceID, "prompt": "continue", "action": "refresh"})
	if err != nil || result.IsError {
		t.Fatalf("caveman call = %#v %v", result, err)
	}
	value, ok := result.StructuredContent.(caveman.Result)
	if !ok || !value.Available || !value.Active || value.Mode != caveman.WenyanFull || !strings.Contains(value.ActiveInstructions, "CAVEMAN MODE ACTIVE") || !strings.Contains(value.ActiveInstructions, "| **wenyan-full** |") || strings.Contains(value.ActiveInstructions, "| **ultra** |") {
		t.Fatalf("caveman result = %#v", result.StructuredContent)
	}
}

func TestCavemanToolIsolatesControllersAndWorkspaces(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	runtime := NewRuntime()
	first, err := runtime.Workspaces.Register(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	second, err := runtime.Workspaces.Register(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	ctxA := WithMCPSessionID(context.Background(), "caveman-session-a")
	ctxB := WithMCPSessionID(context.Background(), "caveman-session-b")
	call := func(ctx context.Context, workspaceID, prompt, action string) caveman.Result {
		t.Helper()
		result, callErr := runtime.Call(ctx, "caveman_turn", map[string]any{
			"workspace_id": workspaceID, "prompt": prompt, "action": action,
		})
		if callErr != nil || result.IsError {
			t.Fatalf("caveman call err=%v result=%#v", callErr, result)
		}
		return result.StructuredContent.(caveman.Result)
	}
	if value := call(ctxA, first.ID, "/caveman ultra", "turn"); value.Mode != caveman.Ultra || value.ActiveInstructions == "" {
		t.Fatalf("session A=%#v", value)
	}
	if value := call(ctxB, first.ID, "continue", "turn"); value.Mode != caveman.Full || value.ActiveInstructions == "" {
		t.Fatalf("session B inherited mode=%#v", value)
	}
	if value := call(ctxA, second.ID, "continue", "turn"); value.Mode != caveman.Full || value.ActiveInstructions == "" {
		t.Fatalf("second workspace inherited mode=%#v", value)
	}
	if value := call(ctxA, first.ID, "/caveman off", "status"); value.Mode != caveman.Ultra || !value.Active || value.Notice != "" || value.OneShot != "" {
		t.Fatalf("status changed state=%#v", value)
	}
	if value := call(ctxA, first.ID, "continue", "turn"); value.Mode != caveman.Ultra || value.ActiveInstructions != "" {
		t.Fatalf("status changed sent instructions=%#v", value)
	}
	if value := call(ctxA, first.ID, "continue", "refresh"); value.Mode != caveman.Ultra || value.ActiveInstructions == "" {
		t.Fatalf("refresh did not resend instructions=%#v", value)
	}
	if value := call(ctxA, first.ID, "/caveman off", "turn"); value.Mode != caveman.Off || value.Active || value.Notice == "" {
		t.Fatalf("off=%#v", value)
	}
	if value := call(ctxB, first.ID, "continue", "turn"); value.Mode != caveman.Full || !value.Active {
		t.Fatalf("off leaked to session B=%#v", value)
	}
}

func TestCavemanToolTrustedControllerAndUnknownFallback(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	runtime, workspaceID, _ := newAdvancedRuntime(t)
	call := func(ctx context.Context, prompt string) caveman.Result {
		t.Helper()
		result, err := runtime.Call(ctx, "caveman_turn", map[string]any{"workspace_id": workspaceID, "prompt": prompt})
		if err != nil || result.IsError {
			t.Fatalf("call err=%v result=%#v", err, result)
		}
		return result.StructuredContent.(caveman.Result)
	}
	trusted := WithTrustedControllerID(context.Background(), "caveman-trusted-controller")
	if value := call(trusted, "/caveman wenyan-ultra"); value.Mode != caveman.WenyanUltra {
		t.Fatalf("trusted controller=%#v", value)
	}
	if value := call(context.Background(), "continue"); value.Mode != caveman.Full || value.ActiveInstructions == "" {
		t.Fatalf("fallback inherited trusted mode=%#v", value)
	}
	if value := call(context.Background(), "/caveman off"); value.Active || value.Notice == "" {
		t.Fatalf("fallback off=%#v", value)
	}
	if value := call(trusted, "continue"); value.Mode != caveman.WenyanUltra || !value.Active {
		t.Fatalf("fallback leaked to trusted mode=%#v", value)
	}
}

func TestCavemanToolOneShotDoesNotChangeControllerMode(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	runtime, workspaceID, _ := newAdvancedRuntime(t)
	ctx := WithMCPSessionID(context.Background(), "caveman-oneshot")
	call := func(prompt, action string) caveman.Result {
		t.Helper()
		result, err := runtime.Call(ctx, "caveman_turn", map[string]any{
			"workspace_id": workspaceID, "prompt": prompt, "action": action,
		})
		if err != nil || result.IsError {
			t.Fatalf("call err=%v result=%#v", err, result)
		}
		return result.StructuredContent.(caveman.Result)
	}
	if value := call("/caveman wenyan-lite", "turn"); value.Mode != caveman.WenyanLite || value.ActiveInstructions == "" {
		t.Fatalf("initial mode=%#v", value)
	}
	if value := call("/caveman-help", "status"); value.Mode != caveman.WenyanLite || value.OneShot != "" || value.Notice != "" {
		t.Fatalf("status executed one-shot=%#v", value)
	}
	for _, name := range []string{"review", "commit", "help"} {
		if value := call("/caveman-"+name, "turn"); value.OneShot != name || value.ActiveInstructions == "" {
			t.Fatalf("one-shot %s response=%#v", name, value)
		}
	}
	if value := call("continue", "turn"); value.Mode != caveman.WenyanLite || !value.Active || value.OneShot != "" || value.ActiveInstructions != "" {
		t.Fatalf("one-shot latched=%#v", value)
	}
}

func TestCavemanToolRejectsUntrustedIdentityArgumentsAndPreservesSchema(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	runtime, workspaceID, _ := newAdvancedRuntime(t)
	schema, ok := runtime.Registry.Schema("caveman_turn")
	if !ok {
		t.Fatal("missing caveman_turn")
	}
	var input struct {
		Properties           map[string]json.RawMessage `json:"properties"`
		Required             []string                   `json:"required"`
		AdditionalProperties bool                       `json:"additionalProperties"`
	}
	if err := json.Unmarshal(schema.InputSchema, &input); err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(input.Required, []string{"workspace_id", "prompt"}) || input.AdditionalProperties || len(input.Properties) != 3 {
		t.Fatalf("public caveman input schema changed: %s", schema.InputSchema)
	}
	for _, key := range []string{"workspace_id", "prompt", "action"} {
		if _, ok := input.Properties[key]; !ok {
			t.Fatalf("missing public argument %s: %s", key, schema.InputSchema)
		}
	}
	var output struct {
		Properties map[string]json.RawMessage `json:"properties"`
	}
	if err := json.Unmarshal(schema.OutputSchema, &output); err != nil {
		t.Fatal(err)
	}
	for _, key := range []string{"notice", "one_shot"} {
		if _, ok := output.Properties[key]; !ok {
			t.Fatalf("missing %s output: %s", key, schema.OutputSchema)
		}
	}
	ctx := WithMCPSessionID(context.Background(), "caveman-valid-session")
	for _, key := range []string{"controller_id", "session_id", "controller", "identity", "state_key"} {
		result, err := runtime.Call(ctx, "caveman_turn", map[string]any{
			"workspace_id": workspaceID, "prompt": "/caveman off", key: "injected",
		})
		if err != nil || !result.IsError || len(result.Content) == 0 || !strings.Contains(result.Content[0].Text, "unsupported caveman controller argument") {
			t.Fatalf("accepted %s injection: result=%#v err=%v", key, result, err)
		}
	}
	result, err := runtime.Call(ctx, "caveman_turn", map[string]any{"workspace_id": workspaceID, "prompt": "continue"})
	if err != nil || result.IsError || result.StructuredContent.(caveman.Result).Mode != caveman.Full {
		t.Fatalf("rejected injections modified state: result=%#v err=%v", result, err)
	}
}

func TestPonytailToolReturnsBuiltInInstructionsAndConfiguredMode(t *testing.T) {
	runtime, workspaceID, _ := newAdvancedRuntime(t)
	integrationConfig := integrations.Default()
	integrationConfig.Ponytail.Mode = "ultra"
	if err := runtime.SyncIntegrations(integrationConfig); err != nil {
		t.Fatal(err)
	}
	result, err := runtime.Call(context.Background(), "ponytail_turn", map[string]any{"workspace_id": workspaceID, "prompt": "continue"})
	if err != nil || result.IsError {
		t.Fatalf("ponytail call = %#v %v", result, err)
	}
	value, ok := result.StructuredContent.(ponytail.Result)
	if !ok || !value.Available || !value.Active || value.Mode != ponytail.Ultra || !strings.Contains(value.ActiveInstructions, "PONYTAIL MODE ACTIVE") || !strings.Contains(value.ActiveInstructions, "## The smallest complete change") {
		t.Fatalf("ponytail result = %#v", result.StructuredContent)
	}
}

func TestPonytailToolIsolatesSessionsAndWorkspaces(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	runtime := NewRuntime()
	first, err := runtime.Workspaces.Register(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	second, err := runtime.Workspaces.Register(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	ctxA := WithMCPSessionID(context.Background(), "ponytail-session-a")
	ctxB := WithMCPSessionID(context.Background(), "ponytail-session-b")
	call := func(ctx context.Context, workspaceID, prompt, action string) ponytail.Result {
		t.Helper()
		result, callErr := runtime.Call(ctx, "ponytail_turn", map[string]any{
			"workspace_id": workspaceID, "prompt": prompt, "action": action,
		})
		if callErr != nil || result.IsError {
			t.Fatalf("ponytail call err=%v result=%#v", callErr, result)
		}
		return result.StructuredContent.(ponytail.Result)
	}
	if value := call(ctxA, first.ID, "/ponytail ultra", "turn"); value.Mode != ponytail.Ultra || value.ActiveInstructions == "" {
		t.Fatalf("session A=%#v", value)
	}
	if value := call(ctxB, first.ID, "continue", "turn"); value.Mode != ponytail.Full || value.ActiveInstructions == "" {
		t.Fatalf("session B leaked mode/instructions=%#v", value)
	}
	if value := call(ctxA, second.ID, "continue", "turn"); value.Mode != ponytail.Full || value.ActiveInstructions == "" {
		t.Fatalf("workspace leaked mode/instructions=%#v", value)
	}
	if value := call(ctxA, first.ID, "continue", "turn"); value.Mode != ponytail.Ultra || value.ActiveInstructions != "" {
		t.Fatalf("session A lost mode=%#v", value)
	}
	if value := call(ctxA, first.ID, "/ponytail off", "status"); value.Mode != ponytail.Ultra || !value.Active || value.Notice != "" {
		t.Fatalf("status mutated mode=%#v", value)
	}
	if value := call(ctxA, first.ID, "/ponytail-review target", "turn"); value.Mode != ponytail.Review || value.OneShot != "review" || value.ActiveInstructions == "" {
		t.Fatalf("review=%#v", value)
	}
	if value := call(ctxA, first.ID, "continue", "turn"); value.Mode != ponytail.Ultra || value.ActiveInstructions != "" {
		t.Fatalf("review latched=%#v", value)
	}
	if value := call(ctxA, first.ID, "/ponytail off", "turn"); value.Mode != ponytail.Off || value.Active || value.Notice == "" {
		t.Fatalf("off=%#v", value)
	}
	if value := call(ctxB, first.ID, "continue", "turn"); value.Mode != ponytail.Full || !value.Active {
		t.Fatalf("off leaked=%#v", value)
	}
	if value := call(ctxA, first.ID, "/ponytail", "turn"); value.Mode != ponytail.Full || value.ActiveInstructions == "" {
		t.Fatalf("bare default=%#v", value)
	}
	if value := call(ctxA, first.ID, "continue", "refresh"); value.Mode != ponytail.Full || value.ActiveInstructions == "" {
		t.Fatalf("refresh=%#v", value)
	}
	spoofed, err := runtime.Call(ctxA, "ponytail_turn", map[string]any{"workspace_id": first.ID, "prompt": "continue", "controller_id": "spoof"})
	if err != nil || !spoofed.IsError {
		t.Fatalf("accepted client-supplied controller id=%#v err=%v", spoofed, err)
	}
}

func TestPonytailToolTrustedControllerAndUnknownFallback(t *testing.T) {
	runtime, workspaceID, _ := newAdvancedRuntime(t)
	call := func(ctx context.Context, prompt string) ponytail.Result {
		t.Helper()
		result, err := runtime.Call(ctx, "ponytail_turn", map[string]any{"workspace_id": workspaceID, "prompt": prompt})
		if err != nil || result.IsError {
			t.Fatalf("call err=%v result=%#v", err, result)
		}
		return result.StructuredContent.(ponytail.Result)
	}
	trusted := WithTrustedControllerID(context.Background(), "ponytail-trusted-controller")
	if value := call(trusted, "/ponytail ultra"); value.Mode != ponytail.Ultra {
		t.Fatalf("trusted controller=%#v", value)
	}
	if value := call(context.Background(), "continue"); value.Mode != ponytail.Full || value.ActiveInstructions == "" {
		t.Fatalf("fallback unexpectedly inherited trusted mode=%#v", value)
	}
	if value := call(context.Background(), "/ponytail off"); value.Active || value.Notice == "" {
		t.Fatalf("fallback off=%#v", value)
	}
	if value := call(trusted, "continue"); value.Mode != ponytail.Ultra || !value.Active {
		t.Fatalf("fallback leaked to trusted mode=%#v", value)
	}
}

func TestNodeReplToolPersistsState(t *testing.T) {
	node, err := exec.LookPath("node")
	if err != nil {
		t.Skip("node unavailable")
	}
	help, _ := exec.Command(node, "--help").CombinedOutput()
	if !strings.Contains(string(help), "--permission") && !strings.Contains(string(help), "--experimental-permission") {
		t.Skip("node permission model unavailable")
	}
	runtime, workspaceID, _ := newAdvancedRuntime(t)
	t.Cleanup(func() {
		result, err := runtime.Call(context.Background(), "node_repl", map[string]any{"workspace_id": workspaceID, "action": "reset"})
		if err != nil || result.IsError {
			t.Errorf("node_repl cleanup failed: result=%#v err=%v", result, err)
		}
	})
	first, err := runtime.Call(context.Background(), "node_repl", map[string]any{
		"workspace_id": workspaceID, "code": "globalThis.x = 1; return globalThis.x",
	})
	if err != nil || first.IsError {
		t.Fatalf("first eval failed: %#v %v", first, err)
	}
	second, err := runtime.Call(context.Background(), "node_repl", map[string]any{
		"workspace_id": workspaceID, "code": "globalThis.x += 1; return globalThis.x",
	})
	if err != nil || second.IsError {
		t.Fatalf("second eval failed: %#v %v", second, err)
	}
}
