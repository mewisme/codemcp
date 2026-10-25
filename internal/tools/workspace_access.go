package tools

import (
	"context"
	"fmt"
	"strings"
)

type workspaceAccessFailure struct {
	reasonCode string
	message    string
}

func (failure *workspaceAccessFailure) Error() string { return failure.message }

type WorkspaceAccessResolution struct {
	WorkspaceID           string
	SessionAccess         SessionWorkspaceAccessDecision
	SessionWorkspaceCount int
}

func (r *Runtime) ResolveWorkspaceAccess(ctx context.Context, requested string) (WorkspaceAccessResolution, error) {
	requested = strings.TrimSpace(requested)
	bound := strings.TrimSpace(BoundWorkspace(ctx))
	if requested == "" {
		requested = bound
	}
	if requested == "" {
		return WorkspaceAccessResolution{}, &workspaceAccessFailure{reasonCode: "workspace_required", message: "workspace_id is required"}
	}
	if r == nil || r.Workspaces == nil {
		return WorkspaceAccessResolution{}, &workspaceAccessFailure{reasonCode: "workspace_manager_unavailable", message: "workspace manager is unavailable"}
	}

	canonical, err := r.Workspaces.CanonicalID(requested)
	if err != nil {
		return WorkspaceAccessResolution{}, workspaceScopePreflightError(r.Workspaces, requested, err)
	}
	if bound != "" {
		boundCanonical, boundErr := r.Workspaces.CanonicalID(bound)
		if boundErr != nil {
			return WorkspaceAccessResolution{}, boundErr
		}
		if canonical != boundCanonical {
			return WorkspaceAccessResolution{}, &workspaceAccessFailure{reasonCode: "workspace_bound_mismatch", message: fmt.Sprintf("tool call is bound to workspace %s and cannot access workspace %s", boundCanonical, canonical)}
		}
	}

	resolution := WorkspaceAccessResolution{
		WorkspaceID:   canonical,
		SessionAccess: SessionWorkspaceAccessDecision(""),
	}
	if identity := RuntimeStateIdentity(ctx); identity != "" && r.Agents != nil {
		if binding, claimed := r.Agents.SessionBinding(identity); claimed {
			boundCanonical, bindErr := r.Workspaces.CanonicalID(binding.WorkspaceID)
			if bindErr != nil {
				return WorkspaceAccessResolution{}, bindErr
			}
			if !binding.Active {
				return WorkspaceAccessResolution{}, &workspaceAccessFailure{reasonCode: "managed_session_inactive", message: fmt.Sprintf("managed child session for agent %s is no longer active", binding.AgentID)}
			}
			if canonical != boundCanonical {
				return WorkspaceAccessResolution{}, &workspaceAccessFailure{reasonCode: "managed_workspace_mismatch", message: fmt.Sprintf("managed child session for agent %s is bound to workspace %s and cannot access workspace %s", binding.AgentID, boundCanonical, canonical)}
			}
			resolution.WorkspaceID = boundCanonical
			resolution.SessionAccess = SessionWorkspaceAccessClaimed
			resolution.SessionWorkspaceCount = 1
			return resolution, nil
		}
	}
	if sessionID := strings.TrimSpace(MCPSessionID(ctx)); sessionID != "" {
		_, decision, count, accessErr := r.sessionAccessManager().CheckOrGrant(sessionID, canonical)
		resolution.SessionAccess = decision
		resolution.SessionWorkspaceCount = count
		if accessErr != nil {
			return WorkspaceAccessResolution{}, accessErr
		}
	}
	return resolution, nil
}
