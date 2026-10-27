//go:build linux

package main

import (
	"context"
	"os"
	"path/filepath"

	"golang.org/x/sys/unix"

	"go.mewis.me/codemcp/internal/credentialbroker"
	"go.mewis.me/codemcp/internal/credentialbroker/worker"
)

type workerControllerOptions struct {
	Operation     string
	KeyPath       string
	ControllerGID uint32
	WorkspaceID   string
	AttemptID     string
	WorkspaceRoot string
	Root          string
	WorkerUID     uint32
	WorkerGID     uint32
}

func callTrustedWorkerOperation(ctx context.Context, cfg credentialbroker.Config, opts workerControllerOptions) error {
	if ctx == nil || ctx.Err() != nil || cfg.BrokerUID <= 0 || cfg.ControllerUID <= 0 ||
		uint64(cfg.BrokerUID) > uint64(^uint32(0)) || uint64(cfg.ControllerUID) > uint64(^uint32(0)) ||
		cfg.BrokerUID == cfg.ControllerUID || cfg.SocketGID <= 0 ||
		uint64(cfg.SocketGID) > uint64(^uint32(0)) ||
		opts.ControllerGID == 0 || opts.WorkerUID == 0 || opts.WorkerGID == 0 ||
		opts.ControllerGID == opts.WorkerGID || opts.ControllerGID == uint32(cfg.SocketGID) ||
		opts.WorkerGID == uint32(cfg.SocketGID) ||
		opts.WorkerUID == uint32(cfg.BrokerUID) || opts.WorkerUID == uint32(cfg.ControllerUID) ||
		!canonicalWorkerServicePath(cfg.SocketPath) || !canonicalWorkerServicePath(opts.KeyPath) ||
		!canonicalWorkerServicePath(opts.WorkspaceRoot) || !canonicalWorkerServicePath(opts.Root) ||
		workerServicePathsOverlap(opts.KeyPath, filepath.Dir(cfg.SocketPath)) ||
		workerServicePathsOverlap(opts.KeyPath, opts.WorkspaceRoot) ||
		workerServicePathsOverlap(opts.KeyPath, opts.Root) ||
		verifyWorkerControllerPrincipal(cfg.ControllerUID, opts.ControllerGID, cfg.SocketGID) != nil {
		return errScopedServiceUntrusted
	}
	operation := worker.Operation(opts.Operation)
	if operation != worker.OperationProvision && operation != worker.OperationVerify && operation != worker.OperationRelease {
		return worker.ErrGrant
	}
	req := worker.Request{
		WorkspaceID: opts.WorkspaceID, AttemptID: opts.AttemptID,
		WorkspaceRoot: opts.WorkspaceRoot, Root: opts.Root,
		WorkerUID: opts.WorkerUID, WorkerGID: opts.WorkerGID,
	}
	key, err := readProtectedScopeKey(opts.KeyPath, cfg.ControllerUID)
	if err != nil {
		return err
	}
	defer clear(key)
	grants, err := signWorkerOperationGrants(operation, cfg, req, key)
	if err != nil {
		return err
	}
	return worker.CallWorkerOperation(ctx, cfg, operation, req, grants...)
}

func signWorkerOperationGrants(operation worker.Operation, cfg credentialbroker.Config, req worker.Request, key []byte) ([]worker.SignedWorkerGrant, error) {
	operations := []worker.Operation{operation}
	if operation == worker.OperationProvision {
		operations = []worker.Operation{worker.OperationProvision, worker.OperationVerify}
	} else if operation != worker.OperationVerify && operation != worker.OperationRelease {
		return nil, worker.ErrGrant
	}
	grants := make([]worker.SignedWorkerGrant, 0, len(operations))
	for _, op := range operations {
		grant, err := worker.NewSignedWorkerGrant(worker.GrantScope{
			Operation: op, BrokerUID: uint32(cfg.BrokerUID), ControllerUID: uint32(cfg.ControllerUID),
			WorkspaceID: req.WorkspaceID, AttemptID: req.AttemptID,
			WorkspaceRoot: req.WorkspaceRoot, Root: req.Root,
			WorkerUID: req.WorkerUID, WorkerGID: req.WorkerGID,
		}, key)
		if err != nil {
			return nil, err
		}
		grants = append(grants, grant)
	}
	if _, err := worker.MarshalWorkerOperation(operation, req, grants...); err != nil {
		return nil, err
	}
	return grants, nil
}

func verifyWorkerControllerPrincipal(controllerUID int, controllerGID uint32, socketGID int) error {
	if controllerUID <= 0 || controllerGID == 0 || socketGID <= 0 ||
		os.Getuid() != controllerUID || os.Geteuid() != controllerUID ||
		os.Getgid() != int(controllerGID) || os.Getegid() != int(controllerGID) {
		return errScopedServiceUntrusted
	}
	groups, err := os.Getgroups()
	if err != nil {
		return errScopedServiceUntrusted
	}
	for _, gid := range groups {
		if gid != int(controllerGID) && gid != socketGID {
			return errScopedServiceUntrusted
		}
	}
	header := unix.CapUserHeader{Version: unix.LINUX_CAPABILITY_VERSION_3}
	var caps [2]unix.CapUserData
	if unix.Capget(&header, &caps[0]) != nil {
		return errScopedServiceUntrusted
	}
	for _, item := range caps {
		if item.Effective != 0 || item.Permitted != 0 || item.Inheritable != 0 {
			return errScopedServiceUntrusted
		}
	}
	return nil
}
