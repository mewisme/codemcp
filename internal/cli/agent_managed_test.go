package cli

import (
	"bytes"
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	managedagent "go.mewis.me/codemcp/internal/agent"
	"go.mewis.me/codemcp/internal/application"
	"go.mewis.me/codemcp/internal/cli/presentation"
	"go.mewis.me/codemcp/internal/configformat"
	"go.mewis.me/codemcp/internal/instructioncontext"
	"go.mewis.me/codemcp/internal/tools"
)

func TestManagedAgentSpawnCLIExposesPreferredConnector(t *testing.T) {
	flag := managedAgentSpawnCommand().Flags().Lookup("connector-name")
	if flag == nil || flag.DefValue != "" {
		t.Fatal("managed agent spawn must expose optional --connector-name")
	}
}

func TestManagedAgentPresentationConvertsOnlyTypedMarkdown(t *testing.T) {
	const source = "# Heading\n\n**bold** and [link](https://example.com)\n\n- [x] done"
	for _, test := range []struct {
		name   string
		format managedagent.ResultFormat
		want   string
		absent string
	}{
		{"markdown", managedagent.ResultFormatMarkdown, "bold and link", "**bold**"},
		{"legacy_plaintext", "", "**bold**", ""},
	} {
		t.Run(test.name, func(t *testing.T) {
			var output bytes.Buffer
			snapshot := managedagent.Snapshot{
				ID: "agent_0123456789abcdef", WorkspaceID: "ws_test",
				State: managedagent.StateCompleted, UpdatedAt: time.Now(),
				Result: source, ResultFormat: test.format,
			}
			renderManagedAgentSnapshot(presentation.New(&output, presentation.ModePlain, presentation.Capabilities{Width: 120}), snapshot, "Managed agent")
			if !strings.Contains(output.String(), test.want) ||
				(test.absent != "" && strings.Contains(output.String(), test.absent)) {
				t.Fatalf("format %q presentation=%q", test.format, output.String())
			}
			bytes, err := json.Marshal(snapshot)
			if err != nil {
				t.Fatal(err)
			}
			if !strings.Contains(string(bytes), "**bold**") {
				t.Fatalf("canonical result rewritten by presentation: %s", bytes)
			}
		})
	}
}

type cliManagedAgentHandle struct {
	mu    sync.Mutex
	phase managedagent.BackendPhase
}

type cliManagedAgentBackend struct{ prompts chan<- string }

type cliManagedAgentReasoningBackend struct{ cliManagedAgentBackend }

func (cliManagedAgentReasoningBackend) ID() managedagent.BackendID { return "chatgpt-web" }

func (cliManagedAgentBackend) ID() managedagent.BackendID { return "cli-agent-test" }
func (cliManagedAgentBackend) Ready(context.Context) (managedagent.Readiness, error) {
	return managedagent.Readiness{Available: true, Capacity: managedagent.Capacity{MaxParallel: 5}}, nil
}
func (b cliManagedAgentBackend) Spawn(_ context.Context, request managedagent.BackendSpawnRequest) (managedagent.Handle, error) {
	if b.prompts != nil {
		b.prompts <- request.Prompt
	}
	return &cliManagedAgentHandle{phase: managedagent.BackendPhaseIdle}, nil
}
func (cliManagedAgentBackend) Send(_ context.Context, raw managedagent.Handle, _ managedagent.Message) error {
	handle := raw.(*cliManagedAgentHandle)
	handle.mu.Lock()
	handle.phase = managedagent.BackendPhaseIdle
	handle.mu.Unlock()
	return nil
}
func (cliManagedAgentBackend) Snapshot(_ context.Context, raw managedagent.Handle) (managedagent.BackendSnapshot, error) {
	handle := raw.(*cliManagedAgentHandle)
	handle.mu.Lock()
	defer handle.mu.Unlock()
	return managedagent.BackendSnapshot{Phase: handle.phase}, nil
}
func (cliManagedAgentBackend) Cancel(context.Context, managedagent.Handle) error { return nil }
func (cliManagedAgentBackend) Close(context.Context, managedagent.Handle) error  { return nil }

