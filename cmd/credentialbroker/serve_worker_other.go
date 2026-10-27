//go:build !linux

package main

import (
	"context"

	"go.mewis.me/codemcp/internal/credentialbroker"
)

type workerServiceOptions struct {
	BrokerGID           uint32
	ControllerGID       uint32
	GrantKeyPath        string
	GrantNonceDir       string
	LeaseDir            string
	StagingParent       string
	HelperPath          string
	SupervisorID        string
	OperatorConfigRoots []string
}

func serveWorkerOperations(context.Context, credentialbroker.Config, workerServiceOptions) error {
	return credentialbroker.ErrUnsupported
}
