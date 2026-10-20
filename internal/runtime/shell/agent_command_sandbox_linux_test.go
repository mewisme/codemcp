//go:build linux

package shell

import (
	"context"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"go.mewis.me/codemcp/internal/configformat"
)

func TestManagedShellBubblewrapCannotSeeOperatorConfig(t *testing.T) {
	if _, err := trustedBubblewrap(); err != nil {
		t.Skipf("Bubblewrap unavailable: %v", err)
	}
	workspace := t.TempDir()
	hostHome := t.TempDir()
	secretRoot := filepath.Join(hostHome, ".cm")
	if err := os.MkdirAll(secretRoot, 0700); err != nil {
		t.Fatal(err)
	}
	secretPath := filepath.Join(secretRoot, "private-key")
	if err := os.WriteFile(secretPath, []byte("fixture-secret"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(workspace, "visible.txt"), []byte("fixture"), 0600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("HOME", hostHome)
	t.Setenv(configformat.EnvConfigDir, secretRoot)
	identity := AgentIdentity{ID: "agent_abcdef1234567890", Generation: 21}
	t.Cleanup(func() { _ = CleanupAgentShellEnvironment(identity) })
	ctx := WithAgentIdentity(context.Background(), identity)
	environment, err := shellEnvironmentForExecution(ctx, nil)
	if err != nil {
		t.Fatal(err)
	}
	script := fmt.Sprintf("test -f visible.txt && printf 'workspace-ok\\n'; test ! -e %q && printf 'secret-invisible\\n'; test \"$HOME\" = /tmp/home && printf 'isolated-home\\n'; printf ok > agent-written.txt", secretPath)
	cmd := exec.CommandContext(ctx, "/bin/sh", "-c", script)
	cmd.Dir, cmd.Env = workspace, environment.values
	sandboxed, cleanup, err := PrepareRestrictedAgentCommand(ctx, AgentProcessRequest{
		WorkspaceID: "workspace-fixture", WorkspaceRoot: workspace, CWD: workspace, Identity: identity,
	}, cmd)
	if err != nil {
		t.Fatal(err)
	}
	defer cleanup()
	output, err := sandboxed.CombinedOutput()
	if err != nil {
		t.Fatalf("bubblewrap failed: %v: %s", err, output)
	}
	for _, marker := range []string{"workspace-ok", "secret-invisible", "isolated-home"} {
		if !strings.Contains(string(output), marker) {
			t.Fatalf("sandbox assertion %q failed: %s", marker, output)
		}
	}
	if data, err := os.ReadFile(filepath.Join(workspace, "agent-written.txt")); err != nil || string(data) != "ok" {
		t.Fatalf("agent workspace write failed: %s %v", data, err)
	}
}
