//go:build linux || darwin

package main

import (
	"context"
	"errors"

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
	if ctx == nil || ctx.Err() != nil {
		return errScopedServiceUntrusted
	}
	controller, err := worker.NewUnixController(cfg, opts.ControllerGID, opts.KeyPath)
	if err != nil {
		return errScopedServiceUntrusted
	}
	err = controller.Call(ctx, worker.Operation(opts.Operation), worker.Request{
		WorkspaceID: opts.WorkspaceID, AttemptID: opts.AttemptID,
		WorkspaceRoot: opts.WorkspaceRoot, Root: opts.Root,
		WorkerUID: opts.WorkerUID, WorkerGID: opts.WorkerGID,
	})
	if errors.Is(err, worker.ErrIdentity) || errors.Is(err, worker.ErrUnsafePath) || errors.Is(err, worker.ErrUnprovisioned) {
		return errScopedServiceUntrusted
	}
	return err
}
