//go:build linux

package shell

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"os"
	"os/exec"
	"slices"
	"strings"
	"sync"
	"time"

	"go.mewis.me/codemcp/internal/credentialbroker"
	"go.mewis.me/codemcp/internal/credentialbroker/worker"
)

type linuxNativeProcessConfig struct {
	worker       worker.Config
	supervisorID string
}

func NewLinuxNativeProcessLauncher(endpoint credentialbroker.Config, cfg worker.Config, keyPath, supervisorID string, principal NativeWorkerPrincipal) (NativeAgentLauncher, error) {
	if len(supervisorID) != 64 || strings.Trim(supervisorID, "0123456789abcdef") != "" {
		return nil, ErrNativeAgentLauncherUnavailable
	}
	gate, err := NewLinuxNativeBrokerGate(endpoint, cfg, keyPath)
	if err != nil {
		return nil, err
	}
	cfg.OperatorConfigRoots = slices.Clone(cfg.OperatorConfigRoots)
	gate.resources.(*linuxNativeWorkerResources).process = &linuxNativeProcessConfig{worker: cfg, supervisorID: supervisorID}
	if err := validateBrokerWorkerSeparation(endpoint, principal); err != nil {
		return nil, errors.Join(ErrNativeAgentLauncherUnavailable, err)
	}
	return NewOSNativeWorkerLauncher(principal, gate)
}

func (gate *NativeBrokerGate) PrepareNativeWorkerProcess(ctx context.Context, request AgentProcessRequest, command *exec.Cmd, principal NativeWorkerPrincipal, background bool) (AgentProcessWaiter, error) {
	if gate == nil || ctx == nil || command == nil {
		return nil, ErrProtectedBrokerNotReady
	}
	resources, ok := gate.resources.(*linuxNativeWorkerResources)
	if !ok || resources.process == nil {
		return nil, ErrProtectedBrokerNotReady
	}
	if err := gate.AuthorizeNativeWorker(ctx, request, principal); err != nil {
		return nil, err
	}
	if err := validateNativeAgentRequest(ctx, request, command); err != nil {
		return nil, err
	}
	client, ok := resources.client.(*worker.LinuxController)
	if !ok {
		return nil, ErrProtectedBrokerNotReady
	}
	lease, err := nativeWorkerLaunchLease(ctx, request, principal)
	if err != nil {
		return nil, err
	}
	var nonce [16]byte
	if _, err := rand.Read(nonce[:]); err != nil {
		return nil, err
	}
	launch := worker.LaunchRequest{Lease: lease, SupervisorID: resources.process.supervisorID,
		ExecutionID: hex.EncodeToString(nonce[:]), Executable: command.Path, Arguments: slices.Clone(command.Args),
		Environment: slices.Clone(command.Env), Directory: command.Dir}
	if _, err := worker.LaunchGrantScope(resources.process.worker, launch); err != nil {
		return nil, err
	}
	return &brokerNativeProcess{ctx: ctx, command: command, request: launch, cfg: resources.process.worker,
		background: background, launch: client.LaunchProcess}, nil
}

func nativeWorkerLaunchLease(ctx context.Context, request AgentProcessRequest, principal NativeWorkerPrincipal) (worker.RootLease, error) {
	agentEnvironmentRoots.Lock()
	defer agentEnvironmentRoots.Unlock()
	current, ok := agentEnvironmentRoots.reservations[request.Identity.key()]
	if !ok || !agentEnvironmentRoots.native[request.Identity.key()] || current.failure != nil ||
		current.scope != (NativeWorkerRootScope{WorkspaceID: request.WorkspaceID, WorkspaceRoot: request.WorkspaceRoot,
			Root: request.AgentRoot, Identity: request.Identity}) {
		return worker.RootLease{}, ErrNativeAgentLauncherUnavailable
	}
	reservation, ok := current.reservation.(interface {
		LaunchLease(context.Context) (worker.RootLease, error)
	})
	if !ok {
		return worker.RootLease{}, ErrNativeAgentLauncherUnavailable
	}
	lease, err := reservation.LaunchLease(ctx)
	expected, scopeErr := nativeWorkerOperationRequest(ctx, current.scope, principal)
	if err != nil || scopeErr != nil || lease.Request != expected || lease.File.Device == 0 || lease.File.Inode == 0 {
		return worker.RootLease{}, errors.Join(ErrNativeAgentLauncherUnavailable, err, scopeErr)
	}
	return lease, nil
}

