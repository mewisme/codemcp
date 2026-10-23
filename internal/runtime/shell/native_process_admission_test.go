package shell

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
	"time"

	"go.mewis.me/codemcp/internal/configformat"
)

type blockingAgentProcessIsolation struct {
	cmd     *exec.Cmd
	manager *ProcessManager
	entered chan struct{}
	release chan struct{}
}

type internallyReapedBackgroundIsolation struct {
	cmd            *exec.Cmd
	startErr       error
	terminateCalls int
	closeCalls     int
}

func (process *internallyReapedBackgroundIsolation) Start() error {
	if err := process.cmd.Start(); err != nil {
		return err
	}
	if err := process.cmd.Wait(); err != nil {
		return err
	}
	return process.startErr
}

func (process *internallyReapedBackgroundIsolation) Terminate(bool) error {
	process.terminateCalls++
	return errors.New("previously reaped process was terminated twice")
}

func (process *internallyReapedBackgroundIsolation) Close() error {
	process.closeCalls++
	return nil
}

func TestBackgroundAdmissionFailureAfterInternalReapAvoidsDoubleWait(t *testing.T) {
	t.Setenv(configformat.EnvConfigDir, t.TempDir())
	shell, workspaceID, _ := newShellTestManager(t)
	processes := NewProcessManager(shell.workspaces, shell)
	identity := AgentIdentity{ID: "agent_0123456789abcdef", Generation: 1}
	t.Cleanup(func() { _ = CleanupAgentShellEnvironment(identity) })
	denied := errors.New("native worker failed after internal process reap")
	var isolation *internallyReapedBackgroundIsolation
	processes.SetAgentProcessSandbox(testAgentProcessSandboxFunc(func(_ context.Context, _ AgentProcessRequest, command *exec.Cmd) (AgentProcessIsolation, error) {
		isolation = &internallyReapedBackgroundIsolation{cmd: command, startErr: denied}
		return isolation, nil
	}))
	if _, err := processes.Start(WithAgentIdentity(context.Background(), identity), workspaceID, "echo reaped"); !errors.Is(err, denied) {
		t.Fatalf("background launcher lost the original admission failure: %v", err)
	}
	if isolation == nil || isolation.terminateCalls != 0 || isolation.closeCalls != 1 {
		t.Fatalf("internally reaped worker was finalized twice: %#v", isolation)
	}
	if diagnostics := processes.Diagnostics(); diagnostics.Running != 0 {
		t.Fatalf("failed native admission registered a running process: %#v", diagnostics)
	}
}

func (process *blockingAgentProcessIsolation) Start() error {
	close(process.entered)
	<-process.release
	_ = process.manager.Diagnostics()
	return process.cmd.Start()
}

func (process *blockingAgentProcessIsolation) Terminate(force bool) error {
	return signalCommandTree(process.cmd, force)
}

func (process *blockingAgentProcessIsolation) Close() error { return nil }

func TestManagedProcessAdmissionDoesNotHoldRuntimeLockOrOutliveCleanupFence(t *testing.T) {
	t.Setenv(configformat.EnvConfigDir, t.TempDir())
	shell, workspaceID, _ := newShellTestManager(t)
	processes := NewProcessManager(shell.workspaces, shell)
	identity := AgentIdentity{ID: "agent_59ab22cd88ef1144", Generation: 1}
	ctx := WithAgentIdentity(context.Background(), identity)
	root, err := ensureAgentEnvironmentRoot(identity)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = CleanupAgentShellEnvironment(identity) })
	gate := &blockingAgentProcessIsolation{
		manager: processes,
		entered: make(chan struct{}),
		release: make(chan struct{}),
	}
	processes.SetAgentProcessSandbox(testAgentProcessSandboxFunc(func(_ context.Context, _ AgentProcessRequest, cmd *exec.Cmd) (AgentProcessIsolation, error) {
		gate.cmd = cmd
		return gate, nil
	}))
	finished := make(chan error, 1)
	go func() {
		_, err := processes.Start(ctx, workspaceID, "echo should-not-survive-agent-cleanup")
		finished <- err
	}()
	select {
	case <-gate.entered:
	case <-time.After(3 * time.Second):
		t.Fatal("process did not reach isolated OS launch admission")
	}
	diagnosticsDone := make(chan struct{})
	go func() {
		_ = processes.Diagnostics()
		close(diagnosticsDone)
	}()
	select {
	case <-diagnosticsDone:
	case <-time.After(time.Second):
		t.Fatal("pending broker/OS start blocked process manager diagnostics")
	}
	cleanupCtx, cancel := context.WithTimeout(context.Background(), 30*time.Millisecond)
	defer cancel()
	if err := processes.CleanupAgentResources(cleanupCtx, identity); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("agent cleanup passed an unresolved native process admission: %v", err)
	}
	if _, err := os.Stat(root); err != nil {
		t.Fatalf("cleanup deleted agent private state before launch resolution: %v", err)
	}
	close(gate.release)
	select {
	case err := <-finished:
		if !errors.Is(err, ErrAgentResourcesClosed) {
			t.Fatalf("process crossed a closed agent admission fence: %v", err)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("denied pending process was not reaped")
	}
	if err := processes.CleanupAgentResources(context.Background(), identity); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(root); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("finished agent was not cleaned up: %v", err)
	}
}

