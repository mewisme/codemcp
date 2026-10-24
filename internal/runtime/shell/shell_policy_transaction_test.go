package shell

import (
	"context"
	"path/filepath"
	"testing"

	"go.mewis.me/codemcp/internal/configformat"
)

func TestShellPolicySnapshotIsAtomicAndRejectsTrustElevation(t *testing.T) {
	t.Setenv(configformat.EnvConfigDir, t.TempDir())
	manager, workspaceID, _ := newShellTestManager(t)
	global := &AgentSandboxEnvironmentPolicy{
		Inherit: AgentEnvironmentInheritNone,
		Set:     map[string]string{"SHELL_POLICY_SNAPSHOT": "global"},
	}
	overrides := map[string]ShellWorkspacePolicy{
		workspaceID: {
			Mode: AgentSandboxModeIsolated,
			Environment: &AgentSandboxEnvironmentPolicy{
				Inherit: AgentEnvironmentInheritNone,
				Set:     map[string]string{"SHELL_POLICY_SNAPSHOT": "global", "SHELL_POLICY_WORKSPACE": "workspace"},
			},
		},
	}
	if err := manager.ApplyShellPolicySnapshot(AgentSandboxModeHost, global, overrides); err != nil {
		t.Fatal(err)
	}
	global.Set["SHELL_POLICY_SNAPSHOT"] = "mutated"
	overrides[workspaceID].Environment.Set["SHELL_POLICY_WORKSPACE"] = "mutated"
	before := manager.workspacePolicySnapshot(workspaceID)
	if before.Mode != AgentSandboxModeIsolated ||
		before.Environment.Set["SHELL_POLICY_WORKSPACE"] != "workspace" || before.Environment.Set["SHELL_POLICY_SNAPSHOT"] != "global" ||
		manager.AgentExecutionMode() != AgentSandboxModeHost {
		t.Fatalf("atomic policy snapshot was not installed or cloned: %#v", before)
	}
	bad := map[string]ShellWorkspacePolicy{workspaceID: {Mode: AgentSandboxModeHost}}
	if err := manager.ApplyShellPolicySnapshot(AgentSandboxModeIsolated, global, bad); err == nil {
		t.Fatal("workspace elevated sandbox to host despite global ceiling")
	}
	after := manager.workspacePolicySnapshot(workspaceID)
	if after.Mode != before.Mode || after.Environment.Set["SHELL_POLICY_WORKSPACE"] != "workspace" ||
		manager.AgentExecutionMode() != AgentSandboxModeHost {
		t.Fatalf("failed policy transition partially applied changes: %#v", after)
	}
	if err := manager.ApplyShellPolicySnapshot(AgentSandboxModeIsolated, nil, nil); err != nil {
		t.Fatal(err)
	}
	if manager.AgentExecutionMode() != AgentSandboxModeIsolated ||
		manager.workspacePolicySnapshot(workspaceID).Environment != nil {
		t.Fatal("reset to default sandbox did not clear previous workspace policy")
	}
}

func TestShellPolicySnapshotGlobalPathIsAtomicDuringForegroundAdmission(t *testing.T) {
	t.Setenv(configformat.EnvConfigDir, t.TempDir())
	manager, workspaceID, _ := newShellTestManager(t)
	first := filepath.Join(t.TempDir(), "toolchain-one")
	second := filepath.Join(t.TempDir(), "toolchain-two")
	paths := []string{first}
	if err := manager.ApplyShellPolicySnapshot(AgentSandboxModeIsolated, nil, nil, paths); err != nil {
		t.Fatal(err)
	}
	paths[0] = second
	if got := manager.workspacePolicySnapshot(workspaceID).Path; len(got) != 1 || got[0] != first {
		t.Fatalf("global shell PATH was aliased to caller memory: %v", got)
	}
	identity := AgentIdentity{ID: "agent_abcdfedc12344321", Generation: 1}
	finish, err := manager.beginAgentForeground(WithAgentIdentity(context.Background(), identity), workspaceID)
	if err != nil {
		t.Fatal(err)
	}
	if err := manager.ApplyShellPolicySnapshot(AgentSandboxModeIsolated, nil, nil, []string{second}); err == nil {
		t.Fatal("PATH changed while foreground command was active")
	}
	if got := manager.workspacePolicySnapshot(workspaceID).Path; len(got) != 1 || got[0] != first {
		t.Fatalf("rejected policy update partially applied PATH: %v", got)
	}
	finish()
	if err := manager.ApplyShellPolicySnapshot(AgentSandboxModeIsolated, nil, nil, []string{second}); err != nil {
		t.Fatal(err)
	}
	if got := manager.workspacePolicySnapshot(workspaceID).Path; len(got) != 1 || got[0] != second {
		t.Fatalf("approved PATH replacement was not published atomically: %v", got)
	}
	if err := manager.SetGlobalShellPath([]string{first}); err != nil {
		t.Fatalf("legacy shell PATH setter did not update the authoritative snapshot: %v", err)
	}
	if got := manager.workspacePolicySnapshot(workspaceID).Path; len(got) != 1 || got[0] != first {
		t.Fatalf("legacy shell PATH setter left stale values in the authoritative snapshot: %v", got)
	}
}

func TestShellPolicyGlobalPathBaselineCannotBeRemovedByDirectWorkspaceSetter(t *testing.T) {
	manager, workspaceID, _ := newShellTestManager(t)
	global := filepath.Join(t.TempDir(), "global")
	workspace := filepath.Join(t.TempDir(), "workspace")
	if err := manager.SetGlobalShellPath([]string{global}); err != nil {
		t.Fatal(err)
	}
	if err := manager.SetWorkspacePolicies(map[string]ShellWorkspacePolicy{
		workspaceID: {Path: []string{workspace}},
	}); err == nil {
		t.Fatal("direct workspace setter removed the globally authorized PATH baseline")
	}
	if err := manager.SetWorkspacePolicies(map[string]ShellWorkspacePolicy{
		workspaceID: {Path: []string{workspace, global}},
	}); err != nil {
		t.Fatal(err)
	}
	other := filepath.Join(t.TempDir(), "other-global")
	if err := manager.SetGlobalShellPath([]string{other}); err == nil {
		t.Fatal("standalone PATH setter invalidated an existing workspace PATH ceiling")
	}
	if got := manager.workspacePolicySnapshot(workspaceID).Path; len(got) != 2 || got[1] != global {
		t.Fatalf("rejected global PATH change mutated existing workspace policy: %v", got)
	}
}
