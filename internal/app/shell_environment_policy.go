package app

import (
	"go.mewis.me/codemcp/internal/config"
	shellruntime "go.mewis.me/codemcp/internal/runtime/shell"
	"go.mewis.me/codemcp/internal/shellpolicy"
)

func configuredShellEnvironmentPolicy(shell config.ShellConfig) *shellruntime.AgentSandboxEnvironmentPolicy {
	return shellpolicy.EnvironmentPolicy(shell)
}

func shellExecutionMode(shell config.ShellConfig) shellruntime.AgentSandboxMode {
	return shellpolicy.ExecutionMode(shell)
}
