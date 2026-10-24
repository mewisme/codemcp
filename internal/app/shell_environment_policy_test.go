package app

import (
	"testing"

	"go.mewis.me/codemcp/internal/config"
	shellruntime "go.mewis.me/codemcp/internal/runtime/shell"
)

func TestShellEnvironmentPolicyPreservesLegacyDefault(t *testing.T) {
	if policy := configuredShellEnvironmentPolicy(config.Default().Shell); policy != nil {
		t.Fatalf("default global config silently enabled host environment inheritance: %#v", policy)
	}
	if policy := configuredShellEnvironmentPolicy(config.ShellConfig{}); policy != nil {
		t.Fatalf("empty legacy shell config unexpectedly activates policy: %#v", policy)
	}
	explicit := config.ShellConfig{Environment: config.ShellEnvironmentConfig{Inherit: config.ShellEnvironmentInheritAll}}
	if policy := configuredShellEnvironmentPolicy(explicit); policy == nil || policy.Inherit != shellruntime.AgentEnvironmentInheritAll {
		t.Fatalf("explicit full host inheritance was ignored: %#v", policy)
	}
}

func TestShellEnvironmentPolicyConvertsAndCopiesOverrides(t *testing.T) {
	shell := config.ShellConfig{Environment: config.ShellEnvironmentConfig{
		Inherit:     config.ShellEnvironmentInheritSelected,
		Names:       []string{"PATH", "RUSTUP_HOME"},
		Set:         map[string]string{"EXTRA_ENV": "${RUSTUP_HOME}/bin"},
		Unset:       []string{"UNSAFE_ENV"},
		PathPrepend: []string{"${RUSTUP_HOME}/bin"},
		PathAppend:  []string{"/tools/bin"},
	}}
	policy := configuredShellEnvironmentPolicy(shell)
	if policy == nil || policy.Inherit != shellruntime.AgentEnvironmentInheritSelected ||
		len(policy.Names) != 2 || policy.Set["EXTRA_ENV"] != "${RUSTUP_HOME}/bin" ||
		len(policy.Unset) != 1 || len(policy.PathPrepend) != 1 || len(policy.PathAppend) != 1 {
		t.Fatalf("shell policy mapping lost settings: %#v", policy)
	}
	shell.Environment.Names[0] = "CHANGED"
	shell.Environment.Set["EXTRA_ENV"] = "CHANGED"
	if policy.Names[0] != "PATH" || policy.Set["EXTRA_ENV"] != "${RUSTUP_HOME}/bin" {
		t.Fatal("active execution policy aliases mutable config input")
	}
}

func TestShellExecutionModeConversionRequiresExplicitHostSelection(t *testing.T) {
	if got := shellExecutionMode(config.Default().Shell); got != shellruntime.AgentSandboxModeIsolated {
		t.Fatalf("global default unexpectedly selected trusted host execution: %q", got)
	}
	explicit := config.ShellConfig{Execution: config.ShellExecutionConfig{Mode: config.ShellExecutionHost}}
	if got := shellExecutionMode(explicit); got != shellruntime.AgentSandboxModeHost {
		t.Fatalf("explicit operator host execution mode was not propagated: %q", got)
	}
}

func TestReloadShellPolicyUsesImmutableCandidateSnapshot(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	cfg := config.Default()
	cfg.HTTP.MCP.Auth.Enabled = false
	cfg.HTTP.Security.AllowUnauthenticatedLoopback = true
	application, err := New(cfg)
	if err != nil {
		t.Fatal(err)
	}
	workspace, err := application.Tools.Workspaces.Register(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	globalPath, workspacePath := t.TempDir(), t.TempDir()
	next := application.Config.Snapshot()
	next.Shell.Path = []string{globalPath}
	next.Shell.Environment.Inherit = config.ShellEnvironmentInheritNone
	next.Shell.Environment.Set = map[string]string{"GLOBAL_SETTING": "original"}
	next.Shell.Workspaces[workspace.ID] = config.ShellWorkspaceOverlay{
		Path: []string{workspacePath},
		Environment: config.ShellEnvironmentConfig{
			Inherit: config.ShellEnvironmentInheritNone,
			Set:     map[string]string{"WORKSPACE_SETTING": "original"},
		},
	}
	entered, release := make(chan struct{}), make(chan struct{})
	reloadTestAfterCommit = func() {
		close(entered)
		<-release
	}
	defer func() { reloadTestAfterCommit = nil }()
	results := make(chan error, 1)
	go func() { results <- application.ReloadConfig(next) }()
	<-entered
	next.Shell.Path[0] = t.TempDir()
	next.Shell.Environment.Set["GLOBAL_SETTING"] = "changed-after-commit"
	overlay := next.Shell.Workspaces[workspace.ID]
	overlay.Path[0] = t.TempDir()
	overlay.Environment.Set["WORKSPACE_SETTING"] = "changed-after-commit"
	close(release)
	if err := <-results; err != nil {
		t.Fatal(err)
	}
	saved := application.Config.Snapshot().Shell
	policy, err := application.Tools.Shell.WorkspacePolicy(workspace.ID)
	if err != nil {
		t.Fatal(err)
	}
	if saved.Environment.Set["GLOBAL_SETTING"] != "original" ||
		saved.Workspaces[workspace.ID].Environment.Set["WORKSPACE_SETTING"] != "original" ||
		policy.Environment.Set["GLOBAL_SETTING"] != "original" ||
		policy.Environment.Set["WORKSPACE_SETTING"] != "original" ||
		len(policy.Path) != 2 || policy.Path[0] != workspacePath || policy.Path[1] != globalPath {
		t.Fatalf("runtime shell policy diverged from committed snapshot: saved=%#v policy=%#v", saved, policy)
	}
}
