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
	"time"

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

func TestManagedShellBubblewrapCannotMutateExecutionLease(t *testing.T) {
	if _, err := trustedBubblewrap(); err != nil {
		t.Skipf("Bubblewrap unavailable: %v", err)
	}
	workspace := t.TempDir()
	directory := filepath.Join(workspace, ".cm", "plan-execution-leases")
	if err := os.MkdirAll(directory, 0700); err != nil {
		t.Fatal(err)
	}
	marker := filepath.Join(directory, "main.lease")
	if err := os.WriteFile(marker, []byte("host-epoch"), 0600); err != nil {
		t.Fatal(err)
	}
	identity := AgentIdentity{ID: "agent_abcdef1234567892", Generation: 1}
	t.Cleanup(func() { _ = CleanupAgentShellEnvironment(identity) })
	ctx := WithAgentIdentity(context.Background(), identity)
	environment, err := shellEnvironmentForExecution(ctx, nil)
	if err != nil {
		t.Fatal(err)
	}
	cmd := exec.CommandContext(ctx, "/bin/sh", "-c", "test ! -e .cm/plan-execution-leases/main.lease && printf fake-epoch > .cm/plan-execution-leases/main.lease && test -f .cm/plan-execution-leases/main.lease")
	cmd.Dir, cmd.Env = workspace, environment.values
	sandboxed, cleanup, err := PrepareRestrictedAgentCommand(ctx, AgentProcessRequest{
		WorkspaceID: "workspace-fixture", WorkspaceRoot: workspace, CWD: workspace, Identity: identity,
	}, cmd)
	if err != nil {
		t.Fatal(err)
	}
	defer cleanup()
	if output, err := sandboxed.CombinedOutput(); err != nil {
		t.Fatalf("isolated execution lease mount failed: %v: %s", err, output)
	}
	if data, err := os.ReadFile(marker); err != nil || string(data) != "host-epoch" {
		t.Fatalf("host execution lease changed: %q %v", data, err)
	}
}
func TestManagedBackgroundBubblewrapCannotSeeOperatorConfig(t *testing.T) {
	if _, err := trustedBubblewrap(); err != nil {
		t.Skipf("Bubblewrap unavailable: %v", err)
	}
	hostHome := t.TempDir()
	secretRoot := filepath.Join(hostHome, ".cm")
	if err := os.MkdirAll(secretRoot, 0700); err != nil {
		t.Fatal(err)
	}
	secretPath := filepath.Join(secretRoot, "private-key")
	if err := os.WriteFile(secretPath, []byte("private-fixture"), 0600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("HOME", hostHome)
	t.Setenv(configformat.EnvConfigDir, secretRoot)
	shellManager, workspaceID, workspaceRoot := newShellTestManager(t)
	if err := os.WriteFile(filepath.Join(workspaceRoot, "visible.txt"), []byte("fixture"), 0600); err != nil {
		t.Fatal(err)
	}
	manager := NewProcessManager(shellManager.workspaces, shellManager)
	identity := AgentIdentity{ID: "agent_abcdef1234567891", Generation: 1}
	ctx := WithAgentIdentity(context.Background(), identity)
	command := fmt.Sprintf("test -f visible.txt && test ! -e %q && test \"$HOME\" = /tmp/home && printf background-contained", secretPath)
	started, err := manager.Start(ctx, workspaceID, command)
	if err != nil {
		t.Fatalf("OS sandbox background start: %v", err)
	}
	t.Cleanup(func() {
		_ = manager.CleanupAgentResources(context.Background(), identity)
		_ = manager.Shutdown(context.Background())
	})
	manager.mu.Lock()
	process := manager.processes[started.ID]
	manager.mu.Unlock()
	if process == nil {
		t.Fatal("sandboxed background process was not tracked")
	}
	select {
	case <-process.done:
	case <-time.After(5 * time.Second):
		t.Fatal("sandboxed background command did not exit")
	}
	output, err := manager.OutputContext(ctx, workspaceID, started.ID, 256)
	if err != nil || output.Running || strings.TrimSpace(output.Stdout) != "background-contained" {
		t.Fatalf("background output=%#v err=%v", output, err)
	}
}

func TestManagedShellSyntheticHostToolchainsBaseline(t *testing.T) {
	if _, err := trustedBubblewrap(); err != nil {
		t.Skipf("Bubblewrap unavailable: %v", err)
	}
	workspace, hostHome := t.TempDir(), t.TempDir()
	bin := filepath.Join(hostHome, ".local", "bin")
	if err := os.MkdirAll(bin, 0700); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"node", "pnpm", "rustc", "cargo", "go"} {
		binary := filepath.Join(bin, "cm-fixture-"+name)
		if err := os.WriteFile(binary, []byte("#!/bin/sh\nprintf '"+name+"-host-ok\\n'\n"), 0700); err != nil {
			t.Fatal(err)
		}
		output, err := exec.Command(binary).CombinedOutput()
		if err != nil || strings.TrimSpace(string(output)) != name+"-host-ok" {
			t.Fatalf("synthetic host toolchain %s unavailable: %v %s", name, err, output)
		}
	}
	linked := filepath.Join(bin, "cm-fixture-go-linked")
	if err := os.Symlink("cm-fixture-go", linked); err != nil {
		t.Fatal(err)
	}
	if output, err := exec.Command(linked).CombinedOutput(); err != nil || strings.TrimSpace(string(output)) != "go-host-ok" {
		t.Fatalf("symlinked host toolchain unavailable: %v %s", err, output)
	}
	custom := filepath.Join(bin, "cm-fixture-aurora")
	if err := os.WriteFile(custom, []byte("#!/bin/sh\nprintf 'aurora-host-ok\\n'\n"), 0700); err != nil {
		t.Fatal(err)
	}
	customAlias := filepath.Join(bin, "cm-fixture-aurora-alias")
	if err := os.Symlink(filepath.Base(custom), customAlias); err != nil {
		t.Fatal(err)
	}
	for _, executable := range []string{custom, customAlias} {
		if output, err := exec.Command(executable).CombinedOutput(); err != nil || string(output) != "aurora-host-ok\n" {
			t.Fatalf("synthetic host executable %s unavailable: %v %q", executable, err, output)
		}
	}
	secretPath := filepath.Join(hostHome, ".ssh", "fixture-key")
	if err := os.MkdirAll(filepath.Dir(secretPath), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(secretPath, []byte("synthetic-credential"), 0600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("HOME", hostHome)
	t.Setenv("PATH", bin+string(os.PathListSeparator)+os.Getenv("PATH"))
	identity := AgentIdentity{ID: "agent_abcdef1234567893", Generation: 1}
	t.Cleanup(func() { _ = CleanupAgentShellEnvironment(identity) })
	ctx := WithAgentIdentity(context.Background(), identity)
	environment, err := shellEnvironmentForExecution(ctx, nil)
	if err != nil {
		t.Fatal(err)
	}
	probe := fmt.Sprintf("%q && cm-fixture-aurora-alias && test ! -e %q", custom, secretPath)
	cmd := exec.CommandContext(ctx, "/bin/sh", "-c", probe)
	cmd.Dir, cmd.Env = workspace, environment.values
	sandboxed, cleanup, err := PrepareRestrictedAgentCommand(ctx, AgentProcessRequest{
		WorkspaceID: "workspace-fixture", WorkspaceRoot: workspace, CWD: workspace, Identity: identity,
	}, cmd)
	if err != nil {
		t.Fatal(err)
	}
	defer cleanup()
	output, err := sandboxed.CombinedOutput()
	if err != nil || string(output) != "aurora-host-ok\naurora-host-ok\n" {
		t.Fatalf("managed host executable probe failed: %v %q", err, output)
	}

	shellManager, workspaceID, _ := newShellTestManager(t)
	processes := NewProcessManager(shellManager.workspaces, shellManager)
	t.Cleanup(func() {
		_ = processes.CleanupAgentResources(context.Background(), identity)
		_ = processes.Shutdown(context.Background())
	})
	backgroundProbe := fmt.Sprintf("sh -c 'cm-fixture-aurora && %s && test ! -e %s'", customAlias, secretPath)
	started, err := processes.Start(ctx, workspaceID, backgroundProbe)
	if err != nil {
		t.Fatalf("background nested shell probe unavailable: %v", err)
	}
	processes.mu.Lock()
	tracked := processes.processes[started.ID]
	processes.mu.Unlock()
	if tracked == nil {
		t.Fatal("background nested shell probe was not tracked")
	}
	select {
	case <-tracked.done:
	case <-time.After(5 * time.Second):
		t.Fatal("background nested shell probe timed out")
	}
	result, err := processes.OutputContext(ctx, workspaceID, started.ID, 256)
	if err != nil || result.Running || result.ExitCode == nil || *result.ExitCode != 0 || result.Stdout != "aurora-host-ok\naurora-host-ok\n" || result.Stderr != "" {
		t.Fatalf("background host executable probe failed: %+v %v", result, err)
	}
}

func TestManagedShellPrioritizesExecutableAfterMountBudget(t *testing.T) {
	if _, err := trustedBubblewrap(); err != nil {
		t.Skipf("Bubblewrap unavailable: %v", err)
	}
	workspace, toolsRoot := t.TempDir(), t.TempDir()
	bin := filepath.Join(toolsRoot, "bin")
	if err := os.MkdirAll(bin, 0700); err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 280; i++ {
		name := filepath.Join(bin, fmt.Sprintf("early-%03d", i))
		if err := os.WriteFile(name, []byte("#!/bin/sh\nexit 0\n"), 0700); err != nil {
			t.Fatal(err)
		}
	}
	late := filepath.Join(bin, "custom-late-tool")
	if err := os.WriteFile(late, []byte("#!/bin/sh\nprintf 'late-tool-ready\\n'\n"), 0700); err != nil {
		t.Fatal(err)
	}
	t.Setenv(configformat.EnvConfigDir, t.TempDir())
	identity := AgentIdentity{ID: "agent_abcdef1234567897", Generation: 1}
	t.Cleanup(func() { _ = CleanupAgentShellEnvironment(identity) })
	ctx := WithAgentIdentity(context.Background(), identity)
	cmd := exec.CommandContext(ctx, "/bin/sh", "-c", "custom-late-tool")
	cmd.Dir, cmd.Env = workspace, []string{"PATH=" + bin + ":/usr/bin:/bin"}
	sandboxed, cleanup, err := PrepareRestrictedAgentCommand(ctx, AgentProcessRequest{
		WorkspaceID: "workspace-fixture", WorkspaceRoot: workspace, CWD: workspace, Identity: identity,
	}, cmd)
	if err != nil {
		t.Fatal(err)
	}
	defer cleanup()
	output, err := sandboxed.CombinedOutput()
	if err != nil || !strings.Contains(string(output), "late-tool-ready") {
		t.Fatalf("late PATH executable was not usable through Bubblewrap: %v: %s", err, output)
	}
}
