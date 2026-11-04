package tools

import (
	"encoding/json"
	"strings"
	"testing"
)

func TestManagedAgentToolSchemasAreStrictAndBounded(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	runtime := NewRuntime()
	defer runtime.CompletionHooks.Stop()
	for _, name := range []string{AgentSpawnToolName, AgentListToolName, AgentWaitToolName, AgentSendToolName, AgentCancelToolName} {
		schema, ok := runtime.Registry.Schema(name)
		if !ok {
			t.Fatalf("%s schema missing", name)
		}
		if !strings.Contains(string(schema.InputSchema), `"additionalProperties":false`) {
			t.Fatalf("%s input schema is not strict: %s", name, schema.InputSchema)
		}
	}
	wait, _ := runtime.Registry.Schema(AgentWaitToolName)
	if !strings.Contains(string(wait.InputSchema), `"maximum":10000`) {
		t.Fatalf("agent_wait is not bounded to 10 seconds: %s", wait.InputSchema)
	}
	spawn, _ := runtime.Registry.Schema(AgentSpawnToolName)
	spawnSchema := string(spawn.InputSchema)
	var definition struct {
		Properties map[string]json.RawMessage `json:"properties"`
	}
	if err := json.Unmarshal(spawn.InputSchema, &definition); err != nil {
		t.Fatal(err)
	}
	if string(definition.Properties["effort"]) != `{"type":"string","enum":["auto","low","medium","high"]}` {
		t.Fatalf("agent_spawn effort enum unexpected: %s", definition.Properties["effort"])
	}
	if string(definition.Properties["connector_name"]) != `{"type":"string","maxLength":128}` {
		t.Fatalf("agent_spawn optional connector_name is missing or unbounded: %s", definition.Properties["connector_name"])
	}
	for _, forbidden := range []string{"owner", "controller", "session_id", "parent_id", "depth"} {
		if strings.Contains(spawnSchema, forbidden) {
			t.Fatalf("agent_spawn exposes trusted orchestration field %q: %s", forbidden, spawnSchema)
		}
	}
}

func TestManagedAgentSnapshotSchemaPublishesGenerationAndProviderLiveness(t *testing.T) {
	var schema struct {
		Properties map[string]json.RawMessage `json:"properties"`
	}
	if err := json.Unmarshal([]byte(managedAgentSnapshotSchema), &schema); err != nil {
		t.Fatal(err)
	}
	for _, key := range []string{
		"attempt_generation", "attempt_started_at", "claimed_at",
		"last_activity_at", "inflight_tool_calls", "provider_active",
		"provider_observed_at", "provider_progress_at", "recovery_state", "recovery_reason",
	} {
		if len(schema.Properties[key]) == 0 {
			t.Errorf("agent snapshot output schema missing %s", key)
		}
	}
}

func TestManagedAgentSpawnDescriptionStaysConciseAndAlignedWithFanout(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	runtime := NewRuntime()
	defer runtime.CompletionHooks.Stop()
	spawn, ok := runtime.Registry.Schema(AgentSpawnToolName)
	if !ok {
		t.Fatal("agent_spawn schema missing")
	}
	for _, expected := range []string{"independent work", "positive payoff", "specialization", "independent review", "trivial work", "immediate dependencies", "conflicting mutation", "self-contained"} {
		if !strings.Contains(spawn.Description, expected) {
			t.Fatalf("agent_spawn description missing %q: %s", expected, spawn.Description)
		}
	}
	for _, detailed := range []string{"agent_wait", "agent_send", "agent_cancel", "agent_claim", "project_context", "Deduplicate overlapping findings"} {
		if strings.Contains(spawn.Description, detailed) {
			t.Fatalf("agent_spawn description duplicated Fanout policy %q: %s", detailed, spawn.Description)
		}
	}
	if len(spawn.Description) > 600 {
		t.Fatalf("agent_spawn description grew into a second policy document: %d bytes", len(spawn.Description))
	}
}

func TestManagedAgentObservabilityRedactsPromptAndMessageBodies(t *testing.T) {
	prompt := "highly-sensitive-delegation-prompt"
	message := "highly-sensitive-follow-up"
	spawn := observableToolArguments(AgentSpawnToolName, map[string]any{
		"workspace_id": "ws_test", "backend": "test", "model": "m", "prompt": prompt,
	})
	send := observableToolArguments(AgentSendToolName, map[string]any{
		"agent_id": "agent_0123456789abcdef", "message": message,
	})
	data, err := json.Marshal([]any{spawn, send})
	if err != nil {
		t.Fatal(err)
	}
	text := string(data)
	for _, secret := range []string{prompt, message} {
		if strings.Contains(text, secret) {
			t.Fatalf("managed-agent observability leaked body %q: %s", secret, text)
		}
	}
	for _, expected := range []string{"prompt_bytes", "message_bytes", "workspace_id", "agent_id"} {
		if !strings.Contains(text, expected) {
			t.Fatalf("managed-agent observability missing %q: %s", expected, text)
		}
	}
}
