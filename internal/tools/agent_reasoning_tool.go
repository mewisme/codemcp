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
const sessionReasoningEntrySchema = `{"type":"object","properties":{"scope":{"const":"session"},"source":{"type":"string"},"content":{"type":"string"},"sequence":{"type":"integer","minimum":1},"time":{"type":"string","format":"date-time"}},"required":["scope","source","content","sequence","time"],"additionalProperties":false}`
const sessionReasoningPageSchema = `{"type":"object","properties":{"scope":{"const":"session"},"entries":{"type":"array","items":` + sessionReasoningEntrySchema + `},"latest_sequence":{"type":"integer","minimum":0},"oldest_sequence":{"type":"integer","minimum":0},"history_complete":{"type":"boolean"},"terminal":{"const":false}},"required":["scope","entries","latest_sequence","history_complete","terminal"],"additionalProperties":false}`
const reasoningPageSchema = `{"type":"object","properties":{"entries":{"type":"array","items":` + reasoningEntrySchema + `},"latest_sequence":{"type":"integer","minimum":0},"oldest_sequence":{"type":"integer","minimum":0},"history_complete":{"type":"boolean"},"terminal":{"type":"boolean"}},"required":["entries","latest_sequence","history_complete","terminal"],"additionalProperties":false}`

// RegisterAgentReasoningTools is opt-in; the runtime bootstrap owns registration.
func RegisterAgentReasoningTools(registry *Registry, runtime *Runtime) {
	if registry == nil {
		return
	}
	registry.MustRegister(AgentReasoningToolName, Schema{
		Name:         AgentReasoningToolName,
		Title:        "Publish Agent Intermediate Response",
		Description:  "Publish a substantive user-facing intermediate response for any agent session (primary or managed child). Explain verified findings, decisions, next steps or blockers. Never include secrets or private chain-of-thought. Trusted session identity or managed claim is resolved by the server.",
		InputSchema:  json.RawMessage(`{"type":"object","properties":{"content":{"type":"string","minLength":1,"maxLength":8192}},"required":["content"],"additionalProperties":false}`),
		OutputSchema: json.RawMessage(`{"type":"object","properties":{"scope":{"type":"string"},"source":{"type":"string"},"agent_id":{"type":"string"},"attempt_generation":{"type":"integer","minimum":1},"turn":{"type":"integer","minimum":0},"sequence":{"type":"integer","minimum":1},"time":{"type":"string","format":"date-time"}},"required":["scope","source","sequence","time"],"additionalProperties":false}`),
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
		identity := RuntimeStateIdentity(ctx)
		if identity == "" {
			return Result{}, errors.New("agent reasoning requires a trusted session identity")
		}
		if binding, claimed := runtime.Agents.SessionBinding(identity); claimed {
			if !binding.Active {
				return Result{}, managedagent.ErrClaimRejected
			}
			value, err := runtime.Agents.PublishClaimedReasoning(identity, content)
			if err != nil {
				return Result{}, err
			}
			return JSONResult(struct {
				Scope             string          `json:"scope"`
				Source            string          `json:"source"`
				AgentID           managedagent.ID `json:"agent_id"`
				AttemptGeneration uint64          `json:"attempt_generation"`
				Turn              uint64          `json:"turn"`
				Sequence          uint64          `json:"sequence"`
				Time              time.Time       `json:"time"`
			}{"managed", value.Source, value.AgentID, value.AttemptGeneration, value.Turn, value.Sequence, value.Time}), nil
		}
		if runtime.SessionReasoning == nil {
			return Result{}, errors.New("session reasoning service is unavailable")
		}
		value, err := runtime.SessionReasoning.append(RuntimeStateKey(ctx), content)
		if err != nil {
			return Result{}, err
		}
		return JSONResult(struct {
			Scope    string    `json:"scope"`
			Source   string    `json:"source"`
			Sequence uint64    `json:"sequence"`
			Time     time.Time `json:"time"`
		}{value.Scope, value.Source, value.Sequence, value.Time}), nil
	})
	registry.MustRegister(AgentReasoningReadToolName, Schema{
		Name:         AgentReasoningReadToolName,
		Title:        "Read Agent Intermediate Responses",
		Description:  "Read current caller session reasoning by omitting agent_id, or read a managed agent owned by your controller by supplying agent_id. Supports bounded incremental reads; no caller-supplied session identity.",
		InputSchema:  json.RawMessage(`{"type":"object","properties":{"agent_id":{"type":"string","pattern":"^agent_[0-9a-f]{16}$"},"after_sequence":{"type":"integer","minimum":0},"timeout_ms":{"type":"integer","minimum":0,"maximum":10000}},"additionalProperties":false}`),
		OutputSchema: json.RawMessage(`{"oneOf":[` + reasoningPageSchema + `,` + sessionReasoningPageSchema + `]}`),
		Annotations:  ToolAnnotations(RiskRead),
		Capability:   toolCapability(CapabilityDomainAgents),
	}, func(ctx context.Context, args map[string]any) (Result, error) {
		for key := range args {
			if key != "agent_id" && key != "after_sequence" && key != "timeout_ms" {
				return Result{}, errors.New("unsupported reasoning read argument")
			}
		}
		cursor, err := optionalInt64(args, "after_sequence", 0, 0, math.MaxInt64)
		if err != nil {
			return Result{}, err
		}
		timeoutMS, err := optionalInt(args, "timeout_ms", 0, 0, int(managedagent.MaxWaitDuration/time.Millisecond))
		if err != nil {
			return Result{}, err
		}
		if _, specified := args["agent_id"]; !specified {
			identity := RuntimeStateIdentity(ctx)
			if identity == "" {
				return Result{}, errors.New("agent reasoning requires a trusted session identity")
			}
			if runtime == nil || runtime.Agents == nil || runtime.SessionReasoning == nil {
				return Result{}, errors.New("session reasoning service is unavailable")
			}
			if _, claimed := runtime.Agents.SessionBinding(identity); claimed {
				return Result{}, errors.New("managed agents must use their owning controller to read reasoning")
			}
			page, err := runtime.SessionReasoning.read(ctx, RuntimeStateKey(ctx), uint64(cursor), time.Duration(timeoutMS)*time.Millisecond)
			if err != nil {
				return Result{}, err
			}
			return JSONResult(page), nil
		}
		controller, err := managedAgentMCPController(ctx, runtime, false)
		if err != nil {
			return Result{}, err
		}
		id, err := requiredManagedAgentID(args)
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
