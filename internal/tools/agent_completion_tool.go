package tools

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"

	managedagent "go.mewis.me/codemcp/internal/agent"
	agentcompletion "go.mewis.me/codemcp/internal/history/completion"
	plandoc "go.mewis.me/codemcp/internal/plan"
)

const AgentCompleteToolName = "agent_complete"

type AgentCompleteResult struct {
	Record  agentcompletion.Record `json:"record"`
	Created bool                   `json:"created"`
}

type PlanClosureVerifier func(context.Context, plandoc.ExecutionBinding) error

func RegisterAgentCompletionTool(registry *Registry, service *agentcompletion.Service, planExecutions *plandoc.ExecutionManager, managedAgents *managedagent.Manager, tempDirectories *TempDirectoryManager, planWorktreeManagers ...*plandoc.WorktreeManager) {
	registerAgentCompletionTool(registry, service, planExecutions, managedAgents, tempDirectories, nil, nil, nil, nil, planWorktreeManagers...)
}

func RegisterAgentCompletionToolVerified(registry *Registry, service *agentcompletion.Service, planExecutions *plandoc.ExecutionManager, managedAgents *managedagent.Manager, tempDirectories *TempDirectoryManager, verify PlanClosureVerifier, planWorktreeManagers ...*plandoc.WorktreeManager) {
	registerAgentCompletionTool(registry, service, planExecutions, managedAgents, tempDirectories, verify, nil, nil, nil, planWorktreeManagers...)
}

func RegisterAgentCompletionToolWithHandoff(registry *Registry, service *agentcompletion.Service, planExecutions *plandoc.ExecutionManager, managedAgents *managedagent.Manager, tempDirectories *TempDirectoryManager, verify PlanClosureVerifier, terminalGuard func(context.Context, plandoc.ExecutionBinding, string) error, onCompleted func(context.Context, plandoc.ExecutionBinding), onTerminal func(context.Context, plandoc.ExecutionBinding, string), planWorktreeManagers ...*plandoc.WorktreeManager) {
	registerAgentCompletionTool(registry, service, planExecutions, managedAgents, tempDirectories, verify, terminalGuard, onCompleted, onTerminal, planWorktreeManagers...)
}

