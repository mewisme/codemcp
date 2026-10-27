package shell

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"sync"
	"testing"
	"time"
)

type completionProcessFixture struct {
	cmd      *exec.Cmd
	code     int
	waitErr  error
	closeErr error
	done     chan struct{}
	once     sync.Once
}

type rejectedConcurrentStopFixture struct {
	entered chan struct{}
	release chan struct{}
	failure error
}

func (*rejectedConcurrentStopFixture) Start() error       { return nil }
func (*rejectedConcurrentStopFixture) Close() error       { return nil }
func (*rejectedConcurrentStopFixture) Wait() (int, error) { return 0, nil }
func (p *rejectedConcurrentStopFixture) Terminate(bool) error {
	p.entered <- struct{}{}
	<-p.release
	return p.failure
}

func TestConcurrentRejectedStopsRestoreTheOriginalTerminationIntent(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	shell, workspaceID, _ := newShellTestManager(t)
	manager := NewProcessManager(shell.workspaces, shell)
	denied := errors.New("termination denied")
	isolation := &rejectedConcurrentStopFixture{entered: make(chan struct{}, 2), release: make(chan struct{}), failure: denied}
	var release sync.Once
	t.Cleanup(func() { release.Do(func() { close(isolation.release) }) })
	process := &managedProcess{workspace: workspaceID, id: "proc_test", cmd: &exec.Cmd{}, isolation: isolation}
	manager.processes[process.id] = process
	results := make(chan error, 2)
	for range 2 {
		go func() { _, err := manager.Stop(workspaceID, process.id, false); results <- err }()
	}
	for range 2 {
		select {
		case <-isolation.entered:
		case <-time.After(2 * time.Second):
			t.Fatal("concurrent stop did not reach the remote authority")
		}
	}
	release.Do(func() { close(isolation.release) })
	for range 2 {
		select {
		case err := <-results:
			if !errors.Is(err, denied) {
				t.Fatal(err)
			}
		case <-time.After(2 * time.Second):
			t.Fatal("rejected stop did not return")
		}
	}
	process.mu.Lock()
	defer process.mu.Unlock()
	if process.terminal != "" || process.stopPending != 0 {
		t.Fatalf("rejected stop changed terminal intent: intent=%s pending=%d", process.terminal, process.stopPending)
	}
}

func (p *completionProcessFixture) Start() error {
	_, err := fmt.Fprint(p.cmd.Stdout, "broker output")
	return err
}

func (p *completionProcessFixture) Wait() (int, error) {
	if p.done != nil {
		<-p.done
	}
	return p.code, p.waitErr
}

func (p *completionProcessFixture) Terminate(bool) error {
	if p.done != nil {
		p.once.Do(func() { close(p.done) })
	}
	return nil
}

func (p *completionProcessFixture) Close() error { return p.closeErr }

func TestIsolatedForegroundUsesRemoteCompletionAndOutput(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	cmd := &exec.Cmd{Path: "/must-not-run-on-controller"}
	var stdout bytes.Buffer
	cmd.Stdout = &stdout
	process := &completionProcessFixture{cmd: cmd, code: 17}
	err, truncated, cleanup := runNativeForegroundCommand(cmd, process)
	code, exited := agentProcessExitCode(err)
	if !exited || code != 17 || truncated || cleanup != nil || stdout.String() != "broker output" {
		t.Fatalf("remote outcome lost: code=%d exited=%t truncated=%t cleanup=%v stdout=%q", code, exited, truncated, cleanup, stdout.String())
	}
	if cmd.Process != nil || cmd.ProcessState != nil {
		t.Fatal("remote command acquired a controller-owned process")
	}
}

func TestIsolatedForegroundUnknownCompletionRetainsCleanupFailure(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	uncertain := errors.New("broker disconnected before cleanup receipt")
	cmd := &exec.Cmd{Path: "/must-not-run-on-controller"}
	process := &completionProcessFixture{cmd: cmd, waitErr: uncertain}
	err, _, cleanup := runNativeForegroundCommand(cmd, process)
	if !errors.Is(err, uncertain) || !errors.Is(cleanup, uncertain) {
		t.Fatalf("uncertain completion lost cleanup fence: run=%v cleanup=%v", err, cleanup)
	}
}

