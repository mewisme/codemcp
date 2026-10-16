package app

import (
	"errors"

	"go.mewis.me/codemcp/internal/runtime/statussync"
)

// RuntimeControlStatusScope is used ONLY after the local runtime-control
// bearer has authenticated the calling operator. That bearer already grants
// runtime-wide management authority; this projection does not grant an
// untrusted Desktop/managed-agent claim equivalent rights.
func (a *App) RuntimeControlStatusScope(runID string) (statussync.Scope, error) {
	if a == nil || a.Tools == nil || a.Tools.Workspaces == nil {
		return statussync.Scope{}, errors.New("runtime operator workspace authority unavailable")
	}
	workspaces, err := a.Tools.Workspaces.List()
	if err != nil {
		return statussync.Scope{}, errors.New("runtime operator workspace authority unavailable")
	}
	ids := make([]string, 0, len(workspaces))
	for _, workspace := range workspaces {
		ids = append(ids, workspace.ID)
	}
	return statussync.NewScope(statussync.Grant{
		SubjectKind:   statussync.SubjectRuntimeOperator,
		PrincipalID:   "authenticated_runtime_control_operator",
		RunID:         runID,
		WorkspaceIDs:  ids,
		AllTargets:    true,
		IncludeGlobal: true,
	})
}
