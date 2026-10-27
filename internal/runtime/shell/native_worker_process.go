package shell

import (
	"context"
	"errors"
	"fmt"
	"os/exec"
	"sync"
)

var ErrNativeGracefulStopUnavailable = errors.New("broker-owned worker graceful signaling is not provisioned; forced termination is required")

type NativeWorkerPrincipal struct {
	UserID  uint32
	GroupID uint32
	Token   uintptr
}

type NativeWorkerReadiness interface {
	AuthorizeNativeWorker(context.Context, AgentProcessRequest, NativeWorkerPrincipal) error
}

type nativeWorkerProcessAuthority interface {
	PrepareNativeWorkerProcess(context.Context, AgentProcessRequest, *exec.Cmd, NativeWorkerPrincipal, bool) (AgentProcessWaiter, error)
}

type NativeWorkerAccessVerifier interface {
	VerifyNativeWorkerAccess(context.Context, AgentProcessRequest, NativeWorkerPrincipal) error
}

type NativeWorkerRootReleaser interface {
	ReleaseNativeWorkerRoot(context.Context, AgentIdentity, string) error
}

type NativeWorkerRootAuthority interface {
	ReleaseNativeWorkerResources(context.Context, AgentIdentity, string, NativeWorkerPrincipal) error
}

type NativeWorkerRootScope struct {
	WorkspaceID   string
	WorkspaceRoot string
	Root          string
	Identity      AgentIdentity
}

type NativeWorkerRootScopeAuthority interface {
	ReleaseNativeWorkerScope(context.Context, NativeWorkerRootScope, NativeWorkerPrincipal) error
}

type NativeWorkerRootScopeReleaser interface {
	ReleaseNativeWorkerRootScope(context.Context, NativeWorkerRootScope) error
}

type NativeWorkerRootProvisioner interface {
	ProvisionNativeWorkerRoot(context.Context, AgentProcessRequest, NativeWorkerPrincipal) error
}

type osNativeWorkerLauncher struct {
	principal NativeWorkerPrincipal
	readiness NativeWorkerReadiness
}

func (launcher *osNativeWorkerLauncher) ReserveNativeWorkerRoot(ctx context.Context, scope NativeWorkerRootScope) (NativeWorkerRootReservation, error) {
	if launcher == nil || launcher.readiness == nil {
		return nil, ErrNativeAgentLauncherUnavailable
	}
	reserver, ok := launcher.readiness.(NativeWorkerRootReservationAuthority)
	if !ok {
		return nil, ErrNativeAgentLauncherUnavailable
	}
	return reserver.ReserveNativeWorkerRoot(ctx, scope, launcher.principal)
}