func TestManagedProcessPreparationIsTrackedBeforeBrokerReturns(t *testing.T) {
	t.Setenv(configformat.EnvConfigDir, t.TempDir())
	shell, workspaceID, _ := newShellTestManager(t)
	processes := NewProcessManager(shell.workspaces, shell)
	identity := AgentIdentity{ID: "agent_1199aabbccddeeff", Generation: 1}
	ctx := WithAgentIdentity(context.Background(), identity)
	root, err := ensureAgentEnvironmentRoot(identity)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = CleanupAgentShellEnvironment(identity) })
	entered := make(chan struct{})
	release := make(chan struct{})
	processes.SetAgentProcessSandbox(testAgentProcessSandboxFunc(func(_ context.Context, _ AgentProcessRequest, cmd *exec.Cmd) (AgentProcessIsolation, error) {
		close(entered)
		<-release
		return &blockingAgentProcessIsolation{cmd: cmd, manager: processes, entered: make(chan struct{}), release: make(chan struct{})}, nil
	}))
	finished := make(chan error, 1)
	go func() {
		_, err := processes.Start(ctx, workspaceID, "echo must-not-start-after-agent-cleanup")
		finished <- err
	}()
	select {
	case <-entered:
	case <-time.After(3 * time.Second):
		t.Fatal("sandbox preparation did not begin")
	}
	probe := make(chan struct{})
	go func() { _ = processes.Diagnostics(); close(probe) }()
	select {
	case <-probe:
	case <-time.After(time.Second):
		t.Fatal("blocked provider preparation held process manager lock")
	}
	cleanupCtx, cancel := context.WithTimeout(context.Background(), 30*time.Millisecond)
	defer cancel()
	if err := processes.CleanupAgentResources(cleanupCtx, identity); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("cleanup forgot a pending provider preparation: %v", err)
	}
	if _, err := os.Stat(root); err != nil {
		t.Fatalf("cleanup deleted private root before preparation ended: %v", err)
	}
	close(release)
	select {
	case err := <-finished:
		if !errors.Is(err, ErrAgentResourcesClosed) {
			t.Fatalf("provider preparation crossed the cleanup fence: %v", err)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("blocked provider preparation never returned")
	}
	if err := processes.CleanupAgentResources(context.Background(), identity); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(root); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("private root leaked after provider preparation stopped: %v", err)
	}
}

func TestNativeAdmissionRejectsAdditionalHostEnvironmentControls(t *testing.T) {
	t.Setenv(configformat.EnvConfigDir, t.TempDir())
	root := t.TempDir()
	base := nativeWorkerTestEnvironment(root)
	for _, test := range []struct {
		name  string
		entry string
	}{
		{name: "bash-startup", entry: "BASH_ENV=" + filepath.Join(t.TempDir(), "startup.sh")},
		{name: "git-injection", entry: "GIT_CONFIG_COUNT=1"},
		{name: "host-npm-config", entry: "NPM_CONFIG_USERCONFIG=" + filepath.Join(t.TempDir(), "npmrc")},
		{name: "host-secret", entry: "SSH_AUTH_SOCK=" + filepath.Join(t.TempDir(), "socket")},
		{name: "unexpected-control", entry: "CM_CONTROL_APPROVAL=1"},
	} {
		t.Run(test.name, func(t *testing.T) {
			entries := append(append([]string(nil), base...), test.entry)
			if err := validateNativeAgentEnvironment(root, entries); !errors.Is(err, ErrNativeAgentLauncherUnavailable) {
				t.Fatalf("native worker accepted unauthorized host environment variable: %v", err)
			}
		})
	}
}

func TestNativeAdmissionRejectsSymlinkedPrivateRoot(t *testing.T) {
	t.Setenv(configformat.EnvConfigDir, t.TempDir())
	workspace := t.TempDir()
	private := t.TempDir()
	redirect := filepath.Join(t.TempDir(), "redirected-worker-home")
	if err := os.Symlink(private, redirect); err != nil {
		t.Skipf("symlinks are unavailable on this host: %v", err)
	}
	identity := AgentIdentity{ID: "agent_1a2b3c4d5e6f7081", Generation: 1}
	ctx := WithAgentIdentity(context.Background(), identity)
	command := exec.CommandContext(ctx, "go", "version")
	command.Dir = workspace
	command.Env = nativeWorkerTestEnvironment(redirect)
	request := AgentProcessRequest{WorkspaceID: "workspace-a", WorkspaceRoot: workspace, CWD: workspace, AgentRoot: redirect, Identity: identity}
	if err := validateNativeAgentRequest(ctx, request, command); !errors.Is(err, ErrNativeAgentLauncherUnavailable) {
		t.Fatalf("native broker accepted a symlink redirected worker root: %v", err)
	}
}
