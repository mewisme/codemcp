package shell

import (
	"context"
	"errors"
	"os/exec"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"

	"go.mewis.me/codemcp/internal/configformat"
)

type testAgentProcessSandbox struct {
	mu         sync.Mutex
	requests   []AgentProcessRequest
	started    int
	terminated int
	forced     int
	closed     int
}

type testAgentProcessIsolation struct {
	sandbox *testAgentProcessSandbox
	cmd     *exec.Cmd
}

func (s *testAgentProcessSandbox) Prepare(_ context.Context, request AgentProcessRequest, cmd *exec.Cmd) (AgentProcessIsolation, error) {
	s.mu.Lock()
	s.requests = append(s.requests, request)
	s.mu.Unlock()
	return &testAgentProcessIsolation{sandbox: s, cmd: cmd}, nil
}

func (p *testAgentProcessIsolation) Start() error {
	p.sandbox.mu.Lock()
	p.sandbox.started++
	p.sandbox.mu.Unlock()
	return p.cmd.Start()
}

func (p *testAgentProcessIsolation) Terminate(force bool) error {
	p.sandbox.mu.Lock()
	p.sandbox.terminated++
	if force {
		p.sandbox.forced++
	}
	p.sandbox.mu.Unlock()
	return signalCommandTree(p.cmd, force)
}

func (p *testAgentProcessIsolation) Close() error {
	p.sandbox.mu.Lock()
	p.sandbox.closed++
	p.sandbox.mu.Unlock()
	return nil
}

type testAgentProcessSandboxFunc func(context.Context, AgentProcessRequest, *exec.Cmd) (AgentProcessIsolation, error)

func (f testAgentProcessSandboxFunc) Prepare(ctx context.Context, request AgentProcessRequest, cmd *exec.Cmd) (AgentProcessIsolation, error) {
	return f(ctx, request, cmd)
}

func TestAgentBackgroundProcessRequiresOSIsolation(t *testing.T) {
	t.Setenv(configformat.EnvConfigDir, t.TempDir())
	shell, workspaceID, _ := newShellTestManager(t)
	processes := NewProcessManager(shell.workspaces, shell)
	processes.SetAgentProcessSandbox(nil)
	agent := agentTestContext("agent_d111111111111111", 1)
	if _, err := processes.Start(agent, workspaceID, "printf inaccessible"); !errors.Is(err, ErrAgentProcessIsolationUnavailable) {
		t.Fatalf("agent start without sandbox: %v", err)
	}
	processes.SetAgentProcessSandbox(testAgentProcessSandboxFunc(func(context.Context, AgentProcessRequest, *exec.Cmd) (AgentProcessIsolation, error) {
		return nil, errors.New("OS sandbox denied")
	}))
	if _, err := processes.Start(agent, workspaceID, "printf inaccessible"); !errors.Is(err, ErrAgentProcessIsolationUnavailable) {
		t.Fatalf("agent start after failed OS sandbox setup: %v", err)
	}
	processes.SetAgentProcessSandbox(testAgentProcessSandboxFunc(func(context.Context, AgentProcessRequest, *exec.Cmd) (AgentProcessIsolation, error) {
		return nil, nil
	}))
	if _, err := processes.Start(agent, workspaceID, "printf inaccessible"); !errors.Is(err, ErrAgentProcessIsolationUnavailable) {
		t.Fatalf("agent start with nil OS sandbox handle: %v", err)
	}
	if info, err := processes.StatusContext(agent, workspaceID, ""); err != nil || len(info) != 0 {
		t.Fatalf("refused agent start registered processes: %#v, %v", info, err)
	}
	processes.SetAgentProcessSandbox(nil)
	started, err := processes.Start(context.Background(), workspaceID, "printf ordinary")
	if err != nil {
		t.Fatalf("ordinary developer process was blocked: %v", err)
	}
	processes.mu.Lock()
	process := processes.processes[started.ID]
	processes.mu.Unlock()
	select {
	case <-process.done:
	case <-time.After(3 * time.Second):
		t.Fatal("ordinary developer process did not finish")
	}
	if output, err := processes.Output(workspaceID, started.ID, 80); err != nil || strings.TrimSpace(output.Stdout) != "ordinary" {
		t.Fatalf("ordinary developer output=%#v, err=%v", output, err)
	}
}

