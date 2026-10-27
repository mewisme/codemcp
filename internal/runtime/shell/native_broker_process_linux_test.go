//go:build linux

package shell

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"go.mewis.me/codemcp/internal/credentialbroker/worker"
)

type brokerProcessHandleFixture struct {
	ctx      context.Context
	closeErr error
	closed   int
}

type brokerGracefulHandleFixture struct {
	*brokerProcessHandleFixture
	signals int
	failure error
}

func (p *brokerGracefulHandleFixture) Terminate(ctx context.Context) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	p.signals++
	return p.failure
}

type blockedBrokerGracefulHandleFixture struct {
	*brokerProcessHandleFixture
	entered chan struct{}
	release chan struct{}
	once    sync.Once
}

type managedBrokerGracefulHandleFixture struct {
	entered chan struct{}
	done    chan struct{}
	once    sync.Once
	failure error
}

func (p *managedBrokerGracefulHandleFixture) Wait(ctx context.Context) (int, error) {
	select {
	case <-ctx.Done():
		return -1, ctx.Err()
	case <-p.done:
		return 137, nil
	}
}

func (p *managedBrokerGracefulHandleFixture) Terminate(ctx context.Context) error {
	close(p.entered)
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-p.done:
		return p.failure
	}
}

func (p *managedBrokerGracefulHandleFixture) Close(context.Context) error {
	p.once.Do(func() { close(p.done) })
	return nil
}

func (p *blockedBrokerGracefulHandleFixture) Terminate(ctx context.Context) error {
	close(p.entered)
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-p.release:
		return nil
	}
}

func (p *blockedBrokerGracefulHandleFixture) Close(ctx context.Context) error {
	p.once.Do(func() { close(p.release) })
	return p.brokerProcessHandleFixture.Close(ctx)
}

func (p *brokerProcessHandleFixture) Wait(context.Context) (int, error) { return 23, nil }
func (p *brokerProcessHandleFixture) Close(context.Context) error {
	p.closed++
	return p.closeErr
}

func brokerProcessFixture(t *testing.T, background bool) (*brokerNativeProcess, *brokerProcessHandleFixture, context.CancelFunc) {
	t.Helper()
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	ctx, cancel := context.WithCancel(t.Context())
	t.Cleanup(cancel)
	cmd := &exec.Cmd{Path: "/usr/bin/sh", Args: []string{"sh", "-c", "echo broker"}, Env: []string{"PATH=/usr/bin"}, Dir: "/workspace"}
	stdout, stderr, closeWriters, err := openProcessPipes(cmd, true)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { closeWriters(); _ = stdout.Close(); _ = stderr.Close() })
	process := &brokerNativeProcess{ctx: ctx, command: cmd, background: background,
		request: worker.LaunchRequest{Executable: cmd.Path, Arguments: slices.Clone(cmd.Args), Environment: slices.Clone(cmd.Env), Directory: cmd.Dir}}
	handle := &brokerProcessHandleFixture{}
	process.launch = func(ctx context.Context, _ worker.Config, req worker.LaunchRequest, streams worker.ProcessStreams) (worker.ProcessHandle, error) {
		handle.ctx = ctx
		if req.Executable != cmd.Path || !slices.Equal(req.Environment, cmd.Env) || streams.Stdin == nil || streams.Stdout != cmd.Stdout || streams.Stderr != cmd.Stderr {
			t.Error("broker received changed command or streams")
		}
		return handle, nil
	}
	t.Cleanup(func() { _ = process.Close() })
	return process, handle, cancel
}

func TestBrokerNativeProcessOwnsCompletionWithoutControllerExec(t *testing.T) {
	process, handle, _ := brokerProcessFixture(t, false)
	if err := process.Start(); err != nil {
		t.Fatal(err)
	}
	if process.command.Process != nil || handle.ctx == nil {
		t.Fatal("broker launch fell back to a controller process")
	}
	if code, err := process.Wait(); code != 23 || err != nil {
		t.Fatalf("remote completion lost: %d %v", code, err)
	}
	if err := process.Start(); err == nil {
		t.Fatal("reused a single-use launch")
	}
	if err := process.Close(); err != nil {
		t.Fatal(err)
	}
	if err := process.Close(); err != nil || handle.closed != 1 {
		t.Fatalf("close was not idempotent: closed=%d err=%v", handle.closed, err)
	}
}

func TestBrokerNativeProcessPinsCommandUntilStart(t *testing.T) {
	for name, edit := range map[string]func(*exec.Cmd){
		"executable":  func(c *exec.Cmd) { c.Path = "/bin/other" },
		"arguments":   func(c *exec.Cmd) { c.Args[1] = "changed" },
		"environment": func(c *exec.Cmd) { c.Env[0] = "PATH=/tmp" },
		"directory":   func(c *exec.Cmd) { c.Dir = "/other" },
		"descriptor":  func(c *exec.Cmd) { c.ExtraFiles = []*os.File{os.Stderr} },
		"stdin":       func(c *exec.Cmd) { c.Stdin = strings.NewReader("arbitrary reader") },
	} {
		t.Run(name, func(t *testing.T) {
			process, handle, _ := brokerProcessFixture(t, false)
			edit(process.command)
			if err := process.Start(); err == nil || handle.ctx != nil {
				t.Fatal("changed command reached launch authority")
			}
		})
	}
}

