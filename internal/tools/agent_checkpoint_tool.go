package tools

import (
	"context"
	"encoding/json"
	"errors"

	managedagent "go.mewis.me/codemcp/internal/agent"
)

const AgentCheckpointToolName = "agent_checkpoint"

func RegisterAgentCheckpointTool(registry *Registry, runtime *Runtime) {
	registry.MustRegister(AgentCheckpointToolName, Schema{
		Name: AgentCheckpointToolName, Title: "Checkpoint Managed Agent Progress",
		Description:  "Save a bounded private progress summary for recovery. Only a claimed managed child can write its own checkpoint. Do not include credentials or raw transcripts.",
		InputSchema:  json.RawMessage(`{"type":"object","properties":{"summary":{"type":"string","minLength":1,"maxLength":8192}},"required":["summary"],"additionalProperties":false}`),
		OutputSchema: json.RawMessage(`{"type":"object","properties":{"saved":{"type":"boolean"}},"required":["saved"],"additionalProperties":false}`),
		Annotations:  ToolAnnotations(RiskEdit), Capability: toolCapability(CapabilityDomainAgents),
	}, func(ctx context.Context, args map[string]any) (Result, error) {
		if runtime == nil || runtime.Agents == nil {
			return Result{}, errors.New("managed agent service unavailable")
		}
		summary, err := requiredString(args, "summary")
		if err != nil {
			return Result{}, err
		}
		if err := runtime.Agents.SaveCheckpoint(RuntimeStateIdentity(ctx), summary); err != nil {
			return Result{}, err
		}
		return JSONResult(map[string]bool{"saved": true}), nil
	})
}

var _ = managedagent.MaxCheckpointBytes
