package shellpolicy

import (
	"path/filepath"
	"testing"

	"go.mewis.me/codemcp/internal/config"
	shellruntime "go.mewis.me/codemcp/internal/runtime/shell"
)

func TestResolveShellPolicyPreservesRestrictedLegacyDefault(t *testing.T) {
	snapshot, err := Resolve(config.Default().Shell)
	if err != nil {
		t.Fatal(err)
	}
	if snapshot.Mode != shellruntime.AgentSandboxModeIsolated || snapshot.Environment != nil || len(snapshot.Workspaces) != 0 {
		t.Fatalf("default shell config unexpectedly widened managed agent permissions: %#v", snapshot)
	}
}

func TestResolveShellPolicyCarriesTrustedWorkspaceOverrides(t *testing.T) {
	shell := config.Default().Shell
	shell.Execution.Mode = config.ShellExecutionHost
	shell.Environment.Inherit = config.ShellEnvironmentInheritAll
	globalPath := filepath.Join(t.TempDir(), "global-tools")
	workspacePath := filepath.Join(t.TempDir(), "workspace-tools")
	shell.Path = []string{globalPath}
	shell.Workspaces = map[string]config.ShellWorkspaceOverlay{
		"ws_test": {
			Execution: config.ShellExecutionConfig{Mode: config.ShellExecutionSandbox},
			Environment: config.ShellEnvironmentConfig{
				Inherit: config.ShellEnvironmentInheritSelected,
				Names:   []string{"PATH"},
				Set:     map[string]string{"POLICY_WORKSPACE_SETTING": "trusted"},
			},
			Path: []string{workspacePath},
		},
	}
	resolved, err := Resolve(shell)
	if err != nil {
		t.Fatal(err)
	}
	policy := resolved.Workspaces["ws_test"]
	if resolved.Mode != shellruntime.AgentSandboxModeHost ||
		policy.Mode != shellruntime.AgentSandboxModeIsolated ||
		policy.Environment == nil || policy.Environment.Inherit != shellruntime.AgentEnvironmentInheritSelected ||
		len(policy.Path) != 2 || policy.Path[0] != workspacePath || policy.Path[1] != globalPath {
		t.Fatalf("resolved workspace policy differs from trusted config: %#v", resolved)
	}
	original := shell.Workspaces["ws_test"]
	original.Environment.Set["POLICY_WORKSPACE_SETTING"] = "mutated"
	if policy.Environment.Set["POLICY_WORKSPACE_SETTING"] != "trusted" {
		t.Fatal("resolved shell policy contains mutable references to its config source")
	}
}

func TestResolveShellPolicyRejectsWorkspaceElevation(t *testing.T) {
	shell := config.Default().Shell
	shell.Workspaces = map[string]config.ShellWorkspaceOverlay{
		"ws_test": {Execution: config.ShellExecutionConfig{Mode: config.ShellExecutionHost}},
	}
	if _, err := Resolve(shell); err == nil {
		t.Fatal("standalone runtime accepted workspace host escalation denied by global config")
	}
}

func TestResolveShellPolicyRejectsInvalidGlobalPath(t *testing.T) {
	for _, path := range []string{"", "relative/bin", "/tools\x00unsafe"} {
		shell := config.Default().Shell
		shell.Path = []string{path}
		if _, err := Resolve(shell); err == nil {
			t.Fatalf("accepted invalid global PATH entry %q", path)
		}
	}
}
