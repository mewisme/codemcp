//go:build !linux && !darwin

package main

import (
	"context"

	"go.mewis.me/codemcp/internal/credentialbroker"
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

func callTrustedWorkerOperation(context.Context, credentialbroker.Config, workerControllerOptions) error {
	return credentialbroker.ErrUnsupported
}
