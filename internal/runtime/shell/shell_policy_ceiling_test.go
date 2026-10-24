package shell

import (
	"testing"

	"go.mewis.me/codemcp/internal/configformat"
)

func TestShellPolicyLegacySettersEnforceGlobalTrustCeiling(t *testing.T) {
	t.Setenv(configformat.EnvConfigDir, t.TempDir())
	manager, workspaceID, _ := newShellTestManager(t)
	requested := map[string]ShellWorkspacePolicy{
		workspaceID: {Mode: AgentSandboxModeHost},
	}
	if err := manager.SetWorkspacePolicies(requested); err == nil {
		t.Fatal("workspace host mode escaped a sandbox-only global policy")
	}
	if err := manager.SetAgentExecutionMode(AgentSandboxModeHost); err != nil {
		t.Fatal(err)
	}
	if err := manager.SetWorkspacePolicies(requested); err != nil {
		t.Fatal(err)
	}
	if err := manager.SetAgentExecutionMode(AgentSandboxModeIsolated); err == nil {
		t.Fatal("global mode was downgraded without removing an effective workspace host override")
	}
	if manager.AgentExecutionMode() != AgentSandboxModeHost {
		t.Fatal("rejected mode change partially modified global policy")
	}
}

func TestShellPolicyDirectWorkspaceEnvironmentCannotExceedGlobalCeiling(t *testing.T) {
	t.Setenv(configformat.EnvConfigDir, t.TempDir())
	manager, workspaceID, _ := newShellTestManager(t)
	global := &AgentSandboxEnvironmentPolicy{Inherit: AgentEnvironmentInheritNone}
	if err := manager.SetEnvironmentPolicy(global); err != nil {
		t.Fatal(err)
	}
	for _, attempted := range []AgentSandboxEnvironmentPolicy{
		{Inherit: AgentEnvironmentInheritAll},
		{Inherit: AgentEnvironmentInheritSelected, Names: []string{"SHELL_POLICY_HOST_SECRET"}},
		{Inherit: AgentEnvironmentInheritNone, Set: map[string]string{"COPY": "${SHELL_POLICY_HOST_SECRET}"}},
		{Inherit: AgentEnvironmentInheritNone, PathPrepend: []string{"${SHELL_POLICY_HOST_SECRET}/bin"}},
	} {
		if err := manager.SetWorkspacePolicies(map[string]ShellWorkspacePolicy{
			workspaceID: {Environment: &attempted},
		}); err == nil {
			t.Fatalf("workspace environment policy escaped a global no-inheritance ceiling: %#v", attempted)
		}
	}
	if err := manager.SetEnvironmentPolicy(&AgentSandboxEnvironmentPolicy{
		Inherit: AgentEnvironmentInheritSelected,
		Names:   []string{"SHELL_POLICY_HOST_SECRET"},
	}); err != nil {
		t.Fatal(err)
	}
	if err := manager.SetWorkspacePolicies(map[string]ShellWorkspacePolicy{
		workspaceID: {Environment: &AgentSandboxEnvironmentPolicy{
			Inherit: AgentEnvironmentInheritSelected,
			Names:   []string{"SHELL_POLICY_HOST_SECRET"},
			Set:     map[string]string{"COPY": "${SHELL_POLICY_HOST_SECRET}"},
		}},
	}); err != nil {
		t.Fatalf("workspace explicit host reference within operator permission was refused: %v", err)
	}
	if err := manager.SetEnvironmentPolicy(&AgentSandboxEnvironmentPolicy{
		Inherit: AgentEnvironmentInheritSelected,
		Names:   []string{"SHELL_POLICY_HOST_SECRET"},
		Unset:   []string{"SHELL_POLICY_HOST_SECRET"},
	}); err != nil {
		t.Fatal(err)
	}
	if err := manager.SetWorkspacePolicies(map[string]ShellWorkspacePolicy{
		workspaceID: {Environment: &AgentSandboxEnvironmentPolicy{
			Inherit: AgentEnvironmentInheritNone,
			Set:     map[string]string{"COPY": "${SHELL_POLICY_HOST_SECRET}"},
		}},
	}); err == nil {
		t.Fatal("workspace interpolated a host secret explicitly removed by global policy")
	}
}