func TestBrokerNativeBackgroundDetachesOnlyAfterAdmission(t *testing.T) {
	for _, background := range []bool{false, true} {
		t.Run(fmt.Sprintf("background=%t", background), func(t *testing.T) {
			process, handle, cancel := brokerProcessFixture(t, background)
			if err := process.Start(); err != nil {
				t.Fatal(err)
			}
			cancel()
			if background {
				select {
				case <-handle.ctx.Done():
					t.Fatal("accepted background inherited tool cancellation")
				default:
				}
			} else {
				select {
				case <-handle.ctx.Done():
				case <-time.After(time.Second):
					t.Fatal("foreground did not inherit cancellation")
				}
			}
			if err := process.Close(); err != nil {
				t.Fatal(err)
			}
			if handle.ctx.Err() == nil {
				t.Fatal("closed worker retained its lifetime context")
			}
		})
	}
}

func TestBrokerNativeBackgroundAdmissionStillCancelsLaunch(t *testing.T) {
	process, _, cancel := brokerProcessFixture(t, true)
	process.launch = func(ctx context.Context, _ worker.Config, _ worker.LaunchRequest, _ worker.ProcessStreams) (worker.ProcessHandle, error) {
		cancel()
		select {
		case <-ctx.Done():
			return nil, ctx.Err()
		case <-time.After(time.Second):
			t.Fatal("background detached before launch admission finished")
			return nil, nil
		}
	}
	if err := process.Start(); !errors.Is(err, context.Canceled) {
		t.Fatalf("lost admission cancellation: %v", err)
	}
}

func TestBrokerNativePartialLaunchRetainsCleanupFailure(t *testing.T) {
	process, handle, _ := brokerProcessFixture(t, false)
	denied, uncertain := errors.New("launch receipt lost"), errors.New("cleanup not proven")
	handle.closeErr = uncertain
	process.launch = func(context.Context, worker.Config, worker.LaunchRequest, worker.ProcessStreams) (worker.ProcessHandle, error) {
		return handle, denied
	}
	if err := process.Start(); !errors.Is(err, denied) {
		t.Fatalf("partial launch lost its failure: %v", err)
	}
	if err := process.Close(); !errors.Is(err, uncertain) || !errors.Is(err, denied) {
		t.Fatalf("partial launch lost cleanup evidence: %v", err)
	}
}

func TestBrokerNativeGracefulStopCannotBecomeForcedCancellation(t *testing.T) {
	process, handle, _ := brokerProcessFixture(t, false)
	if err := process.Start(); err != nil {
		t.Fatal(err)
	}
	if err := process.Terminate(false); !errors.Is(err, ErrNativeGracefulStopUnavailable) || handle.closed != 0 {
		t.Fatalf("graceful stop silently forced cleanup: closed=%d err=%v", handle.closed, err)
	}
	if err := process.Terminate(true); err != nil || handle.closed != 1 {
		t.Fatalf("explicit forced stop did not reach broker: closed=%d err=%v", handle.closed, err)
	}
}

func TestBrokerNativeGracefulStopForwardsSupportedSignalWithoutForcing(t *testing.T) {
	for _, fail := range []bool{false, true} {
		t.Run(fmt.Sprintf("failure=%t", fail), func(t *testing.T) {
			process, handle, _ := brokerProcessFixture(t, false)
			graceful := &brokerGracefulHandleFixture{brokerProcessHandleFixture: handle}
			if fail {
				graceful.failure = errors.New("graceful signal denied")
			}
			process.launch = func(context.Context, worker.Config, worker.LaunchRequest, worker.ProcessStreams) (worker.ProcessHandle, error) {
				return graceful, nil
			}
			if err := process.Start(); err != nil {
				t.Fatal(err)
			}
			err := process.Terminate(false)
			if !errors.Is(err, graceful.failure) || graceful.signals != 1 || handle.closed != 0 {
				t.Fatalf("graceful signal changed authority or forced cleanup: err=%v signals=%d closed=%d", err, graceful.signals, handle.closed)
			}
			if err := process.Terminate(true); err != nil || handle.closed != 1 {
				t.Fatalf("explicit forced cleanup did not remain available: %v closed=%d", err, handle.closed)
			}
		})
	}
}

