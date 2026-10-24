package shell

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"

	"go.mewis.me/codemcp/internal/configformat"
)

type observedBackgroundIsolation struct {
	cmd                  *exec.Cmd
	mu                   sync.Mutex
	terminated           int
	closed               int
	terminatedAfterClose bool
	closeBeforeDrain     bool
	terminationFailure   error
	outputReady          func() bool
}

type blockedBackgroundClose struct {
	*observedBackgroundIsolation
	entered chan struct{}
	release chan struct{}
}

func (p *blockedBackgroundClose) Close() error {
	close(p.entered)
	<-p.release
	return p.observedBackgroundIsolation.Close()
}

func (p *observedBackgroundIsolation) Start() error {
	return p.cmd.Start()
}

func (p *observedBackgroundIsolation) Terminate(force bool) error {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.closed != 0 {
		p.terminatedAfterClose = true
		return errors.New("terminated isolation after closing its worker handle")
	}
	p.terminated++
	err := signalCommandTree(p.cmd, force)
	if p.terminationFailure == nil {
		return err
	}
	return errors.Join(err, p.terminationFailure)
}

func (p *observedBackgroundIsolation) Close() error {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.closed++
	if p.terminated == 0 || p.closed != 1 {
		return errors.New("isolation closed before termination or closed twice")
	}
	if p.outputReady != nil && !p.outputReady() {
		p.closeBeforeDrain = true
		return errors.New("worker isolation closed before output was drained")
	}
	return nil
}

func TestBackgroundProcessReapsLeaderWithInheritedOutputPipe(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX shell inherited-pipe fixture")
	}
	t.Setenv(configformat.EnvConfigDir, t.TempDir())
	shell, workspaceID, _ := newShellTestManager(t)
	manager := NewProcessManagerWithExecutions(shell.workspaces, shell, NewExecutionHub())
	sub := manager.SubscribeTerminal()
	defer manager.UnsubscribeTerminal(sub)
	started, err := manager.Start(context.Background(), workspaceID, "printf leader-reaped; sleep 4 &")
	if err != nil {
		t.Fatal(err)
	}
	process, err := manager.get(workspaceID, started.ID)
	if err != nil {
		t.Fatal(err)
	}
	select {
	case <-process.done:
	case <-time.After(3 * time.Second):
		t.Fatal("leader was not reaped while an inherited pipe remained open")
	}
	if process.cmd.ProcessState == nil || !process.cmd.ProcessState.Exited() {
		t.Fatalf("leader was not reaped: %#v", process.cmd.ProcessState)
	}
	output, err := manager.Output(workspaceID, started.ID, 80)
	if err != nil {
		t.Fatal(err)
	}
	if output.Running || output.ExitCode == nil || *output.ExitCode != 0 ||
		!strings.Contains(output.Stdout, "leader-reaped") || !output.OutputTruncated {
		t.Fatalf("inherited pipe completion state=%#v", output)
	}
	select {
	case event := <-sub.Events:
		if event.ProcessID != started.ID || !event.OutputTruncated || event.Status != ExecutionStatusSuccess {
			t.Fatalf("unexpected terminal state: %#v", event)
		}
	case <-time.After(time.Second):
		t.Fatal("missing terminal notification")
	}
	select {
	case event := <-sub.Events:
		t.Fatalf("duplicate terminal state: %#v", event)
	default:
	}
}

