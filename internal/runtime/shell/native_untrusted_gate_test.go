package shell

import (
	"context"
	"errors"
	"runtime"
	"testing"

	"go.mewis.me/codemcp/internal/configformat"
)

func TestUntrustedNativePolicyNeverUsesSameUserHostFallback(t *testing.T) {
	t.Setenv(configformat.EnvConfigDir, t.TempDir())
	manager, workspaceID, _ := newShellTestManager(t)
	identity := AgentIdentity{ID: "agent_744ed111aa000002", Generation: 1}
	ctx := WithAgentIdentity(context.Background(), identity)
	t.Cleanup(func() {
		if err := CleanupAgentShellEnvironment(identity); err != nil {
			t.Error(err)
		}
	})
	if mode, err := manager.WorkspaceExecutionMode(workspaceID); err != nil || mode != AgentSandboxModeIsolated {
		t.Fatalf("untrusted native default changed: mode=%q err=%v", mode, err)
	}
	if err := manager.SetEnvironmentPolicy(&AgentSandboxEnvironmentPolicy{Inherit: AgentEnvironmentInheritAll}); err != nil {
		t.Fatal(err)
	}
	if err := manager.SetWorkspacePolicies(map[string]ShellWorkspacePolicy{workspaceID: {Mode: AgentSandboxModeHost}}); err == nil {
		t.Fatal("workspace override elevated isolated policy to host")
	}
	command := "printf must-not-run"
	if runtime.GOOS == "windows" {
		command = "Write-Output must-not-run"
	}
	if _, err := manager.Exec(ctx, workspaceID, command); !errors.Is(err, ErrAgentShellIsolationUnavailable) {
		t.Fatalf("full host environment policy bypassed untrusted native admission: %v", err)
	}
	processes := NewProcessManager(manager.workspaces, manager)
	if _, err := processes.Start(ctx, workspaceID, command); !errors.Is(err, ErrAgentProcessIsolationUnavailable) {
		t.Fatalf("background process implicitly switched from untrusted to host: %v", err)
	}
	if count := processes.Diagnostics().Running; count != 0 {
		t.Fatalf("rejected native job was registered: %d", count)
	}
}