func registerAgentCompletionTool(registry *Registry, service *agentcompletion.Service, planExecutions *plandoc.ExecutionManager, managedAgents *managedagent.Manager, tempDirectories *TempDirectoryManager, verify PlanClosureVerifier, terminalGuard func(context.Context, plandoc.ExecutionBinding, string) error, onCompleted func(context.Context, plandoc.ExecutionBinding), onTerminal func(context.Context, plandoc.ExecutionBinding, string), planWorktreeManagers ...*plandoc.WorktreeManager) {
	if registry == nil {
		return
	}
	annotations := ToolAnnotations(RiskEdit)
	annotations["idempotentHint"] = true
	registry.MustRegister(AgentCompleteToolName, Schema{
		Name:         AgentCompleteToolName,
		Title:        "Complete Agent Work",
		Description:  "Signal that Agent work for one workspace reached a terminal state. Call this only after verification and, when available in the current tool profile, make it the final CodeMCP tool call immediately before the final user response. Claimed managed child agents should supply result_markdown with their complete intended final answer as verbatim Markdown; it is the canonical result, preferred over ChatGPT Copy and DOM plaintext, with no application-level size limit. The final assistant message may briefly confirm completion instead of repeating the entire result. This field is only accepted from a trusted claimed managed child. Keep summary short: it is metadata, not the Markdown result. For a trusted plan execution binding, completed is accepted only after canonical phase progress is persisted and verified. V1 uses its canonical checklist and matching embedded ordered phase; V2 uses derived task and phase acceptance state with a current canonical revision check. Persist progress using create_plan mode=update before agent_complete(status=completed); stale V2 revisions are rejected. Use partial, blocked, or cancelled when work remains incomplete; those outcomes release the ephemeral plan binding without marking progress. This records completion state but does not close the MCP transport or model process.",
		InputSchema:  json.RawMessage(`{"type":"object","properties":{"workspace_id":{"type":"string","minLength":1},"status":{"type":"string","enum":["completed","partial","blocked","cancelled"]},"title":{"type":"string","minLength":1,"maxLength":120},"summary":{"type":"string","maxLength":2000},"result_markdown":{"type":"string","description":"Full intended final Markdown for a claimed managed child. Preserved verbatim, without an application-level size cap."}},"required":["workspace_id","status","title"],"additionalProperties":false}`),
		OutputSchema: json.RawMessage(`{"type":"object","properties":{"record":{"type":"object","properties":{"id":{"type":"string"},"sequence":{"type":"integer","minimum":1},"agent_id":{"type":"string","pattern":"^[0-9a-f]{16}$"},"workspace_id":{"type":"string"},"status":{"type":"string","enum":["completed","partial","blocked","cancelled"]},"title":{"type":"string"},"summary":{"type":"string"},"source":{"type":"string"},"supersedes_id":{"type":"string"},"created_at":{"type":"string","format":"date-time"}},"required":["id","sequence","agent_id","workspace_id","status","title","created_at"],"additionalProperties":false},"created":{"type":"boolean"}},"required":["record","created"],"additionalProperties":false}`),
		Annotations:  annotations,
		Capability:   toolCapability(CapabilityDomainAgents),
	}, func(ctx context.Context, args map[string]any) (Result, error) {
		if service == nil {
			return Result{}, errors.New("agent completion service is unavailable")
		}
		for key := range args {
			switch key {
			case "workspace_id", "status", "title", "summary", "result_markdown":
			default:
				return Result{}, errors.New("unsupported agent completion argument")
			}
		}
		workspaceID, err := requiredString(args, "workspace_id")
		if err != nil {
			return Result{}, err
		}
		status, err := requiredString(args, "status")
		if err != nil {
			return Result{}, err
		}
		title, err := requiredString(args, "title")
		if err != nil {
			return Result{}, err
		}
		summary, err := optionalString(args, "summary")
		if err != nil {
			return Result{}, err
		}
		resultMarkdown, err := optionalString(args, "result_markdown")
		if err != nil {
			return Result{}, err
		}
		_, markdownSupplied := args["result_markdown"]
		if markdownSupplied && strings.TrimSpace(resultMarkdown) == "" {
			return Result{}, errors.New("result_markdown must contain nonempty Markdown")
		}
		correlation := AgentCompletionCorrelationFromContext(ctx)
		if correlation.AgentID == "" || correlation.Source == "" {
			return Result{}, errors.New("agent completion requires trusted runtime correlation")
		}
		completionStatus := agentcompletion.Status(status)
		var managedBinding managedagent.ClaimBinding
		managedBound := false
		canonicalRetry := false
		var managedEvent *managedagent.CompletionEvent
		if managedAgents != nil {
			identity := RuntimeStateIdentity(ctx)
			if identity != "" {
				managedBinding, managedBound = managedAgents.SessionBinding(identity)
				if managedBound && !managedBinding.Active {
					terminal, stateErr := managedCompletionState(completionStatus)
					if stateErr != nil || resultMarkdown == "" || managedBinding.WorkspaceID != workspaceID {
						return Result{}, managedagent.ErrClaimRejected
					}
					candidate := managedagent.CompletionEvent{AgentID: managedBinding.AgentID, WorkspaceID: workspaceID, Status: terminal, AttemptGeneration: managedBinding.AttemptGeneration, ResultMarkdown: resultMarkdown, Title: title, Summary: summary}
					if !managedAgents.IsIdempotentCanonicalCompletion(candidate) || !canonicalCompletionMetadataMatches(service, correlation.AgentID, candidate) {
						return Result{}, managedagent.ErrClaimRejected
					}
					canonicalRetry = true
				}
				if managedBound && managedBinding.Active && managedBinding.WorkspaceID != workspaceID {
					return Result{}, errors.New("claimed managed agent completion workspace mismatch")
				}
			}
		}
		if managedBound && (managedBinding.Active || canonicalRetry) {
			terminal, stateErr := managedCompletionState(completionStatus)
			if stateErr != nil {
				return Result{}, stateErr
			}
			event := managedagent.CompletionEvent{AgentID: managedBinding.AgentID, WorkspaceID: workspaceID, Status: terminal, AttemptGeneration: managedBinding.AttemptGeneration, ResultMarkdown: resultMarkdown, Title: title, Summary: summary}
			managedEvent = &event
		}
		if markdownSupplied && managedEvent == nil {
			return Result{}, errors.New("result_markdown requires a trusted claimed managed agent")
		}
		sessionKey := planExecutionSessionKey(ctx)
		var planWorktrees *plandoc.WorktreeManager
		if len(planWorktreeManagers) > 0 {
			planWorktrees = planWorktreeManagers[0]
		}
		worktreeID := ""
		worktreeScoped := false
		if planWorktrees != nil {
			if binding, ok := planWorktrees.Lookup(sessionKey, workspaceID); ok {
				worktreeID = binding.WorktreeID
				worktreeScoped = true
			}
		}
		var acceptedPhase plandoc.ExecutionBinding
		var acceptedPhaseFound bool
		var terminalBinding plandoc.ExecutionBinding
		var terminalBindingFound bool
		if planExecutions != nil {
			binding, ok := planExecutions.Lookup(sessionKey, workspaceID)
			if worktreeScoped {
				binding, ok = planExecutions.LookupWorktree(sessionKey, workspaceID, worktreeID)
			}
			if ok {
				terminalBinding, terminalBindingFound = binding, true
				if err := planExecutions.AssertTerminalReleaseReady(sessionKey, workspaceID, binding.WorktreeID); err != nil {
					return Result{}, err
				}
			}
			if ok && terminalGuard != nil {
				if err := terminalGuard(ctx, binding, string(completionStatus)); err != nil {
					return Result{}, err
				}
			}
			if ok && completionStatus == agentcompletion.StatusCompleted {
				acceptedPhase = binding
				acceptedPhaseFound = true
				if !binding.Closed {
					return Result{}, fmt.Errorf("plan %q phase %s (%s) is not persisted as completed; update the canonical plan with create_plan mode=update before agent_complete(status=completed)", binding.PlanName, binding.Phase.ID, binding.Phase.Title)
				}
				if binding.SchemaVersion == plandoc.V2SchemaVersion {
					if verify == nil {
						return Result{}, errors.New("V2 canonical phase completion verifier is unavailable")
					}
					if err := verify(ctx, binding); err != nil {
						return Result{}, fmt.Errorf("V2 canonical phase closure failed verification: %w", err)
					}
				}
			}
		}
		if tempDirectories != nil {
			if err := tempDirectories.CleanupAgent(workspaceID, correlation.AgentID); err != nil {
				return Result{}, fmt.Errorf("clean agent temporary directories before completion: %w", err)
			}
		}
		acceptOptions := agentcompletion.AcceptOptions{}
		if managedBound {
			acceptOptions.SkipHooks = map[string]bool{"notification": true}
			acceptOptions.SuppressLiveDelivery = true
		}
		var record agentcompletion.Record
		var created bool
		persist := func() error {
			var persistErr error
			record, created, persistErr = service.AcceptWithOptions(
				agentcompletion.Identity{AgentID: correlation.AgentID, Source: correlation.Source},
				agentcompletion.Input{
					WorkspaceID: workspaceID,
					Status:      completionStatus,
					Title:       title,
					Summary:     summary,
				},
				acceptOptions,
			)
			return persistErr
		}
		if managedEvent != nil {
			if err := managedAgents.CommitAcceptedCompletion(*managedEvent, persist); err != nil {
				return Result{}, fmt.Errorf("managed-agent completion acceptance failed: %w", err)
			}
		} else if err := persist(); err != nil {
			return Result{}, err
		}
		if planExecutions != nil && terminalBindingFound {
			released := false
			if worktreeScoped {
				released = planExecutions.ReleaseWorktree(sessionKey, workspaceID, worktreeID)
			} else {
				released = planExecutions.Release(sessionKey, workspaceID)
			}
			if !released {
				return Result{}, errors.New("terminal acceptance persisted but worktree lease could not be released; operator reconciliation required")
			}
		}
		if acceptedPhaseFound && created && onCompleted != nil {
			onCompleted(ctx, acceptedPhase)
		}
		if terminalBindingFound && created && onTerminal != nil {
			onTerminal(ctx, terminalBinding, string(completionStatus))
		}
		return JSONResult(AgentCompleteResult{Record: record, Created: created}), nil
	})
}

func canonicalCompletionMetadataMatches(service *agentcompletion.Service, historyAgentID string, event managedagent.CompletionEvent) bool {
	if service == nil {
		return false
	}
	record, found, err := service.Current(historyAgentID, event.WorkspaceID)
	return err == nil && found && record.Status == agentcompletion.Status(event.Status) &&
		record.Title == strings.TrimSpace(event.Title) && record.Summary == strings.TrimSpace(event.Summary)
}

func managedCompletionState(status agentcompletion.Status) (managedagent.State, error) {
	switch status {
	case agentcompletion.StatusCompleted:
		return managedagent.StateCompleted, nil
	case agentcompletion.StatusPartial:
		return managedagent.StatePartial, nil
	case agentcompletion.StatusBlocked:
		return managedagent.StateBlocked, nil
	case agentcompletion.StatusCancelled:
		return managedagent.StateCancelled, nil
	default:
		return "", fmt.Errorf("unsupported accepted completion status %q", status)
	}
}
