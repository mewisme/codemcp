package app

import (
	"fmt"

	"go.mewis.me/codemcp/internal/config"
	shellruntime "go.mewis.me/codemcp/internal/runtime/shell"
	"go.mewis.me/codemcp/internal/shellpolicy"
)

func effectiveWorkspaceShellConfigs(shell config.ShellConfig) (map[string]config.ShellConfig, error) {
	if len(shell.Workspaces) == 0 {
		return nil, nil
	}
	result := make(map[string]config.ShellConfig, len(shell.Workspaces))
	for workspaceID := range shell.Workspaces {
		effective, err := config.EffectiveShellConfigForWorkspace(shell, workspaceID)
		if err != nil {
			return nil, fmt.Errorf("workspace shell policy %q: %w", workspaceID, err)
		}
		effective.Workspaces = nil
		result[workspaceID] = effective
	}
	return result, nil
}

func configuredWorkspaceShellPolicies(shell config.ShellConfig) (map[string]shellruntime.ShellWorkspacePolicy, error) {
	return shellpolicy.WorkspacePolicies(shell)
}
