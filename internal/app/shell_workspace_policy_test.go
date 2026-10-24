package app

import (
	"path/filepath"
	"testing"

	"go.mewis.me/codemcp/internal/config"
	shellruntime "go.mewis.me/codemcp/internal/runtime/shell"
)

func TestEffectiveWorkspaceShellConfigsRejectsHostElevation(t *testing.T) {
	global := config.Default().Shell
	global.Workspaces = map[string]config.ShellWorkspaceOverlay{
		"ws_0123456789abcdef": {Execution: config.ShellExecutionConfig{Mode: config.ShellExecutionHost}},
	}
	if _, err := effectiveWorkspaceShellConfigs(global); err == nil {
		t.Fatal("workspace was allowed to elevate a sandbox-only global policy to host")
	}
}

func TestEffectiveWorkspaceShellConfigsPreservesIndependentSnapshots(t *testing.T) {
	global := config.Default().Shell
	global.Workspaces = map[string]config.ShellWorkspaceOverlay{
		"ws_0123456789abcdef": {Environment: config.ShellEnvironmentConfig{Unset: []string{"A_ONLY"}}},
		"ws_fedcba9876543210": {Environment: config.ShellEnvironmentConfig{Unset: []string{"B_ONLY"}}},
	}
	result, err := effectiveWorkspaceShellConfigs(global)
	if err != nil {
		t.Fatal(err)
	}
	if len(result) != 2 || len(result["ws_0123456789abcdef"].Environment.Unset) != 1 || result["ws_0123456789abcdef"].Environment.Unset[0] != "A_ONLY" ||
		len(result["ws_fedcba9876543210"].Environment.Unset) != 1 || result["ws_fedcba9876543210"].Environment.Unset[0] != "B_ONLY" {
		t.Fatalf("workspace policy isolation failed: %#v", result)
	}
	global.Workspaces["ws_0123456789abcdef"] = config.ShellWorkspaceOverlay{}
	if result["ws_0123456789abcdef"].Environment.Unset[0] != "A_ONLY" {
		t.Fatal("workspace effective policy aliased mutable global config")
	}
}

func TestConfiguredWorkspaceShellPoliciesNarrowOperatorHostPermissions(t *testing.T) {
	global := config.Default().Shell
	global.Execution.Mode = config.ShellExecutionHost
	global.Environment.Inherit = config.ShellEnvironmentInheritAll
	root := t.TempDir()
	globalPath := filepath.Join(root, "global")
	workspacePath := filepath.Join(root, "workspace")
	global.Path = []string{globalPath}
	global.Workspaces = map[string]config.ShellWorkspaceOverlay{
		"ws_0123456789abcdef": {
			Path:      []string{workspacePath},
			Execution: config.ShellExecutionConfig{Mode: config.ShellExecutionSandbox},
			Environment: config.ShellEnvironmentConfig{
				Inherit: config.ShellEnvironmentInheritSelected,
				Names:   []string{"PATH"},
			},
		},
	}
	policies, err := configuredWorkspaceShellPolicies(global)
	if err != nil {
		t.Fatal(err)
	}
	policy := policies["ws_0123456789abcdef"]
	if policy.Mode != shellruntime.AgentSandboxModeIsolated ||
		policy.Environment == nil || policy.Environment.Inherit != shellruntime.AgentEnvironmentInheritSelected ||
		len(policy.Environment.Names) != 1 || policy.Environment.Names[0] != "PATH" ||
		len(policy.Path) != 2 || policy.Path[0] != workspacePath || policy.Path[1] != globalPath {
		t.Fatalf("workspace operator trust ceiling was not applied: %#v", policy)
	}
	global.Workspaces["ws_0123456789abcdef"] = config.ShellWorkspaceOverlay{}
	if policy.Mode != shellruntime.AgentSandboxModeIsolated || policy.Path[0] != workspacePath {
		t.Fatal("runtime workspace policy was mutated after its configuration snapshot")
	}
}