func TestShellPolicyAcceptsEffectiveGlobalAssignmentsButNotOverrides(t *testing.T) {
	t.Setenv(configformat.EnvConfigDir, t.TempDir())
	manager, workspaceID, _ := newShellTestManager(t)
	global := &AgentSandboxEnvironmentPolicy{
		Inherit: AgentEnvironmentInheritSelected,
		Names:   []string{"PATH"},
		Set:     map[string]string{"SHARED_POLICY_VARIABLE": "global-only"},
		Unset:   []string{"HOST_TOKEN_REMOVED"},
	}
	if err := manager.SetEnvironmentPolicy(global); err != nil {
		t.Fatal(err)
	}
	valid := AgentSandboxEnvironmentPolicy{
		Inherit: AgentEnvironmentInheritNone,
		Set: map[string]string{
			"SHARED_POLICY_VARIABLE":    "global-only",
			"WORKSPACE_POLICY_VARIABLE": "workspace-value",
		},
		Unset: []string{"HOST_TOKEN_REMOVED"},
	}
	if err := manager.ApplyShellPolicySnapshot(AgentSandboxModeIsolated, global,
		map[string]ShellWorkspacePolicy{workspaceID: {Environment: &valid}}); err != nil {
		t.Fatalf("effective workspace policy rejected unchanged global assignment: %v", err)
	}
	bad := valid
	bad.Set = map[string]string{"SHARED_POLICY_VARIABLE": "injected"}
	if err := manager.SetWorkspacePolicies(map[string]ShellWorkspacePolicy{
		workspaceID: {Environment: &bad},
	}); err == nil {
		t.Fatal("workspace replaced global assignment")
	}
	bad = valid
	bad.Unset = nil
	if err := manager.SetWorkspacePolicies(map[string]ShellWorkspacePolicy{
		workspaceID: {Environment: &bad},
	}); err == nil {
		t.Fatal("workspace restored a globally denied host variable")
	}
	bad = valid
	bad.Set = map[string]string{"shared_policy_variable": "global-only"}
	if err := manager.SetWorkspacePolicies(map[string]ShellWorkspacePolicy{
		workspaceID: {Environment: &bad},
	}); err == nil {
		t.Fatal("case-variant assignment bypassed the global name reservation")
	}
}

func TestShellPolicyDoesNotRejectUnchangedOperatorHostTemplate(t *testing.T) {
	t.Setenv(configformat.EnvConfigDir, t.TempDir())
	manager, workspaceID, _ := newShellTestManager(t)
	global := &AgentSandboxEnvironmentPolicy{
		Inherit: AgentEnvironmentInheritNone,
		Set:     map[string]string{"OPERATOR_HOST_REFERENCE": "${SHELL_OPERATOR_REFERENCE}"},
	}
	if err := manager.ApplyShellPolicySnapshot(AgentSandboxModeIsolated, global,
		map[string]ShellWorkspacePolicy{workspaceID: {
			Environment: &AgentSandboxEnvironmentPolicy{
				Inherit: AgentEnvironmentInheritNone,
				Set: map[string]string{
					"OPERATOR_HOST_REFERENCE": "${SHELL_OPERATOR_REFERENCE}",
					"ADDITIONAL":              "local-only",
				},
			},
		}}); err != nil {
		t.Fatalf("workspace copied a globally authorized operator assignment: %v", err)
	}
	if err := manager.SetWorkspacePolicies(map[string]ShellWorkspacePolicy{workspaceID: {
		Environment: &AgentSandboxEnvironmentPolicy{
			Inherit: AgentEnvironmentInheritNone,
			Set: map[string]string{
				"OPERATOR_HOST_REFERENCE": "${SHELL_OPERATOR_REFERENCE}",
				"ADDITIONAL":              "${SHELL_OPERATOR_REFERENCE}",
			},
		},
	}}); err == nil {
		t.Fatal("workspace introduced a separate host reference outside the global inheritance ceiling")
	}
}