func (launcher *osNativeWorkerLauncher) CheckNativeAdmission(ctx context.Context) error {
	if launcher == nil || launcher.readiness == nil {
		return ErrNativeAgentLauncherUnavailable
	}
	if ctx == nil {
		return errors.Join(ErrNativeAgentLauncherUnavailable, errors.New("native admission requires a context"))
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	if err := validateOSNativeWorkerPrincipal(launcher.principal); err != nil {
		return errors.Join(ErrNativeAgentLauncherUnavailable, err)
	}
	if gate, ok := launcher.readiness.(*NativeBrokerGate); ok {
		if err := validateBrokerWorkerSeparation(gate.config, launcher.principal); err != nil {
			return errors.Join(ErrProtectedBrokerNotReady, err)
		}
	}
	if readiness, ok := launcher.readiness.(interface{ Check(context.Context) error }); ok {
		if err := readiness.Check(ctx); err != nil {
			return err
		}
		return ctx.Err()
	}
	return errors.Join(ErrNativeAgentLauncherUnavailable, errors.New("protected worker broker has no authoritative readiness preflight"))
}

func NewOSNativeWorkerLauncher(principal NativeWorkerPrincipal, readiness NativeWorkerReadiness) (NativeAgentLauncher, error) {
	if readiness == nil {
		return nil, ErrNativeAgentLauncherUnavailable
	}
	if _, ok := readiness.(interface{ Check(context.Context) error }); !ok {
		return nil, errors.Join(ErrNativeAgentLauncherUnavailable, errors.New("protected broker does not implement authoritative preflight"))
	}
	if _, ok := readiness.(NativeWorkerRootProvisioner); !ok {
		return nil, errors.Join(ErrNativeAgentLauncherUnavailable, errors.New("broker cannot provision private worker resources"))
	}
	if _, ok := readiness.(NativeWorkerRootAuthority); !ok {
		return nil, errors.Join(ErrNativeAgentLauncherUnavailable, errors.New("broker cannot release private worker resources"))
	}
	if _, ok := readiness.(NativeWorkerAccessVerifier); !ok {
		return nil, errors.Join(ErrNativeAgentLauncherUnavailable, errors.New("broker cannot verify restricted worker resource access"))
	}
	if err := validateOSNativeWorkerPrincipal(principal); err != nil {
		return nil, fmt.Errorf("%w: %v", ErrNativeAgentLauncherUnavailable, err)
	}
	return &osNativeWorkerLauncher{principal: principal, readiness: readiness}, nil
}

func (launcher *osNativeWorkerLauncher) prepare(ctx context.Context, request AgentProcessRequest, cmd *exec.Cmd) error {
	if launcher == nil || launcher.readiness == nil {
		return ErrNativeAgentLauncherUnavailable
	}
	if err := validateNativeAgentRequest(ctx, request, cmd); err != nil {
		return err
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	if err := launcher.readiness.AuthorizeNativeWorker(ctx, request, launcher.principal); err != nil {
		return errors.Join(ErrNativeAgentLauncherUnavailable, err)
	}
	provisioner, ok := launcher.readiness.(NativeWorkerRootProvisioner)
	if !ok {
		return errors.Join(ErrNativeAgentLauncherUnavailable, errors.New("protected broker worker-root provisioning is unavailable"))
	}
	if err := provisioner.ProvisionNativeWorkerRoot(ctx, request, launcher.principal); err != nil {
		return errors.Join(ErrNativeAgentLauncherUnavailable, err)
	}
	if err := launcher.authorize(ctx, request); err != nil {
		return err
	}
	if _, remote := launcher.readiness.(nativeWorkerProcessAuthority); remote {
		return nil
	}
	if err := prepareOSNativeWorkerCommand(cmd, launcher.principal); err != nil {
		return errors.Join(ErrNativeAgentLauncherUnavailable, err)
	}
	return nil
}

func (launcher *osNativeWorkerLauncher) authorize(ctx context.Context, request AgentProcessRequest) error {
	if err := launcher.readiness.AuthorizeNativeWorker(ctx, request, launcher.principal); err != nil {
		return errors.Join(ErrNativeAgentLauncherUnavailable, err)
	}
	if err := verifyNativeWorkerAccess(ctx, request, launcher.principal, launcher.readiness); err != nil {
		return errors.Join(ErrNativeAgentLauncherUnavailable, err)
	}
	if err := validateOSNativeWorkerPrincipal(launcher.principal); err != nil {
		return errors.Join(ErrNativeAgentLauncherUnavailable, err)
	}
	if err := validateOSNativeWorkerResources(ctx, request, launcher.principal, launcher.readiness); err != nil {
		return errors.Join(ErrNativeAgentLauncherUnavailable, err)
	}
	return nil
}

func verifyNativeWorkerAccess(ctx context.Context, request AgentProcessRequest, principal NativeWorkerPrincipal, readiness NativeWorkerReadiness) error {
	verifier, ok := readiness.(NativeWorkerAccessVerifier)
	if !ok {
		return errors.New("protected broker worker-access verifier is missing")
	}
	return verifier.VerifyNativeWorkerAccess(ctx, request, principal)
}

func (launcher *osNativeWorkerLauncher) PrepareForeground(ctx context.Context, request AgentProcessRequest, cmd *exec.Cmd) (AgentProcessIsolation, error) {
	return launcher.prepareAdmission(ctx, request, cmd, false)
}

func (launcher *osNativeWorkerLauncher) PrepareBackground(ctx context.Context, request AgentProcessRequest, cmd *exec.Cmd) (AgentProcessIsolation, error) {
	return launcher.prepareAdmission(ctx, request, cmd, true)
}

func (launcher *osNativeWorkerLauncher) prepareAdmission(ctx context.Context, request AgentProcessRequest, cmd *exec.Cmd, background bool) (AgentProcessIsolation, error) {
	if err := launcher.prepare(ctx, request, cmd); err != nil {
		return nil, err
	}
	if authority, remote := launcher.readiness.(nativeWorkerProcessAuthority); remote {
		process, err := authority.PrepareNativeWorkerProcess(ctx, request, cmd, launcher.principal, background)
		if err != nil || process == nil {
			return process, errors.Join(ErrNativeAgentLauncherUnavailable, err)
		}
		admission := &nativeAdmissionProcess{launcher: launcher, ctx: ctx, request: request, command: cmd, process: process}
		return &nativeAdmissionWaiter{nativeAdmissionProcess: admission, waiter: process}, nil
	}
	return launcher.admission(ctx, request, cmd), nil
}

type nativeAdmissionWaiter struct {
	*nativeAdmissionProcess
	waiter AgentProcessWaiter
}

func (admission *nativeAdmissionWaiter) Wait() (int, error) { return admission.waiter.Wait() }

type nativeAdmissionProcess struct {
	mu       sync.Mutex
	launcher *osNativeWorkerLauncher
	ctx      context.Context
	request  AgentProcessRequest
	command  *exec.Cmd
	process  AgentProcessIsolation
	started  bool
	closed   bool
}

func (launcher *osNativeWorkerLauncher) admission(ctx context.Context, request AgentProcessRequest, cmd *exec.Cmd) AgentProcessIsolation {
	return &nativeAdmissionProcess{launcher: launcher, ctx: ctx, request: request, command: cmd, process: newNativeWorkerProcess(cmd)}
}

func (admission *nativeAdmissionProcess) Start() error {
	if admission == nil || admission.process == nil || admission.launcher == nil || admission.ctx == nil {
		return ErrNativeAgentLauncherUnavailable
	}
	admission.mu.Lock()
	defer admission.mu.Unlock()
	if admission.closed {
		return errors.Join(ErrNativeAgentLauncherUnavailable, errors.New("native worker launch admission has been closed"))
	}
	if admission.started {
		return errors.Join(ErrNativeAgentLauncherUnavailable, errors.New("native worker launch admission is single-use"))
	}
	admission.started = true
	if err := admission.ctx.Err(); err != nil {
		return err
	}
	if err := validateNativeAgentRequest(admission.ctx, admission.request, admission.command); err != nil {
		return err
	}
	if err := admission.launcher.authorize(admission.ctx, admission.request); err != nil {
		return err
	}
	if err := admission.launcher.CheckNativeAdmission(admission.ctx); err != nil {
		return errors.Join(ErrNativeAgentLauncherUnavailable, err)
	}
	if err := admission.ctx.Err(); err != nil {
		return err
	}
	return admission.process.Start()
}

func (admission *nativeAdmissionProcess) Terminate(force bool) error {
	if admission == nil || admission.process == nil {
		return ErrNativeAgentLauncherUnavailable
	}
	return admission.process.Terminate(force)
}

func (admission *nativeAdmissionProcess) Close() error {
	if admission == nil || admission.process == nil {
		return nil
	}
	admission.mu.Lock()
	defer admission.mu.Unlock()
	if admission.closed {
		return nil
	}
	admission.closed = true
	return admission.process.Close()
}

func (launcher *osNativeWorkerLauncher) ReleaseNativeWorkerRoot(ctx context.Context, identity AgentIdentity, root string) error {
	if launcher == nil || launcher.readiness == nil || ctx == nil || identity.key() == "" || root == "" {
		return ErrNativeAgentLauncherUnavailable
	}
	authority, ok := launcher.readiness.(NativeWorkerRootAuthority)
	if !ok {
		return errors.Join(ErrNativeAgentLauncherUnavailable, errors.New("protected broker worker state release is unavailable"))
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	return authority.ReleaseNativeWorkerResources(ctx, identity, root, launcher.principal)
}

func (launcher *osNativeWorkerLauncher) ReleaseNativeWorkerRootScope(ctx context.Context, scope NativeWorkerRootScope) error {
	if launcher == nil || launcher.readiness == nil || ctx == nil || scope.Identity.key() == "" || scope.Root == "" {
		return ErrNativeAgentLauncherUnavailable
	}
	authority, ok := launcher.readiness.(NativeWorkerRootScopeAuthority)
	if !ok {
		if scope.WorkspaceRoot == "" {
			if legacy, supported := launcher.readiness.(NativeWorkerRootAuthority); supported {
				return legacy.ReleaseNativeWorkerResources(ctx, scope.Identity, scope.Root, launcher.principal)
			}
		}
		return errors.Join(ErrNativeAgentLauncherUnavailable, errors.New("protected broker cannot release the complete worker lease scope"))
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	return authority.ReleaseNativeWorkerScope(ctx, scope, launcher.principal)
}