func TestAgentBackgroundProcessRemainsAliveAfterRequestCancellation(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX background-process fixture")
	}
	t.Setenv(configformat.EnvConfigDir, t.TempDir())
	shell, workspaceID, _ := newShellTestManager(t)
	processes := NewProcessManager(shell.workspaces, shell)
	defer func() { _ = processes.Shutdown(context.Background()) }()
	identity := AgentIdentity{ID: "agent_aabbccddee112233", Generation: 1}
	sandbox := &testAgentProcessSandbox{}
	processes.SetAgentProcessSandbox(testAgentProcessSandboxFunc(func(preparationContext context.Context, request AgentProcessRequest, command *exec.Cmd) (AgentProcessIsolation, error) {
		if preparationContext.Done() != nil {
			return nil, errors.New("background sandbox preparation inherited request deadline")
		}
		if got, valid := AgentIdentityFromContext(preparationContext); !valid || got != identity {
			return nil, errors.New("background sandbox preparation lost agent identity")
		}
		// Model the Linux wrapper, which replaces the original Cmd with a
		// command bound to the preparation context via exec.CommandContext.
		wrapped := exec.CommandContext(preparationContext, command.Path, command.Args[1:]...)
		wrapped.Dir, wrapped.Env, wrapped.SysProcAttr = command.Dir, command.Env, command.SysProcAttr
		*command = *wrapped
		return &testAgentProcessIsolation{sandbox: sandbox, cmd: command}, nil
	}))
	ctx, cancel := context.WithCancel(WithAgentIdentity(context.Background(), identity))
	started, err := processes.Start(ctx, workspaceID, "sleep 3")
	if err != nil {
		cancel()
		t.Fatal(err)
	}
	processes.mu.Lock()
	process := processes.processes[started.ID]
	processes.mu.Unlock()
	if process == nil {
		cancel()
		t.Fatal("background process missing from owner tracking")
	}
	cancel()
	select {
	case <-process.done:
		t.Fatal("tool request cancellation terminated accepted background process")
	case <-time.After(120 * time.Millisecond):
	}
	cleanupCtx, cleanupCancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cleanupCancel()
	if err := processes.CleanupAgentResources(cleanupCtx, identity); err != nil {
		t.Fatalf("explicit owner cleanup failed: %v", err)
	}
	select {
	case <-process.done:
	case <-time.After(3 * time.Second):
		t.Fatal("explicit owner cleanup failed to finish the background process")
	}
}

func TestAgentBackgroundProcessCancelledBeforeAdmissionDoesNotStart(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX background-process fixture")
	}
	t.Setenv(configformat.EnvConfigDir, t.TempDir())
	shell, workspaceID, _ := newShellTestManager(t)
	processes := NewProcessManager(shell.workspaces, shell)
	defer func() { _ = processes.Shutdown(context.Background()) }()
	identity := AgentIdentity{ID: "agent_aabbccddee112244", Generation: 1}
	ctx, cancel := context.WithCancel(WithAgentIdentity(context.Background(), identity))
	cancel()
	if _, err := processes.Start(ctx, workspaceID, "sleep 3"); err == nil {
		t.Fatal("canceled request admitted a background process")
	}
	processes.mu.RLock()
	count := len(processes.processes)
	processes.mu.RUnlock()
	if count != 0 {
		t.Fatalf("canceled request left %d tracked background processes", count)
	}
}

func TestAgentBackgroundProcessIsolationLifecycle(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX process tree fixture")
	}
	t.Setenv(configformat.EnvConfigDir, t.TempDir())
	shell, workspaceID, root := newShellTestManager(t)
	processes := NewProcessManager(shell.workspaces, shell)
	sandbox := &testAgentProcessSandbox{}
	processes.SetAgentProcessSandbox(sandbox)
	identity := AgentIdentity{ID: "agent_d222222222222222", Generation: 2}
	ctx := WithAgentIdentity(context.Background(), identity)
	started, err := processes.Start(ctx, workspaceID, "printf rooted; sleep 30 &")
	if err != nil {
		t.Fatal(err)
	}
	processes.mu.Lock()
	process := processes.processes[started.ID]
	processes.mu.Unlock()
	select {
	case <-process.done:
	case <-time.After(3 * time.Second):
		_ = processes.CleanupAgentResources(context.Background(), identity)
		t.Fatal("root exit did not release sandboxed descendants")
	}
	output, err := processes.OutputContext(ctx, workspaceID, started.ID, 80)
	if err != nil || !strings.Contains(output.Stdout, "rooted") || output.Running {
		t.Fatalf("unexpected sandbox process output=%#v, err=%v", output, err)
	}
	sandbox.mu.Lock()
	defer sandbox.mu.Unlock()
	if len(sandbox.requests) != 1 || sandbox.requests[0].WorkspaceID != workspaceID || sandbox.requests[0].WorkspaceRoot != root || sandbox.requests[0].CWD != root || sandbox.requests[0].Identity != identity {
		t.Fatalf("OS isolation request=%#v", sandbox.requests)
	}
	if sandbox.started != 1 || sandbox.forced == 0 || sandbox.closed != 1 {
		t.Fatalf("OS isolation lifecycle: start=%d force=%d close=%d", sandbox.started, sandbox.forced, sandbox.closed)
	}
}

func TestAgentBackgroundProcessCleanupTerminatesDescendants(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX process tree fixture")
	}
	t.Setenv(configformat.EnvConfigDir, t.TempDir())
	shell, workspaceID, _ := newShellTestManager(t)
	processes := NewProcessManager(shell.workspaces, shell)
	sandbox := &testAgentProcessSandbox{}
	processes.SetAgentProcessSandbox(sandbox)
	identity := AgentIdentity{ID: "agent_d333333333333333", Generation: 1}
	ctx := WithAgentIdentity(context.Background(), identity)
	started, err := processes.Start(ctx, workspaceID, "printf ready; sleep 30 & wait")
	if err != nil {
		t.Fatal(err)
	}
	cleanupCtx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	if err := processes.CleanupAgentResources(cleanupCtx, identity); err != nil {
		t.Fatalf("agent cleanup did not terminate process tree: %v", err)
	}
	sandbox.mu.Lock()
	forced, closed := sandbox.forced, sandbox.closed
	sandbox.mu.Unlock()
	if forced == 0 || closed == 0 {
		t.Fatalf("agent cleanup did not release isolation: force=%d close=%d", forced, closed)
	}
	if _, err := processes.OutputContext(ctx, workspaceID, started.ID, 80); !errors.Is(err, ErrAgentResourcesClosed) {
		t.Fatalf("cleaned attempt retained background process access: %v", err)
	}
}