type brokerNativeProcess struct {
	mu         sync.Mutex
	ctx        context.Context
	command    *exec.Cmd
	request    worker.LaunchRequest
	cfg        worker.Config
	background bool
	launch     func(context.Context, worker.Config, worker.LaunchRequest, worker.ProcessStreams) (worker.ProcessHandle, error)
	process    worker.ProcessHandle
	cancel     context.CancelFunc
	stop       func() bool
	started    bool
	closed     bool
	closeErr   error
}

func (p *brokerNativeProcess) Start() error {
	if p == nil || p.ctx == nil || p.command == nil || p.launch == nil {
		return ErrNativeAgentLauncherUnavailable
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.started || p.closed || p.ctx.Err() != nil {
		return ErrNativeAgentLauncherUnavailable
	}
	p.started = true
	cmd, req := p.command, p.request
	if cmd.Process != nil || len(cmd.ExtraFiles) != 0 || cmd.Path != req.Executable || cmd.Dir != req.Directory ||
		!slices.Equal(cmd.Args, req.Arguments) || !slices.Equal(cmd.Env, req.Environment) {
		return ErrNativeAgentLauncherUnavailable
	}
	stdin, ok := cmd.Stdin.(*os.File)
	if cmd.Stdin == nil {
		var err error
		stdin, err = os.Open(os.DevNull)
		if err != nil {
			return err
		}
		defer stdin.Close()
	} else if !ok || stdin == nil {
		return ErrNativeAgentLauncherUnavailable
	}
	stdout, outOK := cmd.Stdout.(*os.File)
	stderr, errOK := cmd.Stderr.(*os.File)
	if !outOK || !errOK || stdout == nil || stderr == nil {
		return ErrNativeAgentLauncherUnavailable
	}
	lifetime, cancel := context.WithCancel(context.WithoutCancel(p.ctx))
	p.cancel, p.stop = cancel, context.AfterFunc(p.ctx, cancel)
	p.process, p.closeErr = p.launch(lifetime, p.cfg, req, worker.ProcessStreams{Stdin: stdin, Stdout: stdout, Stderr: stderr})
	if p.background {
		p.stop()
	}
	if p.process == nil || p.closeErr != nil || p.ctx.Err() != nil {
		cancel()
		return errors.Join(ErrNativeAgentLauncherUnavailable, p.closeErr, p.ctx.Err())
	}
	return nil
}

func (p *brokerNativeProcess) Wait() (int, error) {
	if p == nil {
		return -1, ErrNativeAgentLauncherUnavailable
	}
	p.mu.Lock()
	process := p.process
	p.mu.Unlock()
	if process == nil {
		return -1, ErrNativeAgentLauncherUnavailable
	}
	return process.Wait(context.Background())
}

func (p *brokerNativeProcess) Terminate(force bool) error {
	if p == nil {
		return os.ErrProcessDone
	}
	p.mu.Lock()
	if p.closed {
		err := p.closeErr
		p.mu.Unlock()
		return err
	}
	if p.process == nil {
		p.mu.Unlock()
		return os.ErrProcessDone
	}
	if !force {
		terminator, ok := p.process.(worker.ProcessTerminator)
		p.mu.Unlock()
		if !ok {
			return ErrNativeGracefulStopUnavailable
		}
		// A pending graceful acknowledgement must not block forced cancellation.
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		return terminator.Terminate(ctx)
	}
	defer p.mu.Unlock()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	err := p.process.Close(ctx)
	p.closeErr = errors.Join(p.closeErr, err)
	return err
}

func (p *brokerNativeProcess) Close() error {
	if p == nil {
		return nil
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.closed {
		return p.closeErr
	}
	p.closed = true
	if p.process != nil {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		p.closeErr = errors.Join(p.closeErr, p.process.Close(ctx))
		cancel()
	}
	if p.stop != nil {
		p.stop()
	}
	if p.cancel != nil {
		p.cancel()
	}
	return p.closeErr
}

var _ AgentProcessWaiter = (*brokerNativeProcess)(nil)
