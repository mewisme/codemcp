package tools

import (
	"context"
	"encoding/json"
	"strings"
	"testing"

	managedagent "go.mewis.me/codemcp/internal/agent"
)

func TestAgentReasoningToolsClaimAndOwnerAuthorization(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	runtime := NewRuntime()
	if _, registered := runtime.Registry.Schema(AgentReasoningToolName); !registered {
		RegisterAgentReasoningTools(runtime.Registry, runtime)
	}
	workspace, err := runtime.Workspaces.Register(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	if err := runtime.Agents.RegisterBackend(claimToolBackend{}); err != nil {
		t.Fatal(err)
	}
	parent := WithMCPSessionID(context.Background(), "parent-reasoning")
	controller, err := managedagent.NewMCPController(RuntimeStateKey(parent))
	if err != nil {
		t.Fatal(err)
	}
	spawned, err := runtime.Agents.Spawn(t.Context(), controller, managedagent.ManagedSpawnRequest{Input: managedagent.SpawnInput{
		WorkspaceID: workspace.ID, Prompt: "owner-only private reasoning", Backend: "claim-test",
	}})
	if err != nil {
		t.Fatal(err)
	}
	credential, err := runtime.Agents.IssueClaim(spawned.ID)
	if err != nil {
		t.Fatal(err)
	}
	child := WithMCPSessionID(context.Background(), "child-reasoning")
	claim, err := runtime.Call(child, AgentClaimToolName, map[string]any{"agent_id": string(spawned.ID), "token": credential.Token()})
	if err != nil || claim.IsError {
		t.Fatalf("claim=%+v error=%v", claim, err)
	}
	appendResult, err := runtime.Call(child, AgentReasoningToolName, map[string]any{"content": "PRIVATE-REASONING"})
	if err != nil || appendResult.IsError {
		t.Fatalf("append=%+v error=%v", appendResult, err)
	}
	encoded, err := json.Marshal(appendResult)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(encoded), "PRIVATE-REASONING") {
		t.Fatal("append result echoed private content")
	}
	read, err := runtime.Call(parent, AgentReasoningReadToolName, map[string]any{"agent_id": string(spawned.ID)})
	if err != nil || read.IsError {
		t.Fatalf("owner read=%+v error=%v", read, err)
	}
	page, ok := read.StructuredContent.(managedagent.ReasoningPage)
	if !ok || len(page.Entries) != 1 || page.Entries[0].Content != "PRIVATE-REASONING" ||
		page.Entries[0].Source != managedagent.ReasoningSourceClaimed || page.Entries[0].AttemptGeneration != 1 {
		t.Fatalf("owner content=%+v", read.StructuredContent)
	}
	incremental, err := runtime.Call(parent, AgentReasoningReadToolName, map[string]any{
		"agent_id": string(spawned.ID), "after_sequence": int64(1),
	})
	if err != nil || incremental.IsError {
		t.Fatalf("incremental read=%+v error=%v", incremental, err)
	}
	if page, ok := incremental.StructuredContent.(managedagent.ReasoningPage); !ok || len(page.Entries) != 0 || page.LatestSequence != 1 {
		t.Fatalf("incremental response=%+v", incremental.StructuredContent)
	}
	other := WithMCPSessionID(context.Background(), "unrelated-parent")
	for _, caller := range []context.Context{other, child, context.Background()} {
		denied, err := runtime.Call(caller, AgentReasoningReadToolName, map[string]any{"agent_id": string(spawned.ID)})
		if err != nil || !denied.IsError {
			t.Fatalf("unauthorized read=%+v error=%v", denied, err)
		}
	}
	primary, err := runtime.Call(parent, AgentReasoningToolName, map[string]any{"content": "owner's intermediate response"})
	if err != nil || primary.IsError {
		t.Fatalf("primary append=%+v error=%v", primary, err)
	}
	ownRead, err := runtime.Call(parent, AgentReasoningReadToolName, map[string]any{})
	if err != nil || ownRead.IsError {
		t.Fatalf("primary read=%+v error=%v", ownRead, err)
	}
	ownPage, ok := ownRead.StructuredContent.(SessionReasoningPage)
	if !ok || len(ownPage.Entries) != 1 || ownPage.Entries[0].Content != "owner's intermediate response" {
		t.Fatalf("primary reasoning=%+v", ownRead.StructuredContent)
	}
	oversized, err := runtime.Call(child, AgentReasoningToolName, map[string]any{"content": strings.Repeat("z", managedagent.MaxReasoningContentBytes+1)})
	if err != nil || !oversized.IsError {
		t.Fatalf("oversized append=%+v error=%v", oversized, err)
	}
}

func TestAgentReasoningToolsAreOptIn(t *testing.T) {
	registry := NewRegistry()
	if _, exists := registry.Schema(AgentReasoningToolName); exists {
		t.Fatal("unexpected registered reasoning append tool")
	}
	RegisterAgentReasoningTools(registry, nil)
	for _, name := range []string{AgentReasoningToolName, AgentReasoningReadToolName} {
		schema, exists := registry.Schema(name)
		if !exists || schema.Capability == nil {
			t.Fatalf("missing opt-in schema for %s: %+v", name, schema)
		}
	}
}

func TestAgentReasoningReadIsNotBlockedByToolLoopGuard(t *testing.T) {
	if got := toolLoopClassFor(AgentReasoningReadToolName, Schema{}, nil); got != toolLoopClassExempt {
		t.Fatalf("long-poll must be repeatable while reasoning is unchanged; got %s", got)
	}
}