func TestBackgroundOutputBufferCapReportsTruncation(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX output generator")
	}
	t.Setenv(configformat.EnvConfigDir, t.TempDir())
	shell, workspaceID, _ := newShellTestManager(t)
	manager := NewProcessManager(shell.workspaces, shell)
	started, err := manager.Start(context.Background(), workspaceID, `head -c 450000 /dev/zero | tr '\0' x`)
	if err != nil {
		t.Fatal(err)
	}
	process, err := manager.get(workspaceID, started.ID)
	if err != nil {
		t.Fatal(err)
	}
	select {
	case <-process.done:
	case <-time.After(3 * time.Second):
		t.Fatal("bounded process log did not finish")
	}
	text, trimmed := process.stdout.snapshot()
	if len(text) != maxProcessLogChars || !trimmed {
		t.Fatalf("process log cap was not applied: len=%d truncated=%t", len(text), trimmed)
	}
	status, err := manager.Status(workspaceID, started.ID)
	if err != nil || len(status) != 1 || !status[0].OutputTruncated {
		t.Fatalf("process status did not reflect buffered output loss: %#v, %v", status, err)
	}
}

func TestBackgroundIsolationClosesOnlyAfterReapAndOutputDrain(t *testing.T) {
	t.Setenv(configformat.EnvConfigDir, t.TempDir())
	shell, workspaceID, _ := newShellTestManager(t)
	manager := NewProcessManager(shell.workspaces, shell)
	identity := AgentIdentity{ID: "agent_cc11223344556677", Generation: 1}
	t.Cleanup(func() { _ = CleanupAgentShellEnvironment(identity) })
	var isolation *observedBackgroundIsolation
	manager.SetAgentProcessSandbox(testAgentProcessSandboxFunc(func(_ context.Context, _ AgentProcessRequest, cmd *exec.Cmd) (AgentProcessIsolation, error) {
		isolation = &observedBackgroundIsolation{cmd: cmd}
		isolation.outputReady = func() bool {
			manager.mu.RLock()
			defer manager.mu.RUnlock()
			for _, process := range manager.processes {
				if process.cmd == cmd {
					value, _ := process.stdout.snapshot()
					return strings.Contains(value, "output-drained")
				}
			}
			return false
		}
		return isolation, nil
	}))
	started, err := manager.Start(WithAgentIdentity(context.Background(), identity), workspaceID, "echo output-drained")
	if err != nil {
		t.Fatal(err)
	}
	process, err := manager.get(workspaceID, started.ID)
	if err != nil {
		t.Fatal(err)
	}
	select {
	case <-process.done:
	case <-time.After(3 * time.Second):
		t.Fatal("isolated process did not finish")
	}
	isolation.mu.Lock()
	terminated, closed, premature := isolation.terminated, isolation.closed, isolation.closeBeforeDrain
	isolation.mu.Unlock()
	if terminated != 1 || closed != 1 || premature {
		t.Fatalf("isolation teardown order terminated=%d closed=%d closeBeforeDrain=%t", terminated, closed, premature)
	}
	if err := manager.CleanupAgentResources(context.Background(), identity); err != nil {
		t.Fatal(err)
	}
}

func TestFailedBackgroundIsolationCleanupCannotReleaseAgentRootOnRetry(t *testing.T) {
	t.Setenv(configformat.EnvConfigDir, t.TempDir())
	shell, workspaceID, _ := newShellTestManager(t)
	manager := NewProcessManager(shell.workspaces, shell)
	identity := AgentIdentity{ID: "agent_77665544332211aa", Generation: 1}
	root, err := ensureAgentEnvironmentRoot(identity)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = CleanupAgentShellEnvironment(identity) })
	failure := errors.New("incomplete OS job teardown")
	manager.SetAgentProcessSandbox(testAgentProcessSandboxFunc(func(_ context.Context, _ AgentProcessRequest, cmd *exec.Cmd) (AgentProcessIsolation, error) {
		return &observedBackgroundIsolation{cmd: cmd, terminationFailure: failure}, nil
	}))
	started, err := manager.Start(WithAgentIdentity(context.Background(), identity), workspaceID, "echo teardown-fails")
	if err != nil {
		t.Fatal(err)
	}
	process, err := manager.get(workspaceID, started.ID)
	if err != nil {
		t.Fatal(err)
	}
	select {
	case <-process.done:
	case <-time.After(3 * time.Second):
		t.Fatal("process did not publish failed terminal state")
	}
	for attempt := 0; attempt < 2; attempt++ {
		if err := manager.CleanupAgentResources(context.Background(), identity); err == nil {
			t.Fatal("agent cleanup claimed success after incomplete OS teardown")
		}
		if _, err := os.Stat(root); err != nil {
			t.Fatalf("agent private state released after unsafe cleanup: %v", err)
		}
	}
	if err := manager.ClearFinished(workspaceID, started.ID); err == nil {
		t.Fatal("cleared safety evidence for failed isolation cleanup")
	}
	if cleared, err := manager.Clear(workspaceID); err != nil || cleared != 0 {
		t.Fatalf("clear discarded incomplete cleanup: cleared=%d err=%v", cleared, err)
	}
	manager.mu.Lock()
	manager.pruneLocked(time.Now().Add(72 * time.Hour))
	retained := manager.processes[started.ID] != nil
	manager.mu.Unlock()
	if !retained {
		t.Fatal("retention pruning discarded safety evidence")
	}
}

