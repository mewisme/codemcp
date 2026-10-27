package tools

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"

	managedagent "go.mewis.me/codemcp/internal/agent"
)

const AgentClaimToolName = "agent_claim"

type AgentClaimResult struct {
	AgentID           managedagent.ID        `json:"agent_id"`
	WorkspaceID       string                 `json:"workspace_id"`
	Backend           managedagent.BackendID `json:"backend"`
	Claimed           bool                   `json:"claimed"`
	AttemptGeneration uint64                 `json:"attempt_generation,omitempty"`
}

func RegisterAgentClaimTool(registry *Registry, runtime *Runtime) {
	if registry == nil {
		return
	}
	annotations := ToolAnnotations(RiskEdit)
	annotations["idempotentHint"] = false
	registry.MustRegister(AgentClaimToolName, Schema{
		Name:         AgentClaimToolName,
		Title:        "Claim Managed Agent Session",
		Description:  "Bind the current trusted controller identity to one pre-authorized managed child agent. This is a single-use bootstrap capability. The claim determines the exact workspace; workspace authority is never taken from prompt text or caller-supplied workspace arguments.",
		InputSchema:  json.RawMessage(`{"type":"object","properties":{"agent_id":{"type":"string","pattern":"^agent_[0-9a-f]{16}$"},"token":{"type":"string","minLength":40,"maxLength":80}},"required":["agent_id","token"],"additionalProperties":false}`),
		OutputSchema: json.RawMessage(`{"type":"object","properties":{"agent_id":{"type":"string","pattern":"^agent_[0-9a-f]{16}$"},"workspace_id":{"type":"string"},"backend":{"type":"string"},"claimed":{"type":"boolean"},"attempt_generation":{"type":"integer","minimum":1}},"required":["agent_id","workspace_id","backend","claimed"],"additionalProperties":false}`),
		Annotations:  annotations,
		Capability:   toolCapability(CapabilityDomainAgents),
	}, func(ctx context.Context, args map[string]any) (Result, error) {
		if runtime == nil || runtime.Agents == nil {
			return Result{}, errors.New("managed agent service is unavailable")
		}
		for key := range args {
			switch key {
			case "agent_id", "token":
			default:
				return Result{}, fmt.Errorf("unsupported managed agent claim argument: %w", managedagent.NewClaimFailure(managedagent.ClaimFailureInvalidArguments, 0))
			}
		}
		agentID, err := requiredString(args, "agent_id")
		if err != nil {
			return Result{}, fmt.Errorf("%v: %w", err, managedagent.NewClaimFailure(managedagent.ClaimFailureInvalidArguments, 0))
		}
		token, err := requiredString(args, "token")
		if err != nil {
			return Result{}, fmt.Errorf("%v: %w", err, managedagent.NewClaimFailure(managedagent.ClaimFailureMissingCredential, 0))
		}
		if len(token) < 40 || len(token) > 80 {
			return Result{}, fmt.Errorf("managed agent claim token has invalid length: %w", managedagent.NewClaimFailure(managedagent.ClaimFailureInvalidArguments, 0))
		}
		identity := RuntimeStateIdentity(ctx)
		if identity == "" {
			return Result{}, fmt.Errorf("managed agent claim requires trusted controller identity: %w", managedagent.NewClaimFailure(managedagent.ClaimFailureMissingIdentity, 0))
		}
		binding, err := runtime.Agents.ConsumeClaim(managedagent.ID(agentID), token, identity)
		if err != nil {
			return Result{}, err
		}
		if runtime.PlanExecutions != nil {
			if err := runtime.PlanExecutions.BindManagedSession(RuntimeStateKey(ctx), string(binding.AgentID), binding.AttemptGeneration); err != nil {
				return Result{}, err
			}
		}
		// Any ordinary transport-session grants are discarded once this controller
		// becomes a managed child. Future workspace access is exact-bound.
		if sessionID := strings.TrimSpace(MCPSessionID(ctx)); sessionID != "" {
			runtime.sessionAccessManager().Delete(sessionID)
		}
		return JSONResult(AgentClaimResult{
			AgentID: binding.AgentID, WorkspaceID: binding.WorkspaceID,
			Backend: binding.Backend, Claimed: true, AttemptGeneration: binding.AttemptGeneration,
		}), nil
	})
}
