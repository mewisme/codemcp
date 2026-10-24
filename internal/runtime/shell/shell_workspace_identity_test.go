package shell

import "testing"

func TestShellPolicyCanRetainDormantOperatorWorkspace(t *testing.T) {
	manager, workspaceID, _ := newShellTestManager(t)
	if err := manager.SetAgentExecutionMode(AgentSandboxModeHost); err != nil {
		t.Fatal(err)
	}
	dormantID := "ws_aabbccddeeff0011"
	if dormantID == workspaceID {
		dormantID = "ws_0011223344556677"
	}
	requested := map[string]ShellWorkspacePolicy{
		dormantID:   {Mode: AgentSandboxModeHost},
		workspaceID: {Mode: AgentSandboxModeIsolated},
	}
	if err := manager.SetWorkspacePolicies(requested); err != nil {
		t.Fatalf("operator-owned policy for dormant workspace should survive restart: %v", err)
	}
	if mode := manager.workspacePolicySnapshot(dormantID).Mode; mode != AgentSandboxModeHost {
		t.Fatalf("dormant workspace policy was lost: %q", mode)
	}
	if mode := manager.workspacePolicySnapshot(workspaceID).Mode; mode != AgentSandboxModeIsolated {
		t.Fatalf("policy escaped into an unrelated registered workspace: %q", mode)
	}
	if err := manager.SetWorkspacePolicies(map[string]ShellWorkspacePolicy{
		"ws_../other": {Mode: AgentSandboxModeHost},
	}); err == nil {
		t.Fatal("malformed workspace ID was accepted")
	}
	if manager.workspacePolicySnapshot(dormantID).Mode != AgentSandboxModeHost {
		t.Fatal("invalid workspace policy update partially modified the active snapshot")
	}
	if err := manager.SetWorkspacePolicies(map[string]ShellWorkspacePolicy{
		"ws_A-B_1": {Mode: AgentSandboxModeHost},
	}); err != nil {
		t.Fatalf("existing registry-compatible workspace identity was rejected: %v", err)
	}
}