func TestBackgroundIsolationCleanupFailurePreservesLeaderExitCode(t *testing.T) {
	t.Setenv(configformat.EnvConfigDir, t.TempDir())
	shell, workspaceID, _ := newShellTestManager(t)
	manager := NewProcessManager(shell.workspaces, shell)
	identity := AgentIdentity{ID: "agent_fedcba9876543210", Generation: 1}
	t.Cleanup(func() { _ = CleanupAgentShellEnvironment(identity) })
	manager.SetAgentProcessSandbox(testAgentProcessSandboxFunc(func(_ context.Context, _ AgentProcessRequest, cmd *exec.Cmd) (AgentProcessIsolation, error) {
		return &observedBackgroundIsolation{cmd: cmd, terminationFailure: errors.New("worker cleanup failed")}, nil
	}))
	sub := manager.SubscribeTerminal()
	defer manager.UnsubscribeTerminal(sub)
	started, err := manager.Start(WithAgentIdentity(context.Background(), identity), workspaceID, "exit 7")
	if err != nil {
		t.Fatal(err)
	}
	process, err := manager.get(workspaceID, started.ID)
	if err != nil {
		t.Fatal(err)
	}
	select {
	case <-process.done:
	case <-time.After(3 * time.Second):
		t.Fatal("process did not complete after cleanup failure")
	}
	output, err := manager.Output(workspaceID, started.ID, 80)
	if err != nil || output.Running || output.ExitCode == nil || *output.ExitCode != 7 {
		t.Fatalf("leader exit code lost after cleanup failure: output=%#v err=%v", output, err)
	}
	select {
	case event := <-sub.Events:
		if event.ProcessID != started.ID || event.ExitCode == nil || *event.ExitCode != 7 ||
			event.Status != ExecutionStatusFailed || event.Reason != BackgroundTerminalFailure {
			t.Fatalf("unexpected terminal event after cleanup failure: %#v", event)
		}
	case <-time.After(time.Second):
		t.Fatal("missing terminal event after cleanup failure")
	}
	if err := manager.CleanupAgentResources(context.Background(), identity); err == nil {
		t.Fatal("cleanup failure incorrectly released agent private state")
	}
}

