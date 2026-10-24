//go:build aix || darwin || dragonfly || freebsd || linux || netbsd || openbsd || solaris

package shell

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"go.mewis.me/codemcp/internal/configformat"
)

var hostLifecycleTestGeneration atomic.Uint64

func hostLifecycleIdentity(id string) AgentIdentity {
	return AgentIdentity{ID: id, Generation: hostLifecycleTestGeneration.Add(1)}
}

func hostProcessMarkerCommand(marker string) string {
	return "(sleep 1; printf orphan > " + strconv.Quote(marker) + ") & printf host-started"
}

func hostProcessOutputCommand(ready string) string {
	return "(printf child-out; printf child-err >&2; printf ready > " + strconv.Quote(ready) +
		"; sleep 10) & while [ ! -f " + strconv.Quote(ready) +
		" ]; do :; done; printf leader-out; printf leader-err >&2"
}

func assertHostDescendantStopped(t *testing.T, marker string) {
	t.Helper()
	time.Sleep(1150 * time.Millisecond)
	if _, err := os.Stat(marker); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("host mode left a child running after shell teardown: %v", err)
	}
}

func TestHostForegroundReapsLeaderBeforeKillingDescendants(t *testing.T) {
	t.Setenv(configformat.EnvConfigDir, t.TempDir())
	manager, workspaceID, root := newShellTestManager(t)
	if err := manager.SetAgentExecutionMode(AgentSandboxModeHost); err != nil {
		t.Fatal(err)
	}
	identity := hostLifecycleIdentity("agent_a123456789abcdef")
	t.Cleanup(func() { _ = CleanupAgentShellEnvironment(identity) })
	marker := filepath.Join(root, "orphan")
	result, err := manager.Exec(WithAgentIdentity(context.Background(), identity), workspaceID, hostProcessMarkerCommand(marker))
	if err != nil || result.ExitCode != 0 || !strings.Contains(result.Stdout, "host-started") {
		t.Fatalf("host foreground failed: result=%#v error=%v", result, err)
	}
	assertHostDescendantStopped(t, marker)
}

func TestHostForegroundDrainsDescendantOutputAfterLeaderExit(t *testing.T) {
	t.Setenv(configformat.EnvConfigDir, t.TempDir())
	manager, workspaceID, root := newShellTestManager(t)
	if err := manager.SetAgentExecutionMode(AgentSandboxModeHost); err != nil {
		t.Fatal(err)
	}
	identity := hostLifecycleIdentity("agent_e123456789abcdef")
	t.Cleanup(func() { _ = CleanupAgentShellEnvironment(identity) })
	result, err := manager.Exec(WithAgentIdentity(context.Background(), identity), workspaceID,
		hostProcessOutputCommand(filepath.Join(root, "output-ready")))
	if err != nil || result.ExitCode != 0 || result.Stdout != "child-outleader-out" ||
		result.Stderr != "child-errleader-err" || result.StdoutTruncated || result.StderrTruncated {
		t.Fatalf("host foreground lost descendant output: result=%#v error=%v", result, err)
	}
}

func TestHostBackgroundNaturalExitKillsDescendants(t *testing.T) {
	t.Setenv(configformat.EnvConfigDir, t.TempDir())
	manager, workspaceID, root := newShellTestManager(t)
	if err := manager.SetAgentExecutionMode(AgentSandboxModeHost); err != nil {
		t.Fatal(err)
	}
	processes := NewProcessManager(manager.workspaces, manager)
	identity := hostLifecycleIdentity("agent_b123456789abcdef")
	marker := filepath.Join(root, "orphan")
	started, err := processes.Start(WithAgentIdentity(context.Background(), identity), workspaceID, hostProcessMarkerCommand(marker))
	if err != nil {
		t.Fatal(err)
	}
	item, err := processes.get(workspaceID, started.ID)
	if err != nil {
		t.Fatal(err)
	}
	select {
	case <-item.done:
	case <-time.After(5 * time.Second):
		t.Fatal("host background leader was not reaped")
	}
	output, err := processes.Output(workspaceID, started.ID, 1024)
	if err != nil || output.Running || output.ExitCode == nil || *output.ExitCode != 0 || !strings.Contains(output.Stdout, "host-started") {
		t.Fatalf("host background output unexpected: %#v error=%v", output, err)
	}
	manager.mu.Lock()
	backgroundActive := manager.background[identity.key()]
	manager.mu.Unlock()
	if backgroundActive != nil && backgroundActive.active != 0 {
		t.Fatal("host background completion published before agent lease release")
	}
	assertHostDescendantStopped(t, marker)
	if err := processes.CleanupAgentResources(context.Background(), identity); err != nil {
		t.Fatalf("host background cleanup failed after completion: %v", err)
	}
}

