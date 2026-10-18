package tools

import (
	"context"
	"errors"
	"sync"

	"go.mewis.me/codemcp/internal/integrations/chatgptweb"
)

const AgentEffortLevelsToolName = "agent_effort_levels"

type AgentEffortProvider interface {
	EffortLevels(context.Context) (chatgptweb.EffortInventory, error)
}

type agentEffortProviderSlot struct {
	mu       sync.RWMutex
	provider AgentEffortProvider
}

func (runtime *Runtime) SetAgentEffortProvider(provider AgentEffortProvider) {
	if runtime == nil {
		return
	}
	runtime.agentEffort.mu.Lock()
	runtime.agentEffort.provider = provider
	runtime.agentEffort.mu.Unlock()
}

func (runtime *Runtime) agentEffortLevels(ctx context.Context) (chatgptweb.EffortInventory, error) {
	if runtime == nil {
		return chatgptweb.EffortInventory{}, errors.New("agent effort runtime unavailable")
	}
	runtime.agentEffort.mu.RLock()
	provider := runtime.agentEffort.provider
	runtime.agentEffort.mu.RUnlock()
	if provider == nil {
		return chatgptweb.EffortInventory{}, errors.New("ChatGPT Web effort capability provider unavailable")
	}
	return provider.EffortLevels(ctx)
}
