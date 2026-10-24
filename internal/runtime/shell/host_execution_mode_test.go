package shell

import (
	"context"
	"os/exec"
	"strings"
	"testing"
	"time"

	"go.mewis.me/codemcp/internal/configformat"
)

func TestShellExecutionModeDefaultsAndValidation(t *testing.T) {
	t.Setenv(configformat.EnvConfigDir, t.TempDir())
	manager := &Manager{}
	if got := manager.AgentExecutionMode(); got != AgentSandboxModeIsolated {
		t.Fatalf("unexpected default execution mode: %q", got)
	}
	if err := manager.SetAgentExecutionMode("untrusted"); err == nil {
		t.Fatal("accepted unsupported execution mode")
	}
	if got := manager.AgentExecutionMode(); got != AgentSandboxModeIsolated {
		t.Fatalf("rejected mode affected runtime: %q", got)
	}
	if err := manager.SetAgentExecutionMode(AgentSandboxModeHost); err != nil {
		t.Fatal(err)
	}
	if got := manager.AgentExecutionMode(); got != AgentSandboxModeHost {
		t.Fatalf("explicit host mode was not installed: %q", got)
	}
	manager.mu.Lock()
	manager.nativeRoots = map[string]*nativeAgentRootClaim{"active-worker": {}}
	manager.mu.Unlock()
	if err := manager.SetAgentExecutionMode(AgentSandboxModeIsolated); err == nil {
		t.Fatal("native worker changed trust mode while root lease was active")
	}
	if manager.AgentExecutionMode() != AgentSandboxModeHost {
		t.Fatal("failed trust transition changed the active mode")
	}
	manager.mu.Lock()
	manager.nativeRoots = nil
	manager.foreground = map[string]*agentForegroundWork{"active-agent": {active: 1}}
	manager.mu.Unlock()
	if err := manager.SetAgentExecutionMode(AgentSandboxModeIsolated); err == nil {
		t.Fatal("foreground work changed execution trust mode during an active command")
	}
	manager.mu.Lock()
	manager.foreground = nil
	manager.mu.Unlock()
	if err := manager.SetAgentExecutionMode(""); err != nil || manager.AgentExecutionMode() != AgentSandboxModeIsolated {
		t.Fatalf("reset to isolated mode failed: %v", err)
	}
}

func TestExplicitHostModeRunsManagedForegroundAndBackground(t *testing.T) {
	t.Setenv(configformat.EnvConfigDir, t.TempDir())
	manager, workspaceID, _ := newShellTestManager(t)
	identity := AgentIdentity{ID: "agent_4533210012345678", Generation: 1}
	t.Cleanup(func() {
		if err := CleanupAgentShellEnvironment(identity); err != nil {
			t.Errorf("cleanup agent root: %v", err)
		}
	})
	if err := manager.SetAgentExecutionMode(AgentSandboxModeHost); err != nil {
		t.Fatal(err)
	}
	ctx := WithAgentIdentity(context.Background(), identity)
	provider, err := manager.resolveSessionProvider(ctx, workspaceID)
	if err != nil {
		t.Fatalf("resolve platform shell: %v", err)
	}
	foregroundCommand := "printf host-mode-foreground"
	backgroundCommand := "printf host-mode-background"
	if provider.Kind == ProviderPowerShell7 || provider.Kind == ProviderWindowsPowerShell {
		foregroundCommand = "Write-Output host-mode-foreground"
		backgroundCommand = "Write-Output host-mode-background"
	}
	status, err := manager.StatusContext(ctx, workspaceID)
	if err != nil || status.ExecutionMode != AgentSandboxModeHost {
		t.Fatalf("host trust choice missing from shell status: mode=%q err=%v", status.ExecutionMode, err)
	}
	foreground, err := manager.Exec(ctx, workspaceID, foregroundCommand)
	if err != nil || foreground.ExitCode != 0 || !strings.Contains(foreground.Stdout, "host-mode-foreground") {
		t.Fatalf("foreground host mode failed: result=%#v err=%v", foreground, err)
	}
	failed, err := manager.Exec(ctx, workspaceID, "exit 7")
	if err != nil || failed.ExitCode != 7 {
		t.Fatalf("foreground host mode lost shell exit code: result=%#v err=%v", failed, err)
	}
	processes := NewProcessManager(manager.workspaces, manager)
	processes.SetAgentProcessSandbox(testAgentProcessSandboxFunc(func(context.Context, AgentProcessRequest, *exec.Cmd) (AgentProcessIsolation, error) {
		t.Fatal("explicit host mode unexpectedly prepared sandbox isolation")
		return nil, nil
	}))
	started, err := processes.Start(ctx, workspaceID, backgroundCommand)
	if err != nil {
		t.Fatalf("background host mode refused explicit trust choice: %v", err)
	}
	process, err := processes.get(workspaceID, started.ID)
	if err != nil {
		t.Fatal(err)
	}
	select {
	case <-process.done:
	case <-time.After(5 * time.Second):
		t.Fatal("explicit host background process did not terminate")
	}
	output, err := processes.Output(workspaceID, started.ID, 1024)
	if err != nil || !strings.Contains(output.Stdout, "host-mode-background") {
		t.Fatalf("background host output missing: result=%#v err=%v", output, err)
	}
}