func TestBackgroundCleanupWaitsForIsolationHandleCloseBeforePrivateRootRemoval(t *testing.T) {
	t.Setenv(configformat.EnvConfigDir, t.TempDir())
	shell, workspaceID, _ := newShellTestManager(t)
	manager := NewProcessManager(shell.workspaces, shell)
	identity := AgentIdentity{ID: "agent_5144778899aabbcc", Generation: 1}
	root, err := ensureAgentEnvironmentRoot(identity)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = CleanupAgentShellEnvironment(identity) })
	var isolation *blockedBackgroundClose
	manager.SetAgentProcessSandbox(testAgentProcessSandboxFunc(func(_ context.Context, _ AgentProcessRequest, cmd *exec.Cmd) (AgentProcessIsolation, error) {
		isolation = &blockedBackgroundClose{
			observedBackgroundIsolation: &observedBackgroundIsolation{cmd: cmd},
			entered:                     make(chan struct{}), release: make(chan struct{}),
		}
		return isolation, nil
	}))
	started, err := manager.Start(WithAgentIdentity(context.Background(), identity), workspaceID, "echo close-before-remove")
	if err != nil {
		t.Fatal(err)
	}
	defer func() {
		select {
		case <-isolation.release:
		default:
			close(isolation.release)
		}
	}()
	process, err := manager.get(workspaceID, started.ID)
	if err != nil {
		t.Fatal(err)
	}
	select {
	case <-isolation.entered:
	case <-time.After(3 * time.Second):
		t.Fatal("worker did not reach isolation handle close")
	}
	cleanupCtx, cancel := context.WithTimeout(context.Background(), 25*time.Millisecond)
	defer cancel()
	if err := manager.CleanupAgentResources(cleanupCtx, identity); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("cleanup skipped the still-open isolation handle: %v", err)
	}
	if _, err := os.Stat(root); err != nil {
		t.Fatalf("private root was removed before isolation close: %v", err)
	}
	close(isolation.release)
	select {
	case <-process.done:
	case <-time.After(3 * time.Second):
		t.Fatal("worker isolation did not finish after close release")
	}
	if err := manager.CleanupAgentResources(context.Background(), identity); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(root); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("private root was not removed after teardown: %v", err)
	}
}

func TestBackgroundStopConcurrentWithReapDoesNotTerminateClosedIsolation(t *testing.T) {
	t.Setenv(configformat.EnvConfigDir, t.TempDir())
	shell, workspaceID, _ := newShellTestManager(t)
	manager := NewProcessManager(shell.workspaces, shell)
	sub := manager.SubscribeTerminal()
	defer manager.UnsubscribeTerminal(sub)
	identity := AgentIdentity{ID: "agent_abcdef0123456789", Generation: 1}
	t.Cleanup(func() { _ = CleanupAgentShellEnvironment(identity) })
	var isolation *observedBackgroundIsolation
	manager.SetAgentProcessSandbox(testAgentProcessSandboxFunc(func(_ context.Context, _ AgentProcessRequest, cmd *exec.Cmd) (AgentProcessIsolation, error) {
		isolation = &observedBackgroundIsolation{cmd: cmd}
		return isolation, nil
	}))
	started, err := manager.Start(WithAgentIdentity(context.Background(), identity), workspaceID, "echo race-teardown")
	if err != nil {
		t.Fatal(err)
	}
	process, err := manager.get(workspaceID, started.ID)
	if err != nil {
		t.Fatal(err)
	}
	var wg sync.WaitGroup
	for i := 0; i < 16; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			_, _ = manager.Stop(workspaceID, started.ID, true)
		}()
	}
	wg.Wait()
	select {
	case <-process.done:
	case <-time.After(3 * time.Second):
		t.Fatal("concurrent stop prevented reaping")
	}
	isolation.mu.Lock()
	closed, lateTermination := isolation.closed, isolation.terminatedAfterClose
	isolation.mu.Unlock()
	if closed != 1 || lateTermination {
		t.Fatalf("worker teardown closed=%d terminatedAfterClose=%t", closed, lateTermination)
	}
	select {
	case event := <-sub.Events:
		if event.ProcessID != started.ID {
			t.Fatalf("unexpected terminal process: %#v", event)
		}
	case <-time.After(time.Second):
		t.Fatal("concurrent stop suppressed the terminal event")
	}
	select {
	case duplicate := <-sub.Events:
		t.Fatalf("concurrent stop duplicated terminal event: %#v", duplicate)
	default:
	}
	if err := manager.CleanupAgentResources(context.Background(), identity); err != nil {
		t.Fatal(err)
	}
}
