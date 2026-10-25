package tools

import (
	"context"
	"encoding/json"
	"errors"
	"math"
	"time"

	managedagent "go.mewis.me/codemcp/internal/agent"
)

const (
	AgentReasoningToolName     = "agent_reasoning"
	AgentReasoningReadToolName = "agent_reasoning_read"
)

const reasoningEntrySchema = `{"type":"object","properties":{"source":{"type":"string"},"content":{"type":"string"},"agent_id":{"type":"string","pattern":"^agent_[0-9a-f]{16}$"},"attempt_generation":{"type":"integer","minimum":1},"turn":{"type":"integer","minimum":0},"sequence":{"type":"integer","minimum":1},"time":{"type":"string","format":"date-time"}},"required":["source","content","agent_id","attempt_generation","turn","sequence","time"],"additionalProperties":false}`
const reasoningPageSchema = `{"type":"object","properties":{"entries":{"type":"array","items":` + reasoningEntrySchema + `},"latest_sequence":{"type":"integer","minimum":0},"oldest_sequence":{"type":"integer","minimum":0},"history_complete":{"type":"boolean"},"terminal":{"type":"boolean"}},"required":["entries","latest_sequence","history_complete","terminal"],"additionalProperties":false}`

// RegisterAgentReasoningTools is opt-in; the runtime bootstrap owns registration.
func RegisterAgentReasoningTools(registry *Registry, runtime *Runtime) {
	if registry == nil {
		return
	}
	registry.MustRegister(AgentReasoningToolName, Schema{
		Name:         AgentReasoningToolName,
		Title:        "Append Managed Agent Reasoning",
		Description:  "Append one bounded private reasoning chunk for the current claimed managed child. Claim identity determines the agent and attempt; do not include secrets.",
		InputSchema:  json.RawMessage(`{"type":"object","properties":{"content":{"type":"string","minLength":1,"maxLength":8192}},"required":["content"],"additionalProperties":false}`),
		OutputSchema: json.RawMessage(`{"type":"object","properties":{"source":{"type":"string"},"agent_id":{"type":"string"},"attempt_generation":{"type":"integer","minimum":1},"turn":{"type":"integer","minimum":0},"sequence":{"type":"integer","minimum":1},"time":{"type":"string","format":"date-time"}},"required":["source","agent_id","attempt_generation","turn","sequence","time"],"additionalProperties":false}`),
		Annotations:  ToolAnnotations(RiskEdit),
		Capability:   toolCapability(CapabilityDomainAgents),
	}, func(ctx context.Context, args map[string]any) (Result, error) {
		if runtime == nil || runtime.Agents == nil {
			return Result{}, errors.New("managed agent service is unavailable")
		}
		for key := range args {
			if key != "content" {
				return Result{}, errors.New("unsupported reasoning argument")
			}
		}
		content, err := requiredString(args, "content")
		if err != nil {
			return Result{}, err
		}
		value, err := runtime.Agents.PublishClaimedReasoning(RuntimeStateIdentity(ctx), content)
		if err != nil {
			return Result{}, err
		}
		// Do not echo the private body back through generic tool responses.
		return JSONResult(struct {
			Source            string          `json:"source"`
			AgentID           managedagent.ID `json:"agent_id"`
			AttemptGeneration uint64          `json:"attempt_generation"`
			Turn              uint64          `json:"turn"`
			Sequence          uint64          `json:"sequence"`
			Time              time.Time       `json:"time"`
		}{value.Source, value.AgentID, value.AttemptGeneration, value.Turn, value.Sequence, value.Time}), nil
	})
	registry.MustRegister(AgentReasoningReadToolName, Schema{
		Name:         AgentReasoningReadToolName,
		Title:        "Read Managed Agent Reasoning",
		Description:  "Read private intermediate reasoning responses for an owned managed agent. Use after_sequence and optional timeout_ms (up to 10000) to receive new responses without repeated polling. Signals when retention truncated older responses. Not available to claimed children or unrelated sessions.",
		InputSchema:  json.RawMessage(`{"type":"object","properties":{"agent_id":{"type":"string","pattern":"^agent_[0-9a-f]{16}$"},"after_sequence":{"type":"integer","minimum":0},"timeout_ms":{"type":"integer","minimum":0,"maximum":10000}},"required":["agent_id"],"additionalProperties":false}`),
		OutputSchema: json.RawMessage(reasoningPageSchema),
		Annotations:  ToolAnnotations(RiskRead),
		Capability:   toolCapability(CapabilityDomainAgents),
	}, func(ctx context.Context, args map[string]any) (Result, error) {
		for key := range args {
			if key != "agent_id" && key != "after_sequence" && key != "timeout_ms" {
				return Result{}, errors.New("unsupported reasoning read argument")
			}
		}
		controller, err := managedAgentMCPController(ctx, runtime, false)
		if err != nil {
			return Result{}, err
		}
		id, err := requiredManagedAgentID(args)
		if err != nil {
			return Result{}, err
		}
		cursor, err := optionalInt64(args, "after_sequence", 0, 0, math.MaxInt64)
		if err != nil {
			return Result{}, err
		}
		timeoutMS, err := optionalInt(args, "timeout_ms", 0, 0, int(managedagent.MaxWaitDuration/time.Millisecond))
		if err != nil {
			return Result{}, err
		}
		values, err := runtime.Agents.ReasoningRead(ctx, controller, id, uint64(cursor), time.Duration(timeoutMS)*time.Millisecond)
		if err != nil {
			return Result{}, err
		}
		return JSONResult(values), nil
	})
}
