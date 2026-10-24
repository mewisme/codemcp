package shell

import workspacestate "go.mewis.me/codemcp/internal/workspace/state"

func canonicalShellWorkspaceID(value string) bool {
	return workspacestate.ValidateIdentityID(value) == nil
}