func TestHostBackgroundDrainsDescendantOutputAfterLeaderExit(t *testing.T) {
	t.Setenv(configformat.EnvConfigDir, t.TempDir())
	manager, workspaceID, root := newShellTestManager(t)
	if err := manager.SetAgentExecutionMode(AgentSandboxModeHost); err != nil {
		t.Fatal(err)
	}
	processes := NewProcessManager(manager.workspaces, manager)
	identity := hostLifecycleIdentity("agent_f123456789abcdef")
	started, err := processes.Start(WithAgentIdentity(context.Background(), identity), workspaceID,
		hostProcessOutputCommand(filepath.Join(root, "output-ready")))
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = processes.CleanupAgentResources(context.Background(), identity) }()
	item, err := processes.get(workspaceID, started.ID)
	if err != nil {
		t.Fatal(err)
	}
	select {
	case <-item.done:
	case <-time.After(5 * time.Second):
		t.Fatal("host background readers did not finish after group cleanup")
	}
	output, err := processes.Output(workspaceID, started.ID, 1024)
	if err != nil || output.Running || output.ExitCode == nil || *output.ExitCode != 0 ||
		output.Stdout != "child-outleader-out" || output.Stderr != "child-errleader-err" || output.OutputTruncated {
		t.Fatalf("host background lost descendant output: output=%#v error=%v", output, err)
	}
}

func TestHostForegroundCancellationKillsDescendants(t *testing.T) {
	t.Setenv(configformat.EnvConfigDir, t.TempDir())
	manager, workspaceID, root := newShellTestManager(t)
	if err := manager.SetAgentExecutionMode(AgentSandboxModeHost); err != nil {
		t.Fatal(err)
	}
	identity := hostLifecycleIdentity("agent_c123456789abcdef")
	t.Cleanup(func() { _ = CleanupAgentShellEnvironment(identity) })
	marker, ready := filepath.Join(root, "orphan"), filepath.Join(root, "ready")
	command := "(sleep 1; printf orphan > " + strconv.Quote(marker) + ") & printf ready > " + strconv.Quote(ready) + "; wait"
	ctx, cancel := context.WithCancel(WithAgentIdentity(context.Background(), identity))
	defer cancel()
	completed := make(chan error, 1)
	go func() {
		_, err := manager.Exec(ctx, workspaceID, command)
		completed <- err
	}()
	awaitUnixChildSpawn(t, ready)
	cancel()
	select {
	case err := <-completed:
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("host foreground did not report cancellation: %v", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("host foreground cancellation did not return")
	}
	assertHostDescendantStopped(t, marker)
}

func TestHostBackgroundStopKillsDescendants(t *testing.T) {
	t.Setenv(configformat.EnvConfigDir, t.TempDir())
	manager, workspaceID, root := newShellTestManager(t)
	if err := manager.SetAgentExecutionMode(AgentSandboxModeHost); err != nil {
		t.Fatal(err)
	}
	processes := NewProcessManager(manager.workspaces, manager)
	identity := hostLifecycleIdentity("agent_d123456789abcdef")
	marker, ready := filepath.Join(root, "orphan"), filepath.Join(root, "ready")
	command := "(sleep 1; printf orphan > " + strconv.Quote(marker) + ") & printf ready > " + strconv.Quote(ready) + "; wait"
	started, err := processes.Start(WithAgentIdentity(context.Background(), identity), workspaceID, command)
	if err != nil {
		t.Fatal(err)
	}
	awaitUnixChildSpawn(t, ready)
	if _, err := processes.Stop(workspaceID, started.ID, true); err != nil {
		t.Fatalf("host process stop failed: %v", err)
	}
	item, err := processes.get(workspaceID, started.ID)
	if err != nil {
		t.Fatal(err)
	}
	select {
	case <-item.done:
	case <-time.After(5 * time.Second):
		t.Fatal("host process stop did not finish")
	}
	assertHostDescendantStopped(t, marker)
	if err := processes.CleanupAgentResources(context.Background(), identity); err != nil {
		t.Fatalf("host background cleanup after stop: %v", err)
	}
}