func TestManagedAgentCLIControlsCanonicalRuntimeManager(t *testing.T) {
	root := t.TempDir()
	t.Setenv("CM_CONFIG_DIR", root)
	previous := configformat.RootPath()
	if err := configformat.SetRootPath(root); err != nil {
		t.Fatal(err)
	}
	defer func() { _ = configformat.SetRootPath(previous) }()

	toolRuntime := tools.NewRuntime()
	defer toolRuntime.CompletionHooks.Stop()
	promptSink := make(chan string, 8)
	if err := toolRuntime.Agents.RegisterBackend(cliManagedAgentBackend{prompts: promptSink}); err != nil {
		t.Fatal(err)
	}
	workspace, err := toolRuntime.Workspaces.Register(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	mcpOwner, err := managedagent.NewMCPController("mcp-owned-agent")
	if err != nil {
		t.Fatal(err)
	}
	mcpOwned, err := toolRuntime.Agents.Spawn(t.Context(), mcpOwner, managedagent.ManagedSpawnRequest{Input: managedagent.SpawnInput{
		WorkspaceID: workspace.ID, Prompt: "created by MCP owner", Backend: "cli-agent-test",
	}})
	if err != nil {
		t.Fatal(err)
	}

	dispatcher := application.NewDispatcher()
	if err := application.BindManagedAgentOperations(dispatcher, application.NewManagedAgentService(toolRuntime.Agents, toolRuntime.Workspaces)); err != nil {
		t.Fatal(err)
	}
	control, err := startRuntimeControl(runtimeControlOptions{
		Operations: dispatcher,
		Reload:     func(context.Context) (runtimeReloadResult, error) { return runtimeReloadResult{PID: os.Getpid()}, nil },
		Status:     func() runtimeStatusResult { return runtimeStatusResult{PID: os.Getpid()} },
		Shutdown:   func() {},
		ClearLogs:  func() error { return nil },
	})
	if err != nil {
		t.Fatal(err)
	}
	defer control.Close()

	listJSON := executeRequestCommand(t, root, []string{"agent", "list", "--json"})
	var listed []managedagent.Snapshot
	if err := json.Unmarshal([]byte(strings.TrimSpace(listJSON)), &listed); err != nil {
		t.Fatalf("agent list json=%q err=%v", listJSON, err)
	}
	if len(listed) != 1 || listed[0].ID != mcpOwned.ID {
		t.Fatalf("operator CLI did not see canonical MCP-owned agent: %#v", listed)
	}

	getJSON := executeRequestCommand(t, root, []string{"agent", "get", string(mcpOwned.ID), "--json"})
	var got managedagent.Snapshot
	if err := json.Unmarshal([]byte(strings.TrimSpace(getJSON)), &got); err != nil || got.ID != mcpOwned.ID || got.State != managedagent.StateIdle {
		t.Fatalf("agent get=%q value=%#v err=%v", getJSON, got, err)
	}
	if err := toolRuntime.Agents.RegisterBackend(cliManagedAgentReasoningBackend{}); err != nil {
		t.Fatal(err)
	}
	reasoningAgent, err := toolRuntime.Agents.Spawn(t.Context(), mcpOwner, managedagent.ManagedSpawnRequest{Input: managedagent.SpawnInput{
		WorkspaceID: workspace.ID, Prompt: "private reasoning", Backend: "chatgpt-web",
	}})
	if err != nil {
		t.Fatal(err)
	}
	if !toolRuntime.Agents.ObserveBackendReasoning(reasoningAgent.ID, reasoningAgent.AttemptGeneration, "operator-only reasoning") {
		t.Fatal("failed to publish backend reasoning")
	}
	reasoningJSON := executeRequestCommand(t, root, []string{"agent", "reasoning", string(reasoningAgent.ID), "--after-sequence", "0", "--timeout-ms", "0", "--json"})
	var reasoning managedagent.ReasoningPage
	if err := json.Unmarshal([]byte(strings.TrimSpace(reasoningJSON)), &reasoning); err != nil || len(reasoning.Entries) != 1 ||
		reasoning.Entries[0].Content != "operator-only reasoning" || reasoning.LatestSequence != 1 {
		t.Fatalf("agent reasoning=%q page=%+v err=%v", reasoningJSON, reasoning, err)
	}
	if output := executeRequestCommand(t, root, []string{"agent", "reasoning", string(reasoningAgent.ID)}); !strings.Contains(output, "operator-only reasoning") {
		t.Fatalf("human reasoning output missing content: %q", output)
	}
	reasoningJSON = executeRequestCommand(t, root, []string{"agent", "reasoning", string(reasoningAgent.ID), "--after-sequence", "1", "--json"})
	if err := json.Unmarshal([]byte(strings.TrimSpace(reasoningJSON)), &reasoning); err != nil || len(reasoning.Entries) != 0 || reasoning.LatestSequence != 1 {
		t.Fatalf("incremental reasoning=%q page=%+v err=%v", reasoningJSON, reasoning, err)
	}
	sentJSON := executeRequestCommand(t, root, []string{"agent", "send", string(mcpOwned.ID), "operator follow-up", "--json"})
	var sent managedagent.Snapshot
	if err := json.Unmarshal([]byte(strings.TrimSpace(sentJSON)), &sent); err != nil || sent.ID != mcpOwned.ID || sent.Turn != 2 {
		t.Fatalf("agent send=%q value=%#v err=%v", sentJSON, sent, err)
	}
	cancelJSON := executeRequestCommand(t, root, []string{"agent", "cancel", string(mcpOwned.ID), "--json"})
	var cancelled managedagent.Snapshot
	if err := json.Unmarshal([]byte(strings.TrimSpace(cancelJSON)), &cancelled); err != nil || cancelled.State != managedagent.StateCancelled {
		t.Fatalf("agent cancel=%q value=%#v err=%v", cancelJSON, cancelled, err)
	}

	spawnJSON := executeRequestCommand(t, root, []string{
		"agent", "spawn", "--workspace", workspace.ID, "--backend", "cli-agent-test", "--json", "created by operator CLI",
	})
	var spawned managedagent.Snapshot
	if err := json.Unmarshal([]byte(strings.TrimSpace(spawnJSON)), &spawned); err != nil || spawned.ID == "" || spawned.WorkspaceID != workspace.ID {
		t.Fatalf("agent spawn=%q value=%#v err=%v", spawnJSON, spawned, err)
	}
	store := instructioncontext.NewPromptStore(workspace.Path)
	if _, err := store.Save(instructioncontext.PromptScopeWorkspace, instructioncontext.PromptDefinition{
		Version: 1, Name: "review", Arguments: []instructioncontext.PromptArgument{{Name: "topic", Required: true}},
		Messages: []instructioncontext.PromptMessage{{Role: "user", Content: instructioncontext.PromptTextContent{Type: "text", Text: "Review {{topic}}"}}},
	}); err != nil {
		t.Fatal(err)
	}
	promptJSON := executeRequestCommand(t, root, []string{"prompt", "run", "review", "--workspace", workspace.ID, "--backend", "cli-agent-test", "--arg", "topic=changes", "--json"})
	var promptAgent managedagent.Snapshot
	if err := json.Unmarshal([]byte(strings.TrimSpace(promptJSON)), &promptAgent); err != nil || promptAgent.ID == "" || promptAgent.WorkspaceID != workspace.ID {
		t.Fatalf("prompt run=%q snapshot=%#v err=%v", promptJSON, promptAgent, err)
	}
	gotPrompt := ""
	for len(promptSink) > 0 {
		gotPrompt = <-promptSink
	}
	if gotPrompt != "Review changes" {
		t.Fatalf("managed agent did not receive rendered Prompt: %q", gotPrompt)
	}
	for _, flags := range [][]string{
		{"prompt", "run", "review", "--workspace", workspace.ID, "--backend", "cli-agent-test"},
		{"prompt", "run", "review", "--workspace", workspace.ID, "--arg", "topic=x", "--arg", "topic=y"},
	} {
		if output, err := executeRequestCommandError(root, flags); err == nil {
			t.Fatalf("invalid prompt run was accepted: %q", output)
		}
	}
	if _, err := store.Save(instructioncontext.PromptScopeWorkspace, instructioncontext.PromptDefinition{
		Version: 1, Name: "conversation", Messages: []instructioncontext.PromptMessage{
			{Role: "user", Content: instructioncontext.PromptTextContent{Type: "text", Text: "Question"}},
			{Role: "assistant", Content: instructioncontext.PromptTextContent{Type: "text", Text: "Answer"}},
		},
	}); err != nil {
		t.Fatal(err)
	}
	if output, err := executeRequestCommandError(root, []string{"prompt", "run", "conversation", "--workspace", workspace.ID, "--backend", "cli-agent-test"}); err == nil || !strings.Contains(err.Error(), "exactly one user") {
		t.Fatalf("multi-message Prompt must not be flattened: output=%q err=%v", output, err)
	}
	waitJSON := executeRequestCommand(t, root, []string{"agent", "wait", string(spawned.ID), "--timeout", "10ms", "--json"})
	var waited managedagent.Snapshot
	if err := json.Unmarshal([]byte(strings.TrimSpace(waitJSON)), &waited); err != nil || waited.ID != spawned.ID {
		t.Fatalf("agent wait=%q value=%#v err=%v", waitJSON, waited, err)
	}

	completion, remaining, err := newRootCommand().Find([]string{"agent", "completion", "list"})
	if err != nil || completion == nil || completion.CommandPath() != "cm agent completion list" || len(remaining) != 0 {
		t.Fatalf("agent completion subtree changed: command=%v remaining=%v err=%v", completion, remaining, err)
	}
}

func TestManagedAgentCLIRejectsUnboundedWaitAndDoesNotStartRuntime(t *testing.T) {
	root := t.TempDir()
	output, err := executeRequestCommandError(root, []string{"agent", "wait", "agent_0123456789abcdef", "--timeout", "11s"})
	if err == nil || !strings.Contains(err.Error(), "timeout must be between 0 and 10s") {
		t.Fatalf("unbounded wait output=%q err=%v", output, err)
	}
	for _, flags := range [][]string{
		{"--timeout-ms", "10001"}, {"--timeout-ms", "-1"}, {"--after-sequence", "-1"},
	} {
		output, err = executeRequestCommandError(root, append([]string{"agent", "reasoning", "agent_0123456789abcdef"}, flags...))
		if err == nil {
			t.Fatalf("invalid reasoning flags %v accepted: %q", flags, output)
		}
	}

	output, err = executeRequestCommandError(root, []string{"agent", "list"})
	if err == nil || !strings.Contains(err.Error(), "start CodeMCP with 'cm up' or 'cm serve' first") {
		t.Fatalf("runtime-unavailable guidance output=%q err=%v", output, err)
	}
	if _, statErr := os.Stat(filepath.Join(root, ".runtime-control.json")); !os.IsNotExist(statErr) {
		t.Fatalf("managed-agent CLI unexpectedly created runtime-control state: %v", statErr)
	}
}