func TestBrokerNativeForcedStopCanInterruptPendingGracefulAcknowledgement(t *testing.T) {
	process, handle, _ := brokerProcessFixture(t, false)
	graceful := &blockedBrokerGracefulHandleFixture{brokerProcessHandleFixture: handle, entered: make(chan struct{}), release: make(chan struct{})}
	t.Cleanup(func() { graceful.once.Do(func() { close(graceful.release) }) })
	process.launch = func(context.Context, worker.Config, worker.LaunchRequest, worker.ProcessStreams) (worker.ProcessHandle, error) {
		return graceful, nil
	}
	if err := process.Start(); err != nil {
		t.Fatal(err)
	}
	signalled, forced := make(chan error, 1), make(chan error, 1)
	go func() { signalled <- process.Terminate(false) }()
	select {
	case <-graceful.entered:
	case <-time.After(2 * time.Second):
		t.Fatal("graceful request did not reach the broker")
	}
	go func() { forced <- process.Terminate(true) }()
	for _, result := range []<-chan error{forced, signalled} {
		select {
		case err := <-result:
			if err != nil {
				t.Fatal(err)
			}
		case <-time.After(2 * time.Second):
			t.Fatal("pending graceful acknowledgement blocked forced stop")
		}
	}
}

func TestManagedBrokerForcedCleanupInterruptsGracefulWaitAndRetainsIntent(t *testing.T) {
	for generation, operation := range []string{"stop", "cleanup", "shutdown"} {
		t.Run(operation, func(t *testing.T) {
			t.Setenv("CM_CONFIG_DIR", t.TempDir())
			shell, workspaceID, _ := newShellTestManager(t)
			manager := NewProcessManager(shell.workspaces, shell)
			identity := AgentIdentity{ID: "agent_adab091938ef742a", Generation: uint64(generation + 1)}
			ctx := WithAgentIdentity(t.Context(), identity)
			t.Cleanup(func() { _ = CleanupAgentShellEnvironment(identity) })
			interrupted := errors.New("graceful acknowledgement interrupted")
			backend := &managedBrokerGracefulHandleFixture{entered: make(chan struct{}), done: make(chan struct{}), failure: interrupted}
			t.Cleanup(func() { _ = backend.Close(context.Background()) })
			manager.SetAgentProcessSandbox(testAgentProcessSandboxFunc(func(ctx context.Context, _ AgentProcessRequest, cmd *exec.Cmd) (AgentProcessIsolation, error) {
				return &brokerNativeProcess{ctx: ctx, command: cmd, background: true,
					request: worker.LaunchRequest{Executable: cmd.Path, Arguments: slices.Clone(cmd.Args), Environment: slices.Clone(cmd.Env), Directory: cmd.Dir},
					launch: func(context.Context, worker.Config, worker.LaunchRequest, worker.ProcessStreams) (worker.ProcessHandle, error) {
						return backend, nil
					}}, nil
			}))
			started, err := manager.Start(ctx, workspaceID, "echo must-not-run-on-controller")
			if err != nil {
				t.Fatal(err)
			}
			manager.mu.RLock()
			process := manager.processes[started.ID]
			manager.mu.RUnlock()
			deadline, cancel := context.WithTimeout(t.Context(), 3*time.Second)
			defer cancel()
			graceful, forced := make(chan error, 1), make(chan error, 1)
			go func() {
				if operation == "shutdown" {
					graceful <- manager.Shutdown(deadline)
				} else {
					_, err := manager.StopContext(ctx, workspaceID, started.ID, false)
					graceful <- err
				}
			}()
			select {
			case <-backend.entered:
			case <-deadline.Done():
				t.Fatal("graceful request did not enter the broker")
			}
			go func() {
				if operation == "cleanup" {
					forced <- manager.CleanupAgentResources(deadline, identity)
				} else {
					_, err := manager.StopContext(ctx, workspaceID, started.ID, true)
					forced <- err
				}
			}()
			select {
			case err := <-forced:
				if err != nil {
					t.Fatal(err)
				}
			case <-deadline.Done():
				t.Fatal("graceful wait blocked forced process cleanup")
			}
			select {
			case err := <-graceful:
				if !errors.Is(err, interrupted) {
					t.Fatalf("late graceful failure was lost: %v", err)
				}
			case <-deadline.Done():
				t.Fatal("graceful request did not drain after forced cleanup")
			}
			select {
			case <-process.done:
			case <-deadline.Done():
				t.Fatal("process ownership was not finalized")
			}
			process.mu.Lock()
			intent := process.terminal
			process.mu.Unlock()
			want := BackgroundTerminalStopped
			if operation == "shutdown" {
				want = BackgroundTerminalShutdown
			}
			if intent != want || !process.finishedForRelease() {
				t.Fatalf("late acknowledgement changed newer cleanup intent: intent=%s want=%s", intent, want)
			}
		})
	}
}

func TestBrokerProcessAuthorityDoesNotPromoteReadiness(t *testing.T) {
	r, _, request, principal := nativeResourcesFixture(t)
	r.process = &linuxNativeProcessConfig{supervisorID: strings.Repeat("a", 64)}
	gate := NewNativeBrokerGate(r.config)
	gate.resources = r
	ctx := WithAgentIdentity(t.Context(), request.Identity)
	if process, err := gate.PrepareNativeWorkerProcess(ctx, request, &exec.Cmd{}, principal, false); process != nil || !errors.Is(err, ErrProtectedBrokerNotReady) {
		t.Fatalf("transport availability bypassed readiness: %T %v", process, err)
	}
}
