package shell

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	"go.mewis.me/codemcp/internal/configformat"
)

// The repository has no implicitly trusted native sandbox implementation.
// A dropped Bubblewrap executable must never make untrusted execution proceed
// under the operator's OS identity.
func TestDefaultNativeUntrustedExecutionRemainsDenied(t *testing.T) {
	t.Setenv(configformat.EnvConfigDir, t.TempDir())
	marker := filepath.Join(t.TempDir(), "executed-by-sandbox")
	if runtime.GOOS != "windows" {
		bin := t.TempDir()
		writeProviderFixtureAt(t, filepath.Join(bin, "bwrap"), 0755, "#!/bin/sh\nprintf invoked > "+strconvQuoteShell(marker)+"\n")
		t.Setenv("PATH", strings.Join([]string{bin, os.Getenv("PATH")}, string(os.PathListSeparator)))
	}
	manager, workspaceID, _ := newShellTestManager(t)
	identity := AgentIdentity{ID: "agent_f00bbbaa11223344", Generation: 1}
	ctx := WithAgentIdentity(context.Background(), identity)
	t.Cleanup(func() { _ = CleanupAgentShellEnvironment(identity) })
	provider, err := manager.resolveSessionProvider(ctx, workspaceID)
	if err != nil {
		t.Fatal(err)
	}
	command := "printf rejected"
	if provider.Kind == ProviderPowerShell7 || provider.Kind == ProviderWindowsPowerShell {
		command = "Write-Output rejected"
	}
	if _, err := manager.Exec(ctx, workspaceID, command); !errors.Is(err, ErrAgentShellIsolationUnavailable) {
		t.Fatalf("untrusted foreground command did not fail closed: %v", err)
	}
	processes := NewProcessManager(manager.workspaces, manager)
	if _, err := processes.Start(ctx, workspaceID, command); !errors.Is(err, ErrAgentProcessIsolationUnavailable) {
		t.Fatalf("untrusted background process did not fail closed: %v", err)
	}
	if stats := processes.Diagnostics(); stats.Running != 0 {
		t.Fatalf("untrusted launch registered a running process: %+v", stats)
	}
	if _, err := os.Stat(marker); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("removed sandbox was invoked: %v", err)
	}
	if err := manager.SetAgentExecutionMode(AgentSandboxModeHost); err != nil {
		t.Fatal(err)
	}
	host, err := manager.Exec(ctx, workspaceID, command)
	if err != nil || host.ExitCode != 0 || !strings.Contains(host.Stdout, "rejected") {
		t.Fatalf("explicit trusted host execution was blocked: result=%#v err=%v", host, err)
	}
}

func strconvQuoteShell(path string) string {
	return "'" + strings.ReplaceAll(path, "'", "'\\''") + "'"
}
