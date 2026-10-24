package shellpolicy

import (
	"fmt"

	"go.mewis.me/codemcp/internal/config"
	shellruntime "go.mewis.me/codemcp/internal/runtime/shell"
	"go.mewis.me/codemcp/internal/tools"
)

type Snapshot struct {
	Mode        shellruntime.AgentSandboxMode
	Environment *shellruntime.AgentSandboxEnvironmentPolicy
	Workspaces  map[string]shellruntime.ShellWorkspacePolicy
	Path        []string
}

func ExecutionMode(shell config.ShellConfig) shellruntime.AgentSandboxMode {
	if shell.Effective().Execution.Mode == config.ShellExecutionHost {
		return shellruntime.AgentSandboxModeHost
	}
	return shellruntime.AgentSandboxModeIsolated
}

func EnvironmentPolicy(shell config.ShellConfig) *shellruntime.AgentSandboxEnvironmentPolicy {
	env := shell.Environment
	if env.Inherit == "" && len(env.Names) == 0 && len(env.Set) == 0 &&
		len(env.Unset) == 0 && len(env.PathPrepend) == 0 && len(env.PathAppend) == 0 {
		return nil
	}
	var set map[string]string
	if env.Set != nil {
		set = make(map[string]string, len(env.Set))
		for name, value := range env.Set {
			set[name] = value
		}
	}
	return &shellruntime.AgentSandboxEnvironmentPolicy{
		Inherit:     shellruntime.AgentEnvironmentInheritance(env.Inherit),
		Names:       append([]string(nil), env.Names...),
		Set:         set,
		Unset:       append([]string(nil), env.Unset...),
		PathPrepend: append([]string(nil), env.PathPrepend...),
		PathAppend:  append([]string(nil), env.PathAppend...),
	}
}

func WorkspacePolicies(shell config.ShellConfig) (map[string]shellruntime.ShellWorkspacePolicy, error) {
	if err := config.ValidateShellConfig(shell); err != nil {
		return nil, err
	}
	if len(shell.Workspaces) == 0 {
		return nil, nil
	}
	result := make(map[string]shellruntime.ShellWorkspacePolicy, len(shell.Workspaces))
	for workspaceID := range shell.Workspaces {
		effective, err := config.EffectiveShellConfigForWorkspace(shell, workspaceID)
		if err != nil {
			return nil, fmt.Errorf("resolve shell policy for %q: %w", workspaceID, err)
		}
		result[workspaceID] = shellruntime.ShellWorkspacePolicy{
			Mode:        ExecutionMode(effective),
			Environment: EnvironmentPolicy(effective),
			Path:        append([]string(nil), effective.Path...),
		}
	}
	return result, nil
}

func Resolve(shell config.ShellConfig) (Snapshot, error) {
	policies, err := WorkspacePolicies(shell)
	if err != nil {
		return Snapshot{}, err
	}
	return Snapshot{
		Mode:        ExecutionMode(shell),
		Environment: EnvironmentPolicy(shell),
		Workspaces:  policies,
		Path:        append([]string(nil), shell.Path...),
	}, nil
}

func Apply(runtime *tools.Runtime, shell config.ShellConfig) error {
	if runtime == nil {
		return fmt.Errorf("shell tool runtime is unavailable")
	}
	policy, err := Resolve(shell)
	if err != nil {
		return err
	}
	return runtime.ApplyShellPolicySnapshot(policy.Mode, policy.Environment, policy.Workspaces, policy.Path)
}