func TestIsolatedBackgroundOwnsExitStopAndCleanupWithoutLocalChild(t *testing.T) {
	for generation, stop := range []string{"exit", "stop", "cleanup", "shutdown"} {
		t.Run(stop, func(t *testing.T) {
			t.Setenv("CM_CONFIG_DIR", t.TempDir())
			shell, workspaceID, _ := newShellTestManager(t)
			manager := NewProcessManager(shell.workspaces, shell)
			identity := AgentIdentity{ID: "agent_739ab9a322558811", Generation: uint64(generation + 1)}
			ctx := WithAgentIdentity(t.Context(), identity)
			t.Cleanup(func() { _ = CleanupAgentShellEnvironment(identity) })
			var fixture *completionProcessFixture
			manager.SetAgentProcessSandbox(testAgentProcessSandboxFunc(func(_ context.Context, _ AgentProcessRequest, cmd *exec.Cmd) (AgentProcessIsolation, error) {
				fixture = &completionProcessFixture{cmd: cmd, code: 7}
				if stop != "exit" {
					fixture.done = make(chan struct{})
				}
				return fixture, nil
			}))
			started, err := manager.Start(ctx, workspaceID, "echo must-not-execute")
			if err != nil {
				t.Fatal(err)
			}
			if started.PID != 0 || fixture.cmd.Process != nil {
				t.Fatal("remote start manufactured a controller child")
			}
			manager.mu.RLock()
			process := manager.processes[started.ID]
			manager.mu.RUnlock()
			deadline, cancel := context.WithTimeout(t.Context(), 3*time.Second)
			defer cancel()
			switch stop {
			case "stop":
				_, err = manager.StopContext(ctx, workspaceID, started.ID, true)
			case "cleanup":
				err = manager.CleanupAgentResources(deadline, identity)
			case "shutdown":
				err = manager.Shutdown(deadline)
			}
			if err != nil {
				t.Fatal(err)
			}
			select {
			case <-process.done:
			case <-deadline.Done():
				t.Fatal("remote background process was not finalized")
			}
			info := process.info()
			if info.PID != 0 || info.Running || info.ExitCode == nil || *info.ExitCode != 7 || process.stdout.tail(100) != "broker output" {
				t.Fatalf("remote process lost status or output: %+v", info)
			}
		})
	}
}

func TestIsolatedBackgroundRetainsUncertainCleanupEvidence(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	shell, workspaceID, _ := newShellTestManager(t)
	manager := NewProcessManager(shell.workspaces, shell)
	identity := AgentIdentity{ID: "agent_134ab9a322558811", Generation: 1}
	t.Cleanup(func() { _ = CleanupAgentShellEnvironment(identity) })
	var root string
	manager.SetAgentProcessSandbox(testAgentProcessSandboxFunc(func(_ context.Context, request AgentProcessRequest, cmd *exec.Cmd) (AgentProcessIsolation, error) {
		root = request.AgentRoot
		return &completionProcessFixture{cmd: cmd, waitErr: errors.New("cleanup receipt missing")}, nil
	}))
	started, err := manager.Start(WithAgentIdentity(t.Context(), identity), workspaceID, "echo must-not-execute")
	if err != nil {
		t.Fatal(err)
	}
	manager.mu.RLock()
	process := manager.processes[started.ID]
	manager.mu.RUnlock()
	select {
	case <-process.done:
	case <-time.After(3 * time.Second):
		t.Fatal("uncertain completion did not finish")
	}
	if process.finishedForRelease() {
		t.Fatal("uncertain worker cleanup released ownership evidence")
	}
	if err := manager.CleanupAgentResources(t.Context(), identity); err == nil {
		t.Fatal("uncertain worker cleanup reported success")
	}
	if _, err := os.Stat(root); err != nil {
		t.Fatal("uncertain worker root was removed")
	}
}
