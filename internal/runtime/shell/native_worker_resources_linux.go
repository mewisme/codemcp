//go:build linux

package shell

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"syscall"

	"go.mewis.me/codemcp/internal/credentialbroker"
	"go.mewis.me/codemcp/internal/credentialbroker/worker"
)

type nativeWorkerOperationClient interface {
	Call(context.Context, worker.Operation, worker.Request) error
}

type linuxNativeWorkerResources struct {
	config        credentialbroker.Config
	controllerGID uint32
	client        nativeWorkerOperationClient
	owner         func(string) (uint32, uint32, error)
	allocator     *worker.LinuxRootAllocator
	stagingParent string
	process       *linuxNativeProcessConfig
}

// NewLinuxNativeBrokerGate adds resource operations without enabling process admission.
func NewLinuxNativeBrokerGate(cfg credentialbroker.Config, rootConfig worker.Config, keyPath string) (*NativeBrokerGate, error) {
	client, err := worker.NewLinuxController(cfg, rootConfig.ControllerGID, keyPath)
	if err != nil {
		return nil, errors.Join(ErrProtectedBrokerNotReady, err)
	}
	allocator, err := worker.NewLinuxRootAllocator(client, rootConfig)
	if err != nil {
		return nil, errors.Join(ErrProtectedBrokerNotReady, err)
	}
	gate := NewNativeBrokerGate(cfg)
	gate.resources = &linuxNativeWorkerResources{config: cfg, controllerGID: rootConfig.ControllerGID, client: client, owner: nativeRootOwner, allocator: allocator, stagingParent: rootConfig.StagingParent}
	return gate, nil
}

func (r *linuxNativeWorkerResources) Reserve(ctx context.Context, scope NativeWorkerRootScope, principal NativeWorkerPrincipal) (NativeWorkerRootReservation, error) {
	if r == nil || r.allocator == nil || scope.Root != "" {
		return nil, ErrProtectedBrokerNotReady
	}
	scope.Root = filepath.Join(r.stagingParent, "reservation")
	req, err := r.request(ctx, scope, principal)
	if err != nil {
		return nil, err
	}
	req.Root = ""
	reservation, err := r.allocator.Reserve(ctx, req)
	if reservation == nil {
		return nil, err
	}
	return reservation, err
}

func nativeRootOwner(path string) (uint32, uint32, error) {
	info, err := os.Lstat(path)
	if err != nil {
		return 0, 0, err
	}
	stat, ok := info.Sys().(*syscall.Stat_t)
	if !ok || !info.IsDir() || info.Mode()&os.ModeSymlink != 0 || stat.Mode&07777 != 0700 {
		return 0, 0, ErrNativeAgentLauncherUnavailable
	}
	return stat.Uid, stat.Gid, nil
}

func nativeWorkerOperationRequest(ctx context.Context, scope NativeWorkerRootScope, principal NativeWorkerPrincipal) (worker.Request, error) {
	if ctx == nil {
		return worker.Request{}, ErrNativeAgentLauncherUnavailable
	}
	if err := ctx.Err(); err != nil {
		return worker.Request{}, err
	}
	identity, managed := AgentIdentityFromContext(ctx)
	if !managed || identity != scope.Identity || identity.key() == "" || len(identity.key()) > 128 ||
		strings.TrimSpace(scope.WorkspaceID) == "" || len(scope.WorkspaceID) > 128 ||
		principal.Token != 0 || principal.UserID == 0 || principal.UserID == ^uint32(0) || principal.GroupID == 0 || principal.GroupID == ^uint32(0) {
		return worker.Request{}, ErrNativeAgentLauncherUnavailable
	}
	for _, path := range []string{scope.WorkspaceRoot, scope.Root} {
		if !filepath.IsAbs(path) || filepath.Clean(path) != path || path == "/" || strings.ContainsRune(path, 0) {
			return worker.Request{}, ErrNativeAgentLauncherUnavailable
		}
	}
	if pathWithinRoot(scope.Root, scope.WorkspaceRoot) || pathWithinRoot(scope.WorkspaceRoot, scope.Root) {
		return worker.Request{}, ErrNativeAgentLauncherUnavailable
	}
	return worker.Request{WorkspaceID: scope.WorkspaceID, AttemptID: identity.key(), WorkspaceRoot: scope.WorkspaceRoot, Root: scope.Root,
		WorkerUID: principal.UserID, WorkerGID: principal.GroupID}, nil
}

func (r *linuxNativeWorkerResources) request(ctx context.Context, scope NativeWorkerRootScope, principal NativeWorkerPrincipal) (worker.Request, error) {
	if r == nil || r.client == nil || r.owner == nil || r.controllerGID == 0 {
		return worker.Request{}, ErrProtectedBrokerNotReady
	}
	if err := validateBrokerWorkerSeparation(r.config, principal); err != nil {
		return worker.Request{}, errors.Join(ErrProtectedBrokerNotReady, err)
	}
	return nativeWorkerOperationRequest(ctx, scope, principal)
}

func (r *linuxNativeWorkerResources) Provision(ctx context.Context, request AgentProcessRequest, principal NativeWorkerPrincipal) error {
	scope := NativeWorkerRootScope{WorkspaceID: request.WorkspaceID, WorkspaceRoot: request.WorkspaceRoot, Root: request.AgentRoot, Identity: request.Identity}
	req, err := r.request(ctx, scope, principal)
	if err != nil {
		return err
	}
	uid, gid, err := r.owner(req.Root)
	if err != nil {
		return errors.Join(ErrProtectedBrokerNotReady, err)
	}
	// Ownership selects the operation; the broker still verifies the durable lease and inode.
	operation := worker.OperationProvision
	if uid == principal.UserID && gid == principal.GroupID {
		operation = worker.OperationVerify
	} else if uid != uint32(r.config.ControllerUID) || gid != r.controllerGID {
		return ErrProtectedBrokerNotReady
	}
	if err := handoffNativeEnvironmentRoot(ctx, request); err != nil {
		return err
	}
	return r.client.Call(ctx, operation, req)
}

func (r *linuxNativeWorkerResources) Verify(ctx context.Context, request AgentProcessRequest, principal NativeWorkerPrincipal) error {
	scope := NativeWorkerRootScope{WorkspaceID: request.WorkspaceID, WorkspaceRoot: request.WorkspaceRoot, Root: request.AgentRoot, Identity: request.Identity}
	req, err := r.request(ctx, scope, principal)
	if err != nil {
		return err
	}
	return r.client.Call(ctx, worker.OperationVerify, req)
}

func (r *linuxNativeWorkerResources) Release(ctx context.Context, scope NativeWorkerRootScope, principal NativeWorkerPrincipal) error {
	req, err := r.request(ctx, scope, principal)
	if err != nil {
		return err
	}
	return r.client.Call(ctx, worker.OperationRelease, req)
}

var _ NativeWorkerRootScopeAuthority = (*NativeBrokerGate)(nil)
