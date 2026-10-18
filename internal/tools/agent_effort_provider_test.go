package tools

import (
	"context"
	"errors"
	"testing"
	"time"

	"go.mewis.me/codemcp/internal/integrations/chatgptweb"
)

type agentEffortFixture struct {
	levels chatgptweb.EffortInventory
	err    error
}

func (fixture agentEffortFixture) EffortLevels(context.Context) (chatgptweb.EffortInventory, error) {
	return fixture.levels, fixture.err
}

func TestAgentEffortLevelsReadsAuthoritativeCachedCapabilities(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	runtime := NewRuntime()
	defer runtime.CompletionHooks.Stop()
	if _, ok := runtime.Registry.Schema(AgentEffortLevelsToolName); !ok {
		t.Fatal("agent_effort_levels tool not registered")
	}
	if _, err := runtime.Registry.Call(context.Background(), AgentEffortLevelsToolName, map[string]any{}); err == nil {
		t.Fatal("missing capability provider must fail")
	}
	want := chatgptweb.EffortInventory{Mode: "slider", Levels: []int{2, 3, 4, 5}, CheckedAt: time.Now().UTC()}
	runtime.SetAgentEffortProvider(agentEffortFixture{levels: want})
	got, err := runtime.agentEffortLevels(context.Background())
	if err != nil || !got.SameLevels(want) {
		t.Fatalf("runtime effort capabilities=%+v err=%v", got, err)
	}
	result, err := runtime.Registry.Call(context.Background(), AgentEffortLevelsToolName, map[string]any{})
	if err != nil || result.IsError {
		t.Fatalf("agent effort tool failed: result=%+v err=%v", result, err)
	}
	runtime.SetAgentEffortProvider(agentEffortFixture{err: errors.New("profile offline")})
	if _, err := runtime.Registry.Call(context.Background(), AgentEffortLevelsToolName, map[string]any{}); err == nil {
		t.Fatal("offline effort capabilities were silently accepted")
	}
}
